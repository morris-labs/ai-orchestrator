// Where the engine reruns a disprover's script: a checkout of its own at the
// tip or the base that can run the project's code, not only read it. A fresh
// checkout from git holds no installed dependencies, so a script that imports
// the code fails there for a reason that says nothing about the finding. The
// environment gives each script checkout the dependencies in one of two ways:
//
// - `setup`: the policy's `setup` commands run once per side and commit, in a
//   prepared checkout that the engine owns, and each script checkout gets
//   the ignored folders they made: it links installed dependencies, such as
//   `node_modules`, and gets its own copy of other folders, such as build
//   output in `dist`, so a script that writes there doesn't change what
//   another script reads.
// - `linked`: without setup commands, each script checkout links the
//   dependency folders installed in the checkout under review.
//
// A setup that fails is an environment failure (`ScriptEnvironmentError`):
// the script never runs, and its rerun counts as not run, never as evidence
// for or against the finding.
//
// A workspace (`ScriptWorkspace`) says where and as whom the checkouts that
// run untrusted code live. Without one, they are engine-owned git worktrees
// and setup commands run as the engine's user. With review isolation on,
// `ReviewUserWork` (`review-user.ts`) makes them review-user clones and runs
// setup commands as the review user.
import { cp, lstat, mkdir, readlink, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { PolicyCommand } from "@aio/contracts";
import type { CommandRunner } from "../core.js";
import type { Git } from "../range/git.js";
import { EngineCheckout, type CheckoutState } from "../state/checkout.js";

/** Ignored folders that hold installed dependencies, which a script checkout links. */
export const DEPENDENCY_DIRS: readonly string[] = ["node_modules", ".venv", "venv"];

/**
 * How a script checkout gets its dependencies: `setup` runs the policy's
 * setup commands, `linked` links the reviewed checkout's installed folders,
 * and `none` means there are none to give, so a script has only the
 * language's runtime and standard library.
 */
export type ScriptEnvironmentKind = "setup" | "linked" | "none";

/** Why a script checkout couldn't be made ready to run the project's code. */
export class ScriptEnvironmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScriptEnvironmentError";
  }
}

/** A checkout that `ensure` creates or moves to a state and `dispose` removes. */
export interface ScriptCheckout {
  ensure(state: CheckoutState): Promise<string>;
  dispose(): Promise<void>;
}

/** Where and as whom the environment makes and fills the checkouts that run untrusted code. */
export interface ScriptWorkspace {
  /** The checkout named `name`, which this workspace owns. */
  checkout(name: string): ScriptCheckout;
  /** Runs a setup command line through a shell. */
  shell: CommandRunner;
  /**
   * The ignored folders in `root`, one of this workspace's prepared
   * checkouts: what its setup commands made, such as `node_modules` and
   * `dist`.
   */
  dependencyDirs(root: string): Promise<string[]>;
  /**
   * Gives `dir`, one of this workspace's script checkouts, each of `dirs`
   * under `root`: a link to each dependency folder (`DEPENDENCY_DIRS`), and
   * a copy of each other folder. Leaves anything already at a name as it is.
   */
  link(dir: string, root: string, dirs: readonly string[]): Promise<void>;
}

export interface ScriptEnvironmentOptions {
  git: Git;
  /** Runs a setup command line through a shell. */
  shell: CommandRunner;
  /** The folder for the script checkouts and the prepared checkouts. */
  dir: string;
  /** The checkout under review, whose installed dependencies `linked` uses. */
  sourceRepo: string;
  /** The policy's `setup` commands. */
  setup: readonly PolicyCommand[];
  /** The limit for each setup command. */
  timeoutMs: number;
  signal?: AbortSignal;
  /**
   * Where the script and prepared checkouts live and as whom setup commands
   * run. Absent: engine-owned worktrees under `dir`, and `shell`.
   */
  workspace?: ScriptWorkspace;
}

/** Where the dependency folders come from: a root and the folders, relative to it. */
interface Prepared {
  root: string;
  dirs: string[];
}

const TAIL_CHARS = 600;

