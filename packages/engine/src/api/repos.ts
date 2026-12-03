// Repositories under the project root: the root itself, every worktree in
// `<root>/.worktrees/`, and repositories nested in the project's folders. Git does the reading; `gh` lists open pull requests.
import { existsSync, readdirSync } from "node:fs";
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

/** How many folder levels below the project root the nested repository walk reads. */
const NESTED_DEPTH = 4;
/** The most folders the nested repository walk reads, so a large tree can't stall a listing. */
const MAX_SCANNED_DIRS = 5000;
/** Folders the nested repository walk never enters: dependencies and build output. */
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "target", "vendor", "__pycache__"]);

function isRepo(dir: string): boolean {
  return existsSync(path.join(dir, ".git"));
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
    const nested: string[] = [];
    let budget = MAX_SCANNED_DIRS;
    const walk = (dir: string, depth: number): void => {
      for (const name of subdirs(dir)) {
        if (name.startsWith(".") || SKIPPED_DIRS.has(name)) continue;
        if (--budget < 0) return;
        const child = path.join(dir, name);
        if (isRepo(child)) nested.push(child);
        if (depth < NESTED_DEPTH) walk(child, depth + 1);
      }
    };
    walk(this.root, 1);
    return [...paths, ...nested];
  }

  async list(): Promise<RepoInfo[]> {
    return Promise.all(this.repoPaths().map((p) => this.info(p)));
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

  /** The root's and a worktree's folder name, and a nested repository's path from the root. */
  private displayName(repo: string): string {
    if (repo === this.root || path.dirname(repo) === path.join(this.root, ".worktrees")) {
      return path.basename(repo);
    }
    return path.relative(this.root, repo);
  }

  /** Resolves `repo` to a listed repository, or throws `not_found`. */
  resolve(repo: string): string {
    const wanted = path.resolve(this.root, repo);
    const found = this.repoPaths().find((p) => p === wanted);
    if (!found)
      throw new EngineError("not_found", `No repository at ${repo} under the project root.`);
    return found;
  }

  async refs(repo: string, fetch = false): Promise<RepoRefs> {
    const dir = this.resolve(repo);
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
