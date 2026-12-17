// The UI check: the part of the harden step that proves the UI check
// criteria. Tests first locks tests for the test criteria only, because a
// UI check runs the app, which doesn't exist before the code. So once the
// code exists, and before the review, the Test engineer lists a test for
// each UI check criterion that no locked test names: a browser test that a
// Developer wrote, or a new one in the test paths. Release ready runs the
// check again before the criteria trace, for a criterion that still has no
// locked test, such as in a build that an older engine started. The engine
// checks each round:
//
// - Each test names a UI check criterion in scope, and its file exists and
//   mentions that ID.
// - Each test's command passes, and runs at least one test: the code
//   exists, so there is no red check.
// - Each criterion in scope has a passing test.
// - The plan's type check and lint commands pass with the tests in place.
//
// A round that passes commits the Test engineer's files and adds its tests
// to the test lock, so the trace runs them and no later fix changes them.
// After `UI_CHECK_ROUNDS` rounds that fail, the step escalates, and a retry
// gives the Test engineer as many rounds again. Each round saves
// `ui-check/round-N.json` in the directory of the step that runs the check,
// `harden/` or `release/`, as it goes, so a restarted engine continues from
// the last finished part.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BuildCriterion } from "@aio/contracts";
import { RunCancelled } from "../../calls/index.js";
import { untrusted } from "../../prompts/templates.js";
import { CHECK_DIRS, PASSED_BEFORE, checkGrants, type CheckStep } from "../check-steps.js";
import type { BuildContext } from "../context.js";
import { escalationForCallError } from "../escalations.js";
import { outsideWritable } from "../gate.js";
import { parkedCriteria } from "../parked.js";
import type { ListedTest } from "../red-check.js";
import type { RoleTask } from "../roles/index.js";
import { runListedTest, setupNote, testEnvironmentNote } from "../test-command.js";
import { checkLock, joinLock, lockedBugTests, readTestLock } from "../test-lock.js";
import { TEST_ENGINEER, checkCommands } from "./tests-first.js";

/** The rounds the Test engineer gets in each run of the UI check before the step escalates. */
export const UI_CHECK_ROUNDS = 2;

/** Where a retry after `step`'s escalation starts, relative to the build directory. */
function retryFile(step: CheckStep): string {
  return `${CHECK_DIRS[step]}/ui-check-retry.json`;
}

/** A round file of the UI check that `step` runs, relative to the build directory. */
export function uiCheckRoundFile(step: CheckStep, round: number): string {
  return `${CHECK_DIRS[step]}/ui-check/round-${round}.json`;
}

/** One listed test's run. */
export interface UiCheckTest extends ListedTest {
  passed: boolean;
  outputTail: string;
}

/** A round's checks. */
export interface UiCheck {
  passed: boolean;
  problems: string[];
  /** The listed tests that the engine ran. */
  tests: UiCheckTest[];
  /** Changed files outside the Test engineer's paths, which the engine put back. */
  outside: string[];
}

/** One round of the UI check, as its round file saves it. */
export interface UiCheckRound {
  round: number;
  /** The worktree's `HEAD` when the round started. */
  start: string;
  /** The worktree's `HEAD` when the Test engineer's turn began. */
  turn?: string;
  callKey: string;
  answer?: { vendor: string; model: string; output: Record<string, unknown> };
  check?: UiCheck;
}

type CheckedRound = UiCheckRound & { check: UiCheck };

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * The UI check criteria that no locked test names, which the UI check
 * covers. A parked criterion's proof is what the engine can't lock, so the
 * check doesn't try it again. The single-session flow locks no tests and has
 * none.
 */
async function uncheckedUiCriteria(ctx: BuildContext): Promise<BuildCriterion[]> {
  if (ctx.plan.flow === "single_session") return [];
  const named = new Set((await readTestLock(ctx.store))?.tests.map((t) => t.criterion) ?? []);
  const parks = parkedCriteria(ctx.state.escalations);
  return ctx.plan.criteria.filter(
    (c) => c.verification === "ui" && !named.has(c.id) && !parks.has(c.id),
  );
}

/**
 * The paths the Test engineer may change: the plan's test paths and the
 * files that resolutions gave the checks of `step`.
 */
function uiCheckPaths(ctx: BuildContext, step: CheckStep): string[] {
  return unique([
    ...ctx.plan.tasks.flatMap((task) => task.tests),
    ...checkGrants(ctx.state.escalations, step),
  ]);
}