export class ScriptEnvironment {
  private kindPromise: Promise<ScriptEnvironmentKind> | null = null;
  private readonly prepared = new Map<string, { key: string; ready: Promise<Prepared> }>();
  private readonly checkouts = new Map<string, ScriptCheckout>();
  private sourceDirs: Promise<string[]> | null = null;
  private readonly workspace: ScriptWorkspace;

  constructor(private readonly options: ScriptEnvironmentOptions) {
    this.workspace = options.workspace ?? engineWorkspace(options);
  }

  /** How script checkouts get their dependencies, for the disprover's prompt. */
  kind(): Promise<ScriptEnvironmentKind> {
    this.kindPromise ??= (async () => {
      if (this.options.setup.length > 0) return "setup";
      return (await this.dependencyDirsOfSource()).length > 0 ? "linked" : "none";
    })();
    return this.kindPromise;
  }

  /** The policy's setup commands, as the prompt names them. */
  setupCommands(): string[] {
    return this.options.setup.map((c) => (c.cwd ? `(in ${c.cwd}) ${c.command}` : c.command));
  }

  /**
   * Runs `fn` in a new checkout named `name` that holds `state` and links the
   * side's dependencies, and removes the checkout afterwards. Throws
   * `ScriptEnvironmentError`, without calling `fn`, when the setup failed.
   */
  async inCheckout<T>(
    name: string,
    side: "tip" | "base",
    state: CheckoutState,
    fn: (dir: string) => Promise<T>,
  ): Promise<T> {
    const deps = await this.prepare(side, state);
    const checkout = this.workspace.checkout(name);
    try {
      const dir = await checkout.ensure(state);
      await this.workspace.link(dir, deps.root, deps.dirs);
      return await fn(dir);
    } finally {
      await checkout.dispose();
    }
  }

  /**
   * Links the side's dependencies into `dir`, an engine checkout of `state`
   * that disprovers read, so a script or a test that a disprover runs there
   * loads what the engine's rerun loads. Leaves a folder already there as it
   * is. Returns the folders the links point to, which lie outside `dir`, so
   * the disprover's call can be allowed to read them. Throws
   * `ScriptEnvironmentError` when the setup failed.
   */
  async linkInto(dir: string, side: "tip" | "base", state: CheckoutState): Promise<string[]> {
    const deps = await this.prepare(side, state);
    await linkDirs(deps, dir);
    return deps.dirs.map((rel) => join(deps.root, rel));
  }

  /** Removes the prepared checkouts. The caller removes the folder itself. */
  async dispose(): Promise<void> {
    const all = [...this.checkouts.values()];
    this.checkouts.clear();
    this.prepared.clear();
    await Promise.all(all.map((c) => c.dispose()));
  }

  private prepare(side: "tip" | "base", state: CheckoutState): Promise<Prepared> {
    if (this.options.setup.length === 0) {
      return this.dependencyDirsOfSource().then((dirs) => ({
        root: this.options.sourceRepo,
        dirs,
      }));
    }
    const key = `${state.commit}:${state.head}`;
    const cached = this.prepared.get(side);
    if (cached?.key === key) return cached.ready;
    // A failed setup stays cached for its commit: every script would fail
    // the same way, and each retry would cost the whole setup again.
    const ready = this.runSetup(side, state, cached?.ready);
    this.prepared.set(side, { key, ready });
    return ready;
  }

  private async runSetup(
    side: "tip" | "base",
    state: CheckoutState,
    previous: Promise<Prepared> | undefined,
  ): Promise<Prepared> {
    await previous?.catch(() => undefined);
    let checkout = this.checkouts.get(side);
    if (!checkout) {
      checkout = this.workspace.checkout(`prepared-${side}`);
      this.checkouts.set(side, checkout);
    }
    let dir: string;
    try {
      dir = await checkout.ensure(state);
    } catch (error) {
      throw new ScriptEnvironmentError(
        `The engine couldn't make the ${side} checkout for the setup commands: ${(error as Error).message}`,
      );
    }
    for (const cmd of this.options.setup) {
      const result = await this.workspace.shell.run(cmd.command, [], {
        cwd: cmd.cwd ? join(dir, cmd.cwd) : dir,
        timeoutMs: this.options.timeoutMs,
        ...(this.options.signal ? { signal: this.options.signal } : {}),
      });
      if (result.exitCode !== 0 || result.timedOut) {
        const how = result.timedOut ? "timed out" : `failed with exit ${result.exitCode}`;
        const output = `${result.stdout}\n${result.stderr}`.trim().slice(-TAIL_CHARS);
        throw new ScriptEnvironmentError(
          `The setup command \`${cmd.command}\` ${how} in the ${side} checkout.${output ? ` ${output}` : ""}`,
        );
      }
    }
    return { root: dir, dirs: await this.workspace.dependencyDirs(dir) };
  }

