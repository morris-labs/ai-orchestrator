// The release ready step: the last step of a build, after the review run
// reported the diff clean. It runs these parts in order, and each saves its
// result in the build's `release/` directory before the next one starts, so
// a restarted engine continues from the last finished part:
//
// 0. The fresh-clone check (`release/fresh-clone.json`, see
//    `fresh-clone.ts`): the build branch must install, start, build, and
//    pass its gate commands from an empty clone, and each `command`
//    criterion's proof must pass there. A failure goes to a Developer fix
//    call, as the final gate's does, and escalates past `FRESH_CLONE_FIXES`.
//    The check passed at harden too, but the review's fixes came after it, so
//    release ready runs it again with records of its own.
//    Then the brief tests run again on the final branch, after the review's
//    fixes (`release/brief-tests.json`, see `briefTestsGate()`), with the
//    same Developer fix path.
// 1. The criteria trace (`release/trace.json`): every test and UI check
//    criterion needs a locked test that passes in the worktree. A test
//    criterion's locked test passed the red check in tests first, and a UI
//    check criterion's passed the UI check at harden. A build that an older
//    engine started can have a UI check criterion that no locked test names,
//    so first the UI check (see `ui-check.ts`) locks a passing test for each
//    such one. Each `command` criterion traces to its proof in the fresh-clone
//    check. A criterion that no locked test or proof shows also gets the
//    tests that the engine's records list for it and that mention its ID,
//    run once (see `park.ts`). A criterion that a `park` resolution named
//    is parked when one of those tests passes, or when the owner parked it,
//    and the trace passes without it. The UI check skips parked criteria.
//    Each run of the trace, pass or fail, saves `release/trace-run.json`.
// 2. The Scribe (`release/scribe.json`): the decision records, the glossary
//    entries, and the changelog entry, committed on the build branch, and the
//    pull request's title and description.
// 3. The final gate (`release/gate.json`, saved only when it passes): the
//    plan's full test, type check, and lint commands, on the build branch
//    with the Scribe's record. CI runs the same commands with no base to
//    compare against, so the final gate doesn't excuse a failure that the
//    base already had, as the earlier gates do: only a flaky test from the
//    baseline doesn't fail it. A failure goes to a Developer call with the
//    gate's report, at most `FINAL_GATE_FIXES` times
//    (`release/gate-fixes.json`), and the gate runs again after each one.
//    The call may also change the files that an inherited failure names. A
//    failure past that escalates, and the escalation names the inherited
//    failures. Only the owner can accept them, with a resolution that
//    changes the scope; the gate then excuses the baseline's failures, and
//    the pull request lists them as known failing tests. The gate also runs
//    the test of each bug that harden found in use, by its own command,
//    because the plan's commands can leave it out. Such a failure takes the
//    same fix calls, and the escalation names the bugs, which only the owner
//    can accept as known.
// 4. The pull request description (`release/pull-request.md`): the Scribe's
//    text, with the criteria, the owner checks, the known failing tests that
//    still fail, the known failing tests that the build fixed, and the flaky
//    tests, which the engine adds.
// 5. The push answer in the build plan. Without one, the build stops at an
//    escalation for the owner. With `false`, the branch stays local. With
//    `true`, the push waits while a parked criterion has no acceptance from
//    the owner: the step escalates to the owner, who accepts each one with
//    a resolution that changes the scope, or retries after an engine fix,
//    which reruns the trace.
// 6. The push and CI loop: the build's review run pushes the build branch,
//    opens the pull request, and fixes failing checks with the Developer
//    seat. It never pushes the default branch and never merges. A retry
//    after the loop ended without a clean pull request, or was cancelled,
//    sets the run aside and starts a new one, which reviews the diff again
//    before it pushes.
//
// The build then ends release ready, with a digest for the Project manager
// in `digests/release-ready.md`. The digest lists the parked criteria first,
// under "Unproven criteria", as the pull request description does, then the
// criteria and the usage by seat and step.
//
// The single-session flow writes no locked tests and has no Scribe, so it
// skips the criteria trace and the Scribe: the pull request lists the
// criteria as the plan states them, under the plan's title.
import { readFile, readdir, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  BuildCriterion,
  CoverageStatement,
  Escalation,
  EscalationResolve,
  Finding,
  RunState,
  StopReason,
} from "@aio/contracts";
import { coverageLines, stopReasonText, waitsForPerson } from "@aio/contracts";
import { RunCancelled, describeError } from "../../calls/index.js";
import { isKnownFailure, legacyFailureLine, type GateCommandResult } from "../../gate/gate.js";
import { untrusted } from "../../prompts/templates.js";
import {
  baselineCheck,
  commandKey,
  loadBaseline,
  quarantine,
  testFailures,
  newBaselineLines,
  type BaselineTests,
  type TestBaseline,
} from "../baseline.js";
import { namedPaths } from "../paths.js";
import { TRACE_RUN_FILE, evidenceTests, testKey, type TracedTest } from "../park.js";
import { acceptedCriteria, isParkAcceptance, parkedCriteria, type Park } from "../parked.js";
import type { BuildContext, ReviewRuns } from "../context.js";
import { escalationForCallError } from "../escalations.js";
import {
  freshCloneFiles,
  freshCloneGate,
  freshCloneLine,
  nextFreshCloneFixRound,
  type FreshCloneRecord,
} from "../fresh-clone.js";
import {
  LOCKED_FORMAT_NOTE,
  gateReport,
  listedPassed,
  outsideWritable,
  runTaskGate,
  type TaskGateResult,
} from "../gate.js";
import { runListedTest } from "../test-command.js";
import { writablePaths, type RoleTask } from "../roles/index.js";
import { stepGrants } from "../step-files.js";
import { readTestLock } from "../test-lock.js";
import { developerFix } from "../fix-call.js";
import { reportProjectManagerUsage, type TranscriptUsage } from "../pm-usage.js";
import { seatStepTable, usageBySeatAndStep, type SeatStepUsage } from "../usage-history.js";
import { CLEAN_REVIEW, REVIEW_POLL_MS, ensureRun, reopenRun } from "./review.js";
import type { StepCapabilities, StepOutcome } from "./types.js";
import { reopenUiCheck, runUiCheck } from "./ui-check.js";
import { briefTestsGate, briefTestsLine, reopenBriefTestsGate } from "./brief-tests.js";
import { acceptBugs, bugTests, knownBugsSection, removeKnownBugs, useLines } from "./harden-use.js";
import { stopLeftovers } from "../../process/strays.js";

/** The seat that writes the record. */
export const SCRIBE = "scribe";

/** The release ready files, relative to the build directory. */
export const RELEASE_FILES = {
  trace: "release/trace.json",
  scribe: "release/scribe.json",
  gate: "release/gate.json",
  gateFixes: "release/gate-fixes.json",
  pullRequest: "release/pull-request.md",
  push: "release/push.json",
  digest: "digests/release-ready.md",
} as const;

/** One criterion in the trace. */
export interface TracedCriterion {
  id: string;
  verification: BuildCriterion["verification"];
  /**
   * The locked tests that name the criterion, each with whether it passed.
   * For a criterion that they don't show, also the other tests that the
   * engine's records list for it and that mention its ID, with `locked`
   * set to `false`.
   */
  tests: TracedTest[];
  /** A `command` criterion's proof, as the fresh-clone check ran it. */
  proof?: { command: string; passed: boolean; reason?: string };
  /** True when at least one of its locked tests, or its proof, passed. */
  passed: boolean;
  /**
   * The park that stands in for the proof: the escalation whose resolution
   * parked the criterion, and who parked it. Absent for a traced criterion,
   * and in a trace that an engine from before parking saved.
   */
  parked?: { escalation: string; by: Park["by"]; defectNote?: string };
}

