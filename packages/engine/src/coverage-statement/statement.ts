// The coverage statement (`CoverageStatement` in the contracts): what a run
// checked, computed from its own records with no model call, so that a
// person reads what the run did instead of a bare "clean". See "Coverage
// statement" in the `docs/review-pipeline.md` file.
import {
  isLeanThorough,
  thoroughShape,
  evidenceKindOf,
  finderPasses,
  finderTemplate,
  REVIEW_AREAS,
  runDepth,
  yieldRules,
  YIELD_RULE_NAMES,
  type CoverageCandidates,
  type CoverageFlow,
  type CoverageReroute,
  type CoverageReviewerKind,
  type CoverageRole,
  type CoverageRound,
  type CoverageSkip,
  type CoverageStatement,
  type FileGroup,
  type Finding,
  type RunState,
  type RunTask,
  type StopReason,
  TRIAGE_DECLINE_BASIS_TEXT,
  TriageDeclineBasisSchema,
} from "@aio/contracts";
import { holdsCode } from "../ledger/ledger.js";
import type { RequirementsRecord } from "../prompts/requirements.js";
import { matchesAny, matchesGlob } from "../policy/glob.js";
import type { FindOutput } from "../state/steps.js";
import { WHOLE_PROJECT_EXCLUDES } from "@aio/contracts";
import { rerunOutcome } from "../verify/verify.js";

/** A change at least this large that raises no candidate isn't called clean. */
export const LARGE_CHANGE_LINES = 2000;

/** One agent call's record in `rounds/<n>/calls/`. */
export interface CoverageCall {
  /** The call's key, from its file name. */
  key: string;
  tier?: string | undefined;
  model?: string | undefined;
}

/** What a merge or sweep stage saved: reports by vendor, and the reports it folded. */
export interface CoverageMerge {
  raisedByVendor?: Record<string, number>;
  duplicates?: unknown[];
  /** A sweep with no pattern, or one that didn't fit, and why. */
  skipped?: true;
  reason?: string;
}

/** One disprover answer from a round's `verify.json` or `sweep-verify.json` file. */
export interface CoverageVerifyRecord {
  findingId: string;
  decision?: { verdict?: string; verification?: string | null } | null;
  /** The engine's rerun of the disprover's script at the tip, or `null` when it didn't rerun one. */
  tipRun?: {
    exitCode: number;
    timedOut?: boolean;
    notStarted?: boolean;
    signal?: string | null;
    output?: string;
    environmentError?: string;
  } | null;
}

/** The records of one round. Each file is absent when the round didn't save it. */
export interface CoverageRoundRecords {
  round: number;
  groups?: FileGroup[] | undefined;
  find?: FindOutput | undefined;
  merge?: CoverageMerge | undefined;
  sweep?: CoverageMerge | undefined;
  /** Changed files an exclude glob left out of the round. */
  excluded?: Array<{ path: string; source: string }> | undefined;
  /** The round's disprover answers, verify stage then sweep verify, in order. */
  verify?: CoverageVerifyRecord[] | undefined;
  calls: CoverageCall[];
  /**
   * What the checkouts that the round's disprovers read held: `none` when
   * they had no installed dependencies, with why the setup failed when it
   * did, and `baseSetupFailed` when the setup failed only at the base.
   * Absent when the round verified nothing, or in runs saved earlier.
   */
  scriptEnvironment?: { kind: string; setupFailed?: string; baseSetupFailed?: string } | undefined;
}

export interface CoverageRecords {
  state: RunState;
  findings: readonly Finding[];
  rounds: CoverageRoundRecords[];
  /**
   * The kinds of a group whose reviewer answered focused questions, for find
   * files and task lists saved before `ReviewTaskResult.question`. Absent
   * means none did.
   */
  questionKinds?: ((group: FileGroup) => readonly string[] | null) | undefined;
  /** The `requirements.json` file, when the run took the requirements inventory. */
  requirements?: RequirementsRecord | undefined;
  /**
   * The roles that moved to Claude because their vendor can't run as the
   * review user, from the run's `role.reassigned` events, in order.
   */
  reroutes?: CoverageReroute[] | undefined;
}

