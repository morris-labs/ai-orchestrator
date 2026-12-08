// The review user's session logs, and when the engine removes them.
//
// Claude calls as the review user keep their session logs in
// `/var/lib/aio-review/claude/ACCOUNT/projects/FOLDER`, where `FOLDER` is
// Claude Code's name for the call's working folder, and Codex calls keep
// rollouts in `/var/lib/aio-review/codex/ACCOUNT/sessions/YYYY/MM/DD`, each
// with its working folder on its first line. Nothing else removes them.
//
// The map from a log to its run is the working folder. Reviewers and
// disprovers run in the run's own checkouts, `aio-tip-RUN_ID` and
// `aio-base-RUN_ID` in the engine's temporary folder, so such a log belongs
// to that run and no other: run IDs are ULIDs, and another engine that
// shares the volume names its checkouts after its own runs. Other read-only
// calls, such as clustering, run in the repository itself, whose folder
// every run of the project shares; those logs map to no run.
//
// - A run's logs go when the run finishes or is cancelled, and at startup
//   for runs whose record says they finished or were cancelled, or failed
//   more than the retention window ago. A run that can go on keeps them: a
//   resumed session reads its log.
// - A log that maps to no run, or to a run without a record in this
//   project, such as another engine's, goes once it hasn't changed for the
//   retention window. A live call writes to its log, so this never removes
//   one in use.
//
// The engine can't read the Claude folders (mode 0700) or delete the
// review user's files, so the launcher's `session-logs` mode lists them and
// its `cleanup` mode removes them, with its own path and link checks.
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "@aio/contracts";
import type { ReviewRunner } from "../adapters/review-runner.js";
import { engineTempDir } from "../process/temp-parent.js";
import { MAX_CLEANUP_PATHS } from "../review-run/request.js";
import { vendorDir, type ReviewPaths } from "../review-run/paths.js";

/** How long a failed run keeps its review volume folder and logs, and an unmapped log stays. */
export const FAILED_RUN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** The longest folder name Claude Code uses before it truncates and adds a hash. */
const MAX_PROJECT_FOLDER_LENGTH = 200;

/** A run checkout's name in the engine's temporary folder, with the run's ULID. */
const RUN_CHECKOUT = /^aio-(?:tip|base)-([0-9A-HJKMNP-TV-Z]{26})$/;

/** Claude Code's string hash: Java's `String.hashCode()`, as a signed 32-bit integer. */
function claudePathHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return h;
}

/**
 * The name of Claude Code's project folder for working folder `dir`: every
 * character but a letter or digit becomes `-`. A name past 200 characters
 * is cut to 200 and gets `-` plus the base-36 hash of `dir`.
 */
export function claudeProjectFolder(dir: string): string {
  const encoded = dir.replace(/[^0-9A-Za-z]/g, "-");
  if (encoded.length <= MAX_PROJECT_FOLDER_LENGTH) return encoded;
  return `${encoded.slice(0, MAX_PROJECT_FOLDER_LENGTH)}-${Math.abs(claudePathHash(dir)).toString(36)}`;
}

/**
 * The run whose tip or base checkout is working folder `cwd`, a path
 * directly in one of `parents`, the engine's temporary folder; `null` for
 * any other folder.
 */
export function runOfWorkingFolder(cwd: string, parents: readonly string[]): string | null {
  for (const parent of parents) {
    if (!cwd.startsWith(`${parent}/`)) continue;
    const id = RUN_CHECKOUT.exec(cwd.slice(parent.length + 1))?.[1];
    if (id !== undefined) return id;
  }
  return null;
}

/** The run whose tip or base checkout Claude project folder `folder` is named after, or `null`. */
export function runOfClaudeFolder(folder: string, parents: readonly string[]): string | null {
  for (const parent of parents) {
    const prefix = `${claudeProjectFolder(parent)}-`;
    if (!folder.startsWith(prefix)) continue;
    const id = RUN_CHECKOUT.exec(folder.slice(prefix.length))?.[1];
    if (id !== undefined) return id;
  }
  return null;
}

/**
 * The engine's temporary folder, as named and with links resolved, since
 * calls run in the real path. None when the folder fails its check, and
 * then no log maps to a run.
 */
function defaultTempParents(): string[] {
  let parent: string;
  try {
    parent = engineTempDir();
  } catch {
    return [];
  }
  let real = parent;
  try {
    real = realpathSync(parent);
  } catch {
    // Kept as named.
  }
  return [...new Set([parent, real])];
}

/**
 * What a run's record says about the run's files on the review volume:
 * `ended` when it finished or was cancelled, or failed more than
 * `retentionMs` before `now`; `unknown` when the project has no record of
 * it; `live` when it can go on, or its record can't be read, as when it is
 * being written.
 */
