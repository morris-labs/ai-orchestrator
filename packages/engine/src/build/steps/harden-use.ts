// Use and fix: the part of the harden step that finds the bugs that the
// build's tests miss, and fixes them before the review. It runs after the
// fresh-clone check and the UI check, in a medium or large pipeline build
// whose plan has a start command. A medium build gets one round. A large
// build gets a second round when the first one locked a high or medium bug.
// Every other build skips it, and the record says why.
//
// Each round saves its progress in `harden/use.json` after each part, so a
// restarted engine continues from the last finished one:
//
// 1. Use. A fresh Test engineer call uses the product in a throwaway clone of
//    the branch (see `explore.ts`) and writes a failing test for each bug. A
//    call that reaches its limit on tokens, time, turns, or output isn't made
//    again: the round goes on with the report that the agent saved. The
//    engine takes the test files from the clone, then stops everything that
//    still runs there and deletes it. A restart before that point stops what
//    the old call left, deletes its clone, and makes the call again in a new
//    one, with what is left of the call's token budget. A bug whose basis
//    doesn't hold moves to undefined behavior.
// 2. Check. The engine runs each bug's test twice in the worktree, and the
//    plan's type check and lint commands with the tests in place. A test that
//    passes, fails on an error instead of an assertion, or gives two
//    different results goes back to the Test engineer once. A test that still
//    doesn't hold is dropped, and its bug stays in the record as unproven.
//    The rest are committed and join the test lock under the bugs' own IDs.
// 3. Fix. One Developer call gets every open bug, then the engine runs every
//    bug's test and the plan's commands, at most `USE_FIXES` calls a round.
//    The Developer can dispute a bug's test. No task owns such a test, so the
//    owner decides, as for a brief test: a retry keeps it, and a clarify
//    sends the owner's reading to the Test engineer, who amends the test or
//    withdraws the bug.
//
// A bug that is still open after the fix calls raises a `harden` escalation.
// A retry gives `USE_FIXES` more calls. Only the owner can accept a bug as
// known: its test then leaves the lock and the branch, and the digest and the
// pull request list it. Release ready's final gate runs every locked bug test
// again, because the review's fixes can break one.
import { cp, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BuildPlan, Escalation, EscalationResolve } from "@aio/contracts";
import { AgentFailed, RunCancelled, type CallCap } from "../../calls/index.js";
import { isFlowSource } from "../../group/flows.js";
import { stopLeftovers } from "../../process/strays.js";
import { untrusted } from "../../prompts/templates.js";
import { loadBaseline } from "../baseline.js";
import { checkGrants } from "../check-steps.js";
import type { BuildContext } from "../context.js";
import { disputeOf } from "../disputes.js";
import { escalationForCallError } from "../escalations.js";
import {
  EXPLORE_TOKEN_CAP,
  QUIET_TEST_NOTE,
  TEST_REPAIR_ANSWER,
  basisProblem,
  basisText,
  bugTestRule,
  closeExploreClone,
  exploreTask,
  heldPorts,
  neededFiles,
  openExploreClone,
  parseRepairs,
  parseReport,
  readSavedReport,
  takeTests,
  type BugTestRule,
  type ExploreClone,
  type ExploreReport,
  type IgnoredFile,
  type ReportedBug,
  type UndefinedBehavior,
} from "../explore.js";
import { developerFix } from "../fix-call.js";
import { freshCloneFiles, freshCloneGate, stepLabel, type FreshCloneStep } from "../fresh-clone.js";
import { gateReport, listedPassed, runTaskGate } from "../gate.js";
import { runRedCheck, type ListedTest } from "../red-check.js";
import type { RoleTask } from "../roles/index.js";
import { testEnvironmentNote } from "../test-command.js";
import { bugId, joinLock, leaveLock, lockedBugTests, readTestLock } from "../test-lock.js";
import { BRIEF_TEST_FILES, type BriefTestsResult } from "./brief-tests.js";
import { TEST_ENGINEER, checkCommands } from "./tests-first.js";

/** The most Developer calls that fix a round's bugs before the step escalates; a retry gives as many again. */
export const USE_FIXES = 2;

/** The record of every round, relative to the build directory. */
export const USE_RECORD = "harden/use.json";

/** The test files that the engine took from round `n`'s clone, relative to the build directory. */
export function takenDir(n: number): string {
  return `harden/use/round-${n}`;
}

/**
 * Where a bug stands: `reported`, before its test was checked; `open`, with a
 * locked test that fails; `fixed`, with a locked test that passes; `known`,
 * accepted by the owner; `unproven`, without a test that shows it; and
 * `withdrawn`, after the owner's ruling on a disputed test.
 */
export type BugStatus = "reported" | "open" | "fixed" | "known" | "unproven" | "withdrawn";

export interface UseBug extends ReportedBug {
  id: string;
  status: BugStatus;
  /** Why the bug is unproven or withdrawn, or which escalation accepted it. */
  note?: string;
  /** The end of its test's output when the test last failed. */
  output?: string;
}

/** The fix calls of one round. */
interface UseFixes {
  /** Counts the resolved escalations, so each set of calls has its own keys. */
  set: number;
  /** The calls of the set that count against `USE_FIXES`. */
  attempts: number;
  /** Every call of the set, disputes included. */
  calls: number;
  /** True from when a call is counted until its answer is in, so a restart makes the same call again. */
  pending?: boolean;
  /** What fails, for the next call; absent when the engine must run the tests first. */
  report?: string;
}

export interface UseRound {
  round: number;
  /** The branch commit that the round started from. */
  start: string;
  /** The exploring call's key; a call whose files were lost gets another one. */
  callKey: string;
  attempt: number;
  /** The clone's temporary folder, while it's open. */
  folder?: string;
  explored?: {
    vendor: string;
    model?: string;
    /** The limit that the call stopped at, or `null` for a call that answered. */
    stopped: CallCap | null;
    /** False when the call stopped and left no report that the engine can read. */
    reported: boolean;
    summary: string;
    tried: string[];
    notTried: string[];
    /** The test files that the engine took from the clone. */
    files: string[];
    ignored: IgnoredFile[];
  };
  bugs: UseBug[];
  undefinedBehavior: UndefinedBehavior[];
  /** The plan commands that failed before the round's tests were in place. */
  failedBefore?: string[];
  /** The one return of the tests that didn't hold, by bug ID with the reason. */
  repair?: {
    callKey: string;
    sentBack: Record<string, string>;
    /** The head when the call's turn began, after any commit of a message turn before it. */
    turn?: string;
    output?: Record<string, unknown>;
  };
  /** The bugs whose tests joined the lock, and the files that came with them. */
  locked?: { bugs: string[]; files: string[] };
  fixes?: UseFixes;
  done?: boolean;
}

