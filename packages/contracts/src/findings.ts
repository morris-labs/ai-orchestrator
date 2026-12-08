// The finding schema from the review pipeline design, extended
// with the run, round, file group, hunk ledger, and verdict history.
//
// Vendors return findings in the design's snake_case JSON
// (`VendorFindingSchema`). The engine converts each one with
// `fromVendorFinding()`, and everything after that point uses `Finding`.
import { z } from "zod";
import { CommitShaSchema, IsoDateTimeSchema, RunIdSchema, VendorSchema } from "./common.js";
import {
  FindingKindSchema,
  GainSchema,
  ImpactSchema,
  ReachSchema,
  SeverityFieldChangeSchema,
  SeverityFieldsSchema,
  severityFromFields,
  type SeverityFields,
} from "./severity.js";

export const SeveritySchema = z.enum(["P1", "P2", "P3", "nit"]);
export type Severity = z.infer<typeof SeveritySchema>;

/** Severities from the strongest down. `P1` is the strongest value the contracts define. */
const SEVERITY_ORDER: readonly Severity[] = ["P1", "P2", "P3", "nit"];

/**
 * True when a finding's severity is below the verification floor, so no
 * disprover checks it. An imported pull request comment or check failure is
 * never below the floor, because the post-push loop has to answer it.
 */
export function belowVerifyFloor(
  finding: { severity: Severity; origin?: string; floorBypassReason?: string | undefined },
  floor: Severity | undefined,
): boolean {
  if (!floor || finding.floorBypassReason !== undefined) return false;
  if (finding.origin === "pr_comment" || finding.origin === "check_run") return false;
  return SEVERITY_ORDER.indexOf(finding.severity) > SEVERITY_ORDER.indexOf(floor);
}

/**
 * The active verdicts, plus `fixed` (a confirmed finding whose fix
 * passed the gate and the confirmer) and `waived` (a person chose to accept it).
 */
export const VerdictSchema = z.enum(["pending", "confirmed", "disproved", "fixed", "waived"]);
export type Verdict = z.infer<typeof VerdictSchema>;

export const VerificationSchema = z.enum(["script", "code-reading"]);
export type Verification = z.infer<typeof VerificationSchema>;

/**
 * What a verdict rests on. `executed`: the engine reran a check that runs the
 * changed code, and its result agreed with the verdict. `static-script`: the
 * engine reran a script that only inspects source text, and it reproduced the
 * flaw. `reading`: the disprover's reading of the code; a script that didn't
 * reproduce, failed, or didn't run leaves a verdict here.
 */
export const EvidenceKindSchema = z.enum(["executed", "static-script", "reading"]);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

/** Why a pending finding has no verdict. See `Finding.unverifiedReason`. */
export const UnverifiedReasonSchema = z.enum(["below_verify_floor", "triage_declined"]);
export type UnverifiedReason = z.infer<typeof UnverifiedReasonSchema>;

/**
 * Why a P3 triage call declined a finding. `cannot_happen`: the failure case
 * can't occur. `by_design`: it is intended, with a citation the engine
 * checked. `not_worth_fixing`: it occurs, but costs too little to fix. The
 * engine doesn't record `not_worth_fixing` as a decline: such an answer
 * concedes the failure, so the engine confirms the finding as a `nit`. Only
 * older run records hold it, so the schema keeps it.
 */
export const TriageDeclineBasisSchema = z.enum(["cannot_happen", "by_design", "not_worth_fixing"]);
export type TriageDeclineBasis = z.infer<typeof TriageDeclineBasisSchema>;

export const TriageDeclineSchema = z.object({
  basis: TriageDeclineBasisSchema,
  evidence: z.string(),
});
export type TriageDecline = z.infer<typeof TriageDeclineSchema>;

/** How each triage decline basis reads. */
export const TRIAGE_DECLINE_BASIS_TEXT: Readonly<Record<TriageDeclineBasis, string>> = {
  cannot_happen: "can't happen",
  by_design: "by design",
  not_worth_fixing: "not worth fixing",
};

/** How a finding's triage decline reads, such as `declined by triage: not worth fixing`. */
export function triageDeclineText(decline: Pick<TriageDecline, "basis">): string {
  return `declined by triage: ${TRIAGE_DECLINE_BASIS_TEXT[decline.basis]}`;
}

