// The files that resolutions give a build step without a task. A retry or
// clarify of an escalation of one of the `STEP_OWN_KINDS` kinds can name
// files with `own`, such as an existing catalog test that a contract change
// breaks. The resolution records them in the build state, and the step's
// next run adds them to the paths its seat may change.
import type { Escalation, EscalationKind } from "@aio/contracts";

/**
 * The escalation kinds of the build steps whose seat changes files: the
 * Contracts step, tests first, the brief tests' fix calls, the harden and
 * release ready steps' checks, the review run's fixer, and the final gate fix.
 */
export const STEP_OWN_KINDS: ReadonlySet<EscalationKind> = new Set<EscalationKind>([
  "contracts",
  "tests_first",
  "brief_tests",
  "harden",
  "review",
  "release_ready",
]);

/** The files that the resolved escalations of `kind` gave their step, in the order given. */
export function stepGrants(escalations: readonly Escalation[], kind: EscalationKind): string[] {
  return [
    ...new Set(
      escalations.flatMap((e) =>
        e.kind === kind && e.status === "resolved" ? (e.resolution?.own ?? []) : [],
      ),
    ),
  ];
}