/** An owner's ruling on a disputed test that the Test engineer applies. */
interface Amendment {
  n: number;
  bug: string;
  reason: string;
  note: string;
  /** The head when the call's turn began. */
  turn?: string;
}

/** The record of use and fix, as `harden/use.json` saves it. */
export interface UseRecord {
  /** Why the build doesn't run it. */
  skipped?: string;
  rounds: UseRound[];
  /** The dispute that an open escalation waits on. */
  dispute?: { bug: string; reason: string };
  /** The disputed tests that the owner kept. */
  rulings?: { bug: string; note?: string }[];
  amendment?: Amendment;
  finished?: boolean;
}

/** The fields of a plan that decide whether a build runs use and fix. */
type UsePlan = Pick<BuildPlan, "flow" | "size" | "commands">;

/** Why a build of `plan` skips use and fix, or `null` when it runs it. */
export function skipsUse(plan: UsePlan): string | null {
  if (plan.flow === "single_session") return "A single-session build doesn't run it.";
  if (plan.size === "small") return "A small build doesn't run it.";
  if ((plan.commands.start ?? []).length === 0) {
    return "The build plan has no start command to run the product with.";
  }
  return null;
}

function readRecord(ctx: BuildContext): Promise<UseRecord | undefined> {
  return ctx.store.readJson<UseRecord>(ctx.store.path(USE_RECORD));
}

function save(ctx: BuildContext, record: UseRecord): Promise<void> {
  return ctx.store.writeJson(ctx.store.path(USE_RECORD), record);
}

function allBugs(record: UseRecord): UseBug[] {
  return record.rounds.flatMap((round) => round.bugs);
}

function listed(bug: UseBug): ListedTest {
  return { ...bug.test, criterion: bug.id };
}

function stopIfCancelled(ctx: BuildContext): void {
  if (ctx.signal.aborted) throw new RunCancelled();
}

async function testRule(ctx: BuildContext): Promise<BugTestRule> {
  const locked = (await readTestLock(ctx.store))?.files.map((f) => f.path) ?? [];
  return bugTestRule(ctx.plan, locked, checkGrants(ctx.state.escalations, "harden"));
}

/** One bug in full, for a prompt or an escalation. */
function bugText(bug: UseBug, plan: BuildPlan): string[] {
  return [
    `${bug.id} (${bug.severity}): ${bug.title}`,
    ...bug.steps.map((step, i) => `${i + 1}. ${step}`),
    `Expected: ${bug.expected}`,
    `Actual: ${bug.actual}`,
    `Basis: ${bug.basis}`,
    ...basisText(bug.basis, plan),
    `Test: "${bug.test.name}" in ${bug.test.file}, run with \`${bug.test.command}\``,
  ];
}

// ---------------------------------------------------------------------------
// Part 1: use the product

async function passingBriefTests(ctx: BuildContext): Promise<string[]> {
  const result = await ctx.store.readJson<BriefTestsResult>(
    ctx.store.path(BRIEF_TEST_FILES.result),
  );
  return (result?.tests ?? []).filter((t) => t.passed).map((t) => t.name);
}

/** The build's changed source files, which show the state that its features share. */
async function changedSources(ctx: BuildContext): Promise<{ path: string; content: string }[]> {
  const sources: { path: string; content: string }[] = [];
  for (const path of await ctx.worktree.changedSince(ctx.state.base)) {
    if (!isFlowSource(path)) continue;
    const content = await readFile(join(ctx.worktree.path, path), "utf8").catch(() => null);
    if (content !== null) sources.push({ path, content });
  }
  return sources;
}

/** What the rounds before `round` found, fixed, and left out, for a second round's agent. */
async function earlierRounds(ctx: BuildContext, record: UseRecord, round: UseRound) {
  const before = record.rounds.filter((r) => r.round < round.round);
  if (before.length === 0) return undefined;
  const bugs = before.flatMap((r) => r.bugs);
  const commits = await ctx.worktree.git.run([
    "log",
    "--format=%h %s",
    `${before[0]?.start ?? ctx.state.base}..HEAD`,
  ]);
  const untried = before.flatMap((r) => r.explored?.notTried ?? []);
  return [
    "This is the second round. Don't report a bug of the first round again. First, use each fix the way a user does, and try what it could have broken. Then try the areas that the first round left out.",
    "",
    "The first round's bugs, the commits since it started, and the areas it left out:",
    "",
    untrusted(
      [
        ...bugs.map((b) => `- ${b.id} (${b.severity}, ${b.status}): ${b.title}`),
        "",
        ...commits.trim().split("\n"),
        "",
        ...(untried.length > 0 ? untried.map((area) => `- Not tried: ${area}`) : []),
      ].join("\n"),
    ),
  ].join("\n");
}

async function escalateBlocked(ctx: BuildContext, ports: readonly number[]): Promise<void> {
  const named = ports.length === 1 ? `port ${ports[0]}` : `ports ${ports.join(", ")}`;
  await ctx.escalate({
    kind: "harden",
    level: "project_manager",
    taskId: null,
    summary: `Use of the product can't go on: a process holds ${named}, which the plan's start commands need.`,
    details:
      "The engine stopped every process of its own throwaway clone, and this one isn't from there, so the engine left it alone. Find the process and stop it, then resolve this escalation with a retry. The round continues from its last finished part.",
  });
}

/**
 * Opens the round's clone. A failing setup or build command runs the
 * fresh-clone check again first, which gives the failure to the Developer:
 * a fix of the round before can break them. Returns `null` when the step
 * escalated.
 */
