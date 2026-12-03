// The shape of a build step, and what each step can do for a plan, which the
// plan-approval check reads (see `provableProblems()` in `plan-check.ts`).
import type { BuildFlow, BuildPlan, BuildStep, VerificationMethod } from "@aio/contracts";
import type { BuildContext } from "../context.js";

/**
 * What a step's run ended with: `"next"` moves the build to the next step,
 * and `"wait"` leaves it where it is because the step set a waiting status,
 * such as an escalation.
 */
export type StepOutcome = "next" | "wait";

/** Runs one step of a build. A step must be safe to run again after a restart. */
export type StepHandler = (ctx: BuildContext) => Promise<StepOutcome>;

/**
 * A verification method that a step can prove: the plan schema's methods,
 * and `command`, which the release ready step proves once the schema has it.
 */
export type ProvedMethod = VerificationMethod | "command";

/** A plan feature that a step doesn't support yet, which the plan-approval check refuses. */
export interface UnsupportedFeature {
  /** True when `plan` uses the feature. */
  uses(plan: BuildPlan): boolean;
  /** What the plan uses, and what to do instead. */
  problem: string;
}

/**
 * What a step does for a plan. The plan-approval check reads it from the
 * step files, instead of from a table that can drift from the code.
 */
export interface StepCapabilities {
  /** The verification methods whose criteria the step proves, by the build's flow. */
  proves?: Partial<Record<BuildFlow, readonly ProvedMethod[]>>;
  /**
   * The files that the step's seat may change for `plan`, or `null` when the
   * step writes nothing for it. An empty list means that the step can't do
   * its work.
   */
  writable?(plan: BuildPlan): readonly string[] | null;
  /** What the step writes, such as "the tests of the test criteria". */
  writes?: string;
  /** The plan features that the step doesn't support yet. */
  unsupported?: readonly UnsupportedFeature[];
}

/** The steps that an engine version runs, in order, and what each can do. */
export interface EngineSteps {
  steps: readonly BuildStep[];
  capabilities: Partial<Record<BuildStep, StepCapabilities>>;
}
