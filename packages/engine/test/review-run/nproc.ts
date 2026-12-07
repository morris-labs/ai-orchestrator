// Process limits for tests that run the review launcher as the test's own
// user.
//
// In the image, the launcher's `RLIMIT_NPROC` cap counts only the review
// user's tasks. In a test, the launcher runs as the test's user, and the
// kernel counts every task (process or thread) of that uid: the test's other
// suites, other agents' suites, and processes of the same uid in other
// containers, which this container's `/proc` doesn't show. A fixed cap, even
// the launcher's largest (8192), breaks when that user is busy.
//
// So tests that aren't about the cap give the launcher `passThroughPrlimit`,
// which drops the limits and runs the program. The one test that checks the
// cap uses the real `prlimit` with `nprocCap()`: the kernel's count for the
// uid, measured by trial, plus a margin.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** The largest `nproc` the launcher's request accepts. */
export const MAX_NPROC = 8192;

/** Room for the call's own processes and for what other suites start meanwhile. */
export const NPROC_MARGIN = 2048;

/** True when a shell under an `RLIMIT_NPROC` of `cap` can start one child. */
function canFork(cap: number): boolean {
  try {
    // `/bin/true` isn't the last command, so the shell forks for it.
    execFileSync(
      "/usr/bin/prlimit",
      [`--nproc=${cap}:${cap}`, "--", "/bin/sh", "-c", "/bin/true; exit 0"],
      { stdio: "ignore", timeout: 10_000 },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * The kernel's task count for the current real uid, every container's
 * included: the smallest cap under which a fork succeeds, less one, found by
 * binary search. `Infinity` when even a cap of 2^22 can't fork.
 */
export function userTaskCount(): number {
  let high = 1024;
  while (!canFork(high)) {
    high *= 2;
    if (high > 2 ** 22) return Number.POSITIVE_INFINITY;
  }
  let low = 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (canFork(mid)) high = mid;
    else low = mid + 1;
  }
  return high - 1;
}

/**
 * A cap with `margin` room over the uid's tasks, or `null` when that cap is
 * over the launcher's largest, so a test that needs it can skip.
 */
export function nprocCap(margin = NPROC_MARGIN): number | null {
  const cap = userTaskCount() + margin;
  return cap <= MAX_NPROC ? cap : null;
}

/**
 * Writes a stand-in for `prlimit` into `dir` that drops its options and runs
 * the program after `--`, and returns its path. Tests that aren't about the
 * cap give it to the launcher.
 */
export function passThroughPrlimit(dir: string): string {
  const file = join(dir, "prlimit");
  writeFileSync(
    file,
    '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
    { mode: 0o755 },
  );
  return file;
}