/**
 * The test files of the bugs that harden found in use. One can mention a
 * criterion that its bug breaks, and it proves only that the bug is gone, so
 * it never proves the criterion.
 */
async function bugTestFiles(ctx: BuildContext): Promise<Set<string>> {
  return new Set(lockedBugTests(await readTestLock(ctx.store)).map((t) => t.file));
}

/** The files the build changed that mention each criterion's ID, by ID, without the bugs' tests. */
async function mentions(
  ctx: BuildContext,
  criteria: readonly BuildCriterion[],
): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>(criteria.map((c) => [c.id, []]));
  const bugs = await bugTestFiles(ctx);
  for (const file of await ctx.worktree.changedSince(ctx.state.base)) {
    if (bugs.has(file)) continue;
    const content = await readText(join(ctx.worktree.path, file));
    if (content === null) continue;
    for (const c of criteria) {
      if (new RegExp(`\\b${c.id.replace(/[.]/g, "\\.")}\\b`).test(content)) {
        found.get(c.id)?.push(file);
      }
    }
  }
  return found;
}

function roundReport(check: UiCheck): string {
  const lines = ["Problems:", ...check.problems.map((p) => `- ${p}`)];
  for (const test of check.tests.filter((t) => !t.passed)) {
    lines.push("", `Output of \`${test.command}\` for "${test.name}":`, test.outputTail);
  }
  return lines.join("\n");
}

async function roundContext(
  ctx: BuildContext,
  criteria: readonly BuildCriterion[],
  n: number,
  last: number,
  previous: UiCheckRound | undefined,
): Promise<string> {
  const found = await mentions(ctx, criteria);
  const lines = [
    `This is UI check round ${n}. The step escalates to the Project manager after round ${last} when a criterion still has no passing test.`,
    "",
    "The build's changed files that mention each criterion, which can hold its test:",
    "",
    untrusted(
      criteria
        .map((c) => `- ${c.id}: ${found.get(c.id)?.join(", ") || "no changed file mentions it"}`)
        .join("\n"),
    ),
  ];
  if (previous?.check && !previous.check.passed) {
    lines.push(
      "",
      "The engine's checks sent the last round's tests back. Fix each problem in the report that follows.",
      "",
      untrusted(roundReport(previous.check)),
    );
  }
  return lines.join("\n");
}

function roleTask(
  ctx: BuildContext,
  step: CheckStep,
  criteria: readonly BuildCriterion[],
  paths: string[],
  context: string,
): RoleTask {
  return {
    id: "ui-check",
    title: `UI checks for ${ctx.plan.title}`,
    description: [
      "The code for these UI check criteria exists.",
      PASSED_BEFORE[step],
      "Prove each criterion with a test that runs the app, such as a headless browser test, and asserts on what the user sees.",
      "When a test in the repository already checks a criterion and names its ID, list it as it is. Otherwise, write one in the files you may change.",
      "This is not the red check: each test must pass now, and its command must run that test and at least one test.",
      "List at least one passing test for each criterion. The engine locks the tests you list, and the plan's type check and lint commands must pass with them in place.",
      testEnvironmentNote(ctx.plan.commands),
      setupNote(ctx.plan.commands),
    ]
      .filter(Boolean)
      .join(" "),
    repoPath: ctx.worktree.path,
    branch: ctx.state.branch,
    ownedFiles: paths,
    criteria: criteria.map((c) => ({ id: c.id, text: c.text })),
    context,
  };
}