const CLEAN_STOPS: readonly StopReason[] = [
  "clean",
  "clean_above_floor",
  "clean_with_followups",
  "pr_clean",
];

/** The role of a call by its key's first word, when the task list doesn't name it. */
const ROLE_BY_PREFIX: Record<string, string> = {
  find: "reviewer",
  verify: "disprover",
  confirm: "confirmer",
  fix: "fixer",
  sweep: "sweeper",
  cluster: "clusterer",
  triage: "triage",
};

const ROLE_ORDER = [
  "reviewer",
  "disprover",
  "sweeper",
  "clusterer",
  "triage",
  "fixer",
  "confirmer",
];

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

function uniqueSorted(values: Iterable<string | undefined>): string[] {
  return [...new Set([...values].filter((v): v is string => !!v))].sort();
}

/** The file name a call's key gets, as `RunContext` writes it. */
function callFileKey(key: string): string {
  return key.replace(/[^\w.-]+/g, "_");
}

function rolesOf(records: CoverageRecords): CoverageRole[] {
  const taskRoles = new Map<string, string>();
  for (const t of records.state.tasks ?? []) taskRoles.set(callFileKey(t.key), t.role);
  const by = new Map<string, CoverageCall[]>();
  for (const round of records.rounds) {
    for (const call of round.calls) {
      const role =
        taskRoles.get(call.key) ??
        // A retry's or ledger follow-up's key extends the task's key.
        [...taskRoles].find(([k]) => call.key.startsWith(`${k}-`))?.[1] ??
        ROLE_BY_PREFIX[call.key.split("-")[0] ?? ""] ??
        "other";
      by.set(role, [...(by.get(role) ?? []), call]);
    }
  }
  const rank = (r: string) => (ROLE_ORDER.includes(r) ? ROLE_ORDER.indexOf(r) : ROLE_ORDER.length);
  return [...by]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([role, calls]) => ({
      role,
      calls: calls.length,
      tiers: uniqueSorted(calls.map((c) => c.tier)),
      models: uniqueSorted(calls.map((c) => c.model)),
    }));
}

/** A reviewer that finished in the round: the group it read, and how. */
interface FinishedReviewer {
  groupId: string | null;
  key: string;
  question: boolean;
}

function isFlowKey(key: string): boolean {
  return key.startsWith("flow-");
}

function isWholeDiffKey(key: string): boolean {
  return key.startsWith("all-");
}

function finishedReviewers(
  records: CoverageRecords,
  round: CoverageRoundRecords,
  groups: readonly FileGroup[],
): FinishedReviewer[] {
  const question = (groupId: string | null): boolean => {
    const g = groups.find((x) => x.id === groupId);
    return !!g && !!records.questionKinds?.(g);
  };
  if (round.find) {
    return round.find.tasks.map((t) => ({
      groupId: t.groupId,
      key: t.key,
      question: t.question ? t.question.length > 0 : question(t.groupId),
    }));
  }
  // A round that stopped during find has no find file: the task list says
  // which first calls finished.
  return (records.state.tasks ?? [])
    .filter(
      (t) =>
        t.round === round.round &&
        t.stage === "find" &&
        t.role === "reviewer" &&
        t.state === "done" &&
        !/-(ledger|more)\d+$/.test(t.key),
    )
    .map((t) => ({
      groupId: t.groupId,
      key: t.key.replace(/^find-/, ""),
      question: question(t.groupId),
    }));
}

function unreviewedReason(state: RunState, tasks: readonly RunTask[]): string {
  if (tasks.some((t) => t.state === "failed")) return "Its reviewer call failed.";
  if (state.decision?.kind === "budget") {
    return "The run stopped at a budget decision before its reviewer ran.";
  }
  if (state.status === "cancelled") return "The run was cancelled before its reviewer finished.";
  if (state.status === "failed") return "The run failed before its reviewer finished.";
  if (state.status === "waiting_decision") {
    return "The run waits for a decision, and its reviewer hasn't finished.";
  }
  if (state.status !== "finished") return "Its reviewer hasn't finished.";
  if (tasks.some((t) => t.state === "skipped")) return "Its reviewer call was skipped.";
  return "No reviewer finished it.";
}