  private dependencyDirsOfSource(): Promise<string[]> {
    this.sourceDirs ??= dependencyDirs(this.options.git, this.options.sourceRepo).catch(() => []);
    return this.sourceDirs;
  }
}

/** The engine's own workspace: worktrees under `options.dir`, and `options.shell`. */
function engineWorkspace(options: ScriptEnvironmentOptions): ScriptWorkspace {
  return {
    checkout: (name) => new EngineCheckout(options.git, join(options.dir, name)),
    shell: options.shell,
    dependencyDirs: async (root) =>
      parseSetupDirs(await options.git.run(IGNORED_DIRS_ARGS, { cwd: root })),
    link: (dir, root, dirs) => fillDirs({ root, dirs: [...dirs] }, dir),
  };
}

/** The `git` arguments that list a checkout's ignored folders, separated by NUL bytes. */
export const IGNORED_DIRS_ARGS: readonly string[] = [
  "ls-files",
  "--others",
  "--ignored",
  "--exclude-standard",
  "--directory",
  "-z",
];

/** The dependency folders in the output of `git ls-files` with `IGNORED_DIRS_ARGS`. */
export function parseDependencyDirs(out: string): string[] {
  return out
    .split("\0")
    .map((p) => p.replace(/\/$/, ""))
    .filter((p) => p !== "" && DEPENDENCY_DIRS.includes(basename(p)));
}

/**
 * Every ignored folder in the output of `git ls-files` with
 * `IGNORED_DIRS_ARGS`: in a prepared checkout, what the setup commands made,
 * build output included. A script that imports the built code finds it
 * there. Ignored files stay out.
 */
export function parseSetupDirs(out: string): string[] {
  return out
    .split("\0")
    .filter((p) => p.endsWith("/"))
    .map((p) => p.replace(/\/$/, ""))
    .filter((p) => p !== "");
}

/** The ignored dependency folders in `root`, relative to it. */
async function dependencyDirs(git: Git, root: string): Promise<string[]> {
  return parseDependencyDirs(await git.run(IGNORED_DIRS_ARGS, { cwd: root }));
}

/** True for a dependency folder, which script checkouts share through a link. */
export function isDependencyDir(rel: string): boolean {
  return DEPENDENCY_DIRS.includes(basename(rel));
}

/**
 * Gives script checkout `dir` the folders of `deps` at the same paths: a
 * link to each dependency folder, and a copy of each other folder, such as
 * build output, which a script can change. Leaves anything already there.
 */
async function fillDirs(deps: Prepared, dir: string): Promise<void> {
  await linkDirs({ root: deps.root, dirs: deps.dirs.filter(isDependencyDir) }, dir);
  for (const rel of deps.dirs.filter((d) => !isDependencyDir(d))) {
    const target = join(dir, rel);
    if (
      await lstat(target).then(
        () => true,
        () => false,
      )
    )
      continue;
    await mkdir(dirname(target), { recursive: true });
    await cp(join(deps.root, rel), target, {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
    });
  }
}

/** Links each folder into `dir` at the same path, unless something is there. */
async function linkDirs(deps: Prepared, dir: string): Promise<void> {
  for (const rel of deps.dirs) {
    const target = join(dir, rel);
    try {
      await lstat(target);
      continue;
    } catch {
      // Nothing there yet.
    }
    await mkdir(dirname(target), { recursive: true });
    const source = join(deps.root, rel);
    try {
      await symlink(source, target, "dir");
    } catch (error) {
      // Parallel reviewer calls link one checkout at once: between the check
      // above and this link, another call can make the same link. Anything
      // else at the name stays an error.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if ((await readlink(target).catch(() => null)) !== source) throw error;
    }
  }
}
