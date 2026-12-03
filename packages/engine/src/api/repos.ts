// Repositories under the project root. The default listing holds the root
// itself, every worktree in `<root>/.worktrees/`, and repositories nested in
// the project's folders. A folder listing holds the repositories in one
// folder of the root and every worktree of each, wherever it lives. Git does
// the reading; `gh` lists open pull requests.
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { Logger } from "./core-interface.js";
import { EngineError } from "./core-interface.js";
import type { CommandRunner } from "./runner.js";

export interface RepoInfo {
  path: string;
  name: string;
  currentBranch: string | null;
  headSha: string | null;
  dirty: boolean;
}

export interface RepoRefs {
  localBranches: string[];
  remoteBranches: string[];
  fetchError?: string;
  tags: string[];
  recentCommits: { sha: string; subject: string; author: string; time: string }[];
  pullRequests: { number: number; title: string; headRef: string; baseRef: string; url: string }[];
}

export interface RepoServiceOptions {
  projectRoot: string;
  runner: CommandRunner;
  log: Logger;
  /** How many commits `refs` returns. */
  commitLimit?: number;
}

const SEP = "\x1f";

/** How many folder levels below its start the nested repository walk reads. */
const NESTED_DEPTH = 4;
/** The most folders the nested repository walk reads, so a large tree can't stall a listing. */
const MAX_SCANNED_DIRS = 5000;
/** Folders the nested repository walk never enters: dependencies and build output. */
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "target", "vendor", "__pycache__"]);

