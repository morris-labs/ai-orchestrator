// The brief tests step: before the review, the build must pass behavior tests
// that an agent wrote from the owner's brief without seeing the code. A
// build's own tests encode its Developers' reading of the brief, so passing
// them isn't the bar; these tests are the owner's reading. The step runs
// after the tasks, for a plan with owner's criteria, in three parts, and
// each saves its record under `brief-tests/` as it goes, so a restarted
// engine continues from the last finished part:
//
// 1. The suite (`brief-tests/author/round-N.json`). The engine writes the
//    brief, `brief-tests/brief.md`: the owner's criteria in the owner's
//    words, one numbered line each. The Brief tester, a confined seat, works
//    in a new folder outside the repository that holds only the brief and
//    its own earlier files. Its call can't read the repository, the build
//    worktree, or the build directory, has no shell, and gets no team chat
//    or session (see `BuildContext.callConfined()`), so the seat, not only
//    its prompt, keeps it from the code. It writes black-box tests and
//    adapter files whose functions throw `BRIEF_ADAPTER_UNFILLED`. The
//    engine checks each round:
//    - Each test names its owner's criteria and brief lines, the lines
//      include a line of each criterion, and its file names its ID.
//    - Each owner's criterion has a test.
//    - The red check: with the adapter unfilled, against a checkout of the
//      build base, each test fails, and not on a syntax, import, or load
//      error, or on a run of no tests.
//    A round that passes saves the author's files in `brief-tests/authored/`
//    and `brief-tests/authored.json`. Nothing else changes them: the engine
//    puts them back before every run.
// 2. The adapter (`brief-tests/adapter/round-N.json`). The Test engineer,
//    who sees the app, fills the adapter files in `brief-tests/suite/` so
//    that each function drives the app's real interface. It may change
//    nothing else: the engine puts back any other change, in the suite or
//    in the worktree.
// 3. The run (`brief-tests/runs/run-N.json`). The engine runs the suite's
//    setup commands and each test against the build worktree. A failing
//    test becomes a Developer fix call, through the fix path that the
//    release ready step uses, at most `BRIEF_TEST_FIXES` times before the
//    step escalates. The Developer can dispute a test in its report: a
//    dispute about an adapter file sends the adapter back to the Test
//    engineer, and a dispute about a test goes to the owner as a question,
//    while the test stays. The owner's `retry` keeps the test; a `clarify`
//    sends the owner's reading to the Brief tester, who amends the suite.
//
// When every test passes, the step saves the trace in
// `brief-tests/result.json`, which the review run's intent and the release
// ready digest read, and the build moves on to its review. The release ready
// step runs the suite again on the final branch (see `briefTestsGate()`).
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import type { BuildPlan, BuildStep, Escalation, EscalationResolve } from "@aio/contracts";
import { RunCancelled } from "../../calls/index.js";
import { runGateCommand, type GateCommandResult } from "../../gate/gate.js";
import { untrusted } from "../../prompts/templates.js";
import type { BuildContext } from "../context.js";
import { disputeOf } from "../disputes.js";
import { escalationForCallError } from "../escalations.js";
import { developerFix } from "../fix-call.js";
import { ERROR_PATTERNS, ranNoTests } from "../red-check.js";
import type { RoleTask } from "../roles/index.js";
import { stepGrants } from "../step-files.js";
import { inTestEnvironment, requireTests } from "../test-command.js";
import { TEST_ENGINEER } from "./tests-first.js";
import type { StepCapabilities, StepOutcome } from "./types.js";
import { makeCallTempDir } from "../../process/temp-parent.js";

/** The confined seat that writes the suite from the brief. */
export const BRIEF_TESTER = "brief-tester";

/** The rounds the Brief tester gets before the step escalates; a retry gives as many again. */
export const BRIEF_AUTHOR_ROUNDS = 3;

/** The rounds the Test engineer gets to fill the adapter before the step escalates. */
export const BRIEF_ADAPTER_ROUNDS = 2;

/** The Developer fix calls for failing brief tests before the step escalates. */
export const BRIEF_TEST_FIXES = 2;

/** The start of the error message of an adapter function that nobody filled in yet. */
export const UNFILLED = "BRIEF_ADAPTER_UNFILLED";

/** How long one brief test command can run. */
const TEST_TIMEOUT_MS = 10 * 60_000;

/** The step's files, relative to the build directory. */
export const BRIEF_TEST_FILES = {
  brief: "brief-tests/brief.md",
  suite: "brief-tests/suite",
  authored: "brief-tests/authored",
  authoredRecord: "brief-tests/authored.json",
  adapterRecord: "brief-tests/adapter.json",
  result: "brief-tests/result.json",
  fixes: "brief-tests/fixes.json",
  retry: "brief-tests/retry.json",
  amend: "brief-tests/amend.json",
  waiting: "brief-tests/waiting.json",
  rulings: "brief-tests/rulings.json",
  adapterDispute: "brief-tests/adapter-dispute.json",
} as const;

/** The brief's file name in the suite folder. */
const BRIEF_NAME = "BRIEF.md";

/** Folders the engine never copies or compares: the suite's own dependencies. */
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);

export function authorRoundFile(n: number): string {
  return `brief-tests/author/round-${n}.json`;
}

export function adapterRoundFile(n: number): string {
  return `brief-tests/adapter/round-${n}.json`;
}

export function runFile(n: number): string {
  return `brief-tests/runs/run-${n}.json`;
}

/** One brief test, as the Brief tester lists it. */
export interface BriefTest {
  id: string;
  name: string;
  /** The test file, relative to the suite folder. */
  file: string;
  /** The owner's criteria that the test checks, by ID. */
  criteria: string[];
  /** The brief lines that the test checks, such as `L5` or `L5-7`. */
  briefLines: string;
  /** Runs the test alone, from the suite folder, with `APP_DIR` set. */
  command: string;
}

/** The suite that passed the engine's checks, as `brief-tests/authored.json` saves it. */
export interface AuthoredSuite {
  /** The author round that wrote it. */
  round: number;
  setup: string[];
  /** The adapter files, relative to the suite folder. */
  adapter: string[];
  tests: BriefTest[];
  /** Each of the author's files, by path, with its SHA-256 hash. */
  files: Record<string, string>;
}

/** One test's run. */
export interface BriefTestRun {
  id: string;
  passed: boolean;
  /** Why the run counts as it does, in one line. */
  reason: string;
  /** True when the output shows an adapter function that nobody filled in. */
  unfilled: boolean;
  outputTail: string;
}

/** A round's checks. */
export interface BriefCheck {
  passed: boolean;
  problems: string[];
  runs: BriefTestRun[];
}

interface Answer {
  vendor: string;
  model: string;
  output: Record<string, unknown>;
}

/** One round of the Brief tester. */
export interface AuthorRound {
  round: number;
  callKey: string;
  answer?: Answer;
  check?: BriefCheck;
}

/** One round of the Test engineer's adapter. */
export interface AdapterRound {
  round: number;
  /** The worktree's `HEAD` when the round started. */
  start: string;
  callKey: string;
  answer?: Answer;
  check?: { passed: boolean; problems: string[] };
}

/** One run of the suite against the build. */
export interface SuiteRun {
  run: number;
  /** The worktree's `HEAD` that the suite ran against. */
  head: string;
  passed: boolean;
  problems: string[];
  tests: BriefTestRun[];
}

