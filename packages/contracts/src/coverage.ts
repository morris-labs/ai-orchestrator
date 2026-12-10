// What a review run checked, for a person: the coverage statement that
// replaces a bare "clean", and the order in which a person reads findings.
// The engine computes the statement from the run's own records; see
// "Coverage statement" in the `docs/review-pipeline.md` file.
import { z } from "zod";
import { RunIdSchema } from "./common.js";
import { SeveritySchema, type Finding, type Severity } from "./findings.js";
import type { Reach } from "./severity.js";
import {
  ProfileSchema,
  RunAccountsSchema,
  RunDepthSchema,
  RunIntentSourceSchema,
  ThoroughShapeSchema,
  type StopReason,
} from "./runs.js";
import { ModelTierChoiceSchema } from "./tiers.js";
import { FinderTemplateSchema, ReviewAreaSchema } from "./review-areas.js";
import {
  CONTAINER_USER_WARNING,
  RunIsolationSchema,
  type RunIsolation,
} from "./review-isolation.js";
import { RoleSchema, type Role } from "./runs.js";

const CountSchema = z.number().int().nonnegative();

/**
 * The kind of reviewer that read a group: `full`, the full brief; `question`,
 * one focused question for a group of only tests, config, or docs (yield
 * rules); `whole_diff`, one reviewer for the whole diff, such as Copilot.
 * Flow reviewers are in `CoverageStatement.flows`.
 */
export const CoverageReviewerKindSchema = z.enum(["full", "question", "whole_diff"]);
export type CoverageReviewerKind = z.infer<typeof CoverageReviewerKindSchema>;

/** What one round's file group reviewers read. */
export const CoverageRoundSchema = z.object({
  round: z.number().int().positive(),
  /** True when the round's find stage saved its output; false when the run stopped during it. */
  complete: z.boolean(),
  /** The round's file groups, their files, and their changed lines. */
  groups: CountSchema,
  files: CountSchema,
  lines: CountSchema,
  /** The groups that a reviewer finished, by the kind of reviewer. */
  reviewed: z.array(
    z.object({
      kind: CoverageReviewerKindSchema,
      groups: CountSchema,
      files: CountSchema,
      lines: CountSchema,
    }),
  ),
  /** The groups that no reviewer finished, and why. */
  unreviewed: z.array(
    z.object({
      groupId: z.string().min(1),
      files: CountSchema,
      lines: CountSchema,
      reason: z.string().min(1),
    }),
  ),
  /**
   * The coverage ledger: the diff hunks the reviewers got, and how many came
   * back sound, with findings, or with no verdict. Absent when the round has
   * no saved ledger.
   */
  hunks: z
    .object({ total: CountSchema, sound: CountSchema, findings: CountSchema, missing: CountSchema })
    .optional(),
  /** Continuation calls the reviewers made, and reviewers a yield rule stopped. */
  continuations: z.object({ calls: CountSchema, skipped: CountSchema }),
  /**
   * Under the checklist finder template: for each review area, the hunks
   * that a reviewer listed it for, the findings that reviewers raised in it,
   * and those confirmed or fixed; and the sound hunks of code files that
   * state no area. Absent under the current template.
   */
  areas: z
    .object({
      list: z.array(
        z.object({
          area: ReviewAreaSchema,
          hunks: CountSchema,
          findings: CountSchema,
          confirmed: CountSchema,
        }),
      ),
      soundNoArea: CountSchema,
    })
    .optional(),
});
export type CoverageRound = z.infer<typeof CoverageRoundSchema>;

/** A flow reviewer of the run's first round. */
export const CoverageFlowSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  /** `request`: the request or the build plan named it; `derived`: the run derived it from shared state. */
  source: z.enum(["request", "derived"]),
  /** The shared state a derived flow follows, such as `table households`. */
  entities: z.array(z.string()),
  /** The changed files the flow covered. */
  files: CountSchema,
  /** True when its reviewer finished. */
  ran: z.boolean(),
  /** True when the diff didn't fit the prompt, so the reviewer read it with Git. */
  diffOmitted: z.boolean(),
});
export type CoverageFlow = z.infer<typeof CoverageFlowSchema>;