async function openClone(ctx: BuildContext, record: UseRecord, round: UseRound) {
  const open = async () => {
    round.start = await ctx.worktree.head();
    return openExploreClone({
      git: ctx.services.runner,
      shell: ctx.services.shell,
      source: ctx.worktree.path,
      branch: ctx.state.branch,
      commands: ctx.plan.commands,
      signal: ctx.signal,
      opened: async (folder) => {
        round.folder = folder;
        await save(ctx, record);
      },
    });
  };
  let result = await open();
  if ("failed" in result) {
    await rm(ctx.store.path(freshCloneFiles("harden").record), { force: true });
    if (!(await freshCloneGate(ctx, "harden"))) return null;
    result = await open();
  }
  if ("clone" in result) return result.clone;
  const failed: FreshCloneStep = result.failed;
  await ctx.escalate({
    kind: "harden",
    level: "project_manager",
    taskId: null,
    summary: `The engine couldn't prepare a clone to use the product in: ${stepLabel(failed)} failed.`,
    details: [
      "The fresh-clone check passed, and then the same command failed in the clone for the exploring call. A retry tries again.",
      "",
      failed.outputTail || "(no output)",
    ].join("\n"),
  });
  return null;
}

/** Makes the exploring call in `clone`, and returns what it reported, whether it answered or stopped at a limit. */
async function explore(
  ctx: BuildContext,
  record: UseRecord,
  round: UseRound,
  clone: ExploreClone,
  rule: BugTestRule,
) {
  const task = exploreTask({
    plan: ctx.plan,
    branch: ctx.state.branch,
    clone,
    rule,
    briefTests: await passingBriefTests(ctx),
    sources: await changedSources(ctx),
    earlier: await earlierRounds(ctx, record, round),
  });
  let report: ExploreReport | null = null;
  let stopped: CallCap | null = null;
  let vendor: string;
  let model: string | undefined;
  try {
    const outcome = await ctx.callInClone({
      seat: TEST_ENGINEER,
      key: round.callKey,
      step: "harden",
      task,
      scratchDir: clone.scratch,
      maxInputTokens: EXPLORE_TOKEN_CAP,
    });
    ({ vendor, model } = outcome);
    report = parseReport(outcome.output);
  } catch (error) {
    if (!(error instanceof AgentFailed) || error.cap === null) throw error;
    stopped = error.cap;
    vendor = error.vendor;
  }
  return { vendor, model, stopped, report: report ?? (await readSavedReport(clone.scratch)) };
}

/** Part 1. Returns `false` when the step escalated. */
async function useProduct(ctx: BuildContext, record: UseRecord, round: UseRound): Promise<boolean> {
  if (round.explored && round.locked) return true;
  if (round.folder) {
    // The call before a restart, whose agent or product can still run.
    await closeExploreClone(round.folder);
    delete round.folder;
    if (!round.explored && (await ctx.store.readJson(ctx.store.callPath(round.callKey)))) {
      // The call finished, and its test files went with the clone.
      round.attempt += 1;
      round.callKey = `harden-use-${round.round}-${round.attempt}`;
    }
    await save(ctx, record);
  }
  const busy = await heldPorts(ctx.plan.commands, round.explored ? undefined : 0);
  if (busy.length > 0) {
    await escalateBlocked(ctx, busy);
    return false;
  }
  if (round.explored) return true;

  const clone = await openClone(ctx, record, round);
  if (!clone) return false;
  const rule = await testRule(ctx);
  try {
    const changed = new Set(await ctx.worktree.changedSince(round.start));
    const { vendor, model, stopped, report } = await explore(ctx, record, round, clone, rule);
    // The agent works in the clone. A change it made to the worktree goes back.
    const strayed = (await ctx.worktree.changedSince(round.start)).filter((p) => !changed.has(p));
    await ctx.worktree.restorePaths(round.start, strayed);
    const taken = await takeTests(
      ctx.services.runner,
      clone,
      rule,
      ctx.store.path(takenDir(round.round)),
    );
    let next = allBugs(record).length;
    round.undefinedBehavior = [...(report?.undefinedBehavior ?? [])];
    for (const bug of report?.bugs ?? []) {
      const problem = basisProblem(bug.basis, ctx.plan);
      if (problem === null) {
        next += 1;
        round.bugs.push({ ...bug, id: bugId(next), status: "reported" });
        continue;
      }
      round.undefinedBehavior.push({
        title: bug.title,
        detail: `${bug.actual} The agent reported it as a bug with the basis "${bug.basis}", but ${problem}.`,
      });
    }
    round.explored = {
      vendor,
      ...(model !== undefined ? { model } : {}),
      stopped,
      reported: report !== null,
      summary: report?.summary ?? "",
      tried: report?.tried ?? [],
      notTried: report?.notTried ?? [],
      ...taken,
    };
    await save(ctx, record);
  } finally {
    await closeExploreClone(clone.folder);
  }
  delete round.folder;
  await save(ctx, record);
  const held = await heldPorts(ctx.plan.commands);
  if (held.length === 0) return true;
  await escalateBlocked(ctx, held);
  return false;
}

// ---------------------------------------------------------------------------
// Part 2: check the bugs' tests

/** Puts the worktree back to the round's start, then adds the files that the tests of `bugs` need. */
async function placeTests(
  ctx: BuildContext,
  round: UseRound,
  bugs: readonly UseBug[],
): Promise<void> {
  await ctx.worktree.restorePaths(round.start, await ctx.worktree.changedSince(round.start));
  const taken = round.explored?.files ?? [];
  const from = ctx.store.path(takenDir(round.round));
  const tests = bugs.map((b) => b.test.file).filter((file) => taken.includes(file));
  for (const path of await neededFiles(tests, taken, from)) {
    const target = join(ctx.worktree.path, path);
    await mkdir(dirname(target), { recursive: true });
    await cp(join(from, path), target);
  }
}

/** Keeps the files that the tests of `bugs` need among the round's changes, and puts every other one back. */
async function keepTests(
  ctx: BuildContext,
  round: UseRound,
  bugs: readonly UseBug[],
): Promise<string[]> {
  const changed = await ctx.worktree.changedSince(round.start);
  const rule = await testRule(ctx);
  const existed = new Set(await ctx.worktree.existingAt(round.start, changed));
  const allowed = changed.filter((path) => rule.problem(path, existed.has(path)) === null);
  const tests = bugs.map((b) => b.test.file).filter((file) => allowed.includes(file));
  const needed = await neededFiles(tests, allowed, ctx.worktree.path);
  await ctx.worktree.restorePaths(
    round.start,
    changed.filter((path) => !needed.includes(path)),
  );
  return needed;
}

