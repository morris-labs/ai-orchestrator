// The Developer fix call of a step without a task, such as the release ready
// step's final gate, the fresh-clone check, and the brief tests: the
// Developer seat gets a report of what fails and fixes the code. The engine
// puts back each change outside the Developer's paths and each locked test
// that it changed beyond formatting, commits the rest, and locks the locked
// tests it reformatted.
import type { BuildStep } from "@aio/contracts";
import type { BuildContext } from "./context.js";
import { outsideWritable } from "./gate.js";
import { writablePaths, type RoleTask } from "./roles/index.js";
import { REVIEW_FIXER_SEAT } from "./steps/review.js";
import {
  checkLock,
  lockFiles,
  readTestLock,
  relockReformatted,
  writeTestLock,
} from "./test-lock.js";

/**
 * Makes fix call `n` with `task` under call key `key`, for `step`, commits
 * what it changed with `message`, and returns the Developer's answer.
 */
export async function developerFix(
  ctx: BuildContext,
  task: RoleTask,
  key: string,
  n: number,
  message: string,
  step: BuildStep = "release_ready",
): Promise<Record<string, unknown>> {
  const lock = await readTestLock(ctx.store);
  const paths = writablePaths(ctx.role(REVIEW_FIXER_SEAT), task);
  let start = await ctx.worktree.head();
  const outcome = await ctx.callSeat({
    seat: REVIEW_FIXER_SEAT,
    key,
    step,
    task,
    kind: "final-gate-fix",
    // Message turns can commit while the call waits for the seat.
    started: async () => {
      start = await ctx.worktree.head();
    },
  });
  await ctx.calls.checkpoint();
  const outside = outsideWritable(await ctx.worktree.changedSince(start), paths);
  if (outside.length > 0) await ctx.worktree.restorePaths(start, outside);
  const check = lock ? await checkLock(ctx.worktree, lock) : null;
  if (lock && check && !check.passed) await ctx.worktree.restorePaths(lock.commit, check.changed);
  const commit = (await ctx.worktree.dirty())
    ? await ctx.worktree.commitAll(message)
    : await ctx.worktree.head();
  const reformatted = check?.reformatted ?? [];
  if (lock && reformatted.length > 0) {
    const at = new Date(ctx.services.clock.now()).toISOString();
    const files = await lockFiles(ctx.worktree, reformatted);
    await writeTestLock(
      ctx.store,
      relockReformatted(
        lock,
        commit,
        files,
        files.map((f) => ({ taskId: task.id, attempt: n, test: f.path, commit, at })),
      ),
    );
  }
  return outcome.output;
}