/** Where a finding came from. Post-push imports use `pr_comment` and `check_run`. */
export const FindingOriginSchema = z.enum([
  "reviewer",
  "sweep",
  "confirmer",
  "pr_comment",
  "check_run",
]);
export type FindingOrigin = z.infer<typeof FindingOriginSchema>;

/** Who changed a finding's verdict. */
export const ActorSchema = z.object({
  kind: z.enum(["agent", "human", "engine"]),
  vendor: VendorSchema.optional(),
  model: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
});
export type Actor = z.infer<typeof ActorSchema>;

/** Verdicts retained in audit records, including retired values. */
export const FindingHistoryVerdictSchema = z.union([VerdictSchema, z.literal("pre-existing")]);

/**
 * A severity change in a finding's trail: the label before and after, and
 * each field a disprover changed with its reason.
 */
export const SeverityChangeSchema = z.object({
  from: SeveritySchema,
  to: SeveritySchema,
  fields: z.array(SeverityFieldChangeSchema),
});
export type SeverityChange = z.infer<typeof SeverityChangeSchema>;

/**
 * A person's answer to a finding's intent question. `intended`: the code
 * does what is meant, so the finding is disproved. `not_intended`: it
 * doesn't, so the finding is confirmed and, in a run that fixes, goes to
 * the fixer.
 */
export const IntentAnswerSchema = z.object({
  answer: z.enum(["intended", "not_intended"]),
  /** Why, in the person's words, for the finding's history. */
  note: z.string().trim().min(1).max(4000).optional(),
});
export type IntentAnswer = z.infer<typeof IntentAnswerSchema>;

/** One verdict change in a finding's trail. */
export const FindingHistoryEntrySchema = z.object({
  time: IsoDateTimeSchema,
  // Retain retired verdicts only in the audit trail.
  verdict: FindingHistoryVerdictSchema,
  actor: ActorSchema,
  evidence: z.string().optional(),
  round: z.number().int().positive().optional(),
  /** The severity change the entry made, when it made one. */
  severityChange: SeverityChangeSchema.optional(),
  /** The person's answer to an intent question, on the entry it decided. */
  intentAnswer: IntentAnswerSchema.optional(),
});
export type FindingHistoryEntry = z.infer<typeof FindingHistoryEntrySchema>;

/** A link to the pull request thread or check run a post-push finding came from. */
export const ExternalRefSchema = z.object({
  kind: z.enum(["pr_comment", "check_run"]),
  id: z.string().min(1),
  url: z.string().url().optional(),
});
export type ExternalRef = z.infer<typeof ExternalRefSchema>;

const LinesSchema = z
  .tuple([z.number().int().positive(), z.number().int().positive()])
  .refine(([start, end]) => end >= start, { message: "end line must not precede start line" });

/** Origins whose findings can lack a file and lines, such as a general PR comment. */
const UNLOCATED_ORIGINS: readonly FindingOrigin[] = ["pr_comment", "check_run"];

