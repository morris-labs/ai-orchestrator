// The usage guards of a review run: its budget, the verify projection that
// follows the find stage, and the single automatic resume after a
// usage-window reset for a run with no live owner.
import { weightedTokens, type RunBudget, type Vendor } from "@aio/contracts";
import type { LeaseActual } from "../core.js";
import type { EngineState } from "../run/engine-state.js";
import { DecisionNeeded } from "../calls/index.js";

/**
 * The weighted tokens a disprover call is projected to spend on one
 * candidate, before the run has measured any. It is about one disprover call
 * that reads the code around a finding with a warm cache.
 */
export const VERIFY_WEIGHTED_TOKENS_PER_CANDIDATE = 30_000;

/** Waits for a reset that end within this of each other count as one wait. */
export const RESET_WAIT_MERGE_MS = 15 * 60_000;

/** A lease's actual use in weighted tokens, so a cache read counts at its discounted weight. */
export function weightedUse(vendor: Vendor, actual: LeaseActual): number {
  const t = actual.tokens;
  const breakdown =
    t.fresh !== undefined || t.cacheWrite !== undefined || t.cacheRead !== undefined;
  return weightedTokens(vendor, {
    fresh: Math.max(0, breakdown ? (t.fresh ?? 0) : t.in),
    cacheWrite: Math.max(0, t.cacheWrite ?? 0),
    cacheRead: Math.max(0, t.cacheRead ?? 0),
    out: Math.max(0, t.out),
  });
}

/** What a run spent toward its budget. */
export interface Spend {
  weightedTokens: number;
  calls: number;
  minutes: number;
}

function amount(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/** The limits of `budget` that `spend` reached, as phrases for a person. */
export function reachedLimits(budget: RunBudget | undefined, spend: Spend): string[] {
  if (!budget) return [];
  const out: string[] = [];
  if (budget.weightedTokens !== undefined && spend.weightedTokens >= budget.weightedTokens) {
    out.push(`${amount(spend.weightedTokens)} of ${amount(budget.weightedTokens)} weighted tokens`);
  }
  if (budget.calls !== undefined && spend.calls >= budget.calls) {
    out.push(`${spend.calls} of ${budget.calls} calls`);
  }
  if (budget.minutes !== undefined && spend.minutes >= budget.minutes) {
    out.push(`${Math.floor(spend.minutes)} of ${budget.minutes} minutes`);
  }
  return out;
}

/** The decision a run stops at when it reaches a limit of its budget. */
export function budgetDecision(reached: readonly string[]): DecisionNeeded {
  return new DecisionNeeded({
    kind: "budget",
    findingIds: [],
    options: ["resume", "cancel"],
    message: `The run reached its budget: it spent ${reached.join(", and ")}. It keeps the findings it has. Raise the budget and resume, or cancel.`,
  });
}

/** The projected cost of verifying `candidates` findings. */
export interface VerifyProjection {
  candidates: number;
  calls: number;
  weightedTokens: number;
}

/**
 * Projects the verify stage's cost from the candidate count: one disprover
 * call per candidate at most, at the weighted tokens per candidate the run
 * measured on its disprover calls so far, or the starting figure.
 */
export function projectVerify(
  candidates: number,
  measuredPerCandidate: number | null,
): VerifyProjection {
  const per = measuredPerCandidate ?? VERIFY_WEIGHTED_TOKENS_PER_CANDIDATE;
  return { candidates, calls: candidates, weightedTokens: candidates * per };
}

/**
 * The budget decision for a verify projection that passes the budget, or
 * `null` when the projection fits.
 */
export function projectionDecision(
  budget: RunBudget | undefined,
  spend: Spend,
  projection: VerifyProjection,
): DecisionNeeded | null {
  if (!budget || projection.candidates === 0) return null;
  const over: string[] = [];
  if (
    budget.weightedTokens !== undefined &&
    spend.weightedTokens + projection.weightedTokens > budget.weightedTokens
  ) {
    over.push(
      `about ${amount(spend.weightedTokens + projection.weightedTokens)} weighted tokens against a budget of ${amount(budget.weightedTokens)}`,
    );
  }
  if (budget.calls !== undefined && spend.calls + projection.calls > budget.calls) {
    over.push(`up to ${spend.calls + projection.calls} calls against a budget of ${budget.calls}`);
  }
  if (over.length === 0) return null;
  return new DecisionNeeded({
    kind: "budget",
    findingIds: [],
    options: ["resume", "cancel"],
    message: `The find stage raised ${projection.candidates} candidates, and verifying ${projection.candidates} candidates would bring the run to ${over.join(", and ")}. It has spent ${amount(spend.weightedTokens)} weighted tokens and ${spend.calls} calls. Raise the budget and resume, resume to verify until the budget ends, or cancel.`,
  });
}

/**
 * Whether a wait for a usage-window reset at `until` may end on its own,
 * and records it when it may. A wait that ends near one the run already
 * counted is the same wait, such as parallel calls that wait for one reset.
 * The run's first wait may end on its own; a later one only while the run
 * has a live owner.
 */
export async function admitResetWait(
  eng: Pick<EngineState, "resetWaits">,
  until: string,
  liveOwner: () => Promise<boolean>,
): Promise<boolean> {
  const at = Date.parse(until);
  if (eng.resetWaits.some((w) => Math.abs(Date.parse(w) - at) <= RESET_WAIT_MERGE_MS)) return true;
  if (eng.resetWaits.length > 0 && !(await liveOwner())) return false;
  eng.resetWaits.push(until);
  return true;
}
