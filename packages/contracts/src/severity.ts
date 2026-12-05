// Severity from structured fields. Reviewers and disprovers describe a
// finding with closed values (what goes wrong, who can make it happen, what
// an unauthorized caller gets, and what kind of finding it is), and the
// table below computes the label. A model never picks P1 to nit itself, so
// independent calls rank the same failure alike, and a word such as "rare"
// can't move a reachable 500 down the list: reach counts the steps that
// lead to the failure, not how often users take them.
import { z } from "zod";
import type { Severity } from "./findings.js";

/** What goes wrong for a user or for stored data. */
export const ImpactSchema = z.enum([
  "stored_data_lost_or_corrupted",
  "access_without_authorization",
  "request_fails",
  "wrong_result",
  "misleading_message",
  "no_user_effect",
]);
export type Impact = z.infer<typeof ImpactSchema>;

/**
 * The impacts that a running program shows: a disprover prefers a check that
 * runs the changed code for these over reading it.
 */
export const BEHAVIOR_IMPACTS: readonly Impact[] = [
  "stored_data_lost_or_corrupted",
  "access_without_authorization",
  "request_fails",
  "wrong_result",
];

/** True when a finding's impact is a runtime behavior (`BEHAVIOR_IMPACTS`). */
export function isBehaviorImpact(fields: { impact: Impact } | undefined | null): boolean {
  return !!fields && BEHAVIOR_IMPACTS.includes(fields.impact);
}

/** Who can make the failure happen, and with what steps. */
export const ReachSchema = z.enum([
  "default_path",
  "ordinary_sequence",
  "unusual_input_or_timing",
  "operator_or_hostile_only",
]);
export type Reach = z.infer<typeof ReachSchema>;

/** For `access_without_authorization`: what the unauthorized caller gets. */
export const GainSchema = z.enum([
  "code_execution",
  "data",
  "state_change",
  "runs_protected_code",
  "nothing",
]);
export type Gain = z.infer<typeof GainSchema>;

/** What kind of finding it is. Only a product bug ranks above P3. */
export const FindingKindSchema = z.enum(["product_bug", "test_gap", "maintainability", "docs"]);
export type FindingKind = z.infer<typeof FindingKindSchema>;

/** The fields that decide a finding's severity. */
export const SeverityFieldsSchema = z.object({
  impact: ImpactSchema,
  reach: ReachSchema,
  /** Only for `access_without_authorization`; absent counts as `nothing`. */
  gain: GainSchema.optional(),
  kind: FindingKindSchema,
});
export type SeverityFields = z.infer<typeof SeverityFieldsSchema>;

/** The fields a disprover can change, in the order prompts list them. */
export const SEVERITY_FIELD_NAMES = ["impact", "reach", "gain", "kind"] as const;
export type SeverityFieldName = (typeof SEVERITY_FIELD_NAMES)[number];

/** What each field means, for prompts and docs. */
export const SEVERITY_FIELD_GUIDE: Readonly<Record<SeverityFieldName, Record<string, string>>> = {
  impact: {
    stored_data_lost_or_corrupted:
      "data a user saved, or that the product recorded, is lost, overwritten, silently reverted, or corrupted",
    access_without_authorization:
      "a caller reaches code or data that an access check should refuse",
    request_fails: "a 5xx status, a crash, a hang, or a screen stuck loading",
    wrong_result:
      "the product computes, shows, or stores a wrong value or state, such as a wrong date, count, or list",
    misleading_message: "an error, log, or message that misleads, while the result is right",
    no_user_effect: "no user or stored data sees a difference",
  },
  reach: {
    default_path: "every user on the normal path, or any caller with one plain request",
    ordinary_sequence:
      "a sequence of ordinary product actions that any allowed user can take, in any order, or simple tampering with a request. This holds however seldom users take that sequence",
    unusual_input_or_timing:
      "valid but unusual input, a race, a clock change, or a very large amount of data",
    operator_or_hostile_only:
      "only a trusted operator, a compromised machine or container, or a targeted chain of attacks",
  },
  gain: {
    code_execution: "the caller runs code of its choice",
    data: "the caller reads data it may not see, a credential included",
    state_change: "the caller changes data or state it may not change",
    runs_protected_code:
      "the caller runs protected handlers without seeing data or changing state, such as admin-only work or errors",
    nothing: "the caller gets nothing beyond what it may already do",
  },
  kind: {
    product_bug: "the shipped product misbehaves",
    test_gap:
      "a test is missing or wrong. Report the product bug it hides as its own `product_bug` finding",
    maintainability: "code that works but is hard to change or read",
    docs: "documentation or comments that are wrong or missing",
  },
};

const ORDER: readonly Severity[] = ["P1", "P2", "P3", "nit"];

type ReachRow = Readonly<Record<Reach, Severity>>;