function roundCoverage(records: CoverageRecords, round: CoverageRoundRecords): CoverageRound {
  const groups = round.groups ?? [];
  const finished = finishedReviewers(records, round, groups);
  const wholeDiff = finished.some((r) => isWholeDiffKey(r.key));
  const kinds = new Map<string, CoverageReviewerKind>();
  for (const g of groups) {
    const own = finished.filter((r) => r.groupId === g.id && !isFlowKey(r.key));
    if (own.some((r) => !r.question)) kinds.set(g.id, "full");
    else if (own.length > 0) kinds.set(g.id, "question");
    else if (wholeDiff) kinds.set(g.id, "whole_diff");
  }
  const reviewed = (["full", "question", "whole_diff"] as const)
    .map((kind) => {
      const of = groups.filter((g) => kinds.get(g.id) === kind);
      return {
        kind,
        groups: of.length,
        files: new Set(of.flatMap((g) => g.files)).size,
        lines: of.reduce((n, g) => n + g.changedLines, 0),
      };
    })
    .filter((r) => r.groups > 0);
  const roundTasks = (records.state.tasks ?? []).filter(
    (t) => t.round === round.round && t.stage === "find",
  );
  const unreviewed = groups
    .filter((g) => !kinds.has(g.id))
    .map((g) => ({
      groupId: g.id,
      files: g.files.length,
      lines: g.changedLines,
      reason: unreviewedReason(
        records.state,
        roundTasks.filter((t) => t.groupId === g.id),
      ),
    }));
  let hunks: CoverageRound["hunks"];
  if (round.find) {
    const verdicts = new Map<string, string>();
    for (const t of round.find.tasks) {
      for (const e of t.ledger.entries) {
        const prev = verdicts.get(e.hunkId);
        if (prev === "findings" || (prev === "sound" && e.verdict === "missing")) continue;
        verdicts.set(e.hunkId, e.verdict);
      }
    }
    const count = (v: string) => [...verdicts.values()].filter((x) => x === v).length;
    hunks = {
      total: verdicts.size,
      sound: count("sound"),
      findings: count("findings"),
      missing: count("missing"),
    };
  }
  const areas =
    finderTemplate(records.state.request) === "checklist" && round.find
      ? areasOf(records, round, round.find)
      : undefined;
  const moreCalls = round.calls.filter((c) => /^find-.*-more\d+$/.test(c.key)).length;
  const continuationCalls = round.find?.tasks.some((t) => t.continuation)
    ? round.find.tasks.reduce((n, t) => n + (t.continuation?.calls ?? 0), 0)
    : moreCalls;
  return {
    round: round.round,
    complete: round.find !== undefined,
    groups: groups.length,
    files: new Set(groups.flatMap((g) => g.files)).size,
    lines: groups.reduce((n, g) => n + g.changedLines, 0),
    reviewed,
    unreviewed,
    ...(hunks ? { hunks } : {}),
    ...(areas ? { areas } : {}),
    continuations: {
      calls: continuationCalls,
      skipped: round.find?.tasks.filter((t) => t.continuation?.skipped).length ?? 0,
    },
  };
}

/**
 * The review areas of a round under the checklist template: for each area,
 * the hunks a reviewer listed it for, the findings reviewers raised in it,
 * and the round's findings in it that are confirmed or fixed.
 */
