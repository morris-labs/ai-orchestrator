// The verify stage's work as the review user, `aio-review`: scratch folders,
// script and prepared checkouts, setup commands, and script reruns.
//
// With review isolation on, a disprover's scratch folder is
// `/var/lib/aio-review/runs/RUN_ID/scratch/NAME` and the checkouts that run
// untrusted code are review-user clones under `.../checkouts/NAME`, made by
// the launcher's `clone` mode. Setup commands and reproduction scripts run
// as the review user through the runner (`kind: "command"`). The read-only
// checkouts that reviewers and disprovers read (`aio-tip-*`, `aio-base-*`)
// stay the engine's.
//
// The review user owns those folders, so it can plant links in them. The
// engine follows the rules in "Rules for the engine when it touches
// review-user files" of the isolation plan:
//
// - It never writes into them: the launcher or a command run as the review
//   user writes, and the engine removes them through the `cleanup` mode.
// - It reads from them only with `readOwnFile` (`O_NOFOLLOW`, owner and size
//   checks on the open descriptor), after checking that the path's real
//   location stays inside the folder it copies, and treats what it reads as
//   data.
// - It never runs git there as itself: a planted `.git/config` could run a
//   command as the engine's user. Git in a review-user clone runs as the
//   review user.
import { lstat, mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { ReviewIsolationOptions } from "../adapters/isolation.js";
import { LAUNCHER_FAILED, reviewRunner, type ReviewRunner } from "../adapters/review-runner.js";
import type { CommandOptions, CommandResult, CommandRunner } from "../core.js";
import { toCommandResult } from "../range/exec.js";
import type { Git } from "../range/git.js";
import { readOwnFile } from "../review-run/files.js";
import { REVIEW_PATHS, runsDir, type ReviewPaths } from "../review-run/paths.js";
import type { CheckoutState } from "../state/checkout.js";
import {
  DEPENDENCY_DIRS,
  IGNORED_DIRS_ARGS,
  parseSetupDirs,
  ScriptEnvironmentError,
  type ScriptCheckout,
  type ScriptWorkspace,
} from "./environment.js";
import { FAILED_RUN_RETENTION_MS, removeRunLogs, runRecordState } from "./review-logs.js";
import type { ScratchArea } from "./verify.js";

/**
 * The `RLIMIT_NPROC` of a setup command or a script. The cap counts every
 * task of the review user, the concurrent disprover calls' included, and a
 * package install starts many.
 */
const COMMAND_NPROC = 4096;

/**
 * Writes standard input to a new script file `$1`, never over anything at
 * that name. Mode 755: the engine, another user, reads the script back with
 * `readOwnFile` to keep it in the run record.
 */
const WRITE_SCRIPT = 'set -C; mkdir -p -- "$(dirname -- "$1")" && cat > "$1" && chmod 755 -- "$1"';

/**
 * Gives `$1/REL` the folder `$2/REL` for each further argument, unless
 * something is there: a link for a dependency folder (`DEPENDENCY_DIRS`),
 * and a copy of any other folder, such as build output, so a script that
 * writes there doesn't change what another script reads. Exported for tests.
 */
export const LINK_DIRS = `dir=$1; root=$2; shift 2
for rel do
  t="$dir/$rel"
  if [ -e "$t" ] || [ -L "$t" ]; then continue; fi
  mkdir -p -- "$(dirname -- "$t")" || exit 1
  case "\${rel##*/}" in
    ${DEPENDENCY_DIRS.join("|")})
      # Another call can make the same link between the check above and this
      # one. -n keeps ln from following that link and linking inside its target.
      ln -sn -- "$root/$rel" "$t" || [ "$(readlink -- "$t")" = "$root/$rel" ] || exit 1 ;;
    *)
      # -P copies links as links, so a link in the folder can't pull in
      # what it points to.
      cp -RP -- "$root/$rel" "$t" || exit 1 ;;
  esac
done`;

export interface ReviewUserWorkOptions {
  runner: ReviewRunner;
  paths: ReviewPaths;
  /** The review user's uid, from the runner's probe. */
  reviewUid: number;
  runId: string;
  /** The engine's git, in the checkout under review, for the repository's Git folder. */
  git: Git;
}

/**
 * One run's work as the review user: its scratch folders and checkouts on
 * the review volume, and the commands that run there.
 */
export class ReviewUserWork implements ScriptWorkspace {
  readonly runner: ReviewRunner;
  readonly paths: ReviewPaths;
  readonly reviewUid: number;
  readonly runId: string;
  private readonly git: Git;
  private gitDirPromise: Promise<string> | null = null;

  /** Runs a program as the review user. */
  readonly commands: CommandRunner = {
    run: (program, args, options) => this.runCommand([program, ...args], options),
  };

  /** Runs a command line through `sh -c` as the review user. */
  readonly shell: CommandRunner = {
    run: (line, _args, options) => this.runCommand(["/bin/sh", "-c", line], options),
  };

  constructor(options: ReviewUserWorkOptions) {
    this.runner = options.runner;
    this.paths = options.paths;
    this.reviewUid = options.reviewUid;
    this.runId = options.runId;
    this.git = options.git;
  }

  /** The run's folder on the review volume. */
  get runDir(): string {
    return join(runsDir(this.paths), this.runId);
  }

  /** The folder that holds the run's script and prepared checkouts. */
  get checkoutsDir(): string {
    return join(this.runDir, "checkouts");
  }

  /** The scratch folder named `name`, such as a finding's ID. */
  scratchDir(name: string): string {
    return join(this.runDir, "scratch", name);
  }

  /** Creates scratch folder `name` as the review user and returns its path. */
  async prepareScratch(name: string): Promise<string> {
    const dir = this.scratchDir(name);
    const result = await this.runCommand(["/bin/mkdir", "-p", "--", dir], { cwd: "/" });
    if (result.exitCode !== 0) {
      throw new Error(`The review user couldn't make the scratch folder ${dir}: ${tail(result)}`);
    }
    return dir;
  }

  /**
   * Writes a script's text to `path`, a file in a scratch folder, as the
   * review user. Never writes over anything already at the name.
   */
  async writeScript(path: string, content: string): Promise<void> {
    const result = await this.runCommand(["/bin/sh", "-c", WRITE_SCRIPT, "sh", path], {
      cwd: "/",
      input: content,
    });
    if (result.exitCode !== 0) {
      throw new Error(`The review user couldn't write the script ${path}: ${tail(result)}`);
    }
  }

  /** Copies scratch folder `name` into `dest`, a folder of the run record. */
  keepScratch(name: string, dest: string): Promise<ScratchCopyReport> {
    return copyScratchBack(this.scratchDir(name), dest, {
      root: this.paths.root,
      uid: this.reviewUid,
    });
  }

  /**
   * The scratch folders as the verify stage uses them: on the review
   * volume, kept in the run record at `recordDir(name)`. `onRefused` hears
   * what a copy left out, such as a planted link.
   */
  scratchArea(
    recordDir: (name: string) => string,
    onRefused?: (name: string, refused: ScratchCopyReport["refused"]) => void,
  ): ScratchArea {
    return {
      prepare: (name) => this.prepareScratch(name),
      writeScript: (path, content) => this.writeScript(path, content),
      keep: async (name) => {
        const report = await this.keepScratch(name, recordDir(name));
        if (report.refused.length > 0) onRefused?.(name, report.refused);
      },
    };
  }

  checkout(name: string): ScriptCheckout {
    return new ReviewUserCheckout(this, join(this.checkoutsDir, name));
  }

  async dependencyDirs(root: string): Promise<string[]> {
    // A clone has no `info/exclude` of its own, where a worktree shares the
    // repository's, so the listing reads the repository's.
    const exclude = join(await this.gitDir(), "info", "exclude");
    const fromRepo = (await isFile(exclude)) ? [`--exclude-from=${exclude}`] : [];
    const result = await this.runCommand(
      [this.paths.programs.git, ...IGNORED_DIRS_ARGS, ...fromRepo],
      { cwd: root },
    );
    if (result.exitCode !== 0) {
      throw new ScriptEnvironmentError(
        `The review user couldn't list the folders that setup made in ${root}: ${tail(result)}`,
      );
    }
    return parseSetupDirs(result.stdout);
  }

  async link(dir: string, root: string, dirs: readonly string[]): Promise<void> {
    if (dirs.length === 0) return;
    const result = await this.runCommand(["/bin/sh", "-c", LINK_DIRS, "sh", dir, root, ...dirs], {
      cwd: dir,
    });
    if (result.exitCode !== 0) {
      throw new ScriptEnvironmentError(
        `The review user couldn't link the dependency folders into ${dir}: ${tail(result)}`,
      );
    }
  }

  /** The repository's common Git folder, which every clone reads. */
  gitDir(): Promise<string> {
    this.gitDirPromise ??= (async () => {
      const out = await this.git.run(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      return realpath(out.trim());
    })();
    this.gitDirPromise.catch(() => {
      this.gitDirPromise = null;
    });
    return this.gitDirPromise;
  }

  /** Removes `path` on the review volume through the launcher. Never rejects. */
  async remove(path: string): Promise<boolean> {
    return (await this.runner.cleanup(path)).ok;
  }

  /** Removes the run's checkouts, and keeps its scratch folders. Never rejects. */
  removeCheckouts(): Promise<boolean> {
    return this.remove(this.checkoutsDir);
  }

  /** Removes the run's whole folder on the review volume. Never rejects. */
  removeRun(): Promise<boolean> {
    return this.remove(this.runDir);
  }

  /**
   * Removes the run's session logs on the review volume, for a run that
   * finished or was cancelled, and the logs that map to no run and are past
   * the retention window (see `review-logs.ts`). Other runs' logs stay.
   * Returns the removed paths. Never rejects.
   */
  removeLogs(onError?: (error: string) => void): Promise<string[]> {
    return removeRunLogs({
      runner: this.runner,
      paths: this.paths,
      runId: this.runId,
      ...(onError ? { onError } : {}),
    });
  }

  private async runCommand(argv: string[], options: CommandOptions): Promise<CommandResult> {
    const result = await this.runner.call({
      kind: "command",
      argv,
      cwd: options.cwd,
      nproc: COMMAND_NPROC,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.input !== undefined ? { input: options.input } : {}),
    });
    if (result.launcherError !== null) {
      return {
        exitCode: LAUNCHER_FAILED,
        stdout: result.stdout,
        stderr: result.launcherError,
        timedOut: result.timedOut,
        notStarted: true,
        signal: null,
      };
    }
    return toCommandResult(result);
  }
}

/** A review-user clone on the review volume, which `ensure` makes and moves. */
class ReviewUserCheckout implements ScriptCheckout {
  private current: { key: string; ready: Promise<string> } | null = null;

  constructor(
    private readonly work: ReviewUserWork,
    readonly dir: string,
  ) {}

  ensure(state: CheckoutState): Promise<string> {
    const key = `${state.commit}:${state.head}`;
    if (this.current?.key === key) return this.current.ready;
    const previous = this.current?.ready.catch(() => null);
    const ready = (async () => {
      await previous;
      await this.work.remove(this.dir);
      let gitDir: string;
      try {
        gitDir = await this.work.gitDir();
      } catch (error) {
        throw new ScriptEnvironmentError(
          `The engine couldn't find the repository's Git folder to clone: ${(error as Error).message}`,
        );
      }
      const result = await this.work.runner.clone(gitDir, state.commit, state.head, this.dir);
      if (!result.ok) {
        throw new ScriptEnvironmentError(
          `The review user's clone of ${state.commit.slice(0, 12)} failed: ${result.error}`,
        );
      }
      return this.dir;
    })();
    const entry = { key, ready };
    this.current = entry;
    ready.catch(() => {
      if (this.current === entry) this.current = null;
    });
    return ready;
  }

  async dispose(): Promise<void> {
    const entry = this.current;
    this.current = null;
    if (!entry) return;
    await entry.ready.catch(() => null);
    await this.work.remove(this.dir);
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** The last lines of a failed command's output, for an error message. */
function tail(result: CommandResult): string {
  const text = `${result.stdout}\n${result.stderr}`.trim();
  return text === "" ? `exit ${result.exitCode}` : text.slice(-600);
}

/**
 * The run's review-user work when review isolation is on and the launcher
 * answers its probe. `null` runs everything as the engine's user: isolation
 * is off, or the image has no launcher. Throws when the image has a
 * launcher that refuses or belongs to another engine build, since untrusted
 * code never falls back to the engine's user on such an image. With
 * `required`, as for a run that chose the review user, it throws whenever
 * the launcher doesn't answer.
 */
export async function reviewUserWork(
  options: ReviewIsolationOptions | undefined,
  runId: string,
  git: Git,
  opts: { required?: boolean } = {},
): Promise<ReviewUserWork | null> {
  if (options === undefined && !opts.required) return null;
  const runner = options?.runner ?? reviewRunner();
  const status = await runner.probe();
  if (!status.available) {
    if (!opts.required && (status.kind === "off" || status.kind === "missing")) return null;
    throw new Error(
      `The verify stage's scripts must run as the review user, and the review launcher can't run them: ${status.reason}`,
    );
  }
  return new ReviewUserWork({
    runner,
    paths: options?.paths ?? REVIEW_PATHS,
    reviewUid: status.reviewUid,
    runId,
    git,
  });
}

/** Limits of one scratch copy. */
export interface ScratchCopyLimits {
  /** The review volume; the scratch folder must lie inside it. */
  root: string;
  /** The review user's uid; every file copied must be its own. */
  uid: number;
  /** The largest file copied. Default 1 MiB. */
  maxFileBytes?: number;
  /** The most files copied. Default 200. */
  maxFiles?: number;
  /** The most bytes copied in all. Default 8 MiB. */
  maxTotalBytes?: number;
  /** The deepest subfolder copied. Default 8. */
  maxDepth?: number;
}

/** What a scratch copy did, with paths relative to the scratch folder. */
export interface ScratchCopyReport {
  copied: string[];
  /** What it left out, and why. The path `""` is the scratch folder itself. */
  refused: Array<{ path: string; reason: string }>;
}

/** True when `path` is `dir` or lies inside it. */
function within(dir: string, path: string): boolean {
  return path === dir || path.startsWith(`${dir}${sep}`);
}

/**
 * Folders a scratch copy leaves out at any depth: what a disprover's
 * installs and caches put in its scratch folder. Their files could fill the
 * copy's limits before the script and its output.
 */
export const SKIPPED_SCRATCH_DIRS: ReadonlySet<string> = new Set([
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "site-packages",
  "dist-packages",
  ".cache",
  ".npm",
  ".pnpm-store",
  ".pytest_cache",
]);

/**
 * Copies the regular files of `scratch`, a review user's scratch folder,
 * into `dest`, a folder of the run record that the engine owns. Never
 * follows a link: links, FIFOs, devices, files of another owner, files past
 * the limits, and dependency and cache folders (`SKIPPED_SCRATCH_DIRS`) are
 * left out and named in the report. Each folder's own files go before its
 * subfolders. The copies are written mode 0644, never executable. Never
 * rejects for what it finds in `scratch`; a failed write into `dest`
 * rejects.
 */
export async function copyScratchBack(
  scratch: string,
  dest: string,
  limits: ScratchCopyLimits,
): Promise<ScratchCopyReport> {
  const maxFileBytes = limits.maxFileBytes ?? 1024 * 1024;
  const maxFiles = limits.maxFiles ?? 200;
  const maxTotal = limits.maxTotalBytes ?? 8 * 1024 * 1024;
  const maxDepth = limits.maxDepth ?? 8;
  const report: ScratchCopyReport = { copied: [], refused: [] };
  const refuse = (path: string, reason: string) => report.refused.push({ path, reason });

  let realRoot: string;
  let realScratch: string;
  try {
    realRoot = await realpath(limits.root);
    realScratch = await realpath(scratch);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return report;
    refuse("", (error as Error).message);
    return report;
  }
  if (!within(realRoot, realScratch) || realScratch === realRoot) {
    refuse("", `${scratch} lies outside the review volume.`);
    return report;
  }
  if (realScratch !== scratch) {
    refuse("", `${scratch} goes through a symbolic link.`);
    return report;
  }

  let total = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    const rel = relative(scratch, dir);
    let info;
    try {
      info = await lstat(dir);
    } catch (error) {
      refuse(rel, (error as Error).message);
      return;
    }
    if (!info.isDirectory()) {
      refuse(rel, "Not a folder.");
      return;
    }
    if (info.uid !== limits.uid) {
      refuse(rel, `Owned by uid ${info.uid}, not uid ${limits.uid}.`);
      return;
    }
    // A folder swapped for a link since the check above would lead out.
    if ((await realpath(dir).catch(() => "")) !== dir) {
      refuse(rel, "Goes through a symbolic link.");
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      refuse(rel, (error as Error).message);
      return;
    }
    // A folder's own files come before its subfolders, so the script and
    // its output at the top of the scratch folder fit within the limits
    // whatever a subfolder holds.
    const ordered = entries.sort(
      (a, b) => Number(a.isDirectory()) - Number(b.isDirectory()) || a.name.localeCompare(b.name),
    );
    for (const entry of ordered) {
      const path = join(dir, entry.name);
      const name = relative(scratch, path);
      if (entry.isSymbolicLink()) {
        refuse(name, "A symbolic link.");
      } else if (entry.isDirectory() && SKIPPED_SCRATCH_DIRS.has(entry.name)) {
        refuse(name, "A dependency or cache folder; the record keeps scripts and their output.");
      } else if (entry.isDirectory()) {
        if (depth >= maxDepth) refuse(name, `Deeper than ${maxDepth} folders.`);
        else await walk(path, depth + 1);
      } else if (!entry.isFile()) {
        refuse(name, "Not a regular file.");
      } else if (report.copied.length >= maxFiles) {
        refuse(name, `Past the limit of ${maxFiles} files.`);
      } else {
        let content: Buffer;
        try {
          if (!within(realScratch, await realpath(path)))
            throw new Error("Lies outside the scratch folder.");
          content = readOwnFile(path, limits.uid, maxFileBytes);
        } catch (error) {
          refuse(name, (error as Error).message);
          continue;
        }
        if (total + content.length > maxTotal) {
          refuse(name, `Past the limit of ${maxTotal} bytes in all.`);
          continue;
        }
        total += content.length;
        const target = join(dest, name);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, { mode: 0o644 });
        report.copied.push(name);
      }
    }
  };
  await walk(scratch, 0);
  return report;
}

export { FAILED_RUN_RETENTION_MS } from "./review-logs.js";

/** A run folder name on the volume: a run ID, never a hidden or odd name. */
const RUN_FOLDER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface SweepOptions {
  runner: ReviewRunner;
  paths: ReviewPaths;
  /** The project root, whose `.aio/runs/RUN_ID/state.json` files say each run's status. */
  projectRoot: string;
  /** The time to measure ages from, in milliseconds. Default: the clock's. */
  now?: number;
  /** How long a failed run keeps its folder. Default: `FAILED_RUN_RETENTION_MS`. */
  retentionMs?: number;
  /** Hears each folder the launcher couldn't remove. */
  onError?: (runId: string, error: string) => void;
}

/**
 * Removes the run folders on the review volume that no run can use again,
 * through the launcher's `cleanup` mode, and returns their run IDs. A run
 * that finished or was cancelled can't resume, and neither can one without
 * a record in the project. A failed run can be retried, so its folder stays
 * until its last change is older than the retention window. A pending,
 * running, paused, or waiting run keeps its folder. The engine runs this at
 * startup, before any run resumes. Never rejects.
 */
export async function sweepReviewRuns(options: SweepOptions): Promise<string[]> {
  const now = options.now ?? Date.now();
  const retention = options.retentionMs ?? FAILED_RUN_RETENTION_MS;
  const root = runsDir(options.paths);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    // A link isn't a run folder; `cleanup` would refuse it anyway.
    if (!entry.isDirectory() || !RUN_FOLDER.test(entry.name)) continue;
    const id = entry.name;
    // No record: nothing in this project can resume the run.
    if ((await runRecordState(options.projectRoot, id, now, retention)) === "live") continue;
    const result = await options.runner.cleanup(join(root, id));
    if (result.ok) removed.push(id);
    else options.onError?.(id, result.error);
  }
  return removed;
}
