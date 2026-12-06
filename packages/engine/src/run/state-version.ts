import {
  adaptLegacyFinding,
  FindingSchema,
  RunStateSchema,
  type Finding,
  type RunState,
} from "@aio/contracts";
import { z } from "zod";

// Entry n converts state version n + 1 to n + 2. Never remove an old step.
// Keep a saved example for every version in test/run/fixtures.
interface StateAdaptation {
  state: (state: Record<string, unknown>) => Record<string, unknown>;
  findings?: (findings: unknown[]) => unknown[];
}
const stateAdaptations: readonly StateAdaptation[] = [
  {
    state: (state) => state,
    findings: (findings) => findings.map(adaptLegacyFinding),
  },
  { state: liftBuildFlowReviews },
  {
    // Version 4 adds the request's `budget` and `stopAfter`, the `budget`
    // decision, and the `stopped_after_stage` stop reason. An older run has
    // none of them, so it loads unchanged. The step exists so that an engine
    // that knows only version 3 refuses a run with a budget instead of
    // dropping the budget and resuming the run without it.
    state: (state) => state,
  },
  {
    // Version 5 adds the request's `deriveFlows` and the run's
    // `derivedFlows`. An older run has neither, so it loads unchanged and
    // keeps the flows it started with. The step exists so that an engine
    // that knows only version 4 refuses a run that turned derived flows off,
    // or that holds flows it derived, instead of dropping the fields.
    state: (state) => state,
  },
  {
    // Version 6 adds the request's `intent`, the findings' `severityFields`
    // and `intentQuestion`, and the history's `severityChange` and
    // `intentAnswer`. An older run and its findings load unchanged: a
    // finding without fields keeps its label. The step exists so that an
    // engine that knows only version 5 refuses a run whose findings it would
    // strip of their fields, intent questions, and answers.
    state: (state) => state,
  },
  { state: yieldRulesOff },
  {
    // Version 8 adds the findings' `evidenceKind`, and the disprover's
    // `script.runsCode`, `disproofBasis`, and `designCitation` in saved
    // calls. Older findings load unchanged: `evidenceKindOf()` reads their
    // kind from `verification`. The step exists so that an engine that knows
    // only version 7 refuses a run whose findings it would strip of their
    // evidence kinds.
    state: (state) => state,
  },
  {
    // Version 9 adds the request's `finderTemplate` and the ledger entries'
    // `areas`. An older run has neither, so it loads unchanged and keeps the
    // current template it started with. The step exists so that an engine
    // that knows only version 8 refuses a checklist run instead of resuming
    // it with the current template, which would mix two prompts in one run.
    state: (state) => state,
  },
  { state: fullThoroughShape },
];
export const CURRENT_RUN_STATE_VERSION = 1 + stateAdaptations.length;

export class NewerRunStateError extends Error {
  readonly code = "invalid_state";
  readonly stoppedState: RunState | undefined;

  constructor(
    readonly stateVersion: number,
    saved: Record<string, unknown>,
  ) {
    super(
      `This run was saved with state version ${stateVersion}; this engine supports up to version ${CURRENT_RUN_STATE_VERSION}. It stays stopped. Upgrade AI Orchestrator to resume it.`,
    );
    this.name = "NewerRunStateError";
    // A display-only view. Never save it back over the newer version's data.
    const view = RunStateSchema.safeParse({ ...saved, status: "paused", error: this.message });
    this.stoppedState = view.success ? view.data : undefined;
  }
}

/**
 * Version 2 to 3: moves a build run's flow reviewers from the request's
 * `build.flowReviews` field to the request's own `flowReviews` field.
 */
function liftBuildFlowReviews(state: Record<string, unknown>): Record<string, unknown> {
  const request = state.request;
  if (!isRecord(request) || !isRecord(request.build) || !("flowReviews" in request.build)) {
    return state;
  }
  const { flowReviews, ...build } = request.build;
  return { ...state, request: { ...request, flowReviews, build } };
}

/**
 * Version 6 to 7: adds the request's `yieldRules`. A new run has every rule
 * on unless it turns one off, but a run saved before the rules started
 * without them, so it resumes with every rule off and keeps the reviews,
 * continuations, sweep, and verification calls it started with.
 */
function yieldRulesOff(state: Record<string, unknown>): Record<string, unknown> {
  const request = state.request;
  if (!isRecord(request) || "yieldRules" in request) return state;
  return {
    ...state,
    request: {
      ...request,
      yieldRules: { lowYieldGroups: false, continuations: false, sweep: false, batchVerify: false },
    },
  };
}

/**
 * Version 9 to 10: adds the request's `thoroughShape` and the
 * `findings_reported` stop reason. A new thorough run is `lean` unless it
 * names `full`, but a thorough run saved earlier started with the full shape,
 * so it loads with `full` and resumes with the groups, tiers, and
 * verification it started with. A run without a depth predates depths and is
 * thorough. An engine that knows only version 9 refuses a version 10 run, so
 * it can't resume a lean run with the full shape.
 */
function fullThoroughShape(state: Record<string, unknown>): Record<string, unknown> {
  const request = state.request;
  if (!isRecord(request) || "thoroughShape" in request) return state;
  if (request.depth !== undefined && request.depth !== "thorough") return state;
  return { ...state, request: { ...request, thoroughShape: "full" } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Check the version before interpreting any fields from a newer engine. */
export function adaptRunState(saved: unknown): RunState {
  let state = z.record(z.unknown()).parse(saved);
  const version = z
    .number()
    .int()
    .positive()
    .parse(state.stateVersion === undefined ? 1 : state.stateVersion);
  if (version > CURRENT_RUN_STATE_VERSION) throw new NewerRunStateError(version, state);
  for (let step = version - 1; step < stateAdaptations.length; step++) {
    state = { ...stateAdaptations[step]!.state(state), stateVersion: step + 2 };
  }
  return RunStateSchema.parse(state);
}

/** Adapt findings with the same version steps as their run state. */
export function adaptFindings(saved: unknown, version: number): Finding[] {
  if (version > CURRENT_RUN_STATE_VERSION) throw new NewerRunStateError(version, {});
  let findings = z.array(z.unknown()).parse(saved);
  for (let step = version - 1; step < stateAdaptations.length; step++) {
    findings = stateAdaptations[step]?.findings?.(findings) ?? findings;
  }
  return z.array(FindingSchema).parse(findings);
}
