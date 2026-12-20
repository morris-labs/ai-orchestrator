// Stops the processes that a finished call or command left running. Each
// child runs in its own process group, and `runProcess` stops that group at a
// time limit, at a cancel, and when a leftover still holds the child's output
// pipes. A process that the child started in the background with its output
// sent elsewhere, such as `node server.js >/dev/null 2>&1 &`, or one that
// left the group with `setsid`, outlives an ordinary end. It can hold the
// port that a later check needs, and keep files open in a folder that the
// engine deletes.
//
// Linux names such a process in two ways:
//
// - By folder: its working directory, its command line, or an environment
//   variable that a shell passes on, such as `PWD`, names a temporary folder
//   that only this engine's call used.
// - By mark: a command that the engine started with `MARK_ENV` in its
//   environment hands it to every process it starts.
//
// Where `/proc` doesn't exist, nothing matches and nothing is stopped.
import { randomUUID } from "node:crypto";
import { readFileSync, readlinkSync, statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { CommandRunner } from "../core.js";
import { linuxProc } from "./children.js";

/** The environment variable that `stopLeftovers()` marks a command with. */
export const MARK_ENV = "AIO_COMMAND_MARK";

/** How long a stop waits for killed processes to go away. */
const GONE_MS = 5_000;

/**
 * How many searches in a row must find nothing before a stop ends. A process
 * that is replacing its program, such as `setsid` starting `sleep`, shows no
 * environment for a moment, so one empty search can miss it.
 */
const QUIET_SEARCHES = 3;

function read(pid: number, file: "environ" | "cmdline"): string {
  try {
    return readFileSync(`/proc/${pid}/${file}`, "utf8");
  } catch {
    return "";
  }
}

/** The working directory of `pid`; a deleted one keeps its path, with a note after it. */
function cwdOf(pid: number): string {
  try {
    return readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return "";
  }
}

function parentOf(pid: number): number {
  const stat = linuxProc.stat(pid);
  // The command name is in parentheses and can hold spaces and parentheses.
  return stat ? Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) : 0;
}

/** This process and every process above it, which no stop may reach. */
function ownLine(): Set<number> {
  const line = new Set<number>([1]);
  for (let pid = process.pid; pid > 1 && !line.has(pid); pid = parentOf(pid)) line.add(pid);
  return line;
}

function ownedByThisUser(pid: number): boolean {
  try {
    return statSync(`/proc/${pid}`).uid === process.getuid?.();
  } catch {
    return false;
  }
}

/** The running processes of this user that `matches` holds for, other than this one and the ones above it. */
function find(matches: (pid: number) => boolean): number[] {
  const line = ownLine();
  return linuxProc.pids().filter((pid) => !line.has(pid) && ownedByThisUser(pid) && matches(pid));
}

async function stop(matches: (pid: number) => boolean): Promise<number> {
  const stopped = new Set<number>();
  const end = Date.now() + GONE_MS;
  let quiet = 0;
  for (;;) {
    // A process can start another one between the search and the kill, so
    // the search repeats until several in a row find none.
    const pids = find(matches);
    quiet = pids.length === 0 ? quiet + 1 : 0;
    if (quiet >= QUIET_SEARCHES || Date.now() > end) return stopped.size;
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
        stopped.add(pid);
      } catch {
        // Gone in the meantime.
      }
    }
    await sleep(20);
  }
}

/**
 * Stops every process that still runs in `folder` or names it, and returns
 * how many it stopped. `folder` must be a temporary folder of the engine's
 * own, by its real path, and can be deleted already.
 */
export function stopProcessesIn(folder: string): Promise<number> {
  return stop(
    (pid) =>
      cwdOf(pid) === folder ||
      cwdOf(pid).startsWith(`${folder}/`) ||
      cwdOf(pid) === `${folder} (deleted)` ||
      read(pid, "environ").includes(folder) ||
      read(pid, "cmdline").includes(folder),
  );
}

/**
 * A runner that stops what each command left running, before it returns the
 * command's result, so one test's server can't answer for the next test.
 */
export function stopLeftovers(inner: CommandRunner): CommandRunner {
  return {
    async run(program, args, options) {
      const mark = randomUUID();
      try {
        return await inner.run(program, args, {
          ...options,
          env: { ...options.env, [MARK_ENV]: mark },
        });
      } finally {
        await stop((pid) => read(pid, "environ").includes(`${MARK_ENV}=${mark}`));
      }
    },
  };
}