/** The agent calls of one role, with the tiers and models they ran at. */
export const CoverageRoleSchema = z.object({
  role: z.string().min(1),
  calls: CountSchema,
  tiers: z.array(z.string()),
  models: z.array(z.string()),
});
export type CoverageRole = z.infer<typeof CoverageRoleSchema>;

/** Work the run planned or could have done and didn't, and why. */
export const CoverageSkipSchema = z.object({
  /**
   * `yield_rule`: a yield rule cut the work. `cap`: a cap, such as the
   * verification floor or a flow cap. `budget`: the run's budget.
   * `stop_after`: the request's `stopAfter` stage. `stopped`: the run was
   * cancelled, failed, or hasn't ended. `failed`: agent calls failed.
   * `context`: a prompt didn't fit a model's context window. `not_needed`:
   * the stage had nothing to work on.
   */
  kind: z.enum([
    "yield_rule",
    "cap",
    "budget",
    "stop_after",
    "stopped",
    "failed",
    "context",
    "not_needed",
  ]),
  reason: z.string().min(1),
});
export type CoverageSkip = z.infer<typeof CoverageSkipSchema>;

/** What happened to the run's candidates, across every round. */
export const CoverageCandidatesSchema = z.object({
  /** Reports from reviewers and the sweep, before the merge. */
  raised: CountSchema,
  /** Reports the merge folded into another report of the same flaw. */
  merged: CountSchema,
  /** Findings after the merge. */
  findings: CountSchema,
  /** Clusters of two or more findings, and the members that took their representative's verdict. */
  clusters: CountSchema,
  clusterMembers: CountSchema,
  /** Findings with a verdict from a disprover, a confirmer, or their cluster. */
  verified: CountSchema,
  /**
   * The disprovers' scripts, by what the engine's rerun of each at the tip
   * did: `reproduced` exited 1, the script's sign that the flaw reproduced;
   * `clean` exited 0; `failed` crashed, timed out, was killed, or exited
   * with another code; `notRun` never ran, because the script was missing,
   * the rerun checkout couldn't be set up, or the script couldn't load an
   * installed dependency. Neither `failed` nor `notRun` is evidence about a
   * finding.
   */
  scriptChecks: z.object({
    total: CountSchema,
    reproduced: CountSchema,
    clean: CountSchema,
    failed: CountSchema,
    notRun: CountSchema,
  }),
  /**
   * What the verdicts (confirmed, fixed, and disproved) rest on, by
   * `evidenceKindOf()`: an executed check that ran the changed code, a
   * static script over source text, or reading.
   */
  evidence: z.object({
    executed: CountSchema,
    staticScript: CountSchema,
    reading: CountSchema,
  }),
  confirmed: CountSchema,
  fixed: CountSchema,
  disproved: CountSchema,
  waived: CountSchema,
  /** Pending below the verification floor: no disprover or triage call checked them. */
  belowFloor: CountSchema,
  /**
   * Pending below the verification floor, declined by a P3 triage call: it
   * read them and gave a basis, but no disprover checked them. Absent from
   * statements made before the field existed.
   */
  triageDeclined: CountSchema.optional(),
  /** Pending for another reason: the run stopped before a disprover checked them. */
  unverified: CountSchema,
  /** Pending with a question about intent for a person. */
  intentQuestions: CountSchema,
  /** Pending because no vendor would check them. */
  followUps: CountSchema,
  /** Pending findings at P1 or P2, for any reason. */
  uncheckedAtP2: CountSchema,
});
export type CoverageCandidates = z.infer<typeof CoverageCandidatesSchema>;

/** A role that moved to Claude because its vendor can't run as the review user. */
export interface CoverageReroute {
  role: Role;
  from: string[];
  /** The first round the move applies to. */
  round: number;
}