/** The step's trace, as `brief-tests/result.json` saves it. */
export interface BriefTestsResult {
  passed: boolean;
  /** Why the step didn't run, when it didn't. */
  skipped?: string;
  /** Each owner's criterion with its tests, by ID. */
  criteria: { id: string; tests: string[] }[];
  tests: (BriefTest & { passed: boolean })[];
  /** The run file of the passing run. */
  run?: string;
}

interface Fixes {
  round: number;
  /** The fix calls of the round that count against `BRIEF_TEST_FIXES`. */
  attempts: number;
  /**
   * Every fix call of the round, disputes included, which names each call's
   * key: a dispute doesn't count as a fix, but the next call must not reuse
   * its key, or the call cache would answer it with the same dispute.
   */
  calls?: number;
  /**
   * True from when a fix call is counted until its answer is in. An engine
   * restart in between makes the same call again, under the same key,
   * instead of counting another attempt.
   */
  pending?: boolean;
}

interface Retry {
  author?: number;
  adapter?: number;
}

/** What an open escalation of the step waits on, for its resolution. */
interface Waiting {
  phase: "author" | "adapter" | "fixes" | "dispute";
  /** For a dispute: the test and the Developer's reason. */
  test?: string;
  reason?: string;
}

/** The owner's ruling on a disputed test that the Brief tester applies. */
interface Amendment {
  test: string;
  reason: string;
  note: string;
  done: boolean;
}

/** An owner's ruling that a disputed test stands. */
interface Ruling {
  test: string;
  reason: string;
  note?: string;
}

/**
 * The brief tests make no plan change: they need owner's criteria, and a
 * plan places the Brief tester on a vendor that can confine it.
 */
export const CAPABILITIES: StepCapabilities = {
  unsupported: [
    {
      uses: (plan) => runsBriefTests(plan) && !confinable(plan),
      problem: `brief-tester-unconfined: The Brief tester writes the brief tests without seeing the code, and only a claude seat can be kept from reading it, but the plan places it on another vendor. Remove placements.${BRIEF_TESTER}.vendor, set singleVendor to null or claude, or set briefTests to false to build without brief tests.`,
    },
  ],
};

/** True when a build of `plan` runs the brief tests: it has owner's criteria and doesn't turn them off. */
export function runsBriefTests(plan: Pick<BuildPlan, "ownerCriteria" | "briefTests">): boolean {
  return plan.briefTests !== false && (plan.ownerCriteria?.length ?? 0) > 0;
}

/** The vendor that the plan's own levels place the Brief tester on, over the role's default. */
function placedVendor(plan: Pick<BuildPlan, "placements" | "singleVendor">): string {
  return plan.placements[BRIEF_TESTER]?.vendor ?? plan.singleVendor ?? "claude";
}

function confinable(plan: Pick<BuildPlan, "placements" | "singleVendor">): boolean {
  return placedVendor(plan) === "claude";
}

// ---------------------------------------------------------------------------
// The brief

/** The heading over the owner's brief in `BRIEF.md`. */
const OWNER_BRIEF_HEADING = "## The owner's brief, word for word";

/** The lines of the brief before the owner's brief, if the plan has one. */
function briefHead(plan: BuildPlan): string[] {
  const lines = [
    `# Brief: ${plan.title}`,
    "",
    "The owner's criteria, in the owner's words, one line each:",
    "",
    ...(plan.ownerCriteria ?? []).map((c) => `- ${c.id}: ${c.text.replace(/\s+/g, " ").trim()}`),
  ];
  if (plan.issue) {
    lines.push("", `The build started from issue ${plan.issue.repository}#${plan.issue.number}.`);
  }
  if (plan.ownerBrief) lines.push("", OWNER_BRIEF_HEADING, "");
  return lines;
}

/** The owner's brief as lines, without its final line break. */
function ownerBriefLines(plan: BuildPlan): string[] {
  return plan.ownerBrief
    ? plan.ownerBrief.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")
    : [];
}

/**
 * The text of the brief: the owner's criteria, one line each, the issue,
 * and the owner's brief word for word. The criteria come first, so their
 * line numbers never depend on the owner's brief.
 */
export function briefText(plan: BuildPlan): string {
  return `${[...briefHead(plan), ...ownerBriefLines(plan)].join("\n")}\n`;
}

/** The brief line of each owner's criterion, by ID, counted from 1. */
export function criterionLines(plan: BuildPlan): Map<string, number> {
  return new Map((plan.ownerCriteria ?? []).map((c, i) => [c.id, 5 + i]));
}

/** The first and last brief line of the owner's brief, or `null` without one. */
export function ownerBriefRange(plan: BuildPlan): [number, number] | null {
  const lines = ownerBriefLines(plan);
  if (lines.length === 0) return null;
  const first = briefHead(plan).length + 1;
  return [first, first + lines.length - 1];
}

/**
 * The line ranges of `L5`, `L5-7`, or a comma-separated list of them such
 * as `L5, L11-12`, or `null` for any other text.
 */
export function parseBriefLines(text: string): Array<[number, number]> | null {
  const ranges: Array<[number, number]> = [];
  for (const part of text.split(",")) {
    const match = /^L(\d+)(?:\s*-\s*L?(\d+))?$/.exec(part.trim());
    if (!match) return null;
    const first = Number(match[1]);
    const last = match[2] === undefined ? first : Number(match[2]);
    if (first < 1 || last < first) return null;
    ranges.push([first, last]);
  }
  return ranges.length > 0 ? ranges : null;
}

// ---------------------------------------------------------------------------
// Files

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((v) => (text(v) ? [text(v) as string] : [])) : [];
}

/** True for a path that stays inside its folder. */
function insideFolder(path: string): boolean {
  if (isAbsolute(path)) return false;
  const clean = normalize(path);
  return clean !== ".." && !clean.startsWith("../") && clean !== ".";
}

/** Every file under `dir`, relative to it, without dependency folders. */
async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(dir, prefix), { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) files.push(...(await listFiles(dir, path)));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files.sort();
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function hashFile(path: string): Promise<string | null> {
  try {
    return createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  } catch {
    return null;
  }
}

/** Makes `to` hold exactly the files of `from`, dependency folders aside, which stay. */
async function mirror(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  const keep = new Set(await listFiles(from));
  for (const path of await listFiles(to)) {
    if (!keep.has(path)) await rm(join(to, path), { force: true });
  }
  for (const path of keep) {
    await mkdir(dirname(join(to, path)), { recursive: true });
    await cp(join(from, path), join(to, path));
  }
}

function suiteDir(ctx: BuildContext): string {
  return ctx.store.path(BRIEF_TEST_FILES.suite);
}

/**
 * Puts the suite back as the Brief tester wrote it, beyond the adapter
 * files, and returns the paths it put back. Only the adapter's agent may
 * change the adapter files.
 */
async function restoreSuite(ctx: BuildContext, authored: AuthoredSuite): Promise<string[]> {
  const suite = suiteDir(ctx);
  const adapter = new Set(authored.adapter);
  const changed: string[] = [];
  for (const path of await listFiles(suite)) {
    if (path === BRIEF_NAME || adapter.has(path) || path in authored.files) continue;
    await rm(join(suite, path), { force: true });
    changed.push(path);
  }
  for (const [path, hash] of Object.entries(authored.files)) {
    if (adapter.has(path)) continue;
    if ((await hashFile(join(suite, path))) === hash) continue;
    await mkdir(dirname(join(suite, path)), { recursive: true });
    await cp(ctx.store.path(BRIEF_TEST_FILES.authored, path), join(suite, path));
    changed.push(path);
  }
  return changed.sort();
}