function areasOf(
  records: CoverageRecords,
  round: CoverageRoundRecords,
  find: FindOutput,
): NonNullable<CoverageRound["areas"]> {
  const hunkAreas = new Map<string, Set<string>>();
  const sound = new Map<string, { file: string; stated: boolean }>();
  for (const t of find.tasks) {
    for (const e of t.ledger.entries) {
      const set = hunkAreas.get(e.hunkId) ?? new Set<string>();
      for (const a of e.areas ?? []) set.add(a);
      hunkAreas.set(e.hunkId, set);
      if (e.verdict === "sound") {
        const prev = sound.get(e.hunkId);
        sound.set(e.hunkId, {
          file: e.file,
          stated: (prev?.stated ?? false) || (e.areas ?? []).length > 0,
        });
      }
    }
  }
  const raised = find.tasks.flatMap((t) => t.findings.map((f) => f.category));
  const confirmed = records.findings
    .filter((f) => f.round === round.round && (f.verdict === "confirmed" || f.verdict === "fixed"))
    .map((f) => f.category);
  const list = REVIEW_AREAS.map((area) => ({
    area,
    hunks: [...hunkAreas.values()].filter((set) => set.has(area)).length,
    findings: raised.filter((c) => c === area).length,
    confirmed: confirmed.filter((c) => c === area).length,
  })).filter((a) => a.hunks + a.findings + a.confirmed > 0);
  const soundNoArea = [...sound.values()].filter((h) => !h.stated && holdsCode(h.file)).length;
  return { list, soundNoArea };
}

function flowsOf(records: CoverageRecords): CoverageFlow[] {
  const first = records.rounds.find((r) => r.round === 1);
  const changed = [...new Set((first?.groups ?? []).flatMap((g) => g.files))];
  const finished = first ? finishedReviewers(records, first, first.groups ?? []) : [];
  const findTasks = first?.find?.tasks ?? [];
  const named = (records.state.request.flowReviews ?? []).map((f) => ({
    flow: f,
    source: "request" as const,
    entities: [] as string[],
  }));
  const derived = (records.state.derivedFlows?.flows ?? []).map((f) => ({
    flow: f,
    source: "derived" as const,
    entities: f.entities.map((e) => `${e.kind} ${e.name}`),
  }));
  return [...named, ...derived].map(({ flow, source, entities }) => {
    const prefix = `flow-${flow.id}-`;
    return {
      id: flow.id,
      title: flow.title,
      source,
      entities,
      files: changed.filter(
        (file) =>
          flow.files.some((p) => p === file || matchesGlob(file, p)) &&
          !matchesAny(file, WHOLE_PROJECT_EXCLUDES),
      ).length,
      ran: finished.some((r) => r.key.startsWith(prefix)),
      diffOmitted: findTasks.some((t) => t.key.startsWith(prefix) && t.diffOmitted === true),
    };
  });
}

/**
 * The disprovers' scripts, by the engine's rerun at the tip in the latest
 * verification record of each finding (`rerunOutcome()`). A record whose
 * verdict rests on a script but has no rerun, and a finding whose verdict
 * rests on a script but has no record, count as not run.
 */
function scriptChecksOf(records: CoverageRecords): CoverageCandidates["scriptChecks"] {
  const latest = new Map<string, CoverageVerifyRecord>();
  for (const r of [...records.rounds].sort((a, b) => a.round - b.round)) {
    for (const v of r.verify ?? []) latest.set(v.findingId, v);
  }
  const out = { total: 0, reproduced: 0, clean: 0, failed: 0, notRun: 0 };
  for (const v of latest.values()) {
    const run = v.tipRun;
    if (!run) {
      if (v.decision?.verification !== "script") continue;
      out.total += 1;
      out.notRun += 1;
      continue;
    }
    out.total += 1;
    const outcome = rerunOutcome({
      exitCode: run.exitCode,
      timedOut: run.timedOut ?? false,
      output: run.output ?? "",
      ...(run.notStarted !== undefined ? { notStarted: run.notStarted } : {}),
      ...(run.signal !== undefined ? { signal: run.signal } : {}),
      ...(run.environmentError !== undefined ? { environmentError: run.environmentError } : {}),
    });
    if (outcome === "not_run") out.notRun += 1;
    else out[outcome] += 1;
  }
  for (const f of records.findings) {
    if (f.verification === "script" && !f.duplicateOf && !latest.has(f.id)) {
      out.total += 1;
      out.notRun += 1;
    }
  }
  return out;
}