const row = (
  defaultPath: Severity,
  ordinary: Severity,
  unusual: Severity,
  operator: Severity,
): ReachRow => ({
  default_path: defaultPath,
  ordinary_sequence: ordinary,
  unusual_input_or_timing: unusual,
  operator_or_hostile_only: operator,
});

/**
 * The severity of a product bug by impact and reach. Access findings take
 * their row from the gain instead (`ACCESS_TABLE`).
 */
export const SEVERITY_TABLE: Readonly<
  Record<Exclude<Impact, "access_without_authorization">, ReachRow>
> = {
  stored_data_lost_or_corrupted: row("P1", "P1", "P2", "P3"),
  request_fails: row("P2", "P2", "P3", "P3"),
  wrong_result: row("P2", "P2", "P3", "P3"),
  // A misleading message that only unusual input, timing, or an operator
  // meets is a nit: the precision audit measured such P3 findings as nits.
  misleading_message: row("P3", "P3", "nit", "nit"),
  no_user_effect: row("nit", "nit", "nit", "nit"),
};

/** The severity of an `access_without_authorization` product bug by gain and reach. */
export const ACCESS_TABLE: Readonly<Record<Gain, ReachRow>> = {
  code_execution: row("P1", "P1", "P1", "P3"),
  data: row("P1", "P1", "P2", "P3"),
  state_change: row("P1", "P1", "P2", "P3"),
  runs_protected_code: row("P2", "P2", "P3", "P3"),
  nothing: row("P3", "P3", "P3", "nit"),
};

/** The most severe label each kind other than a product bug can have. */
const KIND_CAP: Readonly<Record<FindingKind, Severity>> = {
  product_bug: "P1",
  test_gap: "P3",
  maintainability: "nit",
  docs: "nit",
};

/** The less severe of two labels. */
function lessSevere(a: Severity, b: Severity): Severity {
  return ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b;
}

/** Computes a finding's severity from its fields. */
export function severityFromFields(fields: SeverityFields): Severity {
  const byImpact =
    fields.impact === "access_without_authorization"
      ? ACCESS_TABLE[fields.gain ?? "nothing"][fields.reach]
      : SEVERITY_TABLE[fields.impact][fields.reach];
  // A test gap with no user effect behind it is a nit, like the bug would be.
  return lessSevere(byImpact, KIND_CAP[fields.kind]);
}

/** One field change a disprover asks for. */
export const SeverityChangeRequestSchema = z.object({
  /** One of `SEVERITY_FIELD_NAMES`. Another name is rejected, not refused at parse. */
  field: z.string(),
  value: z.string(),
  /** The evidence for the new value. A change without one doesn't apply. */
  reason: z.string().default(""),
});
export type SeverityChangeRequest = z.infer<typeof SeverityChangeRequestSchema>;

/** One applied field change, as a finding's history keeps it. */
export const SeverityFieldChangeSchema = z.object({
  field: z.enum(SEVERITY_FIELD_NAMES),
  /** `null` when the field had no value, such as a `gain` that wasn't set. */
  from: z.string().nullable(),
  to: z.string().min(1),
  reason: z.string().min(1),
});
export type SeverityFieldChange = z.infer<typeof SeverityFieldChangeSchema>;

/** The shortest reason that can carry evidence for a field change. */
const MIN_REASON = 10;

const FIELD_SCHEMAS = {
  impact: ImpactSchema,
  reach: ReachSchema,
  gain: GainSchema,
  kind: FindingKindSchema,
} as const;

/**
 * Applies a disprover's field changes. A change applies only with a reason
 * and a value the field has; the rest come back in `rejected` with why. A
 * change to the value a field already has is no change.
 */
export function applySeverityChanges(
  fields: SeverityFields,
  changes: readonly SeverityChangeRequest[],
): {
  fields: SeverityFields;
  applied: SeverityFieldChange[];
  rejected: { change: SeverityChangeRequest; why: string }[];
} {
  const next: SeverityFields = { ...fields };
  const applied: SeverityFieldChange[] = [];
  const rejected: { change: SeverityChangeRequest; why: string }[] = [];
  for (const change of changes) {
    const field = SEVERITY_FIELD_NAMES.find((name) => name === change.field);
    if (field === undefined) {
      rejected.push({ change, why: `There is no field ${change.field}.` });
      continue;
    }
    const reason = change.reason.trim();
    if (reason.length < MIN_REASON) {
      rejected.push({ change, why: "It gives no reason." });
      continue;
    }
    const value = FIELD_SCHEMAS[field].safeParse(change.value);
    if (!value.success) {
      rejected.push({ change, why: `${field} has no value ${change.value}.` });
      continue;
    }
    const from = next[field] ?? null;
    if (from === value.data) continue;
    (next as Record<SeverityFieldName, string | undefined>)[field] = value.data;
    applied.push({ field, from, to: value.data, reason });
  }
  return { fields: SeverityFieldsSchema.parse(next), applied, rejected };
}