/** The criteria trace, as `release/trace.json` saves it. */
export interface TraceRecord {
  /** True when each criterion passed or is parked. */
  passed: boolean;
  criteria: TracedCriterion[];
}

/** The Scribe's part, as `release/scribe.json` saves it. */
export interface ScribeRecord {
  /** The worktree's `HEAD` before the Scribe started. */
  start: string;
  /**
   * The worktree's `HEAD` when the Scribe's turn began. Message turns can
   * commit while the call waits for the seat, so the Scribe's changes are
   * the ones since this commit.
   */
  turn?: string;
  callKey: string;
  answer?: { vendor: string; model: string; output: Record<string, unknown> };
  /** Changed files outside the Scribe's paths, which the engine put back. */
  outside?: string[];
  /** The record commit, or `null` when the Scribe changed nothing. */
  commit?: string | null;
  title?: string;
  body?: string;
}

type DoneScribe = ScribeRecord & { commit: string | null; title: string; body: string };

/** The final gate's outcome, as `release/gate.json` saves it. */
export interface FinalGateRecord {
  passed: true;
  /** The test failure lines that the final gate's runs still showed, by command. */
  failing: BaselineTests[];
}

/** The most Developer calls that try to fix a failing final gate before the step escalates. */
export const FINAL_GATE_FIXES = 2;

/** The final gate's fix calls, as `release/gate-fixes.json` saves them. */
interface GateFixes {
  /** Counts the escalations that a final gate failure resolved, so each round's call keys differ. */
  round: number;
  /** The fix calls this round started. */
  attempts: number;
}

/** The push and CI loop's outcome, as `release/push.json` saves it. */
export interface PushRecord {
  runId: string;
  prNumber: number | null;
  prUrl: string | null;
  stopReason: StopReason | null;
}

/** True when the build runs the single-session flow, which has no locked tests and no Scribe. */
function singleSession(ctx: BuildContext): boolean {
  return ctx.plan.flow === "single_session";
}

/**
 * The record part of a single-session build, which has no Scribe: no record
 * commit, and the plan's title for the pull request.
 */
async function planRecord(ctx: BuildContext): Promise<DoneScribe> {
  return {
    start: await ctx.worktree.head(),
    callKey: "",
    commit: null,
    title: ctx.plan.title,
    body: `${ctx.plan.title}. The build ran the single-session flow: one Developer session wrote the change, and one review run checked it.`,
  };
}

/**
 * What release ready does for a plan: the pull request's checklist hands the
 * owner checks to the owner, and the fresh-clone check runs the `command`
 * criteria's proofs on the final branch, which the criteria trace records.
 * Harden proves the UI check criteria.
 */
export const CAPABILITIES: StepCapabilities = {
  proves: { pipeline: ["owner", "command"], single_session: ["owner", "command"] },
};

/** The criteria that a test or a UI check verifies. */
function checkedCriteria(ctx: BuildContext): BuildCriterion[] {
  return ctx.plan.criteria.filter((c) => c.verification === "test" || c.verification === "ui");
}

/**
 * Runs a per-test command once in the worktree with `runListedTest()`, so
 * a run of no tests doesn't count as a pass. `results` keeps each
 * command's result for the next test that shares it.
 */
async function runOnce(
  ctx: BuildContext,
  results: Map<string, boolean>,
  command: string,
): Promise<boolean> {
  let passed = results.get(command);
  if (passed === undefined) {
    const run = await runListedTest(command, ctx.plan.commands, {
      repoPath: ctx.worktree.path,
      shell: ctx.services.shell,
      signal: ctx.signal,
    });
    passed = run.passed;
    results.set(command, passed);
  }
  return passed;
}

/** Runs `work`, then deletes the files that it left untracked in the worktree. */
async function tidy<T>(ctx: BuildContext, work: () => Promise<T>): Promise<T> {
  const before = new Set(await ctx.worktree.untracked());
  const result = await work();
  const leftovers = (await ctx.worktree.untracked()).filter((path) => !before.has(path));
  await ctx.worktree.remove(leftovers);
  return result;
}

/**
 * Traces each test and UI check criterion to the locked tests that name it,
 * and runs each of those tests' commands once in the worktree.
 */
async function traceCriteria(
  ctx: BuildContext,
  results: Map<string, boolean>,
): Promise<TracedCriterion[]> {
  const locked = (await readTestLock(ctx.store))?.tests ?? [];
  const criteria: TracedCriterion[] = [];
  for (const criterion of checkedCriteria(ctx)) {
    const tests: TracedTest[] = [];
    for (const test of locked.filter((t) => t.criterion === criterion.id)) {
      tests.push({ ...test, passed: await runOnce(ctx, results, test.command) });
    }
    criteria.push({
      id: criterion.id,
      verification: criterion.verification,
      tests,
      passed: tests.some((t) => t.passed),
    });
  }
  return criteria;
}

/**
 * Adds to each criterion that no locked test or proof shows the other
 * tests that the engine's records list for it and that mention its ID,
 * each run once. They prove nothing on their own: they are the evidence
 * that a park needs.
 */
async function addEvidence(
  ctx: BuildContext,
  criteria: readonly TracedCriterion[],
  results: Map<string, boolean>,
): Promise<void> {
  for (const c of criteria.filter((c) => !c.passed)) {
    for (const test of await evidenceTests(ctx, c.id, new Set(c.tests.map(testKey)))) {
      c.tests.push({ ...test, passed: await runOnce(ctx, results, test.command), locked: false });
    }
  }
}

/**
 * Marks each criterion that no locked test or proof shows and that a park
 * names as parked, when a test that mentions it passes or the owner parked it.
 */
function applyParks(criteria: readonly TracedCriterion[], parks: ReadonlyMap<string, Park>): void {
  for (const c of criteria) {
    const park = parks.get(c.id);
    if (c.passed || !park) continue;
    if (park.by !== "owner" && !c.tests.some((t) => t.passed)) continue;
    c.parked = {
      escalation: park.escalation,
      by: park.by,
      ...(park.defectNote ? { defectNote: park.defectNote } : {}),
    };
  }
}

/** The parked criteria of the trace that the owner hasn't accepted. */
function unacceptedParks(ctx: BuildContext, trace: TraceRecord): string[] {
  const accepted = acceptedCriteria(ctx.state.escalations);
  return trace.criteria.filter((c) => c.parked && !accepted.has(c.id)).map((c) => c.id);
}

/**
 * The `command` criteria in the trace: each with its proof's step in the
 * fresh-clone check's record. A criterion whose proof didn't run fails.
 */
function traceProofs(ctx: BuildContext, fresh: FreshCloneRecord | null): TracedCriterion[] {
  return ctx.plan.criteria
    .filter((c) => c.verification === "command")
    .map((c) => {
      const step = fresh?.steps.find((s) => s.stage === "proof" && s.criterion === c.id);
      const passed = step?.passed ?? false;
      const reason = step
        ? step.reason
        : "The fresh-clone check didn't run this criterion's proof.";
      return {
        id: c.id,
        verification: c.verification,
        tests: [],
        proof: { command: c.proof?.command ?? "", passed, ...(reason ? { reason } : {}) },
        passed,
      };
    });
}

