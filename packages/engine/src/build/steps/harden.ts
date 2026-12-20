// The harden step: the last part of build and test. After the tasks and the
// brief tests, and before the review, the build must work as a product, so
// that what it takes to get there is reviewed like the rest of the diff.
//
// The step first answers one question, does it run, with two checks, and then
// uses the product. Each part saves its records under `harden/` as it goes,
// so a restarted engine continues from the last finished one:
//
// 1. The fresh-clone check (`harden/fresh-clone.json`, see `fresh-clone.ts`):
//    the build branch must install, start, build, and pass its gate commands
//    from an empty clone. A failure goes to a Developer fix call.
// 2. The UI check (`harden/ui-check/round-N.json`, see `ui-check.ts`): the
//    Test engineer lists a passing test for each UI check criterion that no
//    locked test names, and the engine locks it. The single-session flow
//    locks no tests and skips this check.
// 3. Use and fix (`harden/use.json`, see `harden-use.ts`): an agent uses the
//    product in a throwaway clone and writes a failing test for each bug, and
//    the Developer fixes the bugs. It runs in medium and large pipeline
//    builds whose plan has a start command.
//
// A check that runs out of fix calls or rounds, or that the environment
// blocks, raises a `harden` escalation, and so does a bug that stays open.
// Release ready runs both checks again with records of its own (see `check-steps.ts`): the review's fixes can
// break the fresh clone, and a build that an older engine started can reach
// release ready with a UI check criterion that no locked test names.
import type { Escalation, EscalationResolve } from "@aio/contracts";
import type { BuildContext } from "../context.js";
import { freshCloneGate, nextFreshCloneFixRound } from "../fresh-clone.js";
import { reopenUse, runUse } from "./harden-use.js";
import type { StepCapabilities, StepOutcome } from "./types.js";
import { reopenUiCheck, runUiCheck } from "./ui-check.js";

/**
 * What harden does for a plan: the UI check proves the UI check criteria of
 * a pipeline build in the plan's test paths.
 */
export const CAPABILITIES: StepCapabilities = {
  proves: { pipeline: ["ui"] },
  writes: "the tests of the UI check criteria, in the UI check",
  writable: (plan) =>
    plan.flow !== "single_session" && plan.criteria.some((c) => c.verification === "ui")
      ? [...new Set(plan.tasks.flatMap((task) => task.tests))]
      : null,
};

/** The harden step. */
export async function runHarden(ctx: BuildContext): Promise<StepOutcome> {
  if (!(await freshCloneGate(ctx, "harden"))) return "wait";
  await ctx.calls.checkpoint();
  if ((await runUiCheck(ctx, "harden")) === "wait") return "wait";
  await ctx.calls.checkpoint();
  return (await runUse(ctx)) === "wait" ? "wait" : "next";
}

/**
 * Prepares the step to run again after its escalation was resolved: the
 * part that escalated gets new fix calls or rounds.
 */
export async function reopenHarden(
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
): Promise<void> {
  await nextFreshCloneFixRound(ctx, "harden");
  await reopenUiCheck(ctx, "harden");
  await reopenUse(ctx, escalation, request);
}
