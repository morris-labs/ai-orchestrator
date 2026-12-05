// How a disprover's answer moves a finding's severity. On a finding with
// severity fields, only field changes with a reason can, and the table in
// the contracts recomputes the label. A finding without fields, such as an
// imported pull request comment or one stored before the fields existed,
// takes the disprover's label as before.
import {
  applySeverityChanges,
  severityFromFields,
  type Finding,
  type SeverityChange,
  type SeverityFields,
} from "@aio/contracts";
import type { VerdictDecision } from "./verify.js";

export interface SeverityOutcome {
  /** The fields and label to store, when they changed. */
  patch: Partial<Pick<Finding, "severity" | "severityFields">>;
  /** The change for the history entry, when the label or a field changed. */
  change?: SeverityChange;
  /** Sentences for the evidence: what changed, and what didn't apply and why. */
  notes: string[];
}

/** Works out the severity a disprover's decision gives `finding`. */
export function disproverSeverity(
  finding: Pick<Finding, "severity" | "severityFields">,
  decision: Pick<VerdictDecision, "severity" | "severityChanges">,
): SeverityOutcome {
  if (!finding.severityFields) {
    const to = decision.severity;
    if (to === undefined || to === finding.severity) return { patch: {}, notes: [] };
    return {
      patch: { severity: to },
      change: { from: finding.severity, to, fields: [] },
      notes: [`The disprover ranked it ${to}; the reporter said ${finding.severity}.`],
    };
  }
  const notes: string[] = [];
  if (decision.severity !== undefined && decision.severity !== finding.severity) {
    notes.push(
      `The disprover's label ${decision.severity} doesn't apply: the severity fields decide the label.`,
    );
  }
  const { fields, applied, rejected } = applySeverityChanges(
    finding.severityFields,
    decision.severityChanges ?? [],
  );
  for (const r of rejected) {
    notes.push(`The change of ${r.change.field} to ${r.change.value} didn't apply: ${r.why}`);
  }
  if (applied.length === 0) return { patch: {}, notes };
  const to = severityFromFields(fields);
  for (const a of applied) {
    notes.push(`The disprover changed ${a.field} from ${a.from ?? "none"} to ${a.to}: ${a.reason}`);
  }
  if (to !== finding.severity) {
    notes.push(
      `The severity is ${to} by the fields; the reporter's fields gave ${finding.severity}.`,
    );
  }
  return {
    patch: { severity: to, severityFields: fields satisfies SeverityFields },
    change: { from: finding.severity, to, fields: applied },
    notes,
  };
}