// ---------------------------------------------------------------------------
// Running tests

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Runs `command` in the suite folder with `APP_DIR` set to `appDir`. */
async function runInSuite(
  ctx: BuildContext,
  kind: "setup" | "test",
  command: string,
  appDir: string,
): Promise<GateCommandResult> {
  const line = `export APP_DIR=${shellQuote(appDir)}; ${inTestEnvironment(command, ctx.plan.commands)}`;
  const result = await runGateCommand(
    kind,
    { command: line },
    {
      repoPath: suiteDir(ctx),
      shell: ctx.services.shell,
      signal: ctx.signal,
      timeoutMs: TEST_TIMEOUT_MS,
      keepOutput: true,
    },
  );
  return kind === "test" ? requireTests({ ...result, command }) : { ...result, command };
}

/** Runs the suite's setup commands; returns a problem for each that fails. */
async function runSetup(ctx: BuildContext, setup: readonly string[], appDir: string) {
  const problems: string[] = [];
  for (const command of setup) {
    if (ctx.signal.aborted) break;
    const result = await runInSuite(ctx, "setup", command, appDir);
    if (!result.passed) {
      problems.push(
        `The setup command \`${command}\` fails${result.timedOut ? " (it timed out)" : ""}:\n${result.outputTail}`,
      );
      break;
    }
  }
  return problems;
}

/** Runs each test's command once against `appDir`, and returns each test's result. */
async function runTests(
  ctx: BuildContext,
  tests: readonly BriefTest[],
  appDir: string,
): Promise<Map<string, GateCommandResult>> {
  const byCommand = new Map<string, GateCommandResult>();
  const byTest = new Map<string, GateCommandResult>();
  for (const test of tests) {
    if (ctx.signal.aborted) break;
    let result = byCommand.get(test.command);
    if (!result) {
      result = await runInSuite(ctx, "test", test.command, appDir);
      byCommand.set(test.command, result);
    }
    byTest.set(test.id, result);
  }
  return byTest;
}

function outputOf(result: GateCommandResult): string {
  return result.output ?? result.outputTail;
}

/**
 * The red check of one test, run with the adapter unfilled against the
 * build base: a test passes it by failing, on an assertion or on the
 * adapter's error, and not on an error before either.
 */
function redRun(test: BriefTest, result: GateCommandResult): BriefTestRun {
  const output = outputOf(result);
  const unfilled = output.includes(UNFILLED);
  const fail = (reason: string): BriefTestRun => ({
    id: test.id,
    passed: false,
    reason,
    unfilled,
    outputTail: result.outputTail,
  });
  if (result.timedOut) return fail("the test command timed out");
  if (result.noTests || ranNoTests(output)) return fail("the test command ran no tests");
  if (result.exitCode === 0) {
    return fail(
      "the test passes while the adapter throws, against the build base, so it doesn't check the product",
    );
  }
  const error = !unfilled && ERROR_PATTERNS.find((re) => re.test(output));
  if (error) {
    const line = output.split("\n").find((l) => error.test(l)) ?? "";
    return fail(`the test fails on an error before it reaches the product: ${line.trim()}`);
  }
  return {
    id: test.id,
    passed: true,
    reason: unfilled ? "the test fails on the unfilled adapter" : "the test fails on an assertion",
    unfilled,
    outputTail: result.outputTail,
  };
}

/** One test's run against the build. */
function buildRun(test: BriefTest, result: GateCommandResult): BriefTestRun {
  const output = outputOf(result);
  const unfilled = output.includes(UNFILLED);
  return {
    id: test.id,
    passed: result.passed,
    reason: result.passed
      ? "the test passes"
      : result.timedOut
        ? "the test command timed out"
        : result.noTests
          ? "the test command ran no tests"
          : unfilled
            ? "the test reached an adapter function that drives nothing in the app"
            : "the test fails",
    unfilled,
    outputTail: result.outputTail,
  };
}

/** A checkout of `commit` in a new temporary folder, for the red check. */
async function checkout(ctx: BuildContext, commit: string): Promise<string> {
  const git = (args: string[], cwd: string) =>
    ctx.services.runner.run("git", args, { cwd, timeoutMs: 5 * 60_000 });
  return makeCallTempDir("brief-base", async (dir) => {
    const clone = await git(["clone", "--quiet", "--no-hardlinks", ctx.worktree.path, dir], dir);
    if (clone.exitCode === 0) await git(["checkout", "--quiet", "--detach", commit], dir);
  });
}

// ---------------------------------------------------------------------------
// Part 1: the suite

function authorTask(folder: string, ctx: BuildContext, context: string): RoleTask {
  const owner = ctx.plan.ownerCriteria ?? [];
  return {
    id: "brief-tests",
    title: `Brief tests for ${ctx.plan.title}`,
    description: [
      `Write black-box behavior tests for this product from ${BRIEF_NAME} in your folder, the owner's brief, without seeing the product's code.`,
      `Give each of the ${owner.length} owner's criteria at least one test, and name each test with its ID and the ${BRIEF_NAME} lines it checks.`,
      `Put every app-specific detail in adapter files, whose functions throw an Error that starts with ${UNFILLED} until another agent fills them in.`,
      "The engine runs each test with the adapter unfilled against the product before this build, and each test must fail there, then against the build, where it must pass.",
    ].join(" "),
    repoPath: folder,
    branch: "none: your folder isn't a repository",
    ownedFiles: [],
    criteria: [],
    context,
  };
}

function checkReport(check: BriefCheck, tests: readonly BriefTest[] = []): string {
  const lines = ["Problems:", ...check.problems.map((p) => `- ${p}`)];
  for (const run of check.runs.filter((r) => !r.passed)) {
    const test = tests.find((t) => t.id === run.id);
    lines.push(
      "",
      `Output of ${test ? `\`${test.command}\`` : "the command"} for ${run.id}:`,
      run.outputTail,
    );
  }
  return lines.join("\n");
}

async function authorContext(
  ctx: BuildContext,
  n: number,
  last: number,
  previous: AuthorRound | null,
  amendment: Amendment | null,
): Promise<string> {
  const lines = [
    `This is round ${n} of at most ${last} of the brief tests. The step escalates to the Project manager after round ${last} when the suite still fails the engine's checks.`,
  ];
  if (amendment) {
    lines.push(
      "",
      `The Developer disputed test ${amendment.test}, and the owner ruled on it. Change the suite so that it tests the owner's reading, which ranks above yours. The Developer's reason:`,
      "",
      untrusted(amendment.reason),
      "",
      "The owner's ruling:",
      "",
      untrusted(amendment.note),
    );
  }
  for (const ruling of await rulings(ctx)) {
    lines.push("", `The owner ruled that test ${ruling.test} stands as written.`);
  }
  if (previous?.check && !previous.check.passed) {
    lines.push(
      "",
      "The engine's checks sent the last round's suite back. Fix each problem in the report that follows. Your files from that round are in your folder.",
      "",
      untrusted(checkReport(previous.check, testsOf(previous.answer?.output ?? {}))),
    );
  }
  return lines.join("\n");
}

/** The tests that an answer lists, as far as they have every field. */
function testsOf(output: Record<string, unknown>): BriefTest[] {
  const entries: unknown[] = Array.isArray(output.tests) ? output.tests : [];
  return entries.flatMap((entry) => {
    const f = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
    const id = text(f.id);
    const name = text(f.name);
    const file = text(f.file);
    const briefLines = text(f.briefLines);
    const command = text(f.command);
    if (!id || !name || !file || !briefLines || !command) return [];
    return [{ id, name, file, criteria: strings(f.criteria), briefLines, command }];
  });
}