/**
 * The user the run's review roles ran as, and the roles that moved to
 * Claude to run as the review user.
 */
export interface CoverageIsolation {
  /** `RunState.isolation`; absent for a run from before the setting. */
  run?: RunIsolation | undefined;
  /** `role.reassigned` events with the reason `isolation`, in order. */
  reroutes?: CoverageReroute[] | undefined;
}
// The annotation keeps the inferred type of `serverRoutes`, which holds the
// statement, under the compiler's size limit.
export const CoverageIsolationSchema: z.ZodType<CoverageIsolation, z.ZodTypeDef, unknown> =
  z.object({
    run: RunIsolationSchema.optional(),
    reroutes: z
      .array(z.object({ role: RoleSchema, from: z.array(z.string().min(1)), round: CountSchema }))
      .optional(),
  });

/**
 * What a review run checked, from its own records. `outcome` replaces the
 * bare word "clean": `clean` only when the run ended clean and none of the
 * `cleanWithheld` cases holds.
 */
export const CoverageStatementSchema = z.object({
  runId: RunIdSchema,
  /**
   * `clean`: the run ended clean, and nothing withholds the word.
   * `clean_withheld`: the run ended clean, but `cleanWithheld` says why the
   * word claims too much. `findings`: the run ended with findings that need
   * a person. `incomplete`: the run hasn't ended, or stopped before it
   * checked what it planned.
   */
  outcome: z.enum(["clean", "clean_withheld", "findings", "incomplete"]),
  /** One or two sentences for a person. */
  summary: z.string().min(1),
  settings: z.object({
    depth: RunDepthSchema,
    /** The shape of a thorough run. Absent at `standard` and from older engines. */
    thoroughShape: ThoroughShapeSchema.optional(),
    profile: ProfileSchema,
    modelTier: ModelTierChoiceSchema.nullable(),
    verifyFloor: SeveritySchema.nullable(),
    readOnly: z.boolean(),
    wholeProject: z.boolean(),
    rounds: CountSchema,
    yieldRulesOff: z.array(z.string()),
    /** The reviewers' finder template. Absent in statements from engines that predate it. */
    finderTemplate: FinderTemplateSchema.optional(),
    /**
     * 2 when each file group reviewer made a second, independent finder pass
     * (`RunRequest.finderPasses`). Absent for one pass.
     */
    finderPasses: z.literal(2).optional(),
    /**
     * The requirements inventory, when the run took one: the requirements
     * that reviewers got, and those dropped because the quote isn't in the
     * statement of intent.
     */
    requirements: z.object({ listed: CountSchema, dropped: CountSchema }).optional(),
    /**
     * The account of each vendor that the run asked for (`RunRequest.accounts`).
     * Absent when the run used every vendor's default account.
     */
    accounts: RunAccountsSchema.optional(),
    roles: z.array(CoverageRoleSchema),
  }),
  intent: z.object({ supplied: z.boolean(), source: RunIntentSourceSchema.nullable() }),
  rounds: z.array(CoverageRoundSchema),
  /** Changed files the run left out by an exclude glob. */
  excluded: z.array(z.object({ path: z.string().min(1), source: z.string().min(1) })),
  flows: z.array(CoverageFlowSchema),
  /** Why the run derived no flows or left some out. */
  flowNotes: z.array(z.string()),
  skipped: z.array(CoverageSkipSchema),
  candidates: CoverageCandidatesSchema,
  /** Why the run doesn't call the change clean, though it ended clean. Empty otherwise. */
  cleanWithheld: z.array(z.string()),
  /** What no part of the run checked. */
  notChecked: z.array(z.string()),
  /**
   * The user the run's review roles ran as, and the roles that moved to
   * Claude because their vendor can't run as the review user. Absent from
   * statements made before review isolation.
   */
  isolation: CoverageIsolationSchema.optional(),
});
export type CoverageStatement = z.infer<typeof CoverageStatementSchema>;