/** Why a bug's entry names no test that the engine can run, or `null`. */
function entryProblem(
  bug: UseBug,
  bugs: readonly UseBug[],
  files: { changed: ReadonlySet<string>; existed: ReadonlySet<string> },
  rule: BugTestRule,
): string | null {
  const { file, name, command } = bug.test;
  if (file === "" || name === "" || command === "") {
    return "the report names no test file in the repository, no test name, or no command for it";
  }
  if (!files.changed.has(file)) {
    const why = rule.problem(file, files.existed.has(file));
    return why === null
      ? `${file} isn't a file that you added or changed`
      : `${file} can't hold the test: ${why}`;
  }
  const others = bugs.filter((b) => b !== bug && b.test.file === file).map((b) => b.id);
  return others.length > 0
    ? `${file} also holds the test of ${others.join(", ")}: give each bug a test file of its own`
    : null;
}

/**
 * Runs each bug's test twice, and the plan's type check and lint commands
 * with the tests in place. Returns the reason for each bug whose test doesn't
 * hold, by ID, and saves the failing output of the ones that do.
 */
async function testProblems(
  ctx: BuildContext,
  round: UseRound,
  bugs: readonly UseBug[],
): Promise<Map<string, string>> {
  const rule = await testRule(ctx);
  const named = bugs.map((b) => b.test.file).filter((file) => file !== "");
  const files = {
    changed: new Set(await ctx.worktree.changedSince(round.start)),
    existed: new Set(await ctx.worktree.existingAt(round.start, named)),
  };
  const problems = new Map<string, string>();
  for (const bug of bugs) {
    const problem = entryProblem(bug, bugs, files, rule);
    if (problem) problems.set(bug.id, problem);
  }
  const runnable = bugs.filter((b) => !problems.has(b.id));
  const check = () =>
    runRedCheck({
      worktree: ctx.worktree,
      tests: runnable.map(listed),
      commands: ctx.plan.commands,
      holds: new Set(),
      shell: stopLeftovers(ctx.services.shell),
      signal: ctx.signal,
    });
  const first = await check();
  const second = await check();
  stopIfCancelled(ctx);
  runnable.forEach((bug, i) => {
    const [one, two] = [first.tests[i], second.tests[i]];
    if (!one || !two) return;
    bug.output = two.outputTail;
    const problem =
      one.outcome !== two.outcome
        ? `its test gave two different results on the same code: first, ${one.reason}, and then, ${two.reason}`
        : one.outcome === "failed"
          ? null
          : one.outcome === "passed"
            ? "its test passes, so it doesn't show the bug"
            : `its test doesn't fail on an assertion: ${one.reason}`;
    if (problem) problems.set(bug.id, `${problem}. Output:\n${one.outputTail}`);
  });
  const holding = runnable.filter((b) => !problems.has(b.id));
  if (holding.length === 0) return problems;
  for (const failed of await checkCommands(ctx)) {
    const blamed = bugs.filter((b) => b.test.file !== "" && failed.includes(b.test.file));
    // A command that failed before the tests came says nothing about them.
    if (blamed.length === 0 && round.failedBefore?.includes(commandLine(failed))) continue;
    for (const bug of blamed.length > 0 ? blamed : holding) {
      const earlier = problems.get(bug.id);
      problems.set(bug.id, earlier ? `${earlier}\n${failed}` : failed);
    }
  }
  stopIfCancelled(ctx);
  return problems;
}

/** The first line of a failed check, which names its command. */
function commandLine(problem: string): string {
  return problem.split("\n", 1)[0] ?? "";
}

/** The Test engineer's task for tests that don't hold, or for one that the owner ruled on. */
function repairTask(
  ctx: BuildContext,
  rule: BugTestRule,
  id: string,
  description: string[],
  context: string[],
): RoleTask {
  return {
    id,
    title: `Tests of bugs in ${ctx.plan.title}`,
    description: [
      "An agent used the finished product and reported these bugs, each with a test. This isn't tests first: the code exists.",
      ...description,
      "Don't change the product or another test. Run the project's formatter, lint, and type check on the test files.",
      testEnvironmentNote(ctx.plan.commands),
    ]
      .filter(Boolean)
      .join(" "),
    repoPath: ctx.worktree.path,
    branch: ctx.state.branch,
    ownedFiles: rule.paths,
    criteria: [],
    context: context.join("\n"),
    answer: TEST_REPAIR_ANSWER,
  };
}

/** Sends the tests in `round.repair` back to the Test engineer, once, and applies its answer. */
async function repairTests(ctx: BuildContext, record: UseRecord, round: UseRound): Promise<void> {
  const repair = round.repair;
  if (!repair) return;
  if (!repair.output) {
    const bugs = round.bugs.filter((b) => repair.sentBack[b.id] !== undefined);
    const outcome = await ctx.callSeat({
      seat: TEST_ENGINEER,
      key: repair.callKey,
      step: "harden",
      task: repairTask(
        ctx,
        await testRule(ctx),
        "bug-tests",
        [
          "The engine ran each test, and these don't show their bug. Correct each one, so that it fails on an assertion that states the expected behavior, every time it runs, and passes once the bug is fixed. Each bug needs a test file of its own.",
          QUIET_TEST_NOTE,
          "When you can't reproduce a bug, withdraw it. A test that still doesn't hold after this call is dropped.",
        ],
        bugs.flatMap((b) => [
          "",
          untrusted(
            [...bugText(b, ctx.plan), "", `The problem: ${repair.sentBack[b.id]}`].join("\n"),
          ),
        ]),
      ),
      taskIds: ctx.plan.tasks.map((task) => task.id),
      started: async () => {
        // Message turns can commit while the call waits for the seat. A
        // restart that makes the call again keeps the first turn's head, so
        // the interrupted agent's commits still count as its changes.
        repair.turn ??= await ctx.worktree.head();
        round.start = repair.turn;
        await save(ctx, record);
      },
    });
    repair.output = outcome.output;
    await save(ctx, record);
    await ctx.calls.checkpoint();
  }
  const repairs = parseRepairs(repair.output);
  for (const bug of round.bugs) {
    const entry = repairs.get(bug.id);
    if (!entry || bug.status !== "reported" || repair.sentBack[bug.id] === undefined) continue;
    if (entry.withdrawn) {
      bug.status = "unproven";
      bug.note = `The Test engineer withdrew it: ${entry.reason}`;
    } else {
      bug.test = entry.test;
    }
  }
}