function isRepo(dir: string): boolean {
  return existsSync(path.join(dir, ".git"));
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** Whether `child` is `parent` or a path below it, comparing the paths as written. */
function within(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** `p` with its symbolic links resolved, or `null` when it doesn't exist. */
function realPath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * The repositories in `start` and in its folders down to `NESTED_DEPTH`
 * levels, in walk order: `start` itself first when `includeStart` is set.
 * The walk follows no symbolic links and skips hidden folders and the
 * folders in `SKIPPED_DIRS`.
 */
function nestedRepos(start: string, includeStart: boolean): string[] {
  const found: string[] = includeStart && isRepo(start) ? [start] : [];
  let budget = MAX_SCANNED_DIRS;
  const walk = (dir: string, depth: number): void => {
    for (const name of subdirs(dir)) {
      if (name.startsWith(".") || SKIPPED_DIRS.has(name)) continue;
      if (--budget < 0) return;
      const child = path.join(dir, name);
      if (isRepo(child)) found.push(child);
      if (depth < NESTED_DEPTH) walk(child, depth + 1);
    }
  };
  walk(start, 1);
  return found;
}

/**
 * The worktree paths in `git worktree list --porcelain` output, main
 * worktree first. Bare repositories and worktrees whose folder is gone are
 * left out.
 */
export function parseWorktreeList(output: string): string[] {
  const paths: string[] = [];
  for (const block of output.split(/\n\s*\n/)) {
    const lines = block.split("\n").map((l) => l.trimEnd());
    const head = lines.find((l) => l.startsWith("worktree "));
    if (!head) continue;
    if (lines.some((l) => l === "bare" || l.startsWith("prunable"))) continue;
    paths.push(path.resolve(head.slice("worktree ".length)));
  }
  return paths;
}

/** The names of the real folders in `dir`, sorted, or none when it can't be read. */
function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

export class RepoService {
  private readonly root: string;
  private readonly commitLimit: number;

  constructor(private readonly options: RepoServiceOptions) {
    this.root = path.resolve(options.projectRoot);
    this.commitLimit = options.commitLimit ?? 20;
  }

  /**
   * The candidate repository paths: the root, each `.worktrees/*` directory
   * with a `.git`, and each repository nested in the project's folders, such
   * as `repos/app`, down to `NESTED_DEPTH` levels. The walk follows no
   * symbolic links and skips hidden folders, `node_modules`, and the other
   * folders in `SKIPPED_DIRS`.
   */
  repoPaths(): string[] {
    const paths: string[] = [];
    if (isRepo(this.root)) paths.push(this.root);
    const worktrees = path.join(this.root, ".worktrees");
    for (const name of subdirs(worktrees)) {
      const dir = path.join(worktrees, name);
      if (isRepo(dir)) paths.push(dir);
    }
    return [...paths, ...nestedRepos(this.root, false)];
  }

  /**
   * The repository paths in `folder`: the folder itself when it is a
   * repository, the repositories nested below it (the same walk as
   * `repoPaths()`), and every worktree of each from `git worktree list`,
   * wherever the worktree lives. Each repository comes before its other
   * worktrees, which are sorted by path.
   */
  private async folderPaths(start: string): Promise<string[]> {
    const repos = nestedRepos(start, true);
    const families = await Promise.all(repos.map((r) => this.worktrees(r)));
    const paths = new Set<string>();
    repos.forEach((repo, i) => {
      paths.add(repo);
      for (const wt of families[i] ?? []) paths.add(wt);
    });
    return [...paths];
  }

  /** Lists the root, its `.worktrees` folder, and the repositories nested in the root's folders. */
  async list(): Promise<RepoInfo[]> {
    return Promise.all(this.repoPaths().map((p) => this.info(p)));
  }

  /**
   * Lists the repositories in `folder`, absolute or relative to the root,
   * and their worktrees, with the folder's resolved path. The folder's own
   * repository, when it is one, comes first and has that path.
   */
  async listFolder(folder: string): Promise<{ folder: string; repos: RepoInfo[] }> {
    const start = this.folder(folder);
    const paths = await this.folderPaths(start);
    return { folder: start, repos: await Promise.all(paths.map((p) => this.info(p))) };
  }

  /**
   * Resolves `folder`, absolute or relative to the root, to a folder inside
   * the root. Throws `validation` for a folder outside the root, symbolic
   * links resolved, and `not_found` for one that doesn't exist.
   */
  private folder(folder: string): string {
    const dir = path.resolve(this.root, folder);
    if (!this.contains(dir)) {
      throw new EngineError(
        "validation",
        `The folder ${folder} is outside the project root ${this.root}.`,
      );
    }
    if (!isDirectory(dir)) throw new EngineError("not_found", `No folder at ${folder}.`);
    return dir;
  }

  /** Whether `p` is inside the root, both as written and with symbolic links resolved. */
  private contains(p: string): boolean {
    if (!within(this.root, p)) return false;
    const real = realPath(p);
    const realRoot = realPath(this.root);
    return real === null || realRoot === null || within(realRoot, real);
  }

  /**
   * The worktrees of `repo` other than `repo` itself: the main worktree
   * first, then the linked worktrees sorted by path. Each one has a `.git`
   * entry, so a folder that git still lists after a move is left out.
   */
  private async worktrees(repo: string): Promise<string[]> {
    const listed = await this.git(repo, ["worktree", "list", "--porcelain"]);
    if (listed.code !== 0) return [];
    const [main, ...linked] = parseWorktreeList(listed.stdout);
    return [...(main === undefined ? [] : [main]), ...linked.sort()].filter(
      (p) => p !== repo && isRepo(p),
    );
  }

  async info(repo: string): Promise<RepoInfo> {
    const [branch, head, status] = await Promise.all([
      this.git(repo, ["symbolic-ref", "--short", "-q", "HEAD"]),
      this.git(repo, ["rev-parse", "-q", "--verify", "HEAD"]),
      this.git(repo, ["status", "--porcelain"]),
    ]);
    return {
      path: repo,
      name: this.displayName(repo),
      currentBranch: branch.code === 0 && branch.stdout.trim() !== "" ? branch.stdout.trim() : null,
      headSha: head.code === 0 && head.stdout.trim() !== "" ? head.stdout.trim() : null,
      // A status that failed or timed out says nothing, so don't call the tree clean.
      dirty: status.code !== 0 || status.stdout.trim() !== "",
    };
  }

  /** The root's folder name, and any other repository's path from the root. */
  private displayName(repo: string): string {
    return repo === this.root ? path.basename(repo) : path.relative(this.root, repo);
  }

  /**
   * Resolves `repo`, absolute or relative to the root, to a repository that
   * a listing can return, or throws `not_found`. That is a repository inside
   * the root, symbolic links resolved, or a worktree outside the root of a
   * repository inside it.
   */
  async resolve(repo: string): Promise<string> {
    const wanted = path.resolve(this.root, repo);
    if (isRepo(wanted)) {
      if (this.contains(wanted)) return wanted;
      const family = await this.worktrees(wanted);
      if (family.some((p) => this.contains(p))) return wanted;
    }
    throw new EngineError("not_found", `No repository at ${repo} under the project root.`);
  }

  async refs(repo: string, fetch = false): Promise<RepoRefs> {
    const dir = await this.resolve(repo);
    let fetchError: string | undefined;
    if (fetch) {
      // The container has no stored Git sign-in. The helper asks the secrets
      // broker when Git needs it, so the token never reaches a command line.
      // It applies to github.com only, so another remote never gets the token.
      const fetched = await this.git(
        dir,
        [
          "-c",
          "credential.https://github.com.helper=",
          "-c",
          `credential.https://github.com.helper=${BROKER_CREDENTIAL_HELPER}`,
          "fetch",
          "--all",
          "--prune",
        ],
        GIT_FETCH_TIMEOUT_MS,
      );
      if (fetched.code !== 0) {
        fetchError = (fetched.stderr ?? "").trim().slice(-500) || "git fetch failed.";
      }
    }
    const [heads, remotes, tags, log, pullRequests] = await Promise.all([
      this.git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]),
      this.git(dir, ["for-each-ref", "--format=%(refname)", "refs/remotes"]),
      this.git(dir, [
        "for-each-ref",
        "--sort=-creatordate",
        "--format=%(refname:short)",
        "refs/tags",
      ]),
      this.git(dir, [
        "log",
        `-n${this.commitLimit}`,
        `--format=%H${SEP}%s${SEP}%an${SEP}%aI`,
        "HEAD",
        "--",
      ]),
      this.pullRequests(dir),
    ]);
    return {
      ...(fetchError ? { fetchError } : {}),
      localBranches: lines(heads.stdout),
      remoteBranches: lines(remotes.stdout)
        .map((r) => r.replace(/^refs\/remotes\//, ""))
        .filter((r) => !r.endsWith("/HEAD")),
      tags: lines(tags.stdout),
      recentCommits:
        log.code === 0
          ? lines(log.stdout).map((line) => {
              const [sha = "", subject = "", author = "", time = ""] = line.split(SEP);
              return { sha, subject, author, time };
            })
          : [],
      pullRequests,
    };
  }

  private async pullRequests(dir: string): Promise<RepoRefs["pullRequests"]> {
    const result = await this.options.runner.run(
      "gh",
      [
        "pr",
        "list",
        "--state",
        "open",
        "--limit",
        "50",
        "--json",
        "number,title,headRefName,baseRefName,url",
      ],
      { cwd: dir, timeoutMs: 20_000 },
    );
    if (result.code !== 0) {
      this.options.log.debug("gh pr list failed; reporting no pull requests", {
        repo: dir,
        exitCode: result.code,
      });
      return [];
    }
    try {
      const parsed = JSON.parse(result.stdout) as {
        number: number;
        title: string;
        headRefName: string;
        baseRefName: string;
        url: string;
      }[];
      return parsed.map((pr) => ({
        number: pr.number,
        title: pr.title,
        headRef: pr.headRefName,
        baseRef: pr.baseRefName,
        url: pr.url,
      }));
    } catch {
      this.options.log.warn("gh pr list returned output that isn't JSON", { repo: dir });
      return [];
    }
  }

  private git(dir: string, args: string[], timeoutMs = GIT_TIMEOUT_MS) {
    return this.options.runner.run("git", ["-C", dir, ...args], { timeoutMs });
  }
}

/** Reads a large repository's state. Longer than the runner's default of 15 seconds. */
const GIT_TIMEOUT_MS = 60_000;
/** A fetch of every remote. With the reads after it, stays under the server's 300 second limit. */
const GIT_FETCH_TIMEOUT_MS = 180_000;

const BROKER_CREDENTIAL_HELPER =
  '!f() { echo "username=x-access-token"; echo "password=$(aio-secret get GH_TOKEN)"; }; f';

function lines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}
