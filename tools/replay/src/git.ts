// A small synchronous Git runner for the export, which reads a repository
// and never changes it.
import { execFileSync } from "node:child_process";

/** The most output one Git command may return: patches of large calls run to many megabytes. */
const MAX_BUFFER = 512 * 1024 * 1024;

/** Runs `git` in `cwd` and returns its standard output. Throws with Git's message when it fails. */
export function git(cwd: string, ...args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${stderr || String(error)}`, {
      cause: error,
    });
  }
}

/** True when `git` succeeds in `cwd`. */
export function gitOk(cwd: string, ...args: string[]): boolean {
  try {
    execFileSync("git", args, { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The full commit ID that `rev` names, or `null` when the repository has no such commit. */
export function commitOf(cwd: string, rev: string): string | null {
  try {
    return git(cwd, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`).trim();
  } catch {
    return null;
  }
}

/** One commit of a branch's first-parent history. */
export interface Commit {
  sha: string;
  parent: string;
  /** The whole message. */
  message: string;
  /** The committer date, in ISO 8601 UTC, to the second. */
  at: string;
}

/** The commits after `base` up to `tip`, oldest first, along the first parent. */
export function commitsBetween(cwd: string, base: string, tip: string): Commit[] {
  const out = git(
    cwd,
    "log",
    "--first-parent",
    "--reverse",
    "-z",
    "--format=%H %P%n%cI%n%B",
    `${base}..${tip}`,
  );
  return out
    .split("\0")
    .filter((entry) => entry.trim() !== "")
    .map((entry) => {
      const [ids = "", at = "", ...message] = entry.replace(/^\n+/, "").split("\n");
      const [sha = "", parent = ""] = ids.split(" ");
      return {
        sha,
        parent,
        at: new Date(at).toISOString(),
        message: message.join("\n").trimEnd(),
      };
    });
}

/**
 * The changes from `from` to `to` as a binary patch that `git apply` takes,
 * as the recorder writes it. The bytes stay as Git wrote them, so a file
 * that isn't UTF-8 still applies.
 */
export function diff(cwd: string, from: string, to: string): Buffer {
  return execFileSync(
    "git",
    [
      "diff",
      "--binary",
      "--full-index",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      from,
      to,
    ],
    { cwd, maxBuffer: MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] },
  );
}