const findingFields = {
  /** `F-0001` and up, unique within a run. */
  id: z.string().regex(/^F-\d{4,}$/),
  /** SHA-1 of the file, the symbol, and the normalized title. */
  fingerprint: z.string().min(1),
  /**
   * Computed from `severityFields` by `severityFromFields` when the finding
   * has them. Otherwise the reporter's label, as on an imported pull request
   * comment or a finding stored before the fields existed. A P3 triage call
   * that judges a real failure not worth fixing confirms it with the label
   * lowered to `nit` and leaves the fields; the history entry records the
   * change.
   */
  severity: SeveritySchema,
  /** The fields that decide `severity`. Absent on imports and older findings. */
  severityFields: SeverityFieldsSchema.optional(),
  title: z.string().min(1),
  /** `null` only for a `pr_comment` or `check_run` finding with no location. */
  file: z.string().min(1).nullable(),
  /** The function, class, or other symbol the finding is about, when the reviewer names one. */
  symbol: z.string().min(1).optional(),
  /** First and last line, inclusive, in the tip version of `file`; `null` with `file`. */
  lines: LinesSchema.nullable(),
  /**
   * The version of the code that `lines` count in: the tip commit when the
   * finding was raised, prefixed with `worktree:` when the round reviewed
   * uncommitted changes. The merge compares two findings' lines only when
   * this matches. Absent on imported findings and on findings stored before
   * the field existed.
   */
  linesAt: z.string().min(1).optional(),
  failureCase: z.string(),
  category: z.string().min(1),
  /**
   * False when the flaw already exists at the pinned base. `null` means
   * unknown: a whole-project run has no base to compare. Findings stored
   * before `null` existed hold a boolean.
   */
  introduced: z.boolean().nullable(),
  /**
   * The representative of this finding's cluster: a finding that reports the
   * same flaw. A member takes its representative's verdict, and no disprover
   * reads it. Absent on representatives and on older findings.
   */
  duplicateOf: z
    .string()
    .regex(/^F-\d{4,}$/)
    .optional(),
  /**
   * Why a pending finding has no verdict. `below_verify_floor`: its severity
   * is below the run's verification floor, so no disprover checked it.
   * `triage_declined`: it is below the floor, and a P3 triage call read it
   * and declined it (`triageDecline`). Absent otherwise and on findings
   * stored before the field existed.
   */
  unverifiedReason: UnverifiedReasonSchema.optional(),
  /**
   * What a P3 triage call said when it declined this finding below the
   * verification floor: its basis and its evidence. A triage decline isn't a
   * disproof, so the finding stays pending. Absent otherwise.
   */
  triageDecline: TriageDeclineSchema.optional(),
  /**
   * Why a pending finding waits for a person: every vendor that could check it
   * refused or failed. It doesn't hold the run open. A retry checks it again.
   */
  followUpReason: z.string().optional(),
  /**
   * The question for a person when the code and its own tests or comments
   * agree, but a higher source of intent, such as the owner's brief, says
   * otherwise. The finding stays pending and waits for a person, like a
   * follow-up; no disprover settles it. Absent otherwise.
   */
  intentQuestion: z.string().min(1).optional(),
  /**
   * Why a confirmed finding doesn't go to the fixer. `below_verify_floor`:
   * its severity is below the run's verification floor. Absent otherwise and
   * on findings stored before the field existed.
   */
  fixHeldReason: z.enum(["below_verify_floor"]).optional(),
  /**
   * Why a finding below the verification floor counts as above it: a bulk
   * triage call selected it or confirmed it as a nit, or it shares a cluster with a finding at or
   * above the floor and takes that finding's verdict. Absent otherwise.
   */
  floorBypassReason: z.string().optional(),
  /** Reviewer label, such as `claude-opus` or `codex-gpt-5`. */
  reportedBy: z.string().min(1),
  /** Other reviewers whose findings merged into this one; drives the overlap rate. */
  alsoReportedBy: z.array(z.string().min(1)),
  verdict: VerdictSchema,
  /** How the verdict was reached. `null` while the verdict is `pending`. */
  verification: VerificationSchema.nullable(),
  /**
   * What the verdict rests on. Absent while pending, and on findings stored
   * before the field existed; `evidenceKindOf()` reads those from
   * `verification`.
   */
  evidenceKind: EvidenceKindSchema.optional(),
  evidence: z.string(),
  runId: RunIdSchema,
  round: z.number().int().positive(),
  /** `null` for findings that span groups, such as an imported PR comment. */
  groupId: z.string().min(1).nullable(),
  hunkIds: z.array(z.string().min(1)),
  origin: FindingOriginSchema,
  externalRef: ExternalRefSchema.optional(),
  /** The commit that fixed it, once the verdict is `fixed`. */
  fixCommit: CommitShaSchema.optional(),
  history: z.array(FindingHistoryEntrySchema),
};

function checkLocation(
  f: { origin: FindingOrigin; file: string | null; lines: unknown },
  ctx: z.RefinementCtx,
) {
  if ((f.file === null) !== (f.lines === null)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["lines"],
      message: "file and lines must both be set or both be null",
    });
  }
  if (f.file === null && !UNLOCATED_ORIGINS.includes(f.origin)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["file"],
      message: `a ${f.origin} finding needs a file and lines`,
    });
  }
}

/** A finding as stored and returned: every field present. */
export const FindingSchema = z.object(findingFields).superRefine(checkLocation);
export type Finding = z.infer<typeof FindingSchema>;