/** One item a person reads: a finding, and the findings that report the same flaw. */
export interface RankedFinding {
  /** The cluster's representative, or a finding with no cluster. */
  finding: Finding;
  /** The cluster's other members, by ID. Empty for a finding with no cluster. */
  members: Finding[];
  /** The reviewer reports behind the item: each finding's reporter and merged reporters. */
  reporters: number;
}

const SEVERITY_RANK: Record<Severity, number> = { P1: 0, P2: 1, P3: 2, nit: 3 };

const REACH_RANK: Record<Reach, number> = {
  default_path: 0,
  ordinary_sequence: 1,
  unusual_input_or_timing: 2,
  operator_or_hostile_only: 3,
};

/** A finding without severity fields ranks after every reach in its severity. */
const NO_REACH = 4;

function reachRank(f: Finding): number {
  const reach = f.severityFields?.reach;
  return reach ? REACH_RANK[reach] : NO_REACH;
}

function reportsOf(f: Finding): number {
  return 1 + f.alsoReportedBy.length;
}

/**
 * Ranks findings for a person: by severity, then by reach (how ordinary the
 * path that triggers the flaw is), then by the number of independent
 * reports, then by ID. A cluster (findings whose `duplicateOf` names a
 * representative in the list) shows as one item under its representative.
 */
export function rankFindings(findings: readonly Finding[]): RankedFinding[] {
  const ids = new Set(findings.map((f) => f.id));
  const members = new Map<string, Finding[]>();
  for (const f of findings) {
    if (f.duplicateOf && ids.has(f.duplicateOf)) {
      members.set(f.duplicateOf, [...(members.get(f.duplicateOf) ?? []), f]);
    }
  }
  const items = findings
    .filter((f) => !(f.duplicateOf && ids.has(f.duplicateOf)))
    .map((f): RankedFinding => {
      const own = [...(members.get(f.id) ?? [])].sort((a, b) => a.id.localeCompare(b.id));
      return {
        finding: f,
        members: own,
        reporters: own.reduce((n, m) => n + reportsOf(m), reportsOf(f)),
      };
    });
  return items.sort(
    (a, b) =>
      SEVERITY_RANK[a.finding.severity] - SEVERITY_RANK[b.finding.severity] ||
      reachRank(a.finding) - reachRank(b.finding) ||
      b.reporters - a.reporters ||
      a.finding.id.localeCompare(b.finding.id),
  );
}

const STOP_REASON_TEXT: Record<StopReason, string> = {
  clean: "no confirmed findings left in what the run checked",
  clean_above_floor:
    "no confirmed findings left at or above the verification floor in what the run checked",
  clean_with_followups:
    "no confirmed findings left in what the run checked; some findings wait for a person",
  findings_reported: "a read-only run ended with confirmed findings for a person",
  round_cap: "reached the round cap",
  oscillation: "a fixed finding came back",
  ceiling: "a vendor reached its usage ceiling",
  gate_failed: "the gate failed after the fix stage",
  push_blocked: "the post-push loop can't push",
  pr_clean: "the pull request has no open findings or failing checks left in what the run checked",
  stopped_after_stage: "ended after the stage the request named",
  non_code_failures: "checks failed for reasons outside the code",
  cancelled: "cancelled",
  error: "stopped on an error",
};

/**
 * A stop reason in words for a person. A clean stop says "in what the run
 * checked", because a run that finds nothing proves only that its reviewers
 * found nothing; the coverage statement says what they read.
 */
export function stopReasonText(reason: StopReason | null | undefined): string {
  return reason ? STOP_REASON_TEXT[reason] : "no stop reason";
}