/** Checks a round's answer and runs each listed test's command once. */
async function checkRound(
  ctx: BuildContext,
  criteria: readonly BuildCriterion[],
  paths: string[],
  record: UiCheckRound,
): Promise<UiCheck> {
  const problems: string[] = [];
  const from = record.turn ?? record.start;
  const outside = outsideWritable(await ctx.worktree.changedSince(from), paths);
  if (outside.length > 0) {
    await ctx.worktree.restorePaths(from, outside);
    problems.push(
      `These changed files are outside the files you may change, so the engine put them back: ${outside.join(", ")}.`,
    );
  }
  // A locked test stays as tests first locked it, beyond its formatting.
  const lock = await readTestLock(ctx.store);
  const lockCheck = lock ? await checkLock(ctx.worktree, lock) : null;
  if (lock && lockCheck && !lockCheck.passed) {
    await ctx.worktree.restorePaths(lock.commit, lockCheck.changed);
    problems.push(
      `These locked tests changed, so the engine put them back: ${lockCheck.changed.join(", ")}.`,
    );
  }
  const known = new Set(criteria.map((c) => c.id));
  const output = record.answer?.output ?? {};
  const entries: unknown[] = Array.isArray(output.tests) ? output.tests : [];
  if (!Array.isArray(output.tests)) problems.push("The report has no list of tests.");
  const listed: ListedTest[] = [];
  const bugs = await bugTestFiles(ctx);
  for (const [index, entry] of entries.entries()) {
    const fields =
      typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
    const file = text(fields.file);
    const name = text(fields.name);
    const criterion = text(fields.criterion);
    const command = text(fields.command);
    const named = `Test ${name ? `"${name}"` : index + 1}${file ? ` in ${file}` : ""}`;
    if (!file || !name || !command || !criterion) {
      const missing = [
        !file && "file",
        !name && "name",
        !criterion && "criterion",
        !command && "command",
      ].filter(Boolean);
      problems.push(`${named} has no ${missing.join(" or ")}.`);
      continue;
    }
    if (!known.has(criterion)) {
      problems.push(
        `${named} names criterion ${criterion}, which isn't one of the criteria to check: ${[...known].join(", ")}.`,
      );
      continue;
    }
    if (bugs.has(file)) {
      problems.push(
        `${named}: the file holds the test of a bug found in use, which proves only that the bug is gone.`,
      );
      continue;
    }
    const content = await readText(join(ctx.worktree.path, file));
    if (content === null) {
      problems.push(`${named}: the file doesn't exist.`);
      continue;
    }
    if (!content.includes(criterion)) {
      problems.push(`${named}: the file doesn't mention criterion ID ${criterion}.`);
      continue;
    }
    listed.push({ file, name, criterion, command });
  }
  const before = new Set(await ctx.worktree.untracked());
  const runs = new Map<string, { passed: boolean; outputTail: string; noTests?: boolean }>();
  const tests: UiCheckTest[] = [];
  for (const test of listed) {
    if (ctx.signal.aborted) break;
    let run = runs.get(test.command);
    if (!run) {
      run = await runListedTest(test.command, ctx.plan.commands, {
        repoPath: ctx.worktree.path,
        shell: ctx.services.shell,
        signal: ctx.signal,
      });
      runs.set(test.command, run);
    }
    tests.push({ ...test, passed: run.passed, outputTail: run.outputTail });
    if (!run.passed) {
      problems.push(
        `Test "${test.name}" in ${test.file} ${run.noTests ? "ran no tests" : "fails"} with \`${test.command}\`.`,
      );
    }
  }
  const leftovers = (await ctx.worktree.untracked()).filter((path) => !before.has(path));
  await ctx.worktree.remove(leftovers);
  const proven = new Set(tests.filter((t) => t.passed).map((t) => t.criterion));
  for (const c of criteria.filter((c) => !proven.has(c.id))) {
    problems.push(`Criterion ${c.id} has no passing test.`);
  }
  const all = [...problems, ...(await checkCommands(ctx))];
  return { passed: all.length === 0, problems: all, tests, outside };
}

/** Runs round `n` of `step`'s check, or returns its saved result when it already finished. */
async function round(
  ctx: BuildContext,
  step: CheckStep,
  criteria: readonly BuildCriterion[],
  n: number,
  last: number,
): Promise<CheckedRound> {
  const path = ctx.store.path(uiCheckRoundFile(step, n));
  let record = await ctx.store.readJson<UiCheckRound>(path);
  if (record?.check) return record as CheckedRound;
  if (!record) {
    const callKey = `${CHECK_DIRS[step]}-ui-check-${n}`;
    record = { round: n, start: await ctx.worktree.head(), callKey };
    await ctx.store.writeJson(path, record);
  }
  const previous =
    n > 1
      ? await ctx.store.readJson<UiCheckRound>(ctx.store.path(uiCheckRoundFile(step, n - 1)))
      : undefined;
  const paths = uiCheckPaths(ctx, step);
  const waited = record;
  const outcome = await ctx.callSeat({
    seat: TEST_ENGINEER,
    key: record.callKey,
    step,
    task: roleTask(
      ctx,
      step,
      criteria,
      paths,
      await roundContext(ctx, criteria, n, last, previous),
    ),
    taskIds: ctx.plan.tasks.map((task) => task.id),
    started: async () => {
      // A restart that runs the call again keeps the first turn's head, so
      // the interrupted agent's commits still count as its changes.
      waited.turn ??= await ctx.worktree.head();
      await ctx.store.writeJson(path, waited);
    },
  });
  record.answer = { vendor: outcome.vendor, model: outcome.model, output: outcome.output };
  await ctx.store.writeJson(path, record);
  await ctx.calls.checkpoint();
  const check = await checkRound(ctx, criteria, paths, record);
  // A check that the engine stopped part way says nothing about the round.
  if (ctx.signal.aborted) throw new RunCancelled();
  const checked: CheckedRound = { ...record, check };
  await ctx.store.writeJson(path, checked);
  return checked;
}