/** Reopen a retired verdict while retaining its audit trail. */
export function adaptLegacyFinding(value: unknown): Finding {
  const finding = z.record(z.unknown()).parse(value);
  if (finding.verdict !== "pre-existing") return FindingSchema.parse(finding);
  const history = z.array(z.record(z.unknown())).parse(finding.history ?? []);
  const time = new Date().toISOString();
  if (!history.some((entry) => entry.verdict === "pre-existing")) {
    history.push({
      time,
      verdict: "pre-existing",
      actor: { kind: "engine" },
      evidence: finding.evidence,
    });
  }
  return FindingSchema.parse({
    ...finding,
    verdict: "confirmed",
    introduced: false,
    history: [
      ...history,
      {
        time,
        verdict: "confirmed",
        actor: { kind: "engine" },
        evidence:
          "Reopened during state adaptation: confirmed flaws require fixes even when they exist at the base.",
      },
    ],
  });
}

/**
 * The first time a disprover lowered a P1 or P2 finding, as `from` and
 * `to`, or `null`. Screens show such a finding as "severity disputed", so
 * a person reads it beside the findings that kept their rank.
 */
export function severityDispute(
  f: Pick<Finding, "history">,
): { from: Severity; to: Severity } | null {
  for (const entry of f.history) {
    const change = entry.severityChange;
    if (!change || (change.from !== "P1" && change.from !== "P2")) continue;
    if (SEVERITY_ORDER.indexOf(change.to) > SEVERITY_ORDER.indexOf(change.from)) {
      return { from: change.from, to: change.to };
    }
  }
  return null;
}

/**
 * True when a pending finding waits for a person: no vendor would check it
 * (`followUpReason`), or it asks a question about intent (`intentQuestion`).
 * Such a finding doesn't hold a run open, and no disprover checks it again.
 */
export function waitsForPerson(
  f: Pick<Finding, "verdict" | "followUpReason" | "intentQuestion">,
): boolean {
  return (
    f.verdict === "pending" && (f.followUpReason !== undefined || f.intentQuestion !== undefined)
  );
}

/**
 * What a finding's verdict rests on, or `null` when it has no verdict from a
 * check. A finding stored before evidence kinds counts a `script`
 * verification as `static-script`: the engine couldn't tell then whether the
 * script ran the code, and the precision audit found every such script to
 * be static.
 */
export function evidenceKindOf(
  f: Pick<Finding, "verdict" | "verification" | "evidenceKind">,
): EvidenceKind | null {
  if (f.verdict === "pending" || f.verdict === "waived") return null;
  if (f.evidenceKind) return f.evidenceKind;
  if (f.verification === "script") return "static-script";
  if (f.verification === "code-reading") return "reading";
  return null;
}

const EVIDENCE_KIND_TEXT: Readonly<Record<EvidenceKind, string>> = {
  executed: "executed check",
  "static-script": "static script",
  reading: "code reading",
};

/** An evidence kind in words, for a person. */
export function evidenceKindText(kind: EvidenceKind): string {
  return EVIDENCE_KIND_TEXT[kind];
}

/** A finding with defaults for the lists, `verification`, `evidence`, and `origin`. Outputs a `Finding`. */
export const FindingInputSchema = z
  .object({
    ...findingFields,
    alsoReportedBy: z.array(z.string().min(1)).default([]),
    verification: VerificationSchema.nullable().default(null),
    evidence: z.string().default(""),
    hunkIds: z.array(z.string().min(1)).default([]),
    origin: FindingOriginSchema.default("reviewer"),
    history: z.array(FindingHistoryEntrySchema).default([]),
  })
  .superRefine(checkLocation);

/**
 * The JSON a reviewer returns, as in design.md, with the severity fields.
 * A reviewer sends `impact`, `reach`, `kind`, and for an access finding
 * `gain`; the schema computes `severity` from them and keeps them in
 * `severity_fields`. A reply without the fields, such as an older one, sends
 * `severity` itself.
 */