function traceLine(c: TracedCriterion, parks: ReadonlyMap<string, Park>): string {
  const park = parks.get(c.id);
  const parked =
    park && !c.parked && !c.passed
      ? ` It was parked at ${park.escalation}, but no test that mentions it passes, so the park doesn't stand.`
      : "";
  const tests = c.tests.map(
    (t) =>
      `"${t.name}" in ${t.file} ${t.passed ? "passes" : "fails"}${t.locked === false ? " (not locked)" : ""}`,
  );
  if (c.proof) {
    const proof = `\`${c.proof.command}\` ${c.proof.passed ? "passes" : "fails"} in a fresh clone${c.proof.reason ? `. ${c.proof.reason}` : ""}`;
    return `- ${c.id} (${c.verification}): ${[proof, ...tests].join("; ")}.${parked}`;
  }
  if (!c.tests.some((t) => t.locked !== false)) {
    const others = tests.length > 0 ? ` Other tests that mention it: ${tests.join("; ")}.` : "";
    return `- ${c.id} (${c.verification}): no locked test names this criterion, so nothing shows that it holds.${others}${parked}`;
  }
  return `- ${c.id} (${c.verification}): ${tests.join("; ")}.${parked}`;
}

/** Who parked a criterion, in words. */
function parkedBy(by: Park["by"]): string {
  return by === "owner" ? "the owner" : "the Project manager";
}

/**
 * The parked criteria as checklist lines: each with its text, the
 * escalation that parked it, the tests that mention it and pass, and
 * whether the owner accepted it. `notes` adds the engine defect note.
 */
function unprovenLines(ctx: BuildContext, trace: TraceRecord, notes: boolean): string[] {
  const accepted = acceptedCriteria(ctx.state.escalations);
  const texts = new Map(ctx.plan.criteria.map((c) => [c.id, c.text]));
  return trace.criteria.flatMap((c) => {
    if (!c.parked) return [];
    const passing = c.tests.filter((t) => t.passed).map((t) => `\`${t.file}\` "${t.name}"`);
    const evidence =
      passing.length > 0
        ? `A test that mentions it passes: ${passing.join(", ")}.`
        : "The engine has no record of a passing test that mentions it.";
    const note =
      notes && c.parked.defectNote ? ` The engine defect note: \`${c.parked.defectNote}\`.` : "";
    const state = accepted.has(c.id)
      ? "The owner accepted it."
      : "It waits for the owner's acceptance.";
    return [
      `- [ ] ${c.id}: ${texts.get(c.id) ?? ""} Parked at ${c.parked.escalation} by ${parkedBy(c.parked.by)} for an engine defect.${note} ${evidence} ${state}`,
    ];
  });
}

/** The "Unproven criteria" section, or nothing when no criterion is parked. */
function unprovenSection(ctx: BuildContext, trace: TraceRecord, notes: boolean): string[] {
  const lines = unprovenLines(ctx, trace, notes);
  if (lines.length === 0) return [];
  return [
    "## Unproven criteria",
    "",
    "An engine defect kept the build from tracing these criteria to a locked test that passes, so the build parked them. Nothing the engine ran proves them. Check each one before you merge.",
    "",
    ...lines,
    "",
  ];
}

function scribeTask(ctx: BuildContext, ownedFiles: string[], context: string): RoleTask {
  return {
    id: "release",
    title: `Release record for ${ctx.plan.title}`,
    description:
      "Write the record of this build before its pull request: decision records, glossary entries, and a changelog entry, then the pull request's title and description.",
    repoPath: ctx.worktree.path,
    branch: ctx.state.branch,
    ownedFiles,
    criteria: ctx.plan.criteria.map((c) => ({ id: c.id, text: `${c.text} (${c.verification})` })),
    context,
  };
}

async function decisionFiles(ctx: BuildContext): Promise<string[]> {
  try {
    return (await readdir(ctx.store.path("decisions"))).sort().map((name) => `decisions/${name}`);
  } catch {
    return [];
  }
}

/** The owner checks of the plan: manual items for the pull request's checklist. */
function ownerChecks(ctx: BuildContext): BuildCriterion[] {
  return ctx.plan.criteria.filter((c) => c.verification === "owner");
}

/**
 * The baseline's known failing tests as lines: with `fixed: false`, the ones
 * that still failed in the final gate, and with `fixed: true`, the ones that
 * the build made pass.
 */
function knownFailingLines(baseline: TestBaseline, gate: FinalGateRecord, fixed = false): string[] {
  // A baseline that an earlier engine saved can hold a line's earlier form.
  const failing = new Set(
    gate.failing.flatMap((e) =>
      [...e.failures, ...e.failures.map(legacyFailureLine)].map((f) => `${commandKey(e)}\0${f}`),
    ),
  );
  return baseline.knownFailing.flatMap((entry) =>
    entry.failures
      .filter((failure) => failing.has(`${commandKey(entry)}\0${failure}`) !== fixed)
      .map((failure) => `\`${entry.command}\`: ${failure}`),
  );
}

function flakyLines(baseline: TestBaseline): string[] {
  return baseline.flaky.map((entry) => {
    const where =
      entry.source.at === "preflight"
        ? "at preflight"
        : entry.source.at === "release"
          ? "in the final gate before release"
          : `in the task gate of ${entry.source.taskId}, attempt ${entry.source.attempt}`;
    return `\`${entry.command}\`: ${entry.failure} (found ${where})`;
  });
}