/** Part 2: the tests that hold join the branch and the lock, and every other bug stays unproven. */
async function checkTests(ctx: BuildContext, record: UseRecord, round: UseRound): Promise<void> {
  if (round.locked) return;
  const reported = () => round.bugs.filter((b) => b.status === "reported");
  if (!round.repair && reported().length > 0) {
    await ctx.worktree.restorePaths(round.start, await ctx.worktree.changedSince(round.start));
    round.failedBefore = (await checkCommands(ctx)).map(commandLine);
    await placeTests(ctx, round, reported());
    const problems = await testProblems(ctx, round, reported());
    if (problems.size > 0) {
      round.repair = {
        callKey: `harden-use-tests-${round.round}`,
        sentBack: Object.fromEntries(problems),
      };
      await save(ctx, record);
    }
  }
  if (round.repair) {
    await repairTests(ctx, record, round);
    while (reported().length > 0) {
      await keepTests(ctx, round, reported());
      const problems = await testProblems(ctx, round, reported());
      if (problems.size === 0) break;
      for (const bug of reported()) {
        const problem = problems.get(bug.id);
        if (problem === undefined) continue;
        bug.status = "unproven";
        bug.note = `Dropped after one return: ${problem}`;
      }
    }
  }
  const proven = reported();
  const files = await keepTests(ctx, round, proven);
  if (await ctx.worktree.dirty()) {
    await ctx.worktree.commitAll(`test: add the tests of bugs found in use, round ${round.round}`);
  }
  if (proven.length > 0) {
    await joinLock(
      ctx.store,
      ctx.worktree,
      { tests: proven.map(listed), files },
      { redCheck: USE_RECORD, lockedAt: new Date(ctx.services.clock.now()).toISOString() },
    );
  }
  for (const bug of proven) bug.status = "open";
  round.locked = { bugs: proven.map((b) => b.id), files };
  await save(ctx, record);
}

// ---------------------------------------------------------------------------
// Part 3: fix the bugs

/** Runs every locked bug's test and the plan's commands, and records which bugs are fixed. */
async function verifyFixes(
  ctx: BuildContext,
  record: UseRecord,
): Promise<{ passed: boolean; report: string }> {
  const bugs = allBugs(record).filter((b) => b.status === "open" || b.status === "fixed");
  const result = await runTaskGate({
    worktree: ctx.worktree,
    base: await ctx.worktree.head(),
    writable: ["**"],
    commands: ctx.plan.commands,
    listed: bugs.map(listed),
    shell: stopLeftovers(ctx.services.shell),
    baseline: await loadBaseline(ctx.store),
    protect: [...ctx.plan.tasks.flatMap((t) => t.tests), ...bugs.map((b) => b.test.file)],
    signal: ctx.signal,
  });
  stopIfCancelled(ctx);
  for (const bug of bugs) {
    bug.status = listedPassed(result, listed(bug), ctx.plan.commands) ? "fixed" : "open";
  }
  return { passed: result.passed, report: result.passed ? "" : gateReport(result) };
}

async function fixTask(
  ctx: BuildContext,
  record: UseRecord,
  open: readonly UseBug[],
  report: string,
  n: number,
): Promise<RoleTask> {
  const owned = [
    ...new Set([
      ...ctx.plan.tasks.flatMap((t) => t.ownedFiles),
      ...(await ctx.worktree.changedSince(ctx.state.base)),
      ...checkGrants(ctx.state.escalations, "harden"),
    ]),
  ].sort();
  return {
    id: "use-fix",
    title: `Fix of bugs found in use of ${ctx.plan.title}`,
    description: [
      "Every task passed, and then an agent used the finished product and found bugs. The review run hasn't started yet. Each bug has a locked test that fails.",
      "Fix the cause of each bug, not only the case in its test, so that every listed test passes, and change nothing else about what the code does. Keep the plan's test, type check, and lint commands passing.",
      "You can't change a bug's test. When you believe that a test is wrong, put its file in your report's dispute field with your reason: the owner decides, and the test stays until then.",
    ].join(" "),
    repoPath: ctx.worktree.path,
    branch: ctx.state.branch,
    ownedFiles: owned,
    criteria: ctx.plan.criteria.map((c) => ({ id: c.id, text: c.text })),
    context: [
      `This is fix ${n} of at most ${USE_FIXES}. After it, the engine runs every bug's test and the plan's commands.`,
      ...(record.rulings ?? []).flatMap((r) => [
        "",
        `The owner ruled that the test of ${r.bug} stands as written${r.note ? ":" : "."}`,
        ...(r.note ? ["", untrusted(r.note)] : []),
      ]),
      ...(open.length > 0 ? ["", "The open bugs:"] : []),
      ...open.flatMap((bug) => ["", untrusted(bugText(bug, ctx.plan).join("\n"))]),
      "",
      "What fails:",
      "",
      untrusted(report),
    ].join("\n"),
  };
}

