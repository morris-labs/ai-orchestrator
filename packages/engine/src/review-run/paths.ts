// Where the review launcher works, and the programs it starts.
//
// The launcher (`src/review-run-main.ts`) runs as the review user,
// `aio-review`, through one sudo rule. Production always uses
// `REVIEW_PATHS`: the entry point takes no path from its arguments, its
// environment, or its request. Tests call `runLauncher()` in
// `launcher.ts` with their own `ReviewPaths`, under a temporary folder.
import { join } from "node:path";

/** The review user's name. */
export const REVIEW_USER = "aio-review";

/** The group whose members can run the launcher through sudo. */
export const TRUSTED_GROUP = "aio-trusted";

/** The wrapper the image installs, which sudo runs as the review user. */
export const REVIEW_LAUNCHER = "/usr/local/libexec/aio-review-run";

export interface ReviewPrograms {
  /** The Claude Code CLI. */
  claude: string;
  /** The Codex CLI. */
  codex: string;
  /** Git, for the `clone` mode. */
  git: string;
  /** Sets `RLIMIT_NPROC` and `RLIMIT_CORE` on the program it starts. */
  prlimit: string;
  /** Sets the parent-death signal on the program it starts. */
  setpriv: string;
}

export interface ReviewPaths {
  /** The review user's writable volume. */
  root: string;
  /** The git configuration the review user's git commands read. */
  gitConfig: string;
  /** Absolute paths of the programs the launcher starts. */
  programs: ReviewPrograms;
}

/** The paths in the image. */
export const REVIEW_PATHS: ReviewPaths = Object.freeze({
  root: "/var/lib/aio-review",
  gitConfig: "/etc/aio-review/gitconfig",
  programs: Object.freeze({
    claude: "/usr/bin/claude",
    codex: "/usr/bin/codex",
    git: "/usr/bin/git",
    prlimit: "/usr/bin/prlimit",
    setpriv: "/usr/bin/setpriv",
  }),
});

/** The review user's `HOME`. */
export function reviewHome(paths: ReviewPaths): string {
  return join(paths.root, "home");
}

/** The folder of call records: `CALL_ID.pgid` files and per-call folders. */
export function callsDir(paths: ReviewPaths): string {
  return join(paths.root, "calls");
}

/** The folder that holds a call's `files`, mode 0700, removed when the call ends. */
export function callFilesDir(paths: ReviewPaths, callId: string): string {
  return join(callsDir(paths), callId);
}

/** The process group record of a running call. */
export function callGroupFile(paths: ReviewPaths, callId: string): string {
  return join(callsDir(paths), `${callId}.pgid`);
}

/** The parent of every call's `TMPDIR`. */
export function tmpRoot(paths: ReviewPaths): string {
  return join(paths.root, "tmp");
}

/** A call's `TMPDIR`, mode 0700, removed when the call ends. */
export function callTmpDir(paths: ReviewPaths, callId: string): string {
  return join(tmpRoot(paths), callId);
}

/** The review runs' scratch folders and checkouts. */
export function runsDir(paths: ReviewPaths): string {
  return join(paths.root, "runs");
}

/** The vendor folder of an account: `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. */
export function vendorDir(paths: ReviewPaths, vendor: "claude" | "codex", account: string): string {
  return join(paths.root, vendor, account);
}