/** Checks a round's answer against the suite in `brief-tests/suite/`, then runs the red check. */
async function checkAuthorRound(ctx: BuildContext, output: Record<string, unknown>) {
  const problems: string[] = [];
  const suite = suiteDir(ctx);
  const lines = criterionLines(ctx.plan);
  const briefLength = briefText(ctx.plan).split("\n").length - 1;
  const owner = new Set(lines.keys());
  const owned = ownerBriefRange(ctx.plan);
  /** Why a test's criteria and brief lines don't trace to the brief, or `null`. */
  const traceProblem = (test: BriefTest, ranges: Array<[number, number]>): string | null => {
    // A line of the owner's brief that no criterion states is optional to
    // cover, but a test without a criterion must check one.
    if (test.criteria.length === 0) {
      if (!owned) return "names no owner's criterion.";
      return ranges.some(([first, last]) => first <= owned[1] && last >= owned[0])
        ? null
        : `names no owner's criterion, and its brief lines ${test.briefLines} hold no line of the owner's brief (L${owned[0]} to L${owned[1]}).`;
    }
    const unknown = test.criteria.filter((id) => !owner.has(id));
    if (unknown.length > 0) {
      return `names ${unknown.join(", ")}, which isn't an owner's criterion: ${[...owner].join(", ")}.`;
    }
    const outside = test.criteria.filter((id) => {
      const line = lines.get(id) ?? 0;
      return !ranges.some(([first, last]) => line >= first && line <= last);
    });
    return outside.length > 0
      ? `names brief lines ${test.briefLines}, which don't include criterion ${outside.map((id) => `${id} (L${lines.get(id)})`).join(", ")}.`
      : null;
  };
  if (!Array.isArray(output.tests)) problems.push("The report has no list of tests.");
  const adapter = strings(output.adapter);
  if (adapter.length === 0) problems.push("The report names no adapter file.");
  for (const path of adapter) {
    if (!insideFolder(path)) {
      problems.push(`Adapter file ${path} is outside your folder.`);
      continue;
    }
    const content = await readText(join(suite, path));
    if (content === null) problems.push(`Adapter file ${path} doesn't exist.`);
    else if (!content.includes(UNFILLED)) {
      problems.push(
        `Adapter file ${path} has no function that throws ${UNFILLED}: leave every adapter function unfilled.`,
      );
    }
  }
  const listed: BriefTest[] = [];
  const entries: unknown[] = Array.isArray(output.tests) ? output.tests : [];
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const [test] = testsOf({ tests: [entry] });
    const raw =
      typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
    const named = `Test ${text(raw.id) ?? index + 1}`;
    if (!test) {
      problems.push(`${named} lacks an id, name, file, briefLines, or command.`);
      continue;
    }
    if (seen.has(test.id)) {
      problems.push(`${named} is listed twice.`);
      continue;
    }
    seen.add(test.id);
    const ranges = parseBriefLines(test.briefLines);
    if (!ranges || ranges.some(([, last]) => last > briefLength)) {
      problems.push(
        `${named} names brief lines ${test.briefLines}, which aren't lines of ${BRIEF_NAME} (1 to ${briefLength}), written as L5, L5-7, or a list such as L5, L9-10.`,
      );
      continue;
    }
    const trace = traceProblem(test, ranges);
    if (trace) {
      problems.push(`${named} ${trace}`);
      continue;
    }
    if (!insideFolder(test.file) || adapter.includes(test.file)) {
      problems.push(`${named} is in ${test.file}, which isn't a test file in your folder.`);
      continue;
    }
    const content = await readText(join(suite, test.file));
    if (content === null) {
      problems.push(`${named}: ${test.file} doesn't exist.`);
      continue;
    }
    if (!content.includes(test.id)) {
      problems.push(`${named}: ${test.file} doesn't mention test ID ${test.id}.`);
      continue;
    }
    listed.push(test);
  }
  const covered = new Set(listed.flatMap((t) => t.criteria));
  for (const id of owner) {
    if (!covered.has(id)) problems.push(`Owner's criterion ${id} has no test.`);
  }
  // The red check: the adapter is unfilled, and the app is the build base.
  const base = await checkout(ctx, ctx.state.base);
  const runs: BriefTestRun[] = [];
  try {
    const setup = await runSetup(ctx, strings(output.setup), base);
    problems.push(...setup);
    if (setup.length === 0) {
      const results = await runTests(ctx, listed, base);
      for (const test of listed) {
        const result = results.get(test.id);
        if (!result) continue;
        const run = redRun(test, result);
        runs.push(run);
        if (!run.passed) problems.push(`${test.id} in ${test.file}: ${run.reason}.`);
      }
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  return { check: { passed: problems.length === 0, problems, runs }, listed, adapter };
}

/**
 * A new folder outside the repository with the brief and the author's own
 * files: the suite as it wrote it, never the filled adapter, which shows
 * the app.
 */
async function authorFolder(ctx: BuildContext): Promise<string> {
  const authored = ctx.store.path(BRIEF_TEST_FILES.authored);
  const source = (await listFiles(authored)).length > 0 ? authored : suiteDir(ctx);
  return makeCallTempDir("brief-tests", async (folder) => {
    await mirror(source, folder);
    await ctx.store.writeText(join(folder, BRIEF_NAME), briefText(ctx.plan));
  });
}

/** Runs author round `n`, or returns it when it already finished. */
async function authorRound(
  ctx: BuildContext,
  n: number,
  last: number,
  amendment: Amendment | null,
): Promise<AuthorRound & { check: BriefCheck }> {
  const path = ctx.store.path(authorRoundFile(n));
  let record = await ctx.store.readJson<AuthorRound>(path);
  if (record?.check) return record as AuthorRound & { check: BriefCheck };
  if (!record) {
    record = { round: n, callKey: `brief-tests-author-${n}` };
    await ctx.store.writeJson(path, record);
  }
  const previous =
    n > 1
      ? ((await ctx.store.readJson<AuthorRound>(ctx.store.path(authorRoundFile(n - 1)))) ?? null)
      : null;
  const folder = await authorFolder(ctx);
  try {
    if (!record.answer) {
      const context = await authorContext(ctx, n, last, previous, amendment);
      const outcome = await ctx.callConfined({
        seat: BRIEF_TESTER,
        key: record.callKey,
        step: "brief_tests",
        task: authorTask(folder, ctx, context),
        folder,
      });
      record.answer = { vendor: outcome.vendor, model: outcome.model, output: outcome.output };
      // The suite is the folder's files, the brief aside.
      await rm(join(folder, BRIEF_NAME), { force: true });
      await mirror(folder, suiteDir(ctx));
      await ctx.store.writeJson(path, record);
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  await ctx.store.writeText(join(suiteDir(ctx), BRIEF_NAME), briefText(ctx.plan));
  await ctx.calls.checkpoint();
  const { check } = await checkAuthorRound(ctx, record.answer.output);
  if (ctx.signal.aborted) throw new RunCancelled();
  const checked = { ...record, check };
  await ctx.store.writeJson(path, checked);
  return checked;
}

/** Saves the suite of a passing round as the authored suite. */
async function saveAuthored(ctx: BuildContext, round: AuthorRound): Promise<AuthoredSuite> {
  const output = round.answer?.output ?? {};
  const suite = suiteDir(ctx);
  const authoredDir = ctx.store.path(BRIEF_TEST_FILES.authored);
  await rm(authoredDir, { recursive: true, force: true });
  await mirror(suite, authoredDir);
  await rm(join(authoredDir, BRIEF_NAME), { force: true });
  const files: Record<string, string> = {};
  for (const path of await listFiles(authoredDir)) {
    files[path] = (await hashFile(join(authoredDir, path))) ?? "";
  }
  const authored: AuthoredSuite = {
    round: round.round,
    setup: strings(output.setup),
    adapter: strings(output.adapter),
    tests: testsOf(output),
    files,
  };
  await ctx.store.writeJson(ctx.store.path(BRIEF_TEST_FILES.authoredRecord), authored);
  // A new suite needs its adapter filled again, and a new run.
  await rm(ctx.store.path(BRIEF_TEST_FILES.adapterRecord), { force: true });
  return authored;
}

/** Part 1. Returns the authored suite, or `null` when the step escalated. */
async function authorPart(ctx: BuildContext): Promise<AuthoredSuite | null> {
  const amendFile = ctx.store.path(BRIEF_TEST_FILES.amend);
  const pending = await ctx.store.readJson<Amendment>(amendFile);
  const amendment = pending && !pending.done ? pending : null;
  const retry = (await ctx.store.readJson<Retry>(ctx.store.path(BRIEF_TEST_FILES.retry))) ?? {};
  const from = retry.author ?? 1;
  const last = from + BRIEF_AUTHOR_ROUNDS - 1;
  let final: (AuthorRound & { check: BriefCheck }) | undefined;
  for (let n = from; n <= last; n += 1) {
    await ctx.calls.checkpoint();
    final = await authorRound(ctx, n, last, amendment);
    if (final.check.passed) {
      const authored = await saveAuthored(ctx, final);
      if (amendment) await ctx.store.writeJson(amendFile, { ...amendment, done: true });
      return authored;
    }
  }
  await escalate(
    ctx,
    { phase: "author" },
    {
      kind: "brief_tests",
      level: "project_manager",
      taskId: null,
      summary: `The Brief tester's suite failed the engine's checks in ${BRIEF_AUTHOR_ROUNDS} rounds.`,
      details: [
        final ? checkReport(final.check, testsOf(final.answer?.output ?? {})) : "",
        "",
        `Round files: ${Array.from({ length: BRIEF_AUTHOR_ROUNDS }, (_, i) => authorRoundFile(from + i)).join(", ")}. The suite is in ${BRIEF_TEST_FILES.suite}.`,
        "",
        `A retry gives the Brief tester ${BRIEF_AUTHOR_ROUNDS} more rounds; a clarify adds your note to its context.`,
      ].join("\n"),
    },
  );
  return null;
}

// ---------------------------------------------------------------------------
// Part 2: the adapter

function adapterTask(ctx: BuildContext, authored: AuthoredSuite, context: string): RoleTask {
  const suite = suiteDir(ctx);
  return {
    id: "brief-adapter",
    title: `Brief test adapter for ${ctx.plan.title}`,
    description: [
      `An agent that never saw this code wrote black-box tests from the owner's brief, in ${suite}. They reach the app only through the adapter files listed as your owned files, whose functions throw ${UNFILLED}.`,
      "Fill in each adapter function so that it performs its action through the app's real interface, the way a user or a client of the app would: a browser for a web app, the command line for a CLI, the public API for a library. The app's folder is in the APP_DIR environment variable when the tests run.",
      "Perform the action and return what the app shows; don't assert that it worked. Add no retries or workarounds that hide a defect. When the app has no way to do what a function needs, leave the function throwing: the tests that use it fail, and that failure is a finding.",
      "Change only the adapter files. Don't change the tests, the harness, or any file in the repository: the engine puts any such change back.",
    ].join(" "),
    repoPath: ctx.worktree.path,
    branch: ctx.state.branch,
    ownedFiles: authored.adapter.map((path) => join(suite, path)),
    criteria: [],
    context,
  };
}

async function adapterContext(
  ctx: BuildContext,
  authored: AuthoredSuite,
  previous: AdapterRound | null,
): Promise<string> {
  const lines = [
    "The tests that use the adapter:",
    "",
    untrusted(authored.tests.map((t) => `- ${t.name} (${t.file})`).join("\n")),
  ];
  const dispute = await ctx.store.readJson<{ reason: string }>(
    ctx.store.path(BRIEF_TEST_FILES.adapterDispute),
  );
  if (dispute) {
    lines.push(
      "",
      "The Developer reports that the adapter drives the app wrongly. Check the report against the app, and fix the adapter where it is right:",
      "",
      untrusted(dispute.reason),
    );
  }
  if (previous?.check && !previous.check.passed) {
    lines.push(
      "",
      "The engine sent the last round back:",
      "",
      untrusted(previous.check.problems.map((p) => `- ${p}`).join("\n")),
    );
  }
  return lines.join("\n");
}

/** Runs adapter round `n`, or returns it when it already finished. */
async function adapterRound(
  ctx: BuildContext,
  authored: AuthoredSuite,
  n: number,
): Promise<AdapterRound & { check: { passed: boolean; problems: string[] } }> {
  const path = ctx.store.path(adapterRoundFile(n));
  let record = await ctx.store.readJson<AdapterRound>(path);
  if (record?.check)
    return record as AdapterRound & { check: { passed: boolean; problems: string[] } };
  if (!record) {
    record = { round: n, start: await ctx.worktree.head(), callKey: `brief-tests-adapter-${n}` };
    await ctx.store.writeJson(path, record);
  }
  const previous =
    n > 1
      ? ((await ctx.store.readJson<AdapterRound>(ctx.store.path(adapterRoundFile(n - 1)))) ?? null)
      : null;
  const waited = record;
  const outcome = await ctx.callSeat({
    seat: TEST_ENGINEER,
    key: record.callKey,
    step: "brief_tests",
    task: adapterTask(ctx, authored, await adapterContext(ctx, authored, previous)),
    taskIds: ctx.plan.tasks.map((task) => task.id),
    started: async () => {
      waited.start = await ctx.worktree.head();
      await ctx.store.writeJson(path, waited);
    },
  });
  record.answer = { vendor: outcome.vendor, model: outcome.model, output: outcome.output };
  await ctx.store.writeJson(path, record);
  await ctx.calls.checkpoint();
  const problems: string[] = [];
  const changed = await ctx.worktree.changedSince(record.start);
  if (changed.length > 0) {
    await ctx.worktree.restorePaths(record.start, changed);
    problems.push(
      `These files in the repository changed, so the engine put them back: ${changed.join(", ")}. Change only the adapter files.`,
    );
  }
  const restored = await restoreSuite(ctx, authored);
  if (restored.length > 0) {
    problems.push(
      `These suite files changed, so the engine put them back: ${restored.join(", ")}. Change only the adapter files.`,
    );
  }
  let filled = false;
  for (const file of authored.adapter) {
    if ((await hashFile(join(suiteDir(ctx), file))) !== authored.files[file]) filled = true;
  }
  if (!filled) problems.push("The adapter files are as the Brief tester left them: fill them in.");
  const checked = { ...record, check: { passed: problems.length === 0, problems } };
  await ctx.store.writeJson(path, checked);
  return checked;
}

/** The adapter rounds in the step so far. */
async function adapterRounds(ctx: BuildContext): Promise<number> {
  let last = 0;
  while (await ctx.store.readJson(ctx.store.path(adapterRoundFile(last + 1)))) last += 1;
  return last;
}

/** Part 2. Returns `true` when the adapter is filled, or `false` when the step escalated. */
async function adapterPart(ctx: BuildContext, authored: AuthoredSuite): Promise<boolean> {
  const retry = (await ctx.store.readJson<Retry>(ctx.store.path(BRIEF_TEST_FILES.retry))) ?? {};
  // A new suite, or a disputed adapter, starts after the rounds so far.
  const from = Math.max(retry.adapter ?? 1, await nextAdapterRound(ctx));
  const last = from + BRIEF_ADAPTER_ROUNDS - 1;
  let final: AdapterRound | undefined;
  for (let n = from; n <= last; n += 1) {
    await ctx.calls.checkpoint();
    final = await adapterRound(ctx, authored, n);
    if (final.check?.passed) {
      await ctx.store.writeJson(ctx.store.path(BRIEF_TEST_FILES.adapterRecord), {
        round: n,
        authoredRound: authored.round,
      });
      await rm(ctx.store.path(BRIEF_TEST_FILES.adapterDispute), { force: true });
      return true;
    }
  }
  await escalate(
    ctx,
    { phase: "adapter" },
    {
      kind: "brief_tests",
      level: "project_manager",
      taskId: null,
      summary: `The Test engineer didn't fill the brief tests' adapter in ${BRIEF_ADAPTER_ROUNDS} rounds.`,
      details: [
        ...(final?.check?.problems ?? []).map((p) => `- ${p}`),
        "",
        `The adapter files are in ${BRIEF_TEST_FILES.suite}. A retry gives the Test engineer ${BRIEF_ADAPTER_ROUNDS} more rounds.`,
      ].join("\n"),
    },
  );
  return false;
}

/**
 * The first adapter round of the adapter's run: the round after the last
 * one that passed, or round 1 when none passed. A run that an engine
 * restart interrupted goes on from its own first round.
 */
async function nextAdapterRound(ctx: BuildContext): Promise<number> {
  const last = await adapterRounds(ctx);
  const passed = async (n: number) =>
    (await ctx.store.readJson<AdapterRound>(ctx.store.path(adapterRoundFile(n))))?.check?.passed ===
    true;
  // The run under way, such as one that an engine restart interrupted,
  // starts after the last round that passed: never on an earlier run's
  // passed round, which filled the adapter of another suite.
  for (let n = last; n >= 1; n -= 1) {
    if (await passed(n)) return n + 1;
  }
  return 1;
}

// ---------------------------------------------------------------------------
// Part 3: the run against the build

async function runs(ctx: BuildContext): Promise<number> {
  let last = 0;
  while (await ctx.store.readJson(ctx.store.path(runFile(last + 1)))) last += 1;
  return last;
}

/** Runs the suite against the build worktree, puts the suite back first, and saves the run. */
async function runSuite(ctx: BuildContext, authored: AuthoredSuite): Promise<SuiteRun> {
  await restoreSuite(ctx, authored);
  const n = (await runs(ctx)) + 1;
  const problems = await runSetup(ctx, authored.setup, ctx.worktree.path);
  const tests: BriefTestRun[] = [];
  if (problems.length === 0) {
    const results = await runTests(ctx, authored.tests, ctx.worktree.path);
    for (const test of authored.tests) {
      const result = results.get(test.id);
      if (result) tests.push(buildRun(test, result));
    }
  }
  if (ctx.signal.aborted) throw new RunCancelled();
  const run: SuiteRun = {
    run: n,
    head: await ctx.worktree.head(),
    passed: problems.length === 0 && tests.length > 0 && tests.every((t) => t.passed),
    problems,
    tests,
  };
  await ctx.store.writeJson(ctx.store.path(runFile(n)), run);
  return run;
}

function failingLines(authored: AuthoredSuite, run: SuiteRun): string[] {
  return [
    ...run.problems.map((p) => `- ${p}`),
    ...run.tests
      .filter((t) => !t.passed)
      .map((t) => {
        const test = authored.tests.find((b) => b.id === t.id);
        return `- ${test?.name ?? t.id}: ${t.reason}.`;
      }),
  ];
}

async function rulings(ctx: BuildContext): Promise<Ruling[]> {
  return (await ctx.store.readJson<Ruling[]>(ctx.store.path(BRIEF_TEST_FILES.rulings))) ?? [];
}

/** The Developer's task for a fix of failing brief tests. */
async function fixTask(
  ctx: BuildContext,
  authored: AuthoredSuite,
  run: SuiteRun,
  n: number,
  of: number,
  id: string,
): Promise<RoleTask> {
  const owned = [
    ...new Set([
      ...ctx.plan.tasks.flatMap((t) => t.ownedFiles),
      ...(await ctx.worktree.changedSince(ctx.state.base)),
      ...stepGrants(ctx.state.escalations, "brief_tests"),
    ]),
  ].sort();
  const brief = briefText(ctx.plan).split("\n");
  const failing = authored.tests.filter((t) => run.tests.some((r) => r.id === t.id && !r.passed));
  const details: string[] = [];
  for (const test of failing) {
    const ranges = parseBriefLines(test.briefLines) ?? [];
    const source = (await readText(join(suiteDir(ctx), test.file))) ?? "";
    const result = run.tests.find((r) => r.id === test.id);
    details.push(
      "",
      `${test.name}, in ${join(suiteDir(ctx), test.file)}:`,
      ...ranges.flatMap(([first, last]) => brief.slice(first - 1, last).map((l) => `> ${l}`)),
      "",
      untrusted(`${source}\n\nOutput:\n${result?.outputTail ?? ""}`),
    );
  }
  const stands = (await rulings(ctx)).map(
    (r) => `- The owner ruled that ${r.test} stands as written${r.note ? `: ${r.note}` : "."}`,
  );
  return {
    id,
    title: `Brief test fix for ${ctx.plan.title}`,
    description: [
      "Every task passed, and then the build failed behavior tests that an agent wrote from the owner's brief without seeing the code. Each test checks lines of the brief, which rank above the derived criteria and the build's own tests.",
      "Change the code so that each failing test passes, and change nothing else about what the code does. You can't change the tests or their adapter; they live outside the repository.",
      "When you believe a test misreads the brief, put the test's file in your report's dispute field with your reason: the owner decides, and the test stays until then. When the adapter, not the test, drives the app wrongly, name the adapter file instead.",
    ].join(" "),
    repoPath: ctx.worktree.path,
    branch: ctx.state.branch,
    ownedFiles: owned,
    criteria: ctx.plan.criteria.map((c) => ({ id: c.id, text: c.text })),
    context: [
      `This is fix ${n} of at most ${of}. After it, the engine runs the brief tests again.`,
      ...(stands.length > 0 ? ["", ...stands] : []),
      "",
      "The failing tests:",
      ...failingLines(authored, run),
      ...details,
    ].join("\n"),
  };
}

/** What the run part ended with. */
type RunOutcome = { kind: "passed"; run: SuiteRun } | { kind: "adapter" } | { kind: "wait" };

/** Options for the run part, which the release ready step shares. */
interface RunPartOptions {
  step: BuildStep;
  fixesFile: string;
  keyPrefix: string;
  /** Raises the escalation after the last fix call. */
  exhausted(run: SuiteRun, fixes: Fixes): Promise<void>;
  /** Handles a Developer's dispute of a test, as opposed to an adapter file. */
  disputed(test: BriefTest, reason: string): Promise<void>;
}

/** The test whose file or ID a dispute names. */
function disputedTest(authored: AuthoredSuite, path: string): BriefTest | undefined {
  const named = path.replace(/^.*brief-tests\/suite\//, "");
  return authored.tests.find((t) => t.file === named || t.id === named || named.endsWith(t.file));
}

function disputesAdapter(authored: AuthoredSuite, path: string): boolean {
  const named = path.replace(/^.*brief-tests\/suite\//, "");
  return authored.adapter.some((file) => named === file || named.endsWith(file));
}

/** Part 3: runs the suite and fixes the build until it passes, a dispute stops it, or the fixes run out. */
async function runPart(
  ctx: BuildContext,
  authored: AuthoredSuite,
  options: RunPartOptions,
): Promise<RunOutcome> {
  const fixesPath = ctx.store.path(options.fixesFile);
  for (;;) {
    await ctx.calls.checkpoint();
    const run = await runSuite(ctx, authored);
    if (run.passed) return { kind: "passed", run };
    const fixes = (await ctx.store.readJson<Fixes>(fixesPath)) ?? { round: 0, attempts: 0 };
    if (!fixes.pending) {
      if (fixes.attempts >= BRIEF_TEST_FIXES) {
        await options.exhausted(run, fixes);
        return { kind: "wait" };
      }
      fixes.attempts += 1;
      fixes.calls = (fixes.calls ?? fixes.attempts - 1) + 1;
      fixes.pending = true;
      await ctx.store.writeJson(fixesPath, fixes);
    }
    const key = `${options.keyPrefix}-${fixes.round}-${fixes.calls}`;
    const task = await fixTask(ctx, authored, run, fixes.attempts, BRIEF_TEST_FIXES, "brief-fix");
    const answer = await developerFix(
      ctx,
      task,
      key,
      fixes.attempts,
      "fix: pass the brief tests",
      options.step,
    );
    delete fixes.pending;
    await ctx.store.writeJson(fixesPath, fixes);
    const dispute = disputeOf(answer);
    if (!dispute) continue;
    const adapterDisputed = disputesAdapter(authored, dispute.test);
    const test = adapterDisputed ? undefined : disputedTest(authored, dispute.test);
    // A dispute of a test or the adapter doesn't count as a fix; one that
    // names neither does, as an ordinary fix call.
    if (!adapterDisputed && !test) continue;
    fixes.attempts -= 1;
    await ctx.store.writeJson(fixesPath, fixes);
    if (adapterDisputed) {
      await ctx.store.writeJson(ctx.store.path(BRIEF_TEST_FILES.adapterDispute), {
        reason: dispute.reason,
      });
      await rm(ctx.store.path(BRIEF_TEST_FILES.adapterRecord), { force: true });
      return { kind: "adapter" };
    }
    await options.disputed(test as BriefTest, dispute.reason);
    return { kind: "wait" };
  }
}

/** Records what an escalation of the step waits on, then raises it. */
async function escalate(
  ctx: BuildContext,
  waiting: Waiting,
  draft: Parameters<BuildContext["escalate"]>[0],
): Promise<void> {
  await ctx.store.writeJson(ctx.store.path(BRIEF_TEST_FILES.waiting), waiting);
  await ctx.escalate(draft);
}

/** The owner's question about a test that the Developer disputes. */
function disputeDraft(test: BriefTest, reason: string): Parameters<BuildContext["escalate"]>[0] {
  return {
    kind: "brief_tests",
    level: "owner",
    taskId: null,
    summary: `The Developer disputes brief test ${test.id}, which checks owner's criteria ${test.criteria.join(", ")}: does the test read your brief right?`,
    details: [
      `Test: ${test.name}, in ${BRIEF_TEST_FILES.suite}/${test.file}.`,
      "",
      "The Developer's reason:",
      "",
      reason,
      "",
      "The test stays in the suite until you decide. A retry keeps the test as written, and the Developer must make it pass. A clarify with your reading sends the test back to the Brief tester, who amends the suite to match, and the build runs it again.",
    ].join("\n"),
  };
}

/** The trace of a passing run. */
function resultOf(authored: AuthoredSuite, ctx: BuildContext, run: SuiteRun): BriefTestsResult {
  return {
    passed: true,
    criteria: (ctx.plan.ownerCriteria ?? []).map((c) => ({
      id: c.id,
      tests: authored.tests.filter((t) => t.criteria.includes(c.id)).map((t) => t.id),
    })),
    tests: authored.tests.map((t) => ({
      ...t,
      passed: run.tests.some((r) => r.id === t.id && r.passed),
    })),
    run: runFile(run.run),
  };
}

/** The brief tests step. */
export async function runBriefTests(ctx: BuildContext): Promise<StepOutcome> {
  const resultPath = ctx.store.path(BRIEF_TEST_FILES.result);
  if ((await ctx.store.readJson<BriefTestsResult>(resultPath))?.passed) return "next";
  if (!runsBriefTests(ctx.plan)) {
    const skipped: BriefTestsResult = {
      passed: true,
      skipped:
        ctx.plan.briefTests === false
          ? "The build plan turns the brief tests off."
          : "The build plan has no owner's criteria to test.",
      criteria: [],
      tests: [],
    };
    await ctx.store.writeJson(resultPath, skipped);
    return "next";
  }
  await ctx.store.writeText(ctx.store.path(BRIEF_TEST_FILES.brief), briefText(ctx.plan));
  try {
    const pending = await ctx.store.readJson<Amendment>(ctx.store.path(BRIEF_TEST_FILES.amend));
    let authored =
      (await ctx.store.readJson<AuthoredSuite>(ctx.store.path(BRIEF_TEST_FILES.authoredRecord))) ??
      null;
    if (!authored || (pending && !pending.done)) {
      authored = await authorPart(ctx);
      if (!authored) return "wait";
    }
    for (;;) {
      if (!(await ctx.store.readJson(ctx.store.path(BRIEF_TEST_FILES.adapterRecord)))) {
        if (!(await adapterPart(ctx, authored))) return "wait";
      }
      const outcome = await runPart(ctx, authored, {
        step: "brief_tests",
        fixesFile: BRIEF_TEST_FILES.fixes,
        keyPrefix: "brief-tests-fix",
        exhausted: async (run, fixes) =>
          escalate(
            ctx,
            { phase: "fixes" },
            {
              kind: "brief_tests",
              level: "project_manager",
              taskId: null,
              summary: `The build still fails brief tests after ${fixes.attempts} Developer fix calls: ${
                run.tests
                  .filter((t) => !t.passed)
                  .map((t) => t.id)
                  .join(", ") || "the suite's setup"
              }.`,
              details: [
                ...failingLines(authored as AuthoredSuite, run),
                "",
                `Run file: ${runFile(run.run)}. A retry gives the Developer ${BRIEF_TEST_FIXES} more fix calls, and --own FILES gives them files outside their paths. When the brief can't be read the way a test reads it, hand the escalation to the owner.`,
              ].join("\n"),
            },
          ),
        disputed: async (test, reason) =>
          escalate(ctx, { phase: "dispute", test: test.id, reason }, disputeDraft(test, reason)),
      });
      if (outcome.kind === "wait") return "wait";
      if (outcome.kind === "adapter") continue;
      await ctx.store.writeJson(resultPath, resultOf(authored, ctx, outcome.run));
      return "next";
    }
  } catch (error) {
    const draft = escalationForCallError(error, null);
    if (!draft) throw error;
    await ctx.escalate(draft);
    return "wait";
  }
}

/**
 * Prepares the step to run again after its escalation was resolved. A
 * retry of the suite or the adapter gives its seat new rounds after the
 * last one; a retry after the fix calls gives the Developer new ones. For a
 * disputed test, the owner's `clarify` sends the ruling to the Brief tester,
 * and any other resolution keeps the test, which the Developer's next fix
 * calls hear.
 */
export async function reopenBriefTests(
  ctx: BuildContext,
  _escalation: Escalation,
  request: EscalationResolve,
): Promise<void> {
  const waitingPath = ctx.store.path(BRIEF_TEST_FILES.waiting);
  const waiting = await ctx.store.readJson<Waiting>(waitingPath);
  if (!waiting) return;
  const retryPath = ctx.store.path(BRIEF_TEST_FILES.retry);
  const retry = (await ctx.store.readJson<Retry>(retryPath)) ?? {};
  const nextFixRound = async (file: string) => {
    const fixes = (await ctx.store.readJson<Fixes>(ctx.store.path(file))) ?? {
      round: 0,
      attempts: 0,
    };
    await ctx.store.writeJson(ctx.store.path(file), {
      round: fixes.round + 1,
      attempts: 0,
    } satisfies Fixes);
  };
  let lastAuthor = 0;
  while (await ctx.store.readJson(ctx.store.path(authorRoundFile(lastAuthor + 1)))) lastAuthor += 1;
  switch (waiting.phase) {
    case "author":
      await ctx.store.writeJson(retryPath, { ...retry, author: lastAuthor + 1 });
      break;
    case "adapter":
      await ctx.store.writeJson(retryPath, { ...retry, adapter: (await adapterRounds(ctx)) + 1 });
      break;
    case "fixes":
      await nextFixRound(BRIEF_TEST_FILES.fixes);
      break;
    case "dispute": {
      const test = waiting.test ?? "";
      const reason = waiting.reason ?? "";
      if (request.action === "clarify" && request.note) {
        await ctx.store.writeJson(ctx.store.path(BRIEF_TEST_FILES.amend), {
          test,
          reason,
          note: request.note,
          done: false,
        } satisfies Amendment);
        await ctx.store.writeJson(retryPath, { ...retry, author: lastAuthor + 1 });
      } else {
        const all = await rulings(ctx);
        await ctx.store.writeJson(ctx.store.path(BRIEF_TEST_FILES.rulings), [
          ...all,
          { test, reason, ...(request.note ? { note: request.note } : {}) },
        ] satisfies Ruling[]);
      }
      await nextFixRound(BRIEF_TEST_FILES.fixes);
      break;
    }
  }
  await rm(waitingPath, { force: true });
}

// ---------------------------------------------------------------------------
// The release ready gate

/** The release ready step's record of its brief test run. */
export const RELEASE_BRIEF_TESTS = {
  record: "release/brief-tests.json",
  fixes: "release/brief-tests-fixes.json",
} as const;

/**
 * The release ready step's run of the brief tests on the final branch: the
 * review's fixes came after the step passed. A failure goes to Developer fix
 * calls, and past them to a `release_ready` escalation. Returns `true` when
 * the suite passes or the build has none, and `false` when the step
 * escalated.
 */
export async function briefTestsGate(ctx: BuildContext): Promise<boolean> {
  const record = ctx.store.path(RELEASE_BRIEF_TESTS.record);
  // A pass holds only for the code it tested: a fix after it, such as from
  // a review run that the step ran again, runs the suite again.
  const head = await ctx.worktree.head();
  const saved = await ctx.store.readJson<{ passed: boolean; head?: string }>(record);
  if (saved?.passed && saved.head === head) return true;
  const result = await ctx.store.readJson<BriefTestsResult>(
    ctx.store.path(BRIEF_TEST_FILES.result),
  );
  const authored = await ctx.store.readJson<AuthoredSuite>(
    ctx.store.path(BRIEF_TEST_FILES.authoredRecord),
  );
  if (!result?.passed || result.skipped || !authored) return true;
  const outcome = await runPart(ctx, authored, {
    step: "release_ready",
    fixesFile: RELEASE_BRIEF_TESTS.fixes,
    keyPrefix: "release-brief-tests-fix",
    exhausted: async (run, fixes) => {
      await ctx.escalate({
        kind: "release_ready",
        level: "project_manager",
        taskId: null,
        summary: `The final branch fails brief tests that passed before the review, after ${fixes.attempts} Developer fix calls.`,
        details: [
          ...failingLines(authored, run),
          "",
          `Run file: ${runFile(run.run)}. A retry gives the Developer ${BRIEF_TEST_FIXES} more fix calls.`,
        ].join("\n"),
      });
    },
    disputed: async (test, reason) => {
      await ctx.escalate({ ...disputeDraft(test, reason), kind: "release_ready" });
    },
  });
  if (outcome.kind === "passed") {
    await ctx.store.writeJson(record, {
      passed: true,
      run: runFile(outcome.run.run),
      head: await ctx.worktree.head(),
    });
    return true;
  }
  // A disputed adapter at release ready escalates: the step has no adapter part.
  if (outcome.kind === "adapter") {
    await ctx.escalate({
      kind: "release_ready",
      level: "project_manager",
      taskId: null,
      summary: "The Developer reports that the brief tests' adapter drives the app wrongly.",
      details: `The adapter files are in ${BRIEF_TEST_FILES.suite}. Check the report in ${BRIEF_TEST_FILES.adapterDispute}.`,
    });
  }
  return false;
}

/** Gives the release ready gate's fix calls a new round after its escalation was resolved. */
export async function reopenBriefTestsGate(ctx: BuildContext): Promise<void> {
  if (await ctx.store.readJson(ctx.store.path(RELEASE_BRIEF_TESTS.record))) return;
  const path = ctx.store.path(RELEASE_BRIEF_TESTS.fixes);
  const fixes = await ctx.store.readJson<Fixes>(path);
  if (!fixes || fixes.attempts === 0) return;
  await ctx.store.writeJson(path, { round: fixes.round + 1, attempts: 0 } satisfies Fixes);
}

/** The brief tests' trace for the review run's intent, or `""` when the step didn't run. */
export async function briefTestsIntent(ctx: BuildContext): Promise<string> {
  const result = await ctx.store.readJson<BriefTestsResult>(
    ctx.store.path(BRIEF_TEST_FILES.result),
  );
  if (!result?.passed || result.skipped || result.tests.length === 0) return "";
  return [
    "Behavior tests that an agent wrote from the owner's brief, without seeing the code, pass on this diff. They cover these owner's criteria on their ordinary paths:",
    ...result.criteria.map((c) => `- ${c.id}: ${c.tests.join(", ") || "no test"}`),
    "Spend the review on what those tests rarely reach: error paths, unlisted methods, time and ordering, restored or imported data, operations across features, and the quality of the build's own tests.",
  ].join("\n");
}

/** The release ready digest's line about the brief tests, or `""` for a build from before them. */
export async function briefTestsLine(ctx: BuildContext): Promise<string> {
  const result = await ctx.store.readJson<BriefTestsResult>(
    ctx.store.path(BRIEF_TEST_FILES.result),
  );
  if (!result) return "";
  if (result.skipped) return `- Brief tests: none. ${result.skipped}`;
  const covered = result.criteria.map((c) => c.id).join(", ");
  return `- Brief tests: ${result.tests.length} tests that an agent wrote from the owner's brief, without seeing the code, pass on the final branch. They cover owner's criteria ${covered}. The suite is in \`${BRIEF_TEST_FILES.suite}\`.`;
}