export const VendorFindingSchema = z
  .object({
    id: z.string().optional(),
    fingerprint: z.string().optional(),
    severity: SeveritySchema.optional(),
    impact: ImpactSchema.optional(),
    reach: ReachSchema.optional(),
    gain: GainSchema.optional(),
    kind: FindingKindSchema.optional(),
    title: z.string().min(1),
    file: z.string().min(1),
    /** The enclosing symbol; part of the fingerprint when present. */
    symbol: z.string().min(1).optional(),
    lines: LinesSchema,
    failure_case: z.string(),
    category: z.string().min(1),
    introduced: z.boolean(),
    reported_by: z.string().min(1).optional(),
    verdict: VerdictSchema.default("pending"),
    verification: VerificationSchema.optional(),
    evidence: z.string().optional(),
  })
  .superRefine((f, ctx) => {
    const named = [f.impact, f.reach, f.kind].filter((v) => v !== undefined).length;
    if (named > 0 && named < 3) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["impact"],
        message: "A finding with severity fields needs impact, reach, and kind.",
      });
    } else if (named === 0 && f.severity === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["severity"],
        message: "A finding needs impact, reach, and kind, or a severity.",
      });
    }
  })
  .transform(({ impact, reach, gain, kind, severity, ...rest }) => {
    if (impact === undefined || reach === undefined || kind === undefined) {
      const out: typeof rest & { severity: Severity; severity_fields?: SeverityFields } = {
        ...rest,
        severity: severity as Severity,
      };
      return out;
    }
    const fields: SeverityFields = {
      impact,
      reach,
      kind,
      ...(gain !== undefined && impact === "access_without_authorization" ? { gain } : {}),
    };
    return { ...rest, severity: severityFromFields(fields), severity_fields: fields };
  });
export type VendorFinding = z.infer<typeof VendorFindingSchema>;

/** Fields the engine supplies when it accepts a vendor finding into a run. */
export interface FindingContext {
  id: string;
  fingerprint: string;
  reportedBy: string;
  runId: string;
  round: number;
  groupId: string | null;
  hunkIds?: string[];
  origin?: FindingOrigin;
  /** The code version the lines count in; see `Finding.linesAt`. */
  linesAt?: string;
}

/** Says whether a finding is new on the branch, in words, for screens and exports. */
export function introducedLabel(introduced: boolean | null): string {
  if (introduced === null) return "Unknown: the run has no base to compare";
  return introduced ? "Yes, on this branch" : "Already in the base";
}

/** One root cause in a run's root-cause summary. */
export const RootCauseSchema = z.object({
  /** A short name for the root cause. */
  title: z.string().min(1),
  /** What the findings under it share, in one or two sentences. */
  summary: z.string(),
  /** The confirmed findings that share this root cause. */
  findingIds: z.array(z.string().regex(/^F-\d{4,}$/)).min(1),
  /** Where this cause falls in the suggested fix order: 1 is the first fix. */
  fixOrder: z.number().int().positive(),
});
export type RootCause = z.infer<typeof RootCauseSchema>;

/**
 * The optional last step of a run: confirmed findings clustered by root
 * cause, in a suggested fix order. Stored with the run state.
 */
export const RootCauseSummarySchema = z.object({
  createdAt: IsoDateTimeSchema,
  round: z.number().int().nonnegative(),
  /** Root causes, sorted by `fixOrder`. */
  causes: z.array(RootCauseSchema),
  /** Why the fix order is what it is, in a sentence or two. */
  rationale: z.string().default(""),
});
export type RootCauseSummary = z.infer<typeof RootCauseSummarySchema>;

/** Converts a vendor's snake_case finding into a `Finding`. */
export function fromVendorFinding(raw: VendorFinding, ctx: FindingContext): Finding {
  return FindingInputSchema.parse({
    id: ctx.id,
    fingerprint: ctx.fingerprint,
    severity: raw.severity,
    ...(raw.severity_fields === undefined ? {} : { severityFields: raw.severity_fields }),
    title: raw.title,
    file: raw.file,
    ...(raw.symbol === undefined ? {} : { symbol: raw.symbol }),
    lines: raw.lines,
    ...(ctx.linesAt === undefined ? {} : { linesAt: ctx.linesAt }),
    failureCase: raw.failure_case,
    category: raw.category,
    introduced: raw.introduced,
    reportedBy: ctx.reportedBy,
    verdict: raw.verdict,
    verification: raw.verification ?? null,
    evidence: raw.evidence ?? "",
    runId: ctx.runId,
    round: ctx.round,
    groupId: ctx.groupId,
    hunkIds: ctx.hunkIds ?? [],
    origin: ctx.origin ?? "reviewer",
  });
}