/** What the run's verdicts rest on (`evidenceKindOf()`). */
function evidenceOf(findings: readonly Finding[]): CoverageCandidates["evidence"] {
  const out = { executed: 0, staticScript: 0, reading: 0 };
  for (const f of findings) {
    const kind = evidenceKindOf(f);
    if (kind === "executed") out.executed += 1;
    else if (kind === "static-script") out.staticScript += 1;
    else if (kind === "reading") out.reading += 1;
  }
  return out;
}

function candidatesOf(records: CoverageRecords): CoverageCandidates {
  const fs = records.findings;
  const sum = (m: CoverageMerge | undefined) =>
    Object.values(m?.raisedByVendor ?? {}).reduce((n, v) => n + v, 0);
  const pending = fs.filter((f) => f.verdict === "pending");
  const count = (p: (f: Finding) => boolean) => fs.filter(p).length;
  return {
    raised: records.rounds.reduce((n, r) => n + sum(r.merge) + sum(r.sweep), 0),
    merged: records.rounds.reduce(
      (n, r) => n + (r.merge?.duplicates?.length ?? 0) + (r.sweep?.duplicates?.length ?? 0),
      0,
    ),
    findings: fs.length,
    clusters: new Set(fs.flatMap((f) => (f.duplicateOf ? [f.duplicateOf] : []))).size,
    clusterMembers: count((f) => f.duplicateOf !== undefined),
    verified: count((f) => ["confirmed", "fixed", "disproved"].includes(f.verdict)),
    scriptChecks: scriptChecksOf(records),
    evidence: evidenceOf(fs),
    confirmed: count((f) => f.verdict === "confirmed"),
    fixed: count((f) => f.verdict === "fixed"),
    disproved: count((f) => f.verdict === "disproved"),
    waived: count((f) => f.verdict === "waived"),
    belowFloor: pending.filter((f) => f.unverifiedReason === "below_verify_floor").length,
    triageDeclined: pending.filter((f) => f.unverifiedReason === "triage_declined").length,
    unverified: pending.filter(
      (f) => !f.unverifiedReason && !f.intentQuestion && f.followUpReason === undefined,
    ).length,
    intentQuestions: pending.filter((f) => f.intentQuestion !== undefined).length,
    followUps: pending.filter((f) => f.followUpReason !== undefined && !f.intentQuestion).length,
    uncheckedAtP2: pending.filter((f) => f.severity === "P1" || f.severity === "P2").length,
  };
}

