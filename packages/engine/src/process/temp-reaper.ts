// Removes stale entries from the engine's temporary folder at startup.
//
// A run removes its checkouts when it stops, and a call removes its folder
// when it ends. An engine that crashes, or that shuts down while a call is
// in flight, leaves them behind. The reaper removes only what it can prove
// that no live run or call uses.
import { lstatSync, readFileSync, readdirSync, rmSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import { RunIdSchema } from "@aio/contracts";
import { runsDir } from "../run/store.js";

/** A run checkout: `aio-tip-RUN_ID`, `aio-base-RUN_ID`, or `aio-scripts-RUN_ID`. */
const RUN_CHECKOUT = /^aio-(tip|base|scripts)-(.+)$/;

/**
 * A call's folder or file: `aio-KIND-PID-SUFFIX`, named after the process
 * that made it. See `callTempPrefix` in `temp-parent.ts`.
 */
const CALL_ENTRY =
  /^aio-(?:claude-mcp|codex|copilot|brief-base|brief-tests|fresh-clone|harden-use|index-call|index-range|call-patch|base)-([1-9][0-9]*)-./;

/** Run statuses after which a run never uses its checkouts again. */
const ENDED = new Set(["finished", "failed", "cancelled"]);

export interface ReapOptions {
  /** The engine's temporary folder, `aio-UID` under the system temporary folder. */
  parent: string;
  /**
   * The engine's project. The checkouts of its runs that have ended are
   * stale. A run that can go on keeps its checkouts: the run manager
   * removes them when it loads the run.
   */
  projectRoot?: string;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * True when `dir` is a Git worktree whose repository no longer has it: its
 * `.git` file names an administrative folder that doesn't exist. Git creates
 * that folder before it writes the `.git` file, so a worktree that `git
 * worktree add` is still creating never matches.
 */
function isOrphanWorktree(dir: string): boolean {
  const dotGit = join(dir, ".git");
  if (!lstatOrNull(dotGit)?.isFile()) return false;
  let text: string;
  try {
    text = readFileSync(dotGit, "utf8");
  } catch {
    return false;
  }
  const match = /^gitdir: (.+)$/m.exec(text);
  if (!match) return false;
  // Git writes a relative link when `worktree.useRelativePaths` is set.
  return lstatOrNull(resolve(dir, match[1]!.trim())) === null;
}

/**
 * True when a script checkout folder holds nothing a run can still use:
 * every entry in it, if any, is a worktree whose repository no longer has
 * it. A run that adds a checkout to an empty folder the reaper removed
 * loses nothing: `git worktree add` creates the folder again.
 */
function isStaleScriptsFolder(dir: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return false;
  }
  return entries.every((entry) => isOrphanWorktree(join(dir, entry)));
}

/** True when `runId` names a run of `projectRoot` that has ended. */
function isEndedRun(projectRoot: string | undefined, runId: string): boolean {
  if (projectRoot === undefined || !RunIdSchema.safeParse(runId).success) return false;
  try {
    const state = JSON.parse(
      readFileSync(join(runsDir(projectRoot), runId, "state.json"), "utf8"),
    ) as { status?: unknown };
    return typeof state.status === "string" && ENDED.has(state.status);
  } catch {
    return false;
  }
}

/** True when the run checkout `name` at `path` is stale. */
function isStaleRunCheckout(name: string, path: string, projectRoot?: string): boolean {
  const match = RUN_CHECKOUT.exec(name);
  if (!match || !lstatOrNull(path)?.isDirectory()) return false;
  const [, kind, runId] = match;
  if (isEndedRun(projectRoot, runId!)) return true;
  return kind === "scripts" ? isStaleScriptsFolder(path) : isOrphanWorktree(path);
}

/**
 * True when process `pid` has exited. A process of another user that
 * reuses the number counts as live, which only keeps an entry longer.
 */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** True when `name` is a call's entry and the process that made it has exited. */
function isStaleCallEntry(name: string, path: string): boolean {
  const pid = CALL_ENTRY.exec(name)?.[1];
  if (pid === undefined) return false;
  const stat = lstatOrNull(path);
  if (!stat || stat.isSymbolicLink()) return false;
  return processGone(Number(pid));
}

/**
 * Removes the stale entries of `options.parent` and returns their names,
 * sorted. Never throws: an entry it can't remove stays.
 */
export function reapEngineTempPaths(options: ReapOptions): string[] {
  let names: string[];
  try {
    names = readdirSync(options.parent);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names.sort()) {
    const path = join(options.parent, name);
    const stale = CALL_ENTRY.test(name)
      ? isStaleCallEntry(name, path)
      : isStaleRunCheckout(name, path, options.projectRoot);
    if (!stale) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // Left for the next start.
    }
  }
  return removed;
}
