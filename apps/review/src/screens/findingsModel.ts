// Filtering for the findings browser.
import {
  rankFindings,
  triageDeclineText,
  type Finding,
  type Severity,
  type Vendor,
  type Verdict,
} from "@aio/contracts";
import { vendorOfLabel } from "./runModel.js";

export interface FindingFilter {
  round: number | null;
  vendor: Vendor | null;
  severity: Severity | null;
  verdict: Verdict | null;
}

export const NO_FILTER: FindingFilter = {
  round: null,
  vendor: null,
  severity: null,
  verdict: null,
};

/** The vendors that raised a finding, including those merged into it. */
export function findingVendors(f: Finding): Vendor[] {
  const out = new Set<Vendor>();
  for (const label of [f.reportedBy, ...f.alsoReportedBy]) {
    const v = vendorOfLabel(label);
    if (v) out.add(v);
  }
  return [...out];
}

/**
 * The findings that match the filter, in the order a person reads them:
 * by severity, then reach, then the number of reports (`rankFindings`), with
 * each cluster's members right after their representative.
 */
export function filterFindings(findings: readonly Finding[], filter: FindingFilter): Finding[] {
  const shown = findings.filter(
    (f) =>
      (filter.round === null || f.round === filter.round) &&
      (filter.severity === null || f.severity === filter.severity) &&
      (filter.verdict === null || f.verdict === filter.verdict) &&
      (filter.vendor === null || findingVendors(f).includes(filter.vendor)),
  );
  return rankFindings(shown).flatMap((item) => [item.finding, ...item.members]);
}

/** A finding can be waived until it is fixed, disproved, or already waived. */
export function canWaive(f: Finding): boolean {
  return f.verdict === "pending" || f.verdict === "confirmed";
}

/** How a finding that the verification floor kept from a disprover reads. */
export const NOT_VERIFIED_LABEL = "not verified: below the verification floor";

/**
 * Why a pending finding has no verdict, as ` (LABEL)`, or `""` when it has
 * no such reason: a triage call's decline with its basis, or the floor.
 */
export function unverifiedText(f: Finding): string {
  if (!f.unverifiedReason) return "";
  if (f.unverifiedReason === "triage_declined" && f.triageDecline) {
    return ` (${triageDeclineText(f.triageDecline)})`;
  }
  return ` (${NOT_VERIFIED_LABEL})`;
}

/** How a confirmed finding that the verification floor kept from the fixer reads. */
export const FIX_HELD_LABEL = "not sent to the fixer: below the verification floor";