function skippedOf(
  records: CoverageRecords,
  rounds: readonly CoverageRound[],
  flows: readonly CoverageFlow[],
  candidates: CoverageCandidates,
): CoverageSkip[] {
  const { state } = records;
  const out: CoverageSkip[] = [];
  for (const r of rounds) {
    const at = rounds.length > 1 ? ` in round ${r.round}` : "";
    const question = r.reviewed.find((k) => k.kind === "question");
    if (question) {
      out.push({
        kind: "yield_rule",
        // A lean thorough run keeps its reviewer tier for these groups.
        reason: `${plural(question.groups, "group")} of only tests, config, or docs${at} got one focused question${isLeanThorough(state.request) ? "" : " at the medium tier at most"}, not the full brief (yield rules).`,
      });
    }
    if (r.continuations.skipped > 0) {
      out.push({
        kind: "yield_rule",
        reason: `${plural(r.continuations.skipped, "reviewer")}${at} didn't continue, because the first pass found no product bug at P3 or above (yield rules).`,
      });
    }
    const sweep = records.rounds.find((x) => x.round === r.round)?.sweep;
    if (sweep?.skipped) {
      const reason = sweep.reason ?? "The sweep didn't run.";
      out.push({
        kind: /context window/.test(reason)
          ? "context"
          : /yield rules/.test(reason)
            ? "yield_rule"
            : "not_needed",
        reason: rounds.length > 1 ? `Round ${r.round}: ${reason}` : reason,
      });
    }
  }
  for (const f of flows) {
    if (f.diffOmitted) {
      out.push({
        kind: "context",
        reason: `The diff of flow ${f.id} didn't fit the prompt, so its reviewer read the diff with Git.`,
      });
    }
  }
  for (const note of state.derivedFlows?.notes ?? []) {
    if (/past the cap/.test(note)) out.push({ kind: "cap", reason: note });
  }
  if (candidates.belowFloor > 0) {
    out.push({
      kind: "cap",
      reason: `${plural(candidates.belowFloor, "finding")} below the verification floor (${state.request.verifyFloor ?? "none"}) got no disprover.`,
    });
  }
  if (candidates.triageDeclined) {
    const declined = records.findings.filter(
      (f) => f.verdict === "pending" && f.unverifiedReason === "triage_declined",
    );
    const bases = TriageDeclineBasisSchema.options.flatMap((basis) => {
      const n = declined.filter((f) => f.triageDecline?.basis === basis).length;
      return n > 0 ? [`${n} ${TRIAGE_DECLINE_BASIS_TEXT[basis]}`] : [];
    });
    out.push({
      kind: "cap",
      reason: `${plural(candidates.triageDeclined, "finding")} below the verification floor ${candidates.triageDeclined === 1 ? "was" : "were"} declined by a P3 triage call: ${bases.join(", ")}. No disprover checked ${candidates.triageDeclined === 1 ? "it" : "them"}.`,
    });
  }
  const failed = (state.tasks ?? []).filter((t) => t.state === "failed");
  if (failed.length > 0) {
    out.push({
      kind: "failed",
      reason: `${plural(failed.length, "agent call")} failed: ${failed.map((t) => t.label).join(", ")}.`,
    });
  }
  if (state.decision?.kind === "budget") {
    out.push({ kind: "budget", reason: state.decision.message });
  } else if (state.stopReason === "stopped_after_stage") {
    out.push({
      kind: "stop_after",
      reason: `The run ended after the ${state.request.stopAfter ?? state.stage} stage of round 1, as the request asked, so no later stage ran.`,
    });
  } else if (state.status === "cancelled" || state.status === "failed") {
    out.push({
      kind: "stopped",
      reason: `The run ${state.status === "cancelled" ? "was cancelled" : "failed"} during the ${state.stage} stage of round ${state.round}.`,
    });
  } else if (state.status !== "finished" && state.status !== "waiting_decision") {
    out.push({
      kind: "stopped",
      reason: `The run is ${state.status}, at the ${state.stage} stage of round ${state.round}.`,
    });
  }
  return out;
}

/**
 * The outcome of the run. A confirmed finding above `nit` that no fix closed
 * is a finding for a person, whatever the stop reason says: a read-only run
 * saved before the `findings_reported` stop reason stopped clean with them.
 */
function outcomeOf(
  state: RunState,
  findings: readonly Finding[],
  withheld: readonly string[],
): CoverageStatement["outcome"] {
  const left = findings.some((f) => f.verdict === "confirmed" && f.severity !== "nit");
  if (state.status === "finished" && state.stopReason && CLEAN_STOPS.includes(state.stopReason)) {
    if (left) return "findings";
    return withheld.length > 0 ? "clean_withheld" : "clean";
  }
  if (state.status === "waiting_decision") {
    return state.decision?.kind === "budget" ? "incomplete" : "findings";
  }
  if (state.status !== "finished" || state.stopReason === "stopped_after_stage") {
    return "incomplete";
  }
  return "findings";
}