export async function runRecordState(
  projectRoot: string,
  id: string,
  now: number,
  retentionMs: number,
): Promise<"ended" | "live" | "unknown"> {
  let state: { status?: unknown; updatedAt?: unknown; finishedAt?: unknown };
  try {
    const text = await readFile(join(projectRoot, RUNS_DIR, id, "state.json"), "utf8");
    state = JSON.parse(text) as typeof state;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "unknown" : "live";
  }
  if (state.status === "finished" || state.status === "cancelled") return "ended";
  if (state.status !== "failed") return "live";
  const at = Date.parse(
    typeof state.updatedAt === "string"
      ? state.updatedAt
      : typeof state.finishedAt === "string"
        ? state.finishedAt
        : "",
  );
  return Number.isFinite(at) && now - at > retentionMs ? "ended" : "live";
}

interface LogRemovalOptions {
  runner: ReviewRunner;
  paths: ReviewPaths;
  /** The time to measure ages from, in milliseconds. Default: the clock's. */
  now?: number;
  /** How long a log that maps to no ended run stays. Default: `FAILED_RUN_RETENTION_MS`. */
  retentionMs?: number;
  /** The engine's temporary folder, where run checkouts live. Default: this engine's. */
  tempParents?: readonly string[];
  /** Hears each launcher failure. */
  onError?: (error: string) => void;
}

/**
 * Lists the review user's logs, picks those to remove, and removes them
 * through the launcher. `stateOf` says whether a run has `ended`, is
 * `live`, or is `unknown` to this engine. Returns the removed paths. Never
 * rejects.
 */
async function removeLogs(
  options: LogRemovalOptions,
  stateOf: (runId: string) => Promise<"ended" | "live" | "unknown">,
): Promise<string[]> {
  const now = options.now ?? Date.now();
  const retention = options.retentionMs ?? FAILED_RUN_RETENTION_MS;
  const listed = await options.runner.sessionLogs();
  if (!listed.ok) {
    options.onError?.(listed.error);
    return [];
  }
  const parents = options.tempParents ?? defaultTempParents();
  const states = new Map<string, Promise<"ended" | "live" | "unknown">>();
  const state = (id: string) => {
    let s = states.get(id);
    if (!s) {
      s = stateOf(id);
      states.set(id, s);
    }
    return s;
  };
  const old = (mtimeMs: number) => now - mtimeMs > retention;
  /** True when the logs of run `id`, or of no run, last changed at `mtimeMs` go. */
  const goes = async (id: string | null, mtimeMs: number): Promise<boolean> => {
    const s = id === null ? "unknown" : await state(id);
    return s === "ended" || (s === "unknown" && old(mtimeMs));
  };

  const targets: string[] = [];
  for (const entry of listed.entries) {
    if (entry.vendor === "claude") {
      const folder = join(
        vendorDir(options.paths, "claude", entry.account),
        "projects",
        entry.folder,
      );
      const id = runOfClaudeFolder(entry.folder, parents);
      if (id !== null) {
        if (await goes(id, entry.mtimeMs)) targets.push(folder);
        continue;
      }
      // A folder that many runs share stays; its old sessions go.
      for (const s of entry.sessions) {
        if (old(s.mtimeMs)) targets.push(join(folder, `${s.id}.jsonl`));
      }
    } else {
      const id = entry.cwd === null ? null : runOfWorkingFolder(entry.cwd, parents);
      if (await goes(id, entry.mtimeMs)) {
        targets.push(
          join(vendorDir(options.paths, "codex", entry.account), "sessions", entry.file),
        );
      }
    }
  }

  const removed: string[] = [];
  for (let i = 0; i < targets.length; i += MAX_CLEANUP_PATHS) {
    const batch = targets.slice(i, i + MAX_CLEANUP_PATHS);
    const result = await options.runner.cleanup(...batch);
    if (result.ok) removed.push(...batch);
    else options.onError?.(result.error);
  }
  return removed;
}

export interface LogSweepOptions extends LogRemovalOptions {
  /** The project root, whose `.aio/runs/RUN_ID/state.json` files say each run's status. */
  projectRoot: string;
}

/**
 * Removes the review user's logs that no run of this project can use
 * again: those of runs whose record says they ended (see
 * `runRecordState`), and those that map to no run of the project and
 * haven't changed for the retention window. The engine runs this at
 * startup, before any run resumes. Returns the removed paths. Never
 * rejects.
 */
export function sweepReviewLogs(options: LogSweepOptions): Promise<string[]> {
  const now = options.now ?? Date.now();
  const retention = options.retentionMs ?? FAILED_RUN_RETENTION_MS;
  return removeLogs({ ...options, now }, (id) =>
    runRecordState(options.projectRoot, id, now, retention),
  );
}

export interface RunLogRemovalOptions extends LogRemovalOptions {
  /** The run that ended. */
  runId: string;
}

/**
 * Removes the logs of run `runId`, which finished or was cancelled, and
 * the logs that map to no run and haven't changed for the retention
 * window. Other runs' logs stay. Returns the removed paths. Never rejects.
 */
export function removeRunLogs(options: RunLogRemovalOptions): Promise<string[]> {
  return removeLogs(options, async (id) => (id === options.runId ? "ended" : "live"));
}