/** `a`, `a and b`, or `a, b, and c`. */
function joinAnd(items: readonly string[]): string {
  if (items.length <= 2) return items.join(" and ");
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1) ?? ""}`;
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

const KIND_TEXT: Record<CoverageReviewerKind, string> = {
  full: "Full review",
  question: "Focused question (tests, config, or docs)",
  whole_diff: "Whole-diff reviewer",
};

const INTENT_TEXT: Record<string, string> = {
  owner: "the owner",
  pull_request: "the pull request",
  build: "the build plan",
};

/**
 * The coverage statement as lines of plain text that also read as Markdown:
 * the summary, why the run withholds "clean", the settings, what each round
 * reviewed, the flows, what it skipped, its candidates, and what it didn't
 * check. The CLI, `aio-box-review`, exports, and pull request bodies print it.
 */
export function coverageLines(s: CoverageStatement): string[] {
  const out = [s.summary];
  if (s.cleanWithheld.length > 0) {
    out.push("Not called clean:", ...s.cleanWithheld.map((r) => `- ${r}`));
  }
  const set = s.settings;
  const accountIds = Object.values(set.accounts ?? {}).filter((id): id is string => !!id);
  out.push(
    `Settings: ${[
      `${set.depth} depth${set.thoroughShape ? ` (${set.thoroughShape})` : ""}`,
      `${set.profile} profile`,
      `tier ${set.modelTier ?? "configured models"}`,
      `verification floor ${set.verifyFloor ?? "none"}`,
      set.readOnly ? "read-only" : "fixes",
      ...(set.wholeProject ? ["whole project"] : []),
      count(set.rounds, "round"),
      s.intent.supplied
        ? `intent from ${INTENT_TEXT[s.intent.source ?? ""] ?? "the request"}`
        : "no statement of intent",
      ...(set.yieldRulesOff.length > 0 ? [`yield rules off: ${set.yieldRulesOff.join(", ")}`] : []),
      ...(set.finderTemplate === "checklist" ? ["checklist finder template"] : []),
      ...(set.finderPasses === 2 ? ["two finder passes"] : []),
      ...(set.requirements
        ? [
            `requirements inventory: ${count(set.requirements.listed, "requirement")}${
              set.requirements.dropped > 0
                ? `, ${set.requirements.dropped} dropped because ${set.requirements.dropped === 1 ? "its quote isn't" : "their quotes aren't"} in the statement of intent`
                : ""
            }`,
          ]
        : []),
      ...(accountIds.length > 0 ? [`accounts ${joinAnd(accountIds)}`] : []),
    ].join(", ")}.`,
  );
  if (set.roles.length > 0) {
    out.push(
      `Roles: ${set.roles
        .map((r) => {
          const detail = [r.tiers.join(", "), r.models.join(", ")].filter(Boolean).join("; ");
          return `${r.role} ${count(r.calls, "call")}${detail ? ` (${detail})` : ""}`;
        })
        .join("; ")}.`,
    );
  }
  for (const r of s.rounds) {
    out.push(
      `Round ${r.round}: ${count(r.groups, "group")}, ${count(r.files, "file")}, ${count(r.lines, "changed line")}${r.complete ? "" : "; the find stage didn't finish"}.`,
    );
    for (const k of r.reviewed) {
      out.push(
        `- ${KIND_TEXT[k.kind]}: ${count(k.groups, "group")}, ${count(k.files, "file")}, ${count(k.lines, "line")}.`,
      );
    }
    for (const u of r.unreviewed) {
      out.push(
        `- Not reviewed: ${u.groupId} (${count(u.files, "file")}, ${count(u.lines, "line")}): ${u.reason}`,
      );
    }
    if (r.hunks) {
      out.push(
        `- Hunks: ${r.hunks.total}, with ${r.hunks.sound} sound, ${r.hunks.findings} with findings, and ${r.hunks.missing} with no verdict.`,
      );
    }
    if (r.areas) {
      for (const a of r.areas.list) {
        out.push(
          `- Area ${a.area}: ${count(a.hunks, "hunk")} examined, ${count(a.findings, "finding")} raised, ${a.confirmed} confirmed.`,
        );
      }
      if (r.areas.soundNoArea > 0) {
        out.push(
          `- Unexamined areas: ${count(r.areas.soundNoArea, "sound hunk")} of code ${r.areas.soundNoArea === 1 ? "states" : "state"} no area.`,
        );
      }
    }
    if (r.continuations.calls > 0 || r.continuations.skipped > 0) {
      out.push(
        `- Continuations: ${count(r.continuations.calls, "call")}${r.continuations.skipped > 0 ? `; ${count(r.continuations.skipped, "reviewer")} stopped by a yield rule` : ""}.`,
      );
    }
  }
  if (s.flows.length > 0) {
    out.push(
      `Flows: ${s.flows
        .map((f) => {
          const parts = [
            f.title,
            f.source === "derived"
              ? `derived from ${f.entities.join(", ") || "shared state"}`
              : null,
            count(f.files, "file"),
            f.ran ? null : "didn't run",
            f.diffOmitted ? "read the diff with Git" : null,
          ].filter(Boolean);
          return `${f.id} (${parts.join("; ")})`;
        })
        .join(", ")}.`,
    );
  } else {
    out.push("Flows: none ran.");
  }
  for (const note of s.flowNotes) out.push(`- ${note}`);
  if (s.excluded.length > 0) {
    out.push(`Excluded: ${s.excluded.map((e) => `${e.path} (${e.source})`).join(", ")}.`);
  }
  if (s.skipped.length > 0) out.push("Skipped:", ...s.skipped.map((k) => `- ${k.reason}`));
  const c = s.candidates;
  out.push(
    `Candidates: ${c.raised} raised, ${c.merged} merged, ${count(c.findings, "finding")}${
      c.clusters > 0
        ? ` in ${count(c.clusters, "cluster")} with ${count(c.clusterMembers, "member")}`
        : ""
    }; ${c.verified} verified: ${c.confirmed} confirmed, ${c.fixed} fixed, ${c.disproved} disproved, ${c.waived} waived; ${c.belowFloor} below the floor, ${c.triageDeclined ? `${c.triageDeclined} declined by triage, ` : ""}${c.unverified} unverified, ${count(c.intentQuestions, "intent question")}, ${count(c.followUps, "follow-up")}.`,
  );
  const e = c.evidence;
  const verdicts = e.executed + e.staticScript + e.reading;
  if (verdicts > 0) {
    const share = (n: number) => `${Math.round((100 * n) / verdicts)}%`;
    out.push(
      `Evidence: ${count(verdicts, "verdict")}: ${e.executed} executed check (${share(e.executed)}), ${e.staticScript} static script (${share(e.staticScript)}), ${e.reading} code reading (${share(e.reading)}).`,
    );
  }
  const sc = c.scriptChecks;
  if (sc.total > 0) {
    out.push(
      `Script reruns: ${sc.total}: ${sc.reproduced} reproduced the flaw, ${sc.clean} ran clean, ${sc.failed} failed, and ${sc.notRun} didn't run.`,
    );
  }
  out.push(...coverageIsolationLines(s));
  out.push("Not checked:", ...s.notChecked.map((n) => `- ${n}`));
  return out;
}

/**
 * Which user the review roles ran as, with a warning when it was the
 * container user, and the roles that moved to Claude to run as the review
 * user. Nothing for a statement from before review isolation.
 */
export function coverageIsolationLines(s: CoverageStatement): string[] {
  const run = s.isolation?.run;
  if (s.isolation === undefined) return [];
  const out: string[] = [];
  if (run === undefined) {
    out.push(`Warning: ${CONTAINER_USER_WARNING} (the run predates the reviewIsolation setting).`);
  } else if (run.effective === "review-user") {
    out.push(`Isolation: review roles ran as the review user, aio-review (setting ${run.mode}).`);
  } else {
    out.push(`Warning: ${CONTAINER_USER_WARNING} (setting ${run.mode}): ${run.reason}`);
  }
  for (const r of s.isolation.reroutes ?? []) {
    out.push(
      `- The ${r.role} role moved from ${joinAnd(r.from)} to Claude in round ${r.round}, to run as the review user.`,
    );
  }
  return out;
}