function withheldOf(
  records: CoverageRecords,
  first: CoverageRound | undefined,
  flows: readonly CoverageFlow[],
  candidates: CoverageCandidates,
): string[] {
  const out: string[] = [];
  const { state } = records;
  if (first && first.unreviewed.length > 0) {
    out.push(`${plural(first.unreviewed.length, "file group")} had no reviewer that finished.`);
  }
  if (first && first.groups > 1 && !flows.some((f) => f.ran)) {
    const shared = state.derivedFlows?.flows ?? [];
    if (shared.length > 0) {
      const entities = uniqueSorted(
        shared.flatMap((f) => f.entities.map((e) => `${e.kind} ${e.name}`)),
      );
      out.push(
        `Two or more changed files write the same state (${entities.join(", ")}), and no flow reviewer ran.`,
      );
    } else if (!state.derivedFlows && flows.length === 0) {
      out.push(
        "No flow reviewer ran, and the run didn't derive flows from shared state, so no reviewer followed state across files.",
      );
    }
  }
  if (first && first.lines >= LARGE_CHANGE_LINES && candidates.raised === 0) {
    out.push(
      `A change of ${first.lines.toLocaleString("en-US")} changed lines produced no candidates, which more often means a shallow review than a flawless change.`,
    );
  }
  if (candidates.uncheckedAtP2 > 0) {
    out.push(
      `${plural(candidates.uncheckedAtP2, "finding")} at P1 or P2 ${candidates.uncheckedAtP2 === 1 ? "has" : "have"} no verdict.`,
    );
  }
  return out;
}

/**
 * What the run says about behavior. Only a verdict that rests on an executed
 * check ran the changed code; a static script reads source text, and a rerun
 * that failed or didn't run is no evidence, so no line claims more.
 */
function behaviorLine(c: CoverageCandidates): string {
  const e = c.evidence;
  const verdicts = e.executed + e.staticScript + e.reading;
  if (e.executed > 0) {
    return `Behavior: ${e.executed} of ${plural(verdicts, "verdict")} rest on an executed check that ran the changed code; the others rest on a static script or code reading. No test suite ran the change for this review.`;
  }
  if (c.scriptChecks.total > 0 || e.staticScript > 0) {
    return "Behavior: no executed check ran the change for this review; every verdict rests on a static script or code reading.";
  }
  return "Behavior: no executed check ran the change for this review; every verdict came from reading code.";
}

/**
 * What the disprovers couldn't run because their checkouts, or only the base
 * checkout, had no installed dependencies, or nothing when every round's
 * checkouts had them.
 */
function dependenciesLine(rounds: readonly CoverageRoundRecords[]): string[] {
  const environments = rounds.map((r) => r.scriptEnvironment);
  const none = environments.filter((e) => e?.kind === "none");
  if (none.length > 0) {
    const why = none.some((e) => e?.setupFailed)
      ? "the repository's setup commands failed, so the disprovers' checkouts had no installed dependencies"
      : "the disprovers' checkouts had no installed dependencies and no setup commands";
    return [
      `Dependencies: ${why}, so no script or test could run code that needs the project's packages or its test runner; only code that runs on the language's runtime alone could be executed.`,
    ];
  }
  if (environments.some((e) => e?.baseSetupFailed)) {
    return [
      "Dependencies: the repository's setup commands failed in the base checkout, so no check at the base could run code that needs the project's packages, and the engine's reruns there counted as not run; checks at the tip had the dependencies.",
    ];
  }
  return [];
}

function notCheckedOf(
  state: RunState,
  first: CoverageRound | undefined,
  excluded: number,
  candidates: CoverageCandidates,
  rounds: readonly CoverageRoundRecords[] = [],
): string[] {
  const out = [
    behaviorLine(candidates),
    ...dependenciesLine(rounds),
    "Runtime: the configuration, data, services, and deployment that the code meets when it runs.",
  ];
  if (state.request.scope !== "whole") {
    out.push("Files outside the diff, except as context that a reviewer chose to read.");
  }
  if (excluded > 0) out.push(`${plural(excluded, "changed file")} that exclude globs left out.`);
  if (!state.request.intent) {
    out.push(
      "Intent: the run had no statement of intent, so reviewers judged the code by its own comments and tests.",
    );
  }
  if (first?.hunks && first.hunks.missing > 0) {
    out.push(
      `${plural(first.hunks.missing, "diff hunk")} came back from the reviewers with no verdict.`,
    );
  }
  return out;
}