async function scribeContext(ctx: BuildContext, baseline: TestBaseline): Promise<string> {
  const git = ctx.worktree.git;
  const commits = await git.run(["log", "--format=%h %s", `${ctx.state.base}..HEAD`]);
  const changed = await git.run(["diff", "--stat", ctx.state.base, "HEAD"]);
  const decisions = await decisionFiles(ctx);
  const owner = ownerChecks(ctx);
  const known = baseline.knownFailing.reduce((n, e) => n + e.failures.length, 0);
  const flaky = flakyLines(baseline);
  return [
    `The build's decision files, in ${ctx.store.dir}: ${decisions.length > 0 ? decisions.join(", ") : "none"}.`,
    `Owner checks: ${owner.length > 0 ? owner.map((c) => c.id).join(", ") : "none"}.`,
    `Known failing tests at the build's base: ${known}. Flaky tests: ${flaky.length}. The engine lists them in the pull request.`,
    "",
    "The build's commits and changed files:",
    "",
    untrusted(`${commits.trim()}\n\n${changed.trim()}`),
  ].join("\n");
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Runs the Scribe, or returns its saved part when it already finished. */
async function runScribe(ctx: BuildContext, baseline: TestBaseline): Promise<DoneScribe> {
  const path = ctx.store.path(RELEASE_FILES.scribe);
  let record = await ctx.store.readJson<ScribeRecord>(path);
  if (record?.commit !== undefined && record.title && record.body !== undefined) {
    return record as DoneScribe;
  }
  if (!record) {
    record = { start: await ctx.worktree.head(), callKey: "release-scribe" };
    await ctx.store.writeJson(path, record);
  }
  const scribe = record;
  const role = ctx.role(SCRIBE);
  const paths = writablePaths(role, scribeTask(ctx, [], ""));
  const outcome = await ctx.callSeat({
    seat: SCRIBE,
    key: record.callKey,
    step: "release_ready",
    task: scribeTask(ctx, paths, await scribeContext(ctx, baseline)),
    started: async () => {
      scribe.turn = await ctx.worktree.head();
      await ctx.store.writeJson(path, scribe);
    },
  });
  record.answer = { vendor: outcome.vendor, model: outcome.model, output: outcome.output };
  await ctx.store.writeJson(path, record);
  await ctx.calls.checkpoint();
  const from = record.turn ?? record.start;
  const outside = outsideWritable(await ctx.worktree.changedSince(from), paths);
  if (outside.length > 0) await ctx.worktree.restorePaths(from, outside);
  const commit = (await ctx.worktree.dirty())
    ? await ctx.worktree.commitAll(`docs: record ${ctx.plan.title}`)
    : null;
  const pr =
    typeof outcome.output.pullRequest === "object" && outcome.output.pullRequest !== null
      ? (outcome.output.pullRequest as Record<string, unknown>)
      : {};
  const done: DoneScribe = {
    ...record,
    outside,
    commit,
    title: text(pr.title) ?? ctx.plan.title,
    body: text(pr.body) ?? text(outcome.output.summary) ?? "",
  };
  await ctx.store.writeJson(path, done);
  return done;
}

/**
 * The build's review run findings that wait for a person: no vendor would
 * check them, or a disprover asked about intent, so the run ended clean
 * with follow-ups.
 */
async function reviewFollowUps(ctx: BuildContext): Promise<Finding[]> {
  const runs = ctx.services.reviews;
  const review = await ctx.store.readJson<{ runId: string }>(ctx.store.path("review", "run.json"));
  if (!runs || !review || !(await runs.get(review.runId))) return [];
  const pending = await runs.findings(review.runId, { verdict: "pending" });
  return pending.filter(waitsForPerson);
}

/**
 * The build's review run findings that it confirmed as nits and left
 * unfixed. By the review pipeline's design, a confirmed nit never goes to
 * the fixer and doesn't keep a run from ending clean, so the pull request
 * and the digest list them for the owner.
 */
async function reviewNits(ctx: BuildContext): Promise<Finding[]> {
  const runs = ctx.services.reviews;
  const review = await ctx.store.readJson<{ runId: string }>(ctx.store.path("review", "run.json"));
  if (!runs || !review || !(await runs.get(review.runId))) return [];
  const confirmed = await runs.findings(review.runId, { verdict: "confirmed" });
  return confirmed.filter((f) => f.severity === "nit" && f.fixCommit === undefined);
}

/** What the build's review run checked, or `null` when no run or statement is at hand. */
async function reviewCoverage(
  ctx: BuildContext,
): Promise<{ run: RunState; coverage: CoverageStatement } | null> {
  const runs = ctx.services.reviews;
  const review = await ctx.store.readJson<{ runId: string }>(ctx.store.path("review", "run.json"));
  if (!runs?.coverage || !review) return null;
  const run = await runs.get(review.runId);
  if (!run) return null;
  return { run, coverage: await runs.coverage(review.runId) };
}

/**
 * The coverage statement as Markdown: each line a bullet, and the lines
 * under a heading line nested under it.
 */
function coverageSection(review: { run: RunState; coverage: CoverageStatement }): string[] {
  return [
    "## Review coverage",
    "",
    `The build's review run \`${review.run.id}\` ended: ${stopReasonText(review.run.stopReason)}. This is what it checked.`,
    "",
    ...coverageLines(review.coverage).map((l) => (l.startsWith("- ") ? `  ${l}` : `- ${l}`)),
    "",
  ];
}

function nitLine(f: Finding): string {
  const where = f.file ? ` \`${f.file}${f.lines ? `:${f.lines[0]}-${f.lines[1]}` : ""}\`` : "";
  return `- [ ] ${f.id}${where}: ${f.title}`;
}

function followUpLine(f: Finding): string {
  const where = f.file ? ` \`${f.file}${f.lines ? `:${f.lines[0]}-${f.lines[1]}` : ""}\`` : "";
  return `- [ ] ${f.id} (${f.severity})${where}: ${f.title}. No vendor checked it: ${f.followUpReason ?? ""}`;
}

function intentQuestionLine(f: Finding): string {
  const where = f.file ? ` \`${f.file}${f.lines ? `:${f.lines[0]}-${f.lines[1]}` : ""}\`` : "";
  return `- [ ] ${f.id} (${f.severity})${where}: ${f.title}. ${f.intentQuestion ?? ""}`;
}

function bullets(lines: readonly string[], none: string): string[] {
  return lines.length === 0 ? [none] : lines.map((line) => `- ${line}`);
}

/** What harden's use of the product found, as lines of a list and as a section of known bugs. */
interface UseText {
  lines: readonly string[];
  known: readonly string[];
}

const NO_USE: UseText = { lines: [], known: [] };

/** The pull request description: the Scribe's text and the engine's lists. */
export function pullRequestBody(
  ctx: BuildContext,
  scribe: DoneScribe,
  trace: TraceRecord,
  baseline: TestBaseline,
  gate: FinalGateRecord,
  followUps: readonly Finding[],
  nits: readonly Finding[] = [],
  review: { run: RunState; coverage: CoverageStatement } | null = null,
  use: UseText = NO_USE,
): string {
  const questions = followUps.filter((f) => f.intentQuestion !== undefined);
  const unchecked = followUps.filter((f) => f.intentQuestion === undefined);
  const fixed = knownFailingLines(baseline, gate, true);
  const texts = new Map(ctx.plan.criteria.map((c) => [c.id, c.text]));
  const traced = trace.criteria.flatMap((c) => {
    if (c.parked) return [];
    if (c.proof) {
      return `${c.id}: ${texts.get(c.id) ?? ""} Verified by \`${c.proof.command}\` in a fresh clone of the branch.`;
    }
    const passing = c.tests.filter((t) => t.passed).map((t) => `\`${t.file}\` "${t.name}"`);
    return [`${c.id}: ${texts.get(c.id) ?? ""} Verified by ${passing.join(", ")}.`];
  });
  const criteria = singleSession(ctx)
    ? [
        "The single-session flow locks no tests, so the build doesn't trace these criteria to tests. The review run and the final gate checked the change.",
        "",
        ...ctx.plan.criteria.map((c) => `- ${c.id}: ${c.text} (${c.verification})`),
      ]
    : bullets(traced, "No criterion has an automated check.");
  return [
    ...unprovenSection(ctx, trace, false),
    ...use.known,
    scribe.body,
    "",
    "## Acceptance criteria",
    "",
    ...criteria,
    "",
    "## Owner checks",
    "",
    ...(ownerChecks(ctx).length === 0
      ? ["None."]
      : ownerChecks(ctx).map((c) => `- [ ] ${c.id}: ${c.text}`)),
    "",
    ...(use.lines.length > 0 ? ["## Use before the review", "", ...use.lines, ""] : []),
    "## Known failing tests",
    "",
    "These tests failed in every preflight run at the build's base, so the build doesn't count them as regressions.",
    "",
    ...bullets(knownFailingLines(baseline, gate), "None."),
    "",
    "## Flaky tests",
    "",
    "These tests gave different results between runs of the same code, so the build quarantined them.",
    "",
    ...bullets(flakyLines(baseline), "None."),
    "",
    ...(review ? coverageSection(review) : []),
    ...(questions.length === 0
      ? []
      : [
          "## Review intent questions",
          "",
          "For each of these findings, the code and its own tests or comments agree, but a higher source of intent, such as the owner's criteria, says otherwise. Decide which behavior is meant before you merge.",
          "",
          ...questions.map(intentQuestionLine),
          "",
        ]),
    ...(unchecked.length === 0
      ? []
      : [
          "## Review follow-ups",
          "",
          "The review run reported these findings, and no vendor would check them. Check each one before you merge.",
          "",
          ...unchecked.map(followUpLine),
          "",
        ]),
    ...(nits.length === 0
      ? []
      : [
          "## Review nits",
          "",
          "The review run confirmed these nits. A review run never sends a nit to the fixer, so they stay in the code. Fix each one or leave it.",
          "",
          ...nits.map(nitLine),
          "",
        ]),
    ...(fixed.length === 0
      ? []
      : [
          "## Fixed tests",
          "",
          "These tests failed in every preflight run at the build's base, and they pass on the build branch.",
          "",
          ...bullets(fixed, "None."),
          "",
        ]),
    `Built by AI Orchestrator build \`${ctx.state.slug}\` on the branch \`${ctx.state.branch}\`.`,
    "",
  ].join("\n");
}

/** The test failure lines of a run, also when the gate excused them and counts it as passed. */
function failedLines(run: GateCommandResult): string[] {
  return testFailures({ ...run, passed: run.exitCode === 0 && !run.timedOut });
}

/** The failure lines that a test command's runs in the final gate showed, first run and rerun. */
function stillFailing(result: TaskGateResult): BaselineTests[] {
  return result.commands
    .filter((c) => c.kind === "test")
    .map((c) => ({
      command: c.command,
      cwd: c.cwd,
      failures: [
        ...new Set([...failedLines(c), ...(c.firstRun ? failedLines(c.firstRun) : [])]),
      ].sort(),
    }))
    .filter((e) => e.failures.length > 0);
}

/**
 * True when the owner accepted the failures that the base already had: a
 * resolved release ready escalation whose owner's decision changes the scope.
 */
function inheritedAccepted(ctx: BuildContext): boolean {
  return ctx.state.escalations.some(
    (e) =>
      e.kind === "release_ready" &&
      e.status === "resolved" &&
      e.resolution?.by === "owner" &&
      e.resolution.changes.includes("scope") &&
      // The owner's acceptance of parked criteria, or of named bugs, accepts
      // no failure of the base.
      !isParkAcceptance(e) &&
      e.resolution.bugs === undefined,
  );
}

/**
 * The baseline that the final gate compares against. CI runs the plan's
 * commands with no base to compare against, so the final gate excuses only
 * the flaky tests: a known failing test or a type check or lint failure that
 * the base already had fails it. Once the owner accepted those failures, the
 * whole baseline applies, as in the earlier gates.
 */
async function finalGateBaseline(ctx: BuildContext): Promise<TestBaseline> {
  const baseline = await loadBaseline(ctx.store);
  if (inheritedAccepted(ctx)) return baseline;
  return { ...baseline, knownFailing: [], checks: [] };
}

/** A failing command's lines that the base already had, as preflight recorded them. */
interface InheritedFailure {
  command: string;
  lines: string[];
}

/**
 * The failures of the final gate that preflight recorded on the base: the
 * known failing tests of each failing test command, and the diagnostic lines
 * of each failing type check or lint command that it printed at preflight.
 */
function inheritedFailures(result: TaskGateResult, baseline: TestBaseline): InheritedFailure[] {
  return result.commands
    .filter((c) => !c.passed)
    .flatMap((c) => {
      const lines = c.kind === "test" ? inheritedTests(c, baseline) : inheritedChecks(c, baseline);
      return lines.length > 0 ? [{ command: c.command, lines }] : [];
    });
}

/** The failure lines of test command `c` that preflight recorded. */
function inheritedTests(c: GateCommandResult, baseline: TestBaseline): string[] {
  const known = new Set(
    baseline.knownFailing.filter((e) => commandKey(e) === commandKey(c)).flatMap((e) => e.failures),
  );
  return testFailures(c).filter((line) => isKnownFailure(known, line));
}

/**
 * The diagnostic lines of type check or lint command `c` that preflight
 * recorded, each repeat counted.
 */
function inheritedChecks(c: GateCommandResult, baseline: TestBaseline): string[] {
  const fresh = newBaselineLines(c, baselineCheck(c, baseline));
  const left = new Map<string, number>();
  for (const line of fresh) left.set(line, (left.get(line) ?? 0) + 1);
  return (c.diagnostics ?? []).filter((line) => {
    const n = left.get(line) ?? 0;
    if (n > 0) left.set(line, n - 1);
    return n === 0;
  });
}

/**
 * The existing files that the inherited failures name, in their commands or
 * their lines, which a fix call may change.
 */
async function inheritedFiles(
  ctx: BuildContext,
  inherited: readonly InheritedFailure[],
): Promise<string[]> {
  const named = [
    ...new Set(
      inherited.flatMap((f) =>
        [f.command, ...f.lines].flatMap((line) => namedPaths(line, ctx.worktree.path)),
      ),
    ),
  ];
  return ctx.worktree.existingAt(await ctx.worktree.head(), named);
}

/** The inherited failures as lines for a prompt or an escalation. */
function inheritedLines(inherited: readonly InheritedFailure[]): string[] {
  return inherited.flatMap((f) => [`- \`${f.command}\`:`, ...f.lines.map((l) => `  ${l}`)]);
}

/** Runs the plan's full test, type check, and lint commands once on the build branch. */
async function runFinalGate(ctx: BuildContext): Promise<TaskGateResult> {
  const bugs = await bugTests(ctx);
  const result = await runTaskGate({
    worktree: ctx.worktree,
    // Nothing changes in the final gate, so it checks no writable paths.
    base: await ctx.worktree.head(),
    writable: ["**"],
    commands: ctx.plan.commands,
    listed: bugs,
    // A bug's test can start the product, which must not answer for the next test.
    shell: bugs.length > 0 ? stopLeftovers(ctx.services.shell) : ctx.services.shell,
    baseline: await finalGateBaseline(ctx),
    // The build exists to make its tasks' and its bugs' tests pass, so the
    // baseline never excuses them.
    protect: [...ctx.plan.tasks.flatMap((t) => t.tests), ...bugs.map((t) => t.file)],
    signal: ctx.signal,
  });
  if (ctx.signal.aborted) throw new RunCancelled();
  await quarantine(
    ctx.store,
    (result.quarantined ?? []).map((t) => ({ ...t, source: { at: "release" as const } })),
  );
  return result;
}

/** The Developer's task for fix `n` of a failing final gate. */
async function gateFixTask(
  ctx: BuildContext,
  result: TaskGateResult,
  n: number,
  locked: boolean,
): Promise<RoleTask> {
  const inherited = inheritedFailures(result, await loadBaseline(ctx.store));
  // Every file the plan's tasks own, every file the build changed, such as
  // the review fixer's and the Scribe's, every file that a resolution of a
  // release ready escalation gave the step, and every file that a failure
  // the base already had names.
  const owned = [
    ...new Set([
      ...ctx.plan.tasks.flatMap((t) => t.ownedFiles),
      ...(await ctx.worktree.changedSince(ctx.state.base)),
      ...stepGrants(ctx.state.escalations, "release_ready"),
      ...(await inheritedFiles(ctx, inherited)),
    ]),
  ].sort();
  return {
    id: "final-gate",
    title: `Final gate fix for ${ctx.plan.title}`,
    description:
      "Every task and the review run passed, and then the final gate before release failed on the build branch. Make the plan's test, type check, and lint commands pass: fix what the report names with the smallest change that does it, and change nothing else about what the code does. When the lint reports a file's formatting, run the project's formatter on that file.",
    repoPath: ctx.worktree.path,
    branch: ctx.state.branch,
    ownedFiles: owned,
    criteria: ctx.plan.criteria.map((c) => ({ id: c.id, text: c.text })),
    context: [
      `This is fix ${n} of at most ${FINAL_GATE_FIXES}. After it, the engine runs the final gate again; a gate that still fails after the last fix goes to the Project manager.`,
      ...(inherited.length > 0
        ? [
            "",
            "Some of these failures were on the base branch before the build started, so the earlier gates let them pass. CI runs the same commands with no base to compare against, so fix them too. You may change the files they name. The failures from the base:",
            ...inheritedLines(inherited),
          ]
        : []),
      ...(locked ? ["", LOCKED_FORMAT_NOTE] : []),
      "",
      "The final gate's report:",
      "",
      untrusted(gateReport(result)),
    ].join("\n"),
  };
}

/**
 * Fix `n` of a failing final gate: a Developer call with the gate's report.
 * Puts back each change outside the Developer's paths and each locked test
 * it changed beyond formatting, commits the rest, and locks the locked tests
 * it reformatted.
 */
async function fixFinalGate(
  ctx: BuildContext,
  result: TaskGateResult,
  fixes: GateFixes,
): Promise<void> {
  const n = fixes.attempts;
  const lock = await readTestLock(ctx.store);
  const task = await gateFixTask(ctx, result, n, lock !== null);
  await developerFix(
    ctx,
    task,
    `final-gate-fix-${fixes.round}-${n}`,
    n,
    "fix: make the final gate pass",
  );
}

/**
 * Runs the final gate, or returns its saved record when it already passed.
 * A failure goes to a Developer fix call and the gate runs again, up to
 * `FINAL_GATE_FIXES` calls. Returns `null` when the step escalated.
 */
async function finalGate(ctx: BuildContext): Promise<FinalGateRecord | null> {
  const path = ctx.store.path(RELEASE_FILES.gate);
  const saved = await ctx.store.readJson<FinalGateRecord>(path);
  if (saved) return saved;
  await removeKnownBugs(ctx);
  const fixesPath = ctx.store.path(RELEASE_FILES.gateFixes);
  for (;;) {
    const result = await runFinalGate(ctx);
    if (result.passed) {
      const record: FinalGateRecord = { passed: true, failing: stillFailing(result) };
      await ctx.store.writeJson(path, record);
      return record;
    }
    const fixes = (await ctx.store.readJson<GateFixes>(fixesPath)) ?? { round: 0, attempts: 0 };
    if (fixes.attempts >= FINAL_GATE_FIXES) {
      const failed = result.commands.filter((c) => !c.passed);
      const inherited = inheritedFailures(result, await loadBaseline(ctx.store));
      const open = (await bugTests(ctx)).filter((t) => !listedPassed(result, t, ctx.plan.commands));
      const bugs = [...new Set(open.map((t) => t.criterion))];
      await ctx.escalate({
        kind: "release_ready",
        level: "project_manager",
        taskId: null,
        ...(bugs.length > 0 ? { bugs } : {}),
        summary: `The final gate before release failed: ${failed.map((c) => `${c.kind} \`${c.command}\``).join(", ")}.${inherited.length > 0 ? " The base branch already had some of these failures, and CI fails on them too." : ""}`,
        details: [
          gateReport(result),
          "",
          `The Developer tried to fix it ${fixes.attempts} times, and the gate still fails. A retry gives the Developer ${FINAL_GATE_FIXES} more fix calls, and --own FILES gives the fix calls files outside their paths.`,
          ...(open.length > 0
            ? [
                "",
                "These failing tests show bugs that harden found in use and the build fixed, so a later change broke them:",
                ...open.map((t) => `- ${t.criterion}: "${t.name}" in ${t.file}`),
                "",
                `Only the owner can accept one as known: retry --owner --changes scope --bugs ${bugs.join(",")}. Its test then leaves the build, and the pull request lists the bug under "Known bugs".`,
              ]
            : []),
          ...(inherited.length > 0
            ? [
                "",
                "These failures were on the base branch before the build started. The earlier gates compared against the base and let them pass, but CI runs the same commands with no base to compare against, so the pull request would fail its checks:",
                ...inheritedLines(inherited),
                "",
                "The fix calls may change the files that these failures name. When the build can't fix them, such as a test that fails only in the box, hand the escalation to the owner. The owner accepts them with retry --owner --changes scope; the final gate then excuses them, and the pull request lists them as known failing tests.",
              ]
            : []),
        ].join("\n"),
      });
      return null;
    }
    fixes.attempts += 1;
    await ctx.store.writeJson(fixesPath, fixes);
    try {
      await fixFinalGate(ctx, result, fixes);
    } catch (error) {
      const draft = escalationForCallError(error, null);
      if (!draft) throw error;
      await ctx.escalate(draft);
      return null;
    }
  }
}

/** Waits until `done` holds for the run. */
async function waitForRun(
  ctx: BuildContext,
  runs: ReviewRuns,
  runId: string,
  done: (run: RunState) => boolean,
): Promise<RunState> {
  const pollMs = ctx.services.reviewPollMs ?? REVIEW_POLL_MS;
  for (;;) {
    const run = await runs.get(runId);
    if (!run) throw new Error(`The build's review run ${runId} is missing.`);
    if (done(run)) return run;
    try {
      await sleep(pollMs, undefined, { signal: ctx.signal });
    } catch {
      throw new RunCancelled();
    }
  }
}

/** True for a run that finished its pre-push rounds clean and hasn't pushed yet. */
function cleanBeforePush(run: RunState): boolean {
  return (
    run.status === "finished" && run.stopReason !== null && CLEAN_REVIEW.includes(run.stopReason)
  );
}

/** True for a run that stopped at a decision or ended, after its push started. */
function pushSettled(run: RunState): boolean {
  if (cleanBeforePush(run)) return false;
  return ["waiting_decision", "finished", "failed", "cancelled"].includes(run.status);
}

/** Why the push and CI loop didn't end with a clean pull request, as escalation details. */
function pushDetails(run: RunState): string {
  const lines = [
    `Review run: ${run.id}`,
    `Run files: .aio/runs/${run.id}/`,
    `Status: ${run.status}`,
    `Stop reason: ${run.stopReason ?? "none"}`,
    `Pull request: ${run.prUrl ?? "none"}`,
  ];
  if (run.decision) lines.push(`Decision: ${run.decision.kind}`, "", run.decision.message);
  if (run.error) lines.push("", `Error: ${run.error}`);
  return lines.join("\n");
}

/**
 * Pushes the build branch through the review run's post-push loop and waits
 * for it. Returns the record, or `null` when the step escalated.
 */
async function pushAndWatch(
  ctx: BuildContext,
  title: string,
  body: string,
): Promise<PushRecord | null> {
  const saved = await ctx.store.readJson<PushRecord>(ctx.store.path(RELEASE_FILES.push));
  if (saved) return saved;
  const runs = ctx.services.reviews;
  if (!runs) {
    await ctx.escalate({
      kind: "release_ready",
      level: "project_manager",
      taskId: null,
      summary: "This engine has no review runs to push the build's branch with.",
      details: "The push and CI loop runs in the build's review run.",
    });
    return null;
  }
  // The review step's run, or a new one after a retry set the ended one
  // aside, or after the run manager lost it. A new run reviews the diff
  // before it pushes.
  const runId = await ensureRun(ctx, runs, "release_ready");
  if (runId === null) return null;
  const run = await waitForRun(ctx, runs, runId, (r) => cleanBeforePush(r) || pushSettled(r));
  if (cleanBeforePush(run)) {
    try {
      await runs.push(run.id, { title, body, draft: false });
    } catch (error) {
      await ctx.escalate({
        kind: "release_ready",
        level: "project_manager",
        taskId: null,
        runId: run.id,
        summary: `The build's review run can't push: ${describeError(error)}`,
        details: pushDetails(run),
      });
      return null;
    }
  }
  const ended = await waitForRun(ctx, runs, run.id, pushSettled);
  if (ended.status !== "finished" || ended.stopReason !== "pr_clean") {
    await ctx.escalate({
      kind: "release_ready",
      level: "project_manager",
      taskId: null,
      runId: ended.id,
      summary:
        ended.status === "waiting_decision"
          ? `The push and CI loop needs a decision (${ended.decision?.kind ?? "unknown"}).`
          : `The push and CI loop ended without a clean pull request (${ended.stopReason ?? ended.status}).`,
      details: pushDetails(ended),
    });
    return null;
  }
  const record: PushRecord = {
    runId: ended.id,
    prNumber: ended.prNumber ?? null,
    prUrl: ended.prUrl ?? null,
    stopReason: ended.stopReason,
  };
  await ctx.store.writeJson(ctx.store.path(RELEASE_FILES.push), record);
  return record;
}

/**
 * Raises the escalation that holds the push while parked criteria wait for
 * the owner's acceptance. Only the owner accepts a parked criterion, as only
 * the owner accepts a failure that the base already had.
 */
async function holdPush(ctx: BuildContext, waiting: readonly string[]): Promise<void> {
  const slug = ctx.state.slug;
  await ctx.escalate({
    kind: "release_ready",
    level: "owner",
    taskId: null,
    parkedCriteria: [...waiting],
    summary: `The push waits for the owner: ${waiting.join(", ")} ${waiting.length === 1 ? "is" : "are"} parked, and nothing the engine ran proves ${waiting.length === 1 ? "it" : "them"}.`,
    details: [
      `An engine defect kept the build from tracing ${waiting.join(", ")} to a locked test that passes, so the build parked ${waiting.length === 1 ? "it" : "them"}. The pull request description in ${RELEASE_FILES.pullRequest} lists each parked criterion under "Unproven criteria", with the tests that mention it.`,
      "",
      "Ask the owner, then record the owner's answer:",
      "",
      `- To accept parked criteria and push: aio-build resolve ${slug} ESCALATION retry --owner --changes scope --criteria IDS --note "THE OWNER'S ANSWER". Without --criteria, the owner accepts every criterion that this escalation names. A criterion left out holds the push again.`,
      `- After a separate session fixed the engine and the fix is installed: aio-build resolve ${slug} ESCALATION retry --owner. The engine runs the UI check and the criteria trace again, and earlier parks no longer count.`,
    ].join("\n"),
  });
}

/** The digest for the Project manager. */
function digest(
  ctx: BuildContext,
  scribe: DoneScribe,
  trace: TraceRecord,
  baseline: TestBaseline,
  gate: FinalGateRecord,
  push: PushRecord | null,
  pm: TranscriptUsage | null,
  nits: readonly Finding[] = [],
  usage: readonly SeatStepUsage[] = [],
  fresh: FreshCloneRecord | null = null,
  brief = "",
  use: UseText = NO_USE,
): string {
  const owner = ownerChecks(ctx);
  return [
    `# Build ${ctx.state.slug} is release ready`,
    "",
    ...unprovenSection(ctx, trace, true),
    ...use.known,
    ...(singleSession(ctx)
      ? [
          "The build ran the single-session flow: one Developer session, one review run whose confirmed findings went back to that session, and no tests first, Contracts step, or Scribe.",
          "",
        ]
      : []),
    push
      ? `The build pushed \`${ctx.state.branch}\` and opened ${push.prUrl ?? `pull request #${push.prNumber ?? "?"}`}. Its checks pass. Nothing merges it: the owner reviews and merges.`
      : `The build plan says not to push, so \`${ctx.state.branch}\` stays local. The pull request description is in \`${RELEASE_FILES.pullRequest}\`.`,
    "",
    ...(singleSession(ctx)
      ? []
      : [
          `- Criteria traced to passing tests: ${
            trace.criteria
              .filter((c) => !c.parked)
              .map((c) => c.id)
              .join(", ") || "none"
          }.`,
          ...(trace.criteria.some((c) => c.parked)
            ? [
                `- Parked criteria, which nothing proves: ${trace.criteria
                  .filter((c) => c.parked)
                  .map((c) => c.id)
                  .join(", ")}.`,
              ]
            : []),
        ]),
    `- Owner checks for the owner: ${owner.map((c) => c.id).join(", ") || "none"}.`,
    freshCloneLine(fresh),
    ...(brief !== "" ? [brief] : []),
    ...use.lines,
    `- Known failing tests: ${knownFailingLines(baseline, gate).length}. Fixed tests: ${knownFailingLines(baseline, gate, true).length}. Flaky tests: ${baseline.flaky.length}.`,
    `- Record: ${scribe.commit ? `commit \`${scribe.commit.slice(0, 12)}\`` : "no record changes"}.`,
    `- Pull request title: ${scribe.title}`,
    ...(nits.length > 0
      ? [
          `- Confirmed review nits left unfixed: ${nits.map((f) => f.id).join(", ")}. A review run never fixes a nit; the pull request lists them.`,
        ]
      : []),
    ...(pm
      ? [
          `- Project manager session since planning started (tokens only): ${pm.turns} turns, ${pm.tokensIn} tokens in, ${pm.tokensOut} tokens out.`,
        ]
      : []),
    "",
    "## Criteria",
    "",
    ...ctx.plan.criteria.map((c) => `- ${c.id} (${c.verification}): ${c.text}`),
    "",
    "## Usage by seat and step",
    "",
    "What the build's settled agent calls and its review runs' calls spent, by seat and step. The review run's own calls, such as its reviewers', count as the (review run) seat.",
    "",
    ...seatStepTable(usage),
    "",
  ].join("\n");
}

/** A sentence that names the parked criteria, or nothing when none is parked. */
function parkedNote(trace: TraceRecord): string {
  const parked = trace.criteria.filter((c) => c.parked).map((c) => c.id);
  return parked.length > 0
    ? ` Parked criteria, which nothing proves: ${parked.join(", ")}; the digest lists them first.`
    : "";
}

/** The release ready step. */
export async function runReleaseReady(ctx: BuildContext): Promise<StepOutcome> {
  let trace = await ctx.store.readJson<TraceRecord>(ctx.store.path(RELEASE_FILES.trace));
  // The fresh-clone check comes before the trace. A build whose trace an
  // engine from before the check saved has gone past it, so it skips it.
  let fresh: FreshCloneRecord | null = null;
  const { record } = freshCloneFiles("release_ready");
  if (!trace || (await ctx.store.readJson(ctx.store.path(record)))) {
    fresh = await freshCloneGate(ctx, "release_ready");
    if (!fresh) return "wait";
    await ctx.calls.checkpoint();
  }
  // The review's fixes came after the brief tests passed, so they run again.
  if (!(await briefTestsGate(ctx))) return "wait";
  // The single-session flow locks no tests, so it has no criteria to trace.
  if (!trace && singleSession(ctx)) {
    trace = { passed: true, criteria: [] };
    await ctx.store.writeJson(ctx.store.path(RELEASE_FILES.trace), trace);
  }
  if (!trace) {
    // Harden locked the UI check criteria's tests. The UI check runs here only
    // for one that still has no locked test.
    if ((await runUiCheck(ctx, "release_ready")) === "wait") return "wait";
    const parks = parkedCriteria(ctx.state.escalations);
    const results = new Map<string, boolean>();
    const criteria = await tidy(ctx, async () => {
      const traced = [...(await traceCriteria(ctx, results)), ...traceProofs(ctx, fresh)];
      await addEvidence(ctx, traced, results);
      return traced;
    });
    if (ctx.signal.aborted) throw new RunCancelled();
    applyParks(criteria, parks);
    trace = { passed: criteria.every((c) => c.passed || c.parked !== undefined), criteria };
    await ctx.store.writeJson(ctx.store.path(TRACE_RUN_FILE), trace);
    if (!trace.passed) {
      const failing = criteria.filter((c) => !c.passed && !c.parked);
      const ids = failing.map((c) => c.id);
      await ctx.escalate({
        kind: "release_ready",
        level: "project_manager",
        taskId: null,
        criteria: ids,
        summary: `No passing test shows that ${ids.join(", ")} ${failing.length === 1 ? "holds" : "hold"}.`,
        details: [
          "Criteria trace:",
          ...criteria.map((c) => traceLine(c, parks)),
          "",
          `When the work is done and an engine defect keeps the engine from tracing a criterion to a locked test, park the criterion: resolve this escalation with park --criteria IDS --engine-defect --note "DEFECT". The build then goes on, and the push waits for the owner's acceptance. The engine refuses the park unless a test that mentions each criterion passes, as the trace's lines marked "not locked" can show. When the code doesn't do what a criterion says, the work isn't done: retry instead.`,
        ].join("\n"),
      });
      return "wait";
    }
    await ctx.store.writeJson(ctx.store.path(RELEASE_FILES.trace), trace);
  }
  await ctx.calls.checkpoint();
  let scribe: DoneScribe;
  try {
    scribe = singleSession(ctx)
      ? await planRecord(ctx)
      : await runScribe(ctx, await loadBaseline(ctx.store));
  } catch (error) {
    const draft = escalationForCallError(error, null);
    if (!draft) throw error;
    await ctx.escalate(draft);
    return "wait";
  }
  await ctx.calls.checkpoint();
  const gate = await finalGate(ctx);
  if (!gate) return "wait";
  // The final gate can quarantine more flaky tests.
  const baseline = await loadBaseline(ctx.store);
  // A retry after a push run ended sets that run's record aside, and with
  // it the follow-ups, so the description written once stays.
  const bodyFile = ctx.store.path(RELEASE_FILES.pullRequest);
  const written = await readFile(bodyFile, "utf8").catch(() => null);
  const body =
    written ??
    pullRequestBody(
      ctx,
      scribe,
      trace,
      baseline,
      gate,
      await reviewFollowUps(ctx),
      await reviewNits(ctx),
      await reviewCoverage(ctx),
      { lines: await useLines(ctx, false), known: await knownBugsSection(ctx) },
    );
  if (written === null) await ctx.store.writeText(bodyFile, body);
  await ctx.calls.checkpoint();
  let push: PushRecord | null = null;
  if (ctx.plan.push === null) {
    await ctx.escalate({
      kind: "release_ready",
      level: "owner",
      taskId: null,
      summary:
        "The build plan has no push answer. Ask the owner whether the build can push its branch and open its pull request.",
      details: `The branch ${ctx.state.branch} is ready, and the pull request description is in ${RELEASE_FILES.pullRequest}. Ask the owner, then resolve this escalation with the owner's push answer, which the build plan records.`,
    });
    return "wait";
  }
  if (ctx.plan.push) {
    const waiting = unacceptedParks(ctx, trace);
    if (waiting.length > 0) {
      await holdPush(ctx, waiting);
      return "wait";
    }
    push = await pushAndWatch(ctx, scribe.title, body);
    if (!push) return "wait";
  }
  const pm = await reportProjectManagerUsage(ctx);
  await ctx.store.writeText(
    ctx.store.path(RELEASE_FILES.digest),
    digest(
      ctx,
      scribe,
      trace,
      baseline,
      gate,
      push,
      pm,
      await reviewNits(ctx),
      await usageBySeatAndStep(ctx),
      fresh,
      await briefTestsLine(ctx),
      { lines: await useLines(ctx, true), known: await knownBugsSection(ctx) },
    ),
  );
  ctx.state.note = `Release ready. The digest is in ${RELEASE_FILES.digest}.`;
  await ctx.persist();
  await ctx.toProjectManager({
    kind: "digest",
    ref: "release-ready",
    summary: `${
      push
        ? `Build ${ctx.state.slug} is release ready: its pull request's checks pass.`
        : `Build ${ctx.state.slug} is release ready: its branch stays local.`
    }${parkedNote(trace)}`,
    file: RELEASE_FILES.digest,
    needsAnswer: false,
  });
  return "next";
}

/**
 * Prepares the release ready step to run again after its escalation was
 * resolved: answers or continues the build's review run when the escalation
 * names it. The step itself starts again from its last saved part.
 */
export async function reopenReleaseReady(
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
): Promise<void> {
  if (escalation.parkedCriteria) await reopenParkedHold(ctx, request);
  await acceptBugs(ctx, escalation, request);
  // A final gate or a fresh-clone check that failed after its fix calls gets new ones.
  await nextGateFixRound(ctx);
  await nextFreshCloneFixRound(ctx, "release_ready");
  await reopenBriefTestsGate(ctx);
  // A UI check that escalated gets new rounds.
  if (!(await ctx.store.readJson<TraceRecord>(ctx.store.path(RELEASE_FILES.trace)))) {
    await reopenUiCheck(ctx, "release_ready");
  }
  // A run that ended or was cancelled after its push can't push again, so
  // the step starts a new one. A clean run that couldn't push tries again.
  return reopenRun(ctx, escalation, request, (run) =>
    !cleanBeforePush(run) && (run.status === "finished" || run.status === "cancelled")
      ? "rerun"
      : "keep",
  );
}

/**
 * Prepares the step after the owner's answer to the escalation that holds
 * the push. The pull request description lists the parks and the owner's
 * acceptances, so the step writes it again. A retry without a scope change
 * comes after an engine fix: the step runs the UI check and the criteria
 * trace again.
 */
async function reopenParkedHold(ctx: BuildContext, request: EscalationResolve): Promise<void> {
  await rm(ctx.store.path(RELEASE_FILES.pullRequest), { force: true });
  if (request.action === "retry" && !request.changes.includes("scope")) {
    await rm(ctx.store.path(RELEASE_FILES.trace), { force: true });
    await rm(ctx.store.path(TRACE_RUN_FILE), { force: true });
  }
}

/**
 * Starts a new round of final gate fix calls while the final gate hasn't
 * passed, so a retry after a final gate escalation doesn't only run the same
 * failing gate again.
 */
async function nextGateFixRound(ctx: BuildContext): Promise<void> {
  if (await ctx.store.readJson<FinalGateRecord>(ctx.store.path(RELEASE_FILES.gate))) return;
  const path = ctx.store.path(RELEASE_FILES.gateFixes);
  const fixes = await ctx.store.readJson<GateFixes>(path);
  if (!fixes || fixes.attempts === 0) return;
  await ctx.store.writeJson(path, { round: fixes.round + 1, attempts: 0 } satisfies GateFixes);
}