/**
 * Commits the round's files and adds its passing tests to the test lock, at
 * the new commit. The locked files that the round reformatted get their new
 * hashes: the round put back every other change to them.
 */
async function lock(ctx: BuildContext, step: CheckStep, record: CheckedRound): Promise<void> {
  if (await ctx.worktree.dirty()) {
    await ctx.worktree.commitAll(`test(build): add the UI checks for ${ctx.plan.title}`);
  }
  const tests = record.check.tests
    .filter((t) => t.passed)
    .map(({ file, name, criterion, command }) => ({ file, name, criterion, command }));
  await joinLock(
    ctx.store,
    ctx.worktree,
    { tests, files: tests.map((t) => t.file) },
    {
      redCheck: uiCheckRoundFile(step, record.round),
      lockedAt: new Date(ctx.services.clock.now()).toISOString(),
    },
  );
}

/**
 * Runs the UI check in `step` for the UI check criteria that no locked test
 * names and that aren't parked. Returns `"passed"` when there are none, or
 * when a round passed and its tests joined the test lock, and `"wait"` when
 * the step escalated.
 */
export async function runUiCheck(ctx: BuildContext, step: CheckStep): Promise<"passed" | "wait"> {
  const criteria = await uncheckedUiCriteria(ctx);
  if (criteria.length === 0) return "passed";
  const retry = await ctx.store.readJson<{ from: number }>(ctx.store.path(retryFile(step)));
  const from = retry?.from ?? 1;
  const last = from + UI_CHECK_ROUNDS - 1;
  let final: CheckedRound | undefined;
  try {
    for (let n = from; n <= last; n += 1) {
      await ctx.calls.checkpoint();
      final = await round(ctx, step, criteria, n, last);
      if (final.check.passed) {
        await lock(ctx, step, final);
        return "passed";
      }
    }
  } catch (error) {
    const draft = escalationForCallError(error, null);
    if (!draft) throw error;
    await ctx.escalate(draft);
    return "wait";
  }
  const proven = new Set(final?.check.tests.filter((t) => t.passed).map((t) => t.criterion));
  const missing = criteria.filter((c) => !proven.has(c.id)).map((c) => c.id);
  const ids = missing.length > 0 ? missing : criteria.map((c) => c.id);
  await ctx.escalate({
    kind: step,
    level: "project_manager",
    taskId: null,
    criteria: ids,
    summary: `The Test engineer's UI check found no passing test for ${ids.join(", ")} in ${UI_CHECK_ROUNDS} rounds.`,
    details: [
      final ? roundReport(final.check) : "",
      "",
      `Round files: ${Array.from({ length: UI_CHECK_ROUNDS }, (_, i) => uiCheckRoundFile(step, from + i)).join(", ")}.`,
      "",
      `A retry gives the Test engineer ${UI_CHECK_ROUNDS} more rounds. The Test engineer may change the plan's test paths. When a criterion's test belongs in another file, such as a browser test outside them, give it with \`aio-build resolve ${ctx.state.slug} ESCALATION retry --own FILES\`. When the app doesn't do what a criterion says, no test can pass until the code changes.`,
    ].join("\n"),
  });
  return "wait";
}

/**
 * Prepares `step`'s UI check to run again after its escalation was resolved:
 * the Test engineer gets new rounds after the last one.
 */
export async function reopenUiCheck(ctx: BuildContext, step: CheckStep): Promise<void> {
  let last = 0;
  while (await ctx.store.readJson(ctx.store.path(uiCheckRoundFile(step, last + 1)))) last += 1;
  if (last === 0) return;
  await ctx.store.writeJson(ctx.store.path(retryFile(step)), { from: last + 1 });
}
