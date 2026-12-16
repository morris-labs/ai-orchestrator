// Parked criteria, as the build state records them. A `park` resolution of
// a tests first, harden, or release ready escalation names criteria whose
// work is done but whose proof the engine can't trace or lock because of an
// engine defect. The build goes on, and the criteria trace marks them
// parked (see `park.ts` and `steps/release-ready.ts`). Only the owner
// accepts a parked criterion: with a resolution that changes the scope, as
// for a failure that the base already had. The owner's retry of the
// escalation that holds the push, without a scope change, reruns the trace
// after an engine fix, and the parks and acceptances before it no longer
// count. A retry of a later escalation that names a parked criterion takes
// its park back: the park didn't stand, such as after a review fix broke the
// criterion's test.
//
// These helpers read only the escalations, so every step can use them.
import type { Escalation, EscalationKind, EscalationLevel } from "@aio/contracts";

/** One parked criterion: the escalation whose resolution parked it, and who parked it. */
export interface Park {
  criterion: string;
  escalation: string;
  kind: EscalationKind;
  by: EscalationLevel;
  /** The engine defect note of the escalation, relative to the build directory. */
  defectNote?: string;
}

/** True for the owner's retry of the escalation that holds the push, which reruns the trace. */
export function isTraceRerun(e: Escalation): boolean {
  return (
    e.parkedCriteria !== undefined &&
    e.status === "resolved" &&
    e.resolution?.by === "owner" &&
    e.resolution.action === "retry" &&
    !e.resolution.changes.includes("scope")
  );
}

/** The escalations whose parks and acceptances count: the ones after the owner's last trace rerun. */
function current(escalations: readonly Escalation[]): readonly Escalation[] {
  let last = -1;
  escalations.forEach((e, i) => {
    if (isTraceRerun(e)) last = i;
  });
  return escalations.slice(last + 1);
}

/**
 * The parked criteria, by ID. A later park of a criterion takes the place of
 * an earlier one, and any other resolution of a later escalation that names
 * the criterion as unproven ends its park.
 */
export function parkedCriteria(escalations: readonly Escalation[]): Map<string, Park> {
  const parks = new Map<string, Park>();
  for (const e of current(escalations)) {
    const r = e.resolution;
    if (e.status !== "resolved" || !r) continue;
    if (r.action !== "park") {
      for (const criterion of e.criteria ?? []) parks.delete(criterion);
      continue;
    }
    for (const criterion of r.criteria ?? []) {
      parks.set(criterion, {
        criterion,
        escalation: e.id,
        kind: e.kind,
        by: r.by,
        ...(e.defectNote ? { defectNote: e.defectNote } : {}),
      });
    }
  }
  return parks;
}

/**
 * True when the owner's resolution of `e` accepts parked criteria: a
 * decision that changes the scope, either on the escalation that holds the
 * push or as the owner's own park.
 */
export function isParkAcceptance(e: Escalation): boolean {
  const r = e.resolution;
  return (
    e.status === "resolved" &&
    r?.by === "owner" &&
    r.changes.includes("scope") &&
    (e.parkedCriteria !== undefined || r.action === "park")
  );
}

/** The parked criteria that the owner accepted. */
export function acceptedCriteria(escalations: readonly Escalation[]): Set<string> {
  const accepted = new Set<string>();
  for (const e of current(escalations)) {
    if (!isParkAcceptance(e)) continue;
    for (const id of e.resolution?.criteria ?? e.parkedCriteria ?? []) accepted.add(id);
  }
  return accepted;
}