/** The bug whose test a Developer's dispute names, by its file or by the bug's ID. */
function disputedBug(record: UseRecord, named: string): UseBug | undefined {
  const path = named.replace(/^\.\//, "");
  return allBugs(record).find(
    (b) =>
      (b.status === "open" || b.status === "fixed") &&
      (b.id === path || b.test.file === path || path.endsWith(`/${b.test.file}`)),
  );
}

async function escalateDispute(ctx: BuildContext, bug: UseBug, reason: string): Promise<void> {
  const { slug } = ctx.state;
  await ctx.escalate({
    kind: "harden",
    level: "owner",
    taskId: null,
    bugs: [bug.id],
    summary: `The Developer disputes the test of ${bug.id}, "${bug.title}": is this a bug?`,
    details: [
      ...bugText(bug, ctx.plan),
      "",
      "The Developer's reason:",
      "",
      reason,
      "",
      "The test stays locked until the owner decides. Ask the owner, then record the answer:",
      "",
      `- The test is right: aio-build resolve ${slug} ESCALATION retry --owner. The Developer must make it pass.`,
      `- The test or the bug is wrong: aio-build resolve ${slug} ESCALATION clarify --owner --note "THE OWNER'S READING". The Test engineer changes the test to match, or withdraws the bug.`,
      `- It's a bug, and it can stay: aio-build resolve ${slug} ESCALATION retry --owner --changes scope. The pull request lists it under "Known bugs".`,
    ].join("\n"),
  });
}

async function escalateOpen(
  ctx: BuildContext,
  open: readonly UseBug[],
  report: string,
): Promise<void> {
  const { slug } = ctx.state;
  const ids = open.map((b) => b.id);
  await ctx.escalate({
    kind: "harden",
    level: "project_manager",
    taskId: null,
    ...(ids.length > 0 ? { bugs: ids } : {}),
    summary:
      ids.length > 0
        ? `${ids.join(", ")} ${ids.length === 1 ? "is" : "are"} still open after ${USE_FIXES} Developer fix calls.`
        : `The plan's commands fail after ${USE_FIXES} Developer fix calls for the bugs found in use.`,
    details: [
      ...open.flatMap((bug) => [...bugText(bug, ctx.plan), ""]),
      report,
      "",
      `A retry gives the Developer ${USE_FIXES} more fix calls, and --own FILES gives them files outside their paths.`,
      ...(ids.length > 0
        ? [
            `Only the owner can accept a bug as known: aio-build resolve ${slug} ESCALATION retry --owner --changes scope --bugs IDS. Without --bugs, the owner accepts every bug that this escalation names. An accepted bug's test leaves the build, and the pull request lists the bug under "Known bugs".`,
          ]
        : []),
    ].join("\n"),
  });
}

/** Takes the tests of `bugs` out of the branch and the lock, with the files that only they need. */
async function removeTests(
  ctx: BuildContext,
  record: UseRecord,
  bugs: readonly UseBug[],
  message: string,
): Promise<void> {
  const tests = lockedBugTests(await readTestLock(ctx.store)).map((t) => t.criterion);
  const leaving = new Set(bugs.map((b) => b.id).filter((id) => tests.includes(id)));
  for (const round of record.rounds) {
    const ids = round.locked?.bugs.filter((id) => leaving.has(id)) ?? [];
    if (!round.locked || ids.length === 0) continue;
    const staying = round.bugs.filter((b) => tests.includes(b.id) && !leaving.has(b.id));
    const needed = await neededFiles(
      staying.map((b) => b.test.file),
      round.locked.files,
      ctx.worktree.path,
    );
    const files = round.locked.files.filter((file) => !needed.includes(file));
    await ctx.worktree.restorePaths(round.start, files);
    if (await ctx.worktree.dirty()) await ctx.worktree.commitAll(message);
    await leaveLock(ctx.store, ctx.worktree, { bugs: ids, files });
  }
}

/** Takes the tests of the bugs that the owner accepted out of the branch and the lock. */
export async function removeKnownBugs(ctx: BuildContext): Promise<void> {
  const record = await readRecord(ctx);
  const known = record ? allBugs(record).filter((b) => b.status === "known") : [];
  if (!record || known.length === 0) return;
  await removeTests(
    ctx,
    record,
    known,
    `test: leave out the tests of the known bugs ${known.map((b) => b.id).join(", ")}`,
  );
}

/**
 * Applies the owner's reading of a disputed test: the Test engineer changes
 * the test or withdraws the bug. The changed test can pass, when the code
 * does what the owner means already, but it must give the same result twice.
 * Returns `false` when the step escalated.
 */
async function amendTest(ctx: BuildContext, record: UseRecord): Promise<boolean> {
  const amendment = record.amendment;
  const bug = allBugs(record).find((b) => b.id === amendment?.bug);
  if (!amendment || !bug) return true;
  const { file } = bug.test;
  const outcome = await ctx.callSeat({
    seat: TEST_ENGINEER,
    key: `harden-use-amend-${amendment.n}`,
    step: "harden",
    task: repairTask(
      ctx,
      { ...(await testRule(ctx)), paths: [file] },
      "bug-test-ruling",
      [
        "The Developer disputed this test, and the owner ruled on it. The owner's reading ranks above yours. Change the test so that it checks the owner's reading, in the same file, or withdraw the bug when the owner says that there is none.",
        "The changed test may pass already. It must give the same result every time it runs, and a failure must be on an assertion.",
      ],
      [
        untrusted(
          [
            ...bugText(bug, ctx.plan),
            "",
            `The Developer's reason: ${amendment.reason}`,
            "",
            `The owner's ruling: ${amendment.note}`,
          ].join("\n"),
        ),
      ],
    ),
    taskIds: ctx.plan.tasks.map((task) => task.id),
    started: async () => {
      amendment.turn ??= await ctx.worktree.head();
      await save(ctx, record);
    },
  });
  await ctx.calls.checkpoint();
  const start = amendment.turn ?? (await ctx.worktree.head());
  const changed = (await ctx.worktree.changedSince(start)).filter((path) => path !== file);
  await ctx.worktree.restorePaths(start, changed);
  const entry = parseRepairs(outcome.output).get(bug.id);
  if (entry?.withdrawn) {
    await ctx.worktree.restorePaths(start, [file]);
    bug.status = "withdrawn";
    bug.note = `Withdrawn after the owner's ruling: ${amendment.note}`;
    await removeTests(ctx, record, [bug], `test: leave out the test of the withdrawn ${bug.id}`);
    delete record.amendment;
    await save(ctx, record);
    return true;
  }
  const test = {
    file,
    name: entry?.test.name || bug.test.name,
    command: entry?.test.command || bug.test.command,
  };
  const check = () =>
    runRedCheck({
      worktree: ctx.worktree,
      tests: [{ ...test, criterion: bug.id }],
      commands: ctx.plan.commands,
      holds: new Set([bug.id]),
      shell: stopLeftovers(ctx.services.shell),
      signal: ctx.signal,
    });
  const [first, second] = [(await check()).tests[0], (await check()).tests[0]];
  stopIfCancelled(ctx);
  const problems = [
    ...(first?.outcome === "error" ? [`The test doesn't hold: ${first.reason}.`] : []),
    ...(first?.outcome !== second?.outcome
      ? ["The test gave two different results on the same code."]
      : []),
    ...(await checkCommands(ctx)).filter((problem) => problem.includes(file)),
  ];
  if (problems.length > 0) {
    await ctx.worktree.restorePaths(start, [file]);
    await ctx.escalate({
      kind: "harden",
      level: "project_manager",
      taskId: null,
      bugs: [bug.id],
      summary: `The Test engineer's change to the test of ${bug.id} doesn't hold, so the engine put the test back.`,
      details: [
        ...problems,
        "",
        "A retry gives the Test engineer the owner's ruling again. The owner can also accept the bug as known with retry --owner --changes scope.",
      ].join("\n"),
    });
    return false;
  }
  bug.test = test;
  if (await ctx.worktree.dirty()) {
    await ctx.worktree.commitAll(`test: match the test of ${bug.id} to the owner's ruling`);
  }
  await joinLock(
    ctx.store,
    ctx.worktree,
    { tests: [listed(bug)], files: [file] },
    { redCheck: USE_RECORD, lockedAt: new Date(ctx.services.clock.now()).toISOString() },
  );
  delete record.amendment;
  await save(ctx, record);
  return true;
}

/** Part 3. Returns `false` when the step escalated. */
async function fixBugs(ctx: BuildContext, record: UseRecord, round: UseRound): Promise<boolean> {
  if ((round.locked?.bugs ?? []).length === 0) return true;
  if (!(await amendTest(ctx, record))) return false;
  // The check of the tests ran each one against this code, so the first call
  // needs no other run.
  const fixes: UseFixes = (round.fixes ??= {
    set: 0,
    attempts: 0,
    calls: 0,
    report: round.bugs
      .filter((b) => b.status === "open")
      .map((b) => `${b.id}, \`${b.test.command}\`:\n${b.output ?? ""}`)
      .join("\n\n"),
  });
  for (;;) {
    await ctx.calls.checkpoint();
    if (fixes.report === undefined) {
      const run = await verifyFixes(ctx, record);
      if (!run.passed) fixes.report = run.report;
      await save(ctx, record);
      if (run.passed) return true;
    }
    const report = fixes.report ?? "";
    const open = allBugs(record).filter((b) => b.status === "open");
    if (!fixes.pending) {
      if (fixes.attempts >= USE_FIXES) {
        await escalateOpen(ctx, open, report);
        return false;
      }
      fixes.attempts += 1;
      fixes.calls += 1;
      fixes.pending = true;
      await save(ctx, record);
    }
    const answer = await developerFix(
      ctx,
      await fixTask(ctx, record, open, report, fixes.attempts),
      `harden-use-fix-${round.round}-${fixes.set}-${fixes.calls}`,
      fixes.attempts,
      "fix: fix the bugs found in use",
      "harden",
    );
    delete fixes.pending;
    delete fixes.report;
    const dispute = disputeOf(answer);
    const bug = dispute ? disputedBug(record, dispute.test) : undefined;
    const ruled = bug && record.rulings?.some((r) => r.bug === bug.id);
    if (!dispute || !bug || ruled) {
      // A dispute that names no bug's test, or one that the owner ruled on, is an ordinary fix.
      await save(ctx, record);
      continue;
    }
    fixes.attempts -= 1;
    record.dispute = { bug: bug.id, reason: dispute.reason };
    await save(ctx, record);
    await escalateDispute(ctx, bug, dispute.reason);
    return false;
  }
}

// ---------------------------------------------------------------------------
// The step's part

/** True when `round` is a large build's first one and locked a high or medium bug. */
function needsAnother(plan: UsePlan, round: UseRound): boolean {
  const locked = new Set(round.locked?.bugs);
  return (
    plan.size === "large" &&
    round.round === 1 &&
    round.bugs.some((b) => locked.has(b.id) && b.severity !== "low")
  );
}

/** Runs use and fix. Returns `"wait"` when the step escalated. */
export async function runUse(ctx: BuildContext): Promise<"passed" | "wait"> {
  const record: UseRecord = (await readRecord(ctx)) ?? { rounds: [] };
  if (record.finished || record.skipped) return "passed";
  const skipped = skipsUse(ctx.plan);
  if (skipped) {
    await save(ctx, { rounds: [], skipped });
    return "passed";
  }
  try {
    await removeKnownBugs(ctx);
    for (let n = 1; ; n += 1) {
      let round = record.rounds[n - 1];
      if (!round) {
        round = {
          round: n,
          start: await ctx.worktree.head(),
          callKey: `harden-use-${n}-1`,
          attempt: 1,
          bugs: [],
          undefinedBehavior: [],
        };
        record.rounds.push(round);
        await save(ctx, record);
      }
      if (!round.done) {
        await ctx.calls.checkpoint();
        if (!(await useProduct(ctx, record, round))) return "wait";
        await ctx.calls.checkpoint();
        await checkTests(ctx, record, round);
        if (!(await fixBugs(ctx, record, round))) return "wait";
        round.done = true;
        await save(ctx, record);
      }
      if (!needsAnother(ctx.plan, round)) break;
    }
  } catch (error) {
    const draft = escalationForCallError(error, null);
    if (!draft) throw error;
    await ctx.escalate(draft);
    return "wait";
  }
  record.finished = true;
  await save(ctx, record);
  return "passed";
}

/**
 * The bugs that a resolution accepts as known: the ones it names, or, on a
 * harden escalation, every bug that the escalation names. A release ready
 * escalation can hold failures of the base too, which the same decision
 * accepts, so there the resolution must name the bugs.
 */
export function acceptedBugs(
  escalation: Pick<Escalation, "bugs" | "kind">,
  request: Pick<EscalationResolve, "action" | "by" | "bugs" | "changes">,
): string[] {
  if (!escalation.bugs || request.action !== "retry" || request.by !== "owner") return [];
  if (!request.changes.includes("scope")) return [];
  return request.bugs ?? (escalation.kind === "harden" ? escalation.bugs : []);
}

/** Marks the bugs that a resolution accepts as known. The step then takes out their tests. */
export async function acceptBugs(
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
): Promise<void> {
  const ids = acceptedBugs(escalation, request);
  const record = await readRecord(ctx);
  if (!record || ids.length === 0) return;
  for (const bug of allBugs(record).filter((b) => ids.includes(b.id))) {
    bug.status = "known";
    bug.note = `The owner accepted it at ${escalation.id}.${request.note ? ` ${request.note}` : ""}`;
    if (record.amendment?.bug === bug.id) delete record.amendment;
  }
  await save(ctx, record);
}

/**
 * Prepares use and fix to go on after its escalation was resolved: the
 * Developer gets new fix calls, after the engine runs the tests again. For a
 * disputed test, a `clarify` sends the owner's reading to the Test engineer,
 * and a `retry` keeps the test.
 */
export async function reopenUse(
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
): Promise<void> {
  await acceptBugs(ctx, escalation, request);
  const record = await readRecord(ctx);
  if (!record || record.finished || record.skipped) return;
  const dispute = record.dispute;
  if (dispute && !acceptedBugs(escalation, request).includes(dispute.bug)) {
    if (request.action === "clarify" && request.note) {
      record.amendment = { n: amendmentCount(ctx) + 1, ...dispute, note: request.note };
    } else {
      const ruling = { bug: dispute.bug, ...(request.note ? { note: request.note } : {}) };
      record.rulings = [...(record.rulings ?? []), ruling];
    }
  } else if (record.amendment) {
    // The call before it answered, and its test didn't hold.
    record.amendment.n = amendmentCount(ctx) + 1;
    delete record.amendment.turn;
    if (request.note) record.amendment.note = `${record.amendment.note}\n\n${request.note}`;
  }
  delete record.dispute;
  const fixes = record.rounds.find((r) => !r.done)?.fixes;
  if (fixes) {
    Object.assign(fixes, { set: fixes.set + 1, attempts: 0, calls: 0 });
    delete fixes.pending;
    delete fixes.report;
  }
  await save(ctx, record);
}

/** The resolved harden escalations that name bugs, so each amendment's call has a key of its own. */
function amendmentCount(ctx: BuildContext): number {
  return ctx.state.escalations.filter(
    (e) => e.kind === "harden" && e.bugs !== undefined && e.status === "resolved",
  ).length;
}

// ---------------------------------------------------------------------------
// What the later steps show

/** The locked tests of the bugs found in use, for the final gate. */
export async function bugTests(ctx: BuildContext): Promise<ListedTest[]> {
  return lockedBugTests(await readTestLock(ctx.store));
}

function bugLines(bugs: readonly UseBug[], notes = false): string[] {
  return bugs.map(
    (b) =>
      `- ${b.id} (${b.severity}): ${b.title}${notes && b.note ? `. ${firstLine(b.note)}` : ""}`,
  );
}

function firstLine(text: string): string {
  return (text.split("\n", 1)[0] ?? "").replace(/ Output:$/, "");
}

function stoppedText(round: UseRound): string[] {
  const { stopped, reported } = round.explored ?? {};
  if (!stopped) return [];
  const limits: Record<CallCap, string> = {
    tokens: "input token cap",
    time: "time limit",
    output: "output limit",
    turns: "turn cap",
  };
  return [
    `- Round ${round.round}'s exploring call stopped at its ${limits[stopped]}. ${
      reported
        ? "The engine used the report it had saved."
        : "It left no report, so the round found nothing."
    }`,
  ];
}

/** The bugs and the areas for the review run's intent, or `""` when the build didn't run use and fix. */
export async function useIntent(ctx: BuildContext): Promise<string> {
  const record = await readRecord(ctx);
  if (!record || record.rounds.length === 0) return "";
  const bugs = allBugs(record);
  const having = (...statuses: BugStatus[]) => bugs.filter((b) => statuses.includes(b.status));
  const section = (title: string, lines: readonly string[]) =>
    lines.length > 0 ? [title, ...lines] : [];
  const areas = (pick: "tried" | "notTried") =>
    record.rounds.flatMap((r) => r.explored?.[pick] ?? []).map((area) => `- ${area}`);
  return [
    "Before this review, an agent used the finished product and wrote a failing test for each bug it found.",
    ...section(
      "Bugs found and fixed, each with a test that passes on this diff:",
      bugLines(having("fixed")),
    ),
    ...section(
      "Known bugs, which the owner accepted, so don't report them:",
      bugLines(having("known")),
    ),
    ...section(
      "Bugs it reported without a test that shows them, which nobody checked:",
      bugLines(having("unproven")),
    ),
    ...section("Areas it tried:", areas("tried")),
    ...section("Areas it didn't try:", areas("notTried")),
    "Spend the review on what use can't show, on the areas it didn't try, and on whether each fix covers the cause of its bug.",
  ].join("\n");
}

/**
 * Use and fix as lines for the digest, with `details`, or the pull request.
 * Empty for a build from before it, and for a pull request of a build that
 * skipped it.
 */
export async function useLines(ctx: BuildContext, details: boolean): Promise<string[]> {
  const record = await readRecord(ctx);
  if (!record) return [];
  if (record.skipped) return details ? [`- Use of the product: none. ${record.skipped}`] : [];
  const bugs = allBugs(record);
  const having = (status: BugStatus) => bugs.filter((b) => b.status === status);
  const undefinedBehavior = record.rounds.flatMap((r) => r.undefinedBehavior);
  const locked = new Set((await bugTests(ctx)).map((t) => t.criterion));
  const untested = having("fixed").filter((b) => !locked.has(b.id));
  const counts = [
    `${bugs.length} found`,
    `${having("fixed").length} fixed`,
    `${having("known").length} known`,
    `${having("unproven").length} unproven`,
    ...(having("withdrawn").length > 0 ? [`${having("withdrawn").length} withdrawn`] : []),
  ];
  const nested = (lines: readonly string[]) => (details ? lines.map((line) => `  ${line}`) : []);
  return [
    `- Use of the product before the review: ${record.rounds.length} ${record.rounds.length === 1 ? "round" : "rounds"}. Bugs: ${counts.join(", ")}. Undefined behavior: ${undefinedBehavior.length}.${details ? ` The record is in \`${USE_RECORD}\`.` : ""}`,
    ...nested(record.rounds.flatMap(stoppedText)),
    ...nested(having("fixed").map((b) => `- Fixed: ${b.id} (${b.severity}): ${b.title}`)),
    ...nested(
      untested.map(
        (b) => `- The review's fixer deleted the test of ${b.id}, so nothing checks it.`,
      ),
    ),
    ...nested(
      having("unproven").map(
        (b) => `- Unproven: ${b.id} (${b.severity}): ${b.title}. ${firstLine(b.note ?? "")}`,
      ),
    ),
    ...nested(
      undefinedBehavior.map((u) => `- Undefined behavior: ${u.title}. ${firstLine(u.detail)}`),
    ),
  ];
}

/** The "Known bugs" section of the digest and the pull request, or nothing without one. */
export async function knownBugsSection(ctx: BuildContext): Promise<string[]> {
  const record = await readRecord(ctx);
  const known = record ? allBugs(record).filter((b) => b.status === "known") : [];
  if (known.length === 0) return [];
  return [
    "## Known bugs",
    "",
    "An agent found these bugs by using the product before the review, and the owner accepted them. No test covers them.",
    "",
    ...known.flatMap((b) => [
      `- ${b.id} (${b.severity}): ${b.title}. Expected: ${b.expected} Actual: ${b.actual}`,
    ]),
    "",
  ];
}