function summaryOf(
  state: RunState,
  outcome: CoverageStatement["outcome"],
  first: CoverageRound | undefined,
  flows: readonly CoverageFlow[],
  c: CoverageCandidates,
): string {
  const reviewedGroups = first?.reviewed.reduce((n, r) => n + r.groups, 0) ?? 0;
  const ran = flows.filter((f) => f.ran).length;
  const scope = first
    ? `Reviewed ${reviewedGroups} of ${plural(first.groups, "file group")} (${plural(first.files, "file")}, ${plural(first.lines, "changed line")})${ran > 0 ? ` and ${plural(ran, "flow")}` : ""}`
    : "Reviewed no file group";
  const pending = c.findings - c.verified - c.waived;
  const tally = `raised ${plural(c.raised, "candidate")}: ${c.confirmed + c.fixed} confirmed${c.fixed > 0 ? ` (${c.fixed} fixed)` : ""}, ${c.disproved} disproved, ${pending} without a verdict`;
  const head = `${scope} at the ${runDepth(state.request)} depth in ${plural(state.round, "round")}, and ${tally}.`;
  switch (outcome) {
    case "clean":
      return `${head} No confirmed finding is left in what the run checked; it didn't check behavior or runtime.`;
    case "clean_withheld":
      return `${head} No confirmed finding is left, but the run doesn't call the change clean; see why.`;
    case "findings":
      return `${head} The run ended with findings for a person.`;
    case "incomplete":
      return `${head} The run didn't check everything it planned.`;
  }
}

/** The coverage statement of a run, from its records. */
export function buildCoverageStatement(records: CoverageRecords): CoverageStatement {
  const { state } = records;
  const rounds = [...records.rounds]
    .sort((a, b) => a.round - b.round)
    .map((r) => roundCoverage(records, r));
  const first = rounds.find((r) => r.round === 1);
  const flows = flowsOf(records);
  const candidates = candidatesOf(records);
  const excluded = records.rounds.find((r) => r.round === 1)?.excluded ?? [];
  const clean =
    state.status === "finished" &&
    state.stopReason !== null &&
    CLEAN_STOPS.includes(state.stopReason);
  const withheld = clean ? withheldOf(records, first, flows, candidates) : [];
  const outcome = outcomeOf(state, records.findings, withheld);
  const rules = yieldRules(state.request);
  const shape = thoroughShape(state.request);
  return {
    runId: state.id,
    outcome,
    summary: summaryOf(state, outcome, first, flows, candidates),
    settings: {
      depth: runDepth(state.request),
      ...(shape ? { thoroughShape: shape } : {}),
      profile: state.profile,
      modelTier: state.request.modelTier ?? null,
      verifyFloor: state.request.verifyFloor ?? null,
      readOnly: state.request.readOnly,
      wholeProject: state.request.scope === "whole",
      rounds: state.round,
      yieldRulesOff: YIELD_RULE_NAMES.filter((name) => !rules[name]),
      finderTemplate: finderTemplate(state.request),
      ...(finderPasses(state.request) === 2 ? { finderPasses: 2 as const } : {}),
      ...(state.request.accounts ? { accounts: state.request.accounts } : {}),
      ...(records.requirements && records.requirements.failed === undefined
        ? {
            requirements: {
              listed: records.requirements.requirements.length,
              dropped: records.requirements.dropped.length,
            },
          }
        : {}),
      roles: rolesOf(records),
    },
    intent: {
      supplied: state.request.intent !== undefined,
      source: state.request.intent?.source ?? null,
    },
    rounds,
    excluded,
    flows,
    flowNotes: state.derivedFlows?.notes ?? [],
    skipped: skippedOf(records, rounds, flows, candidates),
    candidates,
    cleanWithheld: withheld,
    notChecked: notCheckedOf(state, first, excluded.length, candidates, records.rounds),
    isolation: {
      ...(state.isolation ? { run: state.isolation } : {}),
      ...(records.reroutes?.length ? { reroutes: records.reroutes } : {}),
    },
  };
}
