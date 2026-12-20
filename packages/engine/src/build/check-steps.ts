// The two steps that run the fresh-clone check and the UI check. Harden runs
// them before the review, so the fixes and the tests that come out of them
// get reviewed. Release ready runs them after it, because the review's fixes
// can break what harden proved. Each step keeps records, call keys, and fix
// counts of its own, so a check that passed at harden never counts as
// release ready's run.
import type { BuildStep, Escalation, EscalationKind } from "@aio/contracts";
import { stepGrants } from "./step-files.js";

/** A step that runs the checks. Its escalations have the kind of the same name. */
export type CheckStep = Extract<BuildStep & EscalationKind, "harden" | "release_ready">;

/** The steps that run the checks, in the order a build runs them. */
export const CHECK_STEPS: readonly CheckStep[] = ["harden", "release_ready"];

/** Where each step keeps its checks' records, relative to the build directory. */
export const CHECK_DIRS: Readonly<Record<CheckStep, string>> = {
  harden: "harden",
  release_ready: "release",
};

/** What the build passed before each step's checks, as a sentence for an agent's task. */
export const PASSED_BEFORE: Readonly<Record<CheckStep, string>> = {
  harden: "Every task passed, and the review run hasn't started yet.",
  release_ready: "Every task and the review run passed.",
};

/**
 * The files that resolutions gave the checks of `step`. Release ready's
 * checks also get the files that harden's escalations gave: they are the
 * same checks, and they need the same files.
 */
export function checkGrants(escalations: readonly Escalation[], step: CheckStep): string[] {
  const kinds = CHECK_STEPS.slice(0, CHECK_STEPS.indexOf(step) + 1);
  return [...new Set(kinds.flatMap((kind) => stepGrants(escalations, kind)))];
}
