// The results file: one result record per line, one record per case and run.
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { BenchRecord } from "./record.js";

/** The results file's place under a project root. Git ignores `.aio/`. */
export const RESULTS_PATH = join(".aio", "review-bench", "results.jsonl");

/** The environment variable that overrides the results file. */
export const RESULTS_ENV = "REVIEW_BENCH_RESULTS";

/**
 * The default results file for work in `cwd`: under the main checkout of the
 * Git repository that holds `cwd`, so that every linked worktree shares one
 * file, or under `cwd` outside a repository.
 */
export function defaultResultsFile(cwd: string): string {
  let common: string;
  try {
    common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return join(cwd, RESULTS_PATH);
  }
  if (basename(common) === ".git") return join(dirname(common), RESULTS_PATH);
  // A submodule keeps its Git folder in the parent's `.git/modules`, and a
  // bare repository has no checkout: use the top of the work tree, or `cwd`.
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return join(top || cwd, RESULTS_PATH);
  } catch {
    return join(cwd, RESULTS_PATH);
  }
}

/** The record on `line`, or the reason it isn't one. */
function parseLine(line: string): BenchRecord | Error {
  try {
    const record = JSON.parse(line) as BenchRecord;
    if (typeof record.runId !== "string" || typeof record.case !== "string") {
      return new Error("it has no case or run ID");
    }
    return record;
  } catch (error) {
    return error as Error;
  }
}

/** The non-blank lines of `file`, or none when it doesn't exist. */
function linesOf(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "");
}

/** Reads the records in `file`, or none when it doesn't exist. Calls `warn` for a line it skips. */
export function readResults(
  file: string,
  warn: (message: string) => void = () => {},
): BenchRecord[] {
  const out: BenchRecord[] = [];
  linesOf(file).forEach((line, i) => {
    const parsed = parseLine(line);
    if (parsed instanceof Error) warn(`Skipped line ${i + 1} of ${file}: ${parsed.message}`);
    else out.push(parsed);
  });
  return out;
}

/** How long a lock may stand before a writer takes it as left by a crash. */
const STALE_LOCK_MS = 60_000;

/** Blocks this thread for `ms` milliseconds. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** True when `path` is older than `STALE_LOCK_MS`, or gone. */
function isStale(path: string): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > STALE_LOCK_MS;
  } catch {
    return true;
  }
}

/** Removes `path`, which can be gone already. */
function removeIfThere(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

/**
 * Removes the stale lock `lock` while holding the guard file `LOCK.stale`,
 * and only when it is still stale. Two writers that both saw it stale can't
 * then both remove it: the second one could remove the fresh lock that the
 * first made in its place. Without the guard, a writer leaves the lock to
 * the writer that holds it, and removes a guard that a crash left stale.
 */
function removeStaleLock(lock: string): void {
  const guard = `${lock}.stale`;
  try {
    closeSync(openSync(guard, "wx"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (existsSync(guard) && isStale(guard)) removeIfThere(guard);
    return;
  }
  try {
    if (existsSync(lock) && isStale(lock)) removeIfThere(lock);
  } finally {
    removeIfThere(guard);
  }
}

/**
 * Runs `fn` while holding the lock file `lock`, which another writer, such
 * as a second `score` run, waits for. A lock older than a minute is taken as
 * left by a crash and removed. Throws after `timeoutMs`.
 */
function withLock<T>(lock: string, fn: () => T, timeoutMs: number): T {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx"));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (isStale(lock)) {
      removeStaleLock(lock);
      if (!existsSync(lock)) continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`Another writer holds ${lock}; remove it if no score run is going on.`);
    }
    pause(50);
  }
  try {
    return fn();
  } finally {
    removeIfThere(lock);
  }
}

/**
 * Saves `record` in `file`: in place of the record of the same case and run,
 * or at the end. A line it can't read stays as it is. It holds a lock file
 * beside `file` while it reads and writes, so two writers don't drop each
 * other's records, and writes a temporary file and renames it, so a reader
 * never sees half a file.
 */
export function saveResult(
  file: string,
  record: BenchRecord,
  options: { lockTimeoutMs?: number } = {},
): void {
  mkdirSync(dirname(file), { recursive: true });
  withLock(
    `${file}.lock`,
    () => {
      const line = JSON.stringify(record);
      let replaced = false;
      const lines = linesOf(file).flatMap((existing) => {
        const parsed = parseLine(existing);
        if (parsed instanceof Error) return [existing];
        if (parsed.case !== record.case || parsed.runId !== record.runId) return [existing];
        if (replaced) return [];
        replaced = true;
        return [line];
      });
      if (!replaced) lines.push(line);
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, lines.map((l) => `${l}\n`).join(""));
      renameSync(temp, file);
    },
    options.lockTimeoutMs ?? 30_000,
  );
}
