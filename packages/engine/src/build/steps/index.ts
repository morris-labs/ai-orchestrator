// The build pipeline: the steps a build runs, in order, and the handler of
// each. A step in the pipeline without a handler is one this engine version
// doesn't run yet: the build pauses there with a note.
import type { BuildFlow, BuildStep } from "@aio/contracts";
import { runContracts } from "./contracts.js";
import { runPreflight } from "./preflight.js";
import { CAPABILITIES as BRIEF_TESTS, runBriefTests } from "./brief-tests.js";
import { CAPABILITIES as HARDEN, runHarden } from "./harden.js";
import { CAPABILITIES as RELEASE_READY, runReleaseReady } from "./release-ready.js";
import { runReview } from "./review.js";
import { CAPABILITIES as TASKS, runTasks } from "./tasks.js";
import { CAPABILITIES as TESTS_FIRST, runTestsFirst } from "./tests-first.js";
import type { EngineSteps, StepCapabilities, StepHandler } from "./types.js";

export {
  BRIEF_TESTER,
  BRIEF_TEST_FILES,
  runsBriefTests,
  type BriefTestsResult,
} from "./brief-tests.js";
export {
  CONTRACTS_SEAT,
  contractFiles,
  contractsAttemptFile,
  runsContracts,
  type ContractsAttempt,
} from "./contracts.js";
export {
  COVERAGE_CHECKER,
  COVERAGE_REPORT_FILE,
  type CoverageGap,
  type CoverageReport,
} from "./coverage-check.js";
export { PREFLIGHT_RUNS, type PreflightRecord } from "./preflight.js";
export { RELEASE_FILES, SCRIBE } from "./release-ready.js";
export { REVIEW_FIXER_SEAT, REVIEW_POLL_MS, reviewTaskContext } from "./review.js";
export { ATTEMPT_CAP, type AttemptRecord } from "./tasks.js";
export type {
  EngineSteps,
  StepCapabilities,
  StepHandler,
  StepOutcome,
  UnsupportedFeature,
} from "./types.js";
export {
  TESTS_FIRST_MAX_ROUNDS,
  TESTS_FIRST_ROUND_CAP,
  TEST_ENGINEER,
  testsFirstRoundCap,
  type RoundRecord,
} from "./tests-first.js";

/** The steps a build runs, in order. */
export const BUILD_PIPELINE: readonly BuildStep[] = [
  "preflight",
  "contracts",
  "tests_first",
  "tasks",
  "brief_tests",
  "harden",
  "review",
  "release_ready",
];

/**
 * The steps that the single-session flow skips: one Developer session works
 * against the criteria, with no contracts or tests written first.
 */
export const SINGLE_SESSION_SKIPS: readonly BuildStep[] = ["contracts", "tests_first"];

/**
 * The steps of `steps` that a build with `flow` runs, in order. A plan
 * without a flow runs as a pipeline build.
 */
export function stepsForFlow(
  steps: readonly BuildStep[],
  flow: BuildFlow | null | undefined,
): BuildStep[] {
  if (flow !== "single_session") return [...steps];
  return steps.filter((step) => !SINGLE_SESSION_SKIPS.includes(step));
}

/** The handler of each step that this engine version runs. */
export const STEP_HANDLERS: Partial<Record<BuildStep, StepHandler>> = {
  preflight: runPreflight,
  contracts: runContracts,
  tests_first: runTestsFirst,
  tasks: runTasks,
  brief_tests: runBriefTests,
  harden: runHarden,
  review: runReview,
  release_ready: runReleaseReady,
};

/**
 * What each step that proves a criterion or writes for a plan does, from
 * the step's own file. The preflight, Contracts, and review steps prove no
 * criterion, and the Contracts step always has the contract files to write.
 */
export const STEP_CAPABILITIES: Partial<Record<BuildStep, StepCapabilities>> = {
  tests_first: TESTS_FIRST,
  tasks: TASKS,
  brief_tests: BRIEF_TESTS,
  harden: HARDEN,
  release_ready: RELEASE_READY,
};

/** The steps that this engine version runs and what each can do, which the plan-approval check reads. */
export const ENGINE_STEPS: EngineSteps = { steps: BUILD_PIPELINE, capabilities: STEP_CAPABILITIES };
