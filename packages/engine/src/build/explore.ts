// The exploring call of the harden step: an agent uses the finished product
// the way a user does, in a throwaway clone of the build branch, and reports
// each bug with a failing test. This module holds what the call needs apart
// from a running build: the clone, the task, the report and its schema, the
// basis check, and the rule for which files the engine takes from the clone.
// `steps/harden-use.ts` runs the call and everything after it, and
// `tools/explore` runs the call alone against a repository.
//
// The clone lives in a temporary folder with three parts:
//
// - `repo/`: the clone, where the engine ran the plan's setup and build
//   commands before the call. The agent works there and runs the product
//   there, so the product's data stays out of the build worktree.
// - `scratch/`: scratch space for the agent.
// - `scratch/report.json`: the report so far. The prompt asks the agent to
//   save it after each bug, because a call that stops at a limit returns no
//   answer. The engine then reads this file with the same checks.
//
// Closing the clone stops every process that still runs in the folder, then
// deletes the folder. A process that the agent left running could hold the
// start command's port for a later check.
import { cp, lstat, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import type { BuildPlan } from "@aio/contracts";
import type { CommandRunner } from "../core.js";
import { deriveFlows } from "../group/flows.js";
import { fileKind } from "../group/classify.js";
import { stopProcessesIn } from "../process/strays.js";
import { makeCallTempDir } from "../process/temp-parent.js";
import { untrusted } from "../prompts/templates.js";
import {
  PORT_FREE_MS,
  cloneBranch,
  probePort,
  probePortInUse,
  probeText,
  runCloneCommands,
  type FreshCloneStep,
} from "./fresh-clone.js";
import { pathMatcher } from "./paths.js";
import type { RoleAnswer, RoleTask } from "./roles/prompt.js";
import {
  briefText,
  criterionLines,
  ownerBriefRange,
  parseBriefLines,
} from "./steps/brief-tests.js";
import { setupNote, testEnvironmentNote } from "./test-command.js";

/**
 * The most input tokens one exploring call can read, cache reads included.
 * The adapters count them while the call runs (see `adapters/token-cap.ts`).
 */
export const EXPLORE_TOKEN_CAP = 3_000_000;

/** The report file's name in the scratch folder. */
export const REPORT_FILE = "report.json";

export const BUG_SEVERITIES = ["high", "medium", "low"] as const;
export type BugSeverity = (typeof BUG_SEVERITIES)[number];

/** The bases that need no criterion and no line of the brief. */
export const FIXED_BASES = ["crash", "server_error", "data_loss", "security"] as const;

/** One bug, as the agent reports it. */
export interface ReportedBug {
  title: string;
  severity: BugSeverity;
  steps: string[];
  expected: string;
  actual: string;
  /** What the product breaks: see `basisProblem()`. */
  basis: string;
  /** The failing test: a file of its own, its name, and the command that runs it alone. */
  test: { file: string; name: string; command: string };
}

/** Behavior that looks odd and breaks no rule, so nobody changes code for it. */
export interface UndefinedBehavior {
  title: string;
  detail: string;
}

export interface ExploreReport {
  summary: string;
  bugs: ReportedBug[];
  undefinedBehavior: UndefinedBehavior[];
  /** The areas that the agent tried. */
  tried: string[];
  /** The areas that it didn't try, each with the reason. */
  notTried: string[];
}

const TEXT = { type: "string" };
const TEXTS = { type: "array", items: TEXT };

const TEST_FIELDS = {
  file: {
    type: "string",
    description: "The test file, relative to the repository root. Each bug has a file of its own.",
  },
  name: { type: "string", description: "The test's name." },
  command: {
    type: "string",
    description: "A shell command that runs this test and no other one.",
  },
};

/** What the exploring agent hands over. Every field is required, as a strict schema demands. */
export const EXPLORE_ANSWER: RoleAnswer = {
  outputs: [
    {
      name: "tests",
      description: "One failing test for each bug, each in a test file of its own.",
    },
    {
      name: "report",
      description: "The bugs, the undefined behavior, and the areas you tried and didn't try.",
    },
  ],
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "bugs", "undefinedBehavior", "tried", "notTried"],
    properties: {
      summary: { type: "string", description: "What you did, in at most five sentences." },
      bugs: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["title", "severity", "steps", "expected", "actual", "basis", "test"],
          properties: {
            title: { type: "string", description: "The wrong behavior, in one line." },
            severity: {
              type: "string",
              enum: [...BUG_SEVERITIES],
              description:
                "high: a main use fails, or data is lost or exposed. medium: a user meets wrong behavior in ordinary use. low: anything else.",
            },
            steps: { ...TEXTS, description: "What to do from a fresh start, one action each." },
            expected: { type: "string", description: "What the product must do." },
            actual: { type: "string", description: "What it does." },
            basis: {
              type: "string",
              description: `What says that this is wrong: the ID of one criterion, such as AC2, or lines of the brief, such as L5 or L5-7, or one of ${FIXED_BASES.join(", ")}.`,
            },
            test: {
              type: "object",
              additionalProperties: false,
              required: ["file", "name", "command"],
              properties: TEST_FIELDS,
            },
          },
        },
      },
      undefinedBehavior: {
        type: "array",
        description:
          "Behavior that looks odd, where no criterion or brief line says what is right.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["title", "detail"],
          properties: { title: TEXT, detail: TEXT },
        },
      },
      tried: { ...TEXTS, description: "The areas and flows that you tried." },
      notTried: {
        ...TEXTS,
        description:
          "The areas that you didn't try, each with the reason, such as an outside service.",
      },
    },
  },
};

// ---------------------------------------------------------------------------
// The report

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter((t) => t !== "") : [];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : [];
}

/** A path in its short form, or `""` for one that isn't a file inside the repository. */
function insidePath(path: string): string {
  const clean = posix.normalize(path);
  return path === "" || clean === "." || /^(?:\/|\.\.(?:\/|$))/.test(clean) ? "" : clean;
}

/**
 * The report in an answer or a report file, or `null` for a value without a
 * list of bugs. Fields that are missing come back empty, for the checks that
 * follow to report. A bug without a title or an actual result says nothing,
 * so it's left out. An unknown severity counts as medium.
 */
export function parseReport(value: unknown): ExploreReport | null {
  const fields = record(value);
  if (!Array.isArray(fields.bugs)) return null;
  return {
    summary: text(fields.summary),
    bugs: records(fields.bugs).flatMap((bug) => {
      const title = text(bug.title) || text(bug.actual);
      if (title === "") return [];
      const test = record(bug.test);
      const severity = BUG_SEVERITIES.find((s) => s === text(bug.severity).toLowerCase());
      return [
        {
          title,
          severity: severity ?? "medium",
          steps: texts(bug.steps),
          expected: text(bug.expected),
          actual: text(bug.actual),
          basis: text(bug.basis),
          test: {
            file: insidePath(text(test.file)),
            name: text(test.name),
            command: text(test.command),
          },
        },
      ];
    }),
    undefinedBehavior: records(fields.undefinedBehavior).flatMap((entry) => {
      const title = text(entry.title) || text(entry.detail);
      return title === "" ? [] : [{ title, detail: text(entry.detail) }];
    }),
    tried: texts(fields.tried),
    notTried: texts(fields.notTried),
  };
}

/** The report that the agent saved before its call stopped, or `null` without a valid one. */
export async function readSavedReport(scratch: string): Promise<ExploreReport | null> {
  try {
    return parseReport(JSON.parse(await readFile(join(scratch, REPORT_FILE), "utf8")));
  } catch {
    return null;
  }
}

/** A basis of the fixed list, in the list's spelling, or `null`. */
function fixedBasis(basis: string): string | null {
  const name = basis.toLowerCase().replace(/[\s-]+/g, "_");
  return FIXED_BASES.find((b) => b === name) ?? null;
}

/**
 * Why `basis` doesn't show that behavior is wrong, or `null` when it does: a
 * criterion of the plan or the owner by its ID, lines of the brief that hold
 * an owner's criterion or text of the owner's brief, or one of
 * `FIXED_BASES`. A comma-separated list needs each part to hold.
 */
export function basisProblem(basis: string, plan: BuildPlan): string | null {
  if (basis === "") return "it names no criterion, brief line, or fixed basis";
  if (fixedBasis(basis)) return null;
  const ids = new Set([
    ...plan.criteria.map((c) => c.id),
    ...(plan.ownerCriteria ?? []).map((c) => c.id),
  ]);
  const brief = briefText(plan).split("\n");
  const criteria = new Set(criterionLines(plan).values());
  const owned = ownerBriefRange(plan);
  const says = (line: number): boolean =>
    criteria.has(line) ||
    (owned !== null && line >= owned[0] && line <= owned[1] && brief[line - 1]?.trim() !== "");
  for (const part of basis.split(",").map((p) => p.trim())) {
    if (part === "" || ids.has(part) || fixedBasis(part)) continue;
    const ranges = parseBriefLines(part);
    if (!ranges) return `the plan and the brief have no ${part}`;
    for (const [first, last] of ranges) {
      let found = false;
      for (let line = first; line <= Math.min(last, brief.length) && !found; line += 1) {
        found = says(line);
      }
      if (!found || last > brief.length) return `${part} isn't a line of the owner's brief`;
    }
  }
  return null;
}

/** What a basis says, as lines for the Developer: the criterion or the brief lines that it names. */
export function basisText(basis: string, plan: BuildPlan): string[] {
  const brief = briefText(plan).split("\n");
  const byId = new Map(
    [...plan.criteria, ...(plan.ownerCriteria ?? [])].map((c) => [c.id, c.text]),
  );
  return basis.split(",").flatMap((part) => {
    const id = part.trim();
    const criterion = byId.get(id);
    if (criterion !== undefined) return [`${id}: ${criterion}`];
    return (parseBriefLines(id) ?? []).flatMap(([first, last]) =>
      brief.slice(first - 1, last).map((line) => `Brief: ${line}`),
    );
  });
}

// ---------------------------------------------------------------------------
// The files that the engine takes

/** Which test files an agent can add or change for the bugs it reports. */
export interface BugTestRule {
  /** The paths for a prompt: the plan's unlocked test paths, the test folders, and the grants. */
  paths: string[];
  /**
   * Why the engine doesn't take a changed `path`, or `null` when it does.
   * `existed` says whether the branch had the file before.
   */
  problem(path: string, existed: boolean): string | null;
}

/**
 * The rule: a path that the plan's test entries cover, or a test file that is
 * added to a folder that holds one of them. A plan mostly names each test
 * file, and tests first locks every one, so the plan's own paths alone would
 * leave no place for a test. A file that a resolution granted counts too,
 * other than an existing source file. A locked file never counts.
 */
export function bugTestRule(
  plan: Pick<BuildPlan, "tasks">,
  locked: readonly string[],
  grants: readonly string[] = [],
): BugTestRule {
  const entries = [...new Set(plan.tasks.flatMap((task) => task.tests))];
  const inPlan = pathMatcher(entries);
  const granted = pathMatcher(grants);
  const lockedSet = new Set(locked);
  const folders = new Set(entries.map((entry) => posix.dirname(entry)));
  const folderMatch = pathMatcher([...folders]);
  return {
    paths: [
      ...entries.filter((entry) => !lockedSet.has(entry)),
      ...[...folders].sort().map((dir) => `${dir}/ (a test file that you add)`),
      ...grants,
    ],
    problem(path, existed) {
      if (lockedSet.has(path)) return "it's a locked test";
      if (inPlan(path)) return null;
      if (granted(path) && (!existed || fileKind(path) === "test")) return null;
      if (!folderMatch(posix.dirname(path))) return "it's outside the plan's test folders";
      if (existed) return "it's a file of the branch that the plan's test paths don't name";
      return fileKind(path) === "test" ? null : "it isn't a test file";
    },
  };
}

// ---------------------------------------------------------------------------
// The clone

export interface ExploreClone {
  /** The temporary folder, by its real path. */
  folder: string;
  repo: string;
  scratch: string;
  /** The commit of the clone. */
  commit: string;
}

export interface ExploreCloneOptions {
  git: CommandRunner;
  shell: CommandRunner;
  /** The repository or worktree to clone from. */
  source: string;
  branch: string;
  commands: BuildPlan["commands"];
  signal?: AbortSignal;
  /** Called with the new folder before anything runs in it, so a restarted engine can remove it. */
  opened?: (folder: string) => Promise<void>;
  tmpRoot?: string;
}

/**
 * Clones the branch into a new temporary folder, without a remote that the
 * agent could push to, and runs the plan's setup and build commands there.
 * Returns the failed step, with the clone closed, when one fails.
 */
export async function openExploreClone(
  options: ExploreCloneOptions,
): Promise<{ clone: ExploreClone } | { failed: FreshCloneStep }> {
  const folder = await makeCallTempDir("harden-use", async () => undefined, options.tmpRoot);
  let open = false;
  try {
    await options.opened?.(folder);
    const { dir, commit, failed } = await cloneBranch({ ...options, holder: folder });
    if (failed) return { failed };
    await options.git.run("git", ["remote", "remove", "origin"], { cwd: dir });
    for (const stage of ["setup", "build"] as const) {
      const steps = await runCloneCommands(stage, { ...options, dir });
      const bad = steps.find((step) => !step.passed);
      if (bad) return { failed: bad };
    }
    const scratch = join(folder, "scratch");
    await mkdir(scratch);
    open = true;
    return { clone: { folder, repo: dir, scratch, commit: commit ?? "" } };
  } finally {
    if (!open) await closeExploreClone(folder);
  }
}

/** Stops every process that still runs in the clone's folder, then deletes the folder. */
export async function closeExploreClone(folder: string): Promise<void> {
  await stopProcessesIn(folder);
  await rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}

/** The ports of the plan's start commands that a process holds, after a wait of at most `waitMs`. */
export async function heldPorts(
  commands: BuildPlan["commands"],
  waitMs: number = PORT_FREE_MS,
): Promise<number[]> {
  const held: number[] = [];
  for (const start of commands.start ?? []) {
    if (await probePortInUse(start.ready, waitMs)) held.push(probePort(start.ready));
  }
  return [...new Set(held)];
}

/** Why the engine left a changed file in the clone. */
export interface IgnoredFile {
  path: string;
  reason: string;
}

function nul(output: string): string[] {
  return output.split("\0").filter((path) => path !== "");
}

/**
 * Copies the test files that the agent added or changed in the clone, and
 * that `rule` takes, to the folder `into`, by their repository paths. Returns
 * them, and every other changed file with the reason it was left out. A
 * deletion, a link, and a file behind a link are left out: a link could name
 * a file outside the clone.
 */
export async function takeTests(
  git: CommandRunner,
  clone: ExploreClone,
  rule: BugTestRule,
  into: string,
): Promise<{ files: string[]; ignored: IgnoredFile[] }> {
  const run = async (args: string[]) => {
    const result = await git.run("git", args, { cwd: clone.repo });
    if (result.exitCode !== 0) {
      throw new Error(`Git couldn't list the clone's changes: ${result.stderr.trim()}`);
    }
    return nul(result.stdout);
  };
  const existed = new Set(await run(["ls-tree", "-r", "--name-only", "-z", clone.commit]));
  const changed = new Set([
    ...(await run(["diff", "--name-only", "--no-renames", "-z", clone.commit])),
    ...(await run(["ls-files", "--others", "--exclude-standard", "-z"])),
  ]);
  const files: string[] = [];
  const ignored: IgnoredFile[] = [];
  await rm(into, { recursive: true, force: true });
  for (const path of [...changed].sort()) {
    const source = join(clone.repo, path);
    const stat = await lstat(source).catch(() => null);
    const problem =
      rule.problem(path, existed.has(path)) ??
      (stat === null
        ? "the agent deleted it"
        : !stat.isFile() || (await realpath(source)) !== source
          ? "it's a link, or behind one"
          : null);
    if (problem !== null) {
      ignored.push({ path, reason: problem });
      continue;
    }
    await mkdir(dirname(join(into, path)), { recursive: true });
    await cp(source, join(into, path));
    files.push(path);
  }
  return { files, ignored };
}

// ---------------------------------------------------------------------------
// The task

/** What the exploring agent hears beyond the plan. */
export interface ExploreInput {
  plan: BuildPlan;
  branch: string;
  clone: ExploreClone;
  rule: BugTestRule;
  /** The brief tests that pass, by name. */
  briefTests: readonly string[];
  /** The changed source files of the build, for the flows through shared state. */
  sources: ReadonlyArray<{ path: string; content: string }>;
  /** What the last round found, for a second round. */
  earlier?: string;
}

function startLines(plan: BuildPlan): string[] {
  return (plan.commands.start ?? []).map(
    (start) =>
      `- \`${start.command}\`${start.cwd ? ` in \`${start.cwd}\`` : ""}, ready when ${probeText(start.ready)} answers`,
  );
}

/**
 * What a bug's test must keep out of its output. The red check reads a line
 * such as `ReferenceError` anywhere in the output as a broken test, and the
 * product prints such a line when the bug is a crash.
 */
export const QUIET_TEST_NOTE =
  "Keep the product's own output and error messages out of the test's output, such as by writing them to a file: the engine takes an error name there, such as ReferenceError, as a sign that the test itself is broken.";

/** The exploring agent's task. */
export function exploreTask(input: ExploreInput): RoleTask {
  const { plan, clone } = input;
  const { flows } = deriveFlows(input.sources);
  const numbered = briefText(plan)
    .trimEnd()
    .split("\n")
    .map((line, i) => `L${i + 1}: ${line}`);
  const hasBrief = (plan.ownerCriteria ?? []).length > 0 || plan.ownerBrief !== undefined;
  const list = (title: string, lines: readonly string[]) =>
    lines.length > 0 ? ["", title, "", ...lines] : [];
  return {
    id: "use",
    title: `Use of ${plan.title}`,
    description: [
      "This is the use of the finished product, not tests first: every task passed its tests, and the review hasn't started. Use the product the way its users do, and find the bugs that the existing tests miss.",
      "Try what those tests rarely reach: flows across features, actions in an unusual order, undo and edit after something is complete, bad input, a restart of the product in the middle of a flow, and restored or imported data. Use a headless browser for a web page.",
      `You work in a throwaway clone of the build branch. The engine already ran the plan's setup and build commands there, and it deletes the clone after your call. Start, stop, and restart the product yourself, and keep its data in the clone or in ${clone.scratch}. Stop everything you start before you answer.`,
      "Report a bug only with a basis: one criterion by its ID, lines of the brief by their numbers, or crash, server_error, data_loss, or security. Behavior that looks odd and has no such basis isn't a bug: list it as undefined behavior.",
      "Reproduce each bug, then write one test for it in a test file of its own, beside the existing tests. The test must fail now, on an assertion that states the expected behavior, every time it runs, and pass once the bug is fixed. A test that starts the product must use a free port and a data folder of its own, and stop the product when it ends. Run the project's formatter, lint, and type check on your test files.",
      QUIET_TEST_NOTE,
      "Don't fix the product, and don't change an existing test: the engine takes only your test files.",
      `After each bug, and after each area you finish, save your report so far as JSON, in the shape of your answer, in ${join(clone.scratch, REPORT_FILE)}. Your call has a limit on time and tokens, and when it stops there, that file is all that counts.`,
      "You get no secrets. List anything that needs an outside service or an account as not tried.",
      testEnvironmentNote(plan.commands),
      setupNote(plan.commands).replace("in the worktree", "in the clone"),
    ]
      .filter(Boolean)
      .join("\n\n"),
    repoPath: clone.repo,
    branch: input.branch,
    ownedFiles: input.rule.paths,
    criteria: plan.criteria.map((c) => ({ id: c.id, text: c.text })),
    context: [
      "The commands that start the product:",
      "",
      ...startLines(plan),
      ...(hasBrief
        ? ["", "The owner's brief, with its line numbers:", "", untrusted(numbered.join("\n"))]
        : []),
      ...list(
        "These tests from the owner's brief pass already, so look elsewhere:",
        input.briefTests.length > 0
          ? [untrusted(input.briefTests.map((t) => `- ${t}`).join("\n"))]
          : [],
      ),
      ...list(
        "Flows to try, from the state that several parts of the code share:",
        flows.map((flow) => `- ${flow.title}. ${flow.brief} Files: ${flow.files.join(", ")}.`),
      ),
      ...(input.earlier ? ["", input.earlier] : []),
    ].join("\n"),
    answer: EXPLORE_ANSWER,
  };
}

/** The answer's shape of a call that repairs or amends bug tests. */
export const TEST_REPAIR_ANSWER: RoleAnswer = {
  outputs: [
    { name: "tests", description: "The corrected test files." },
    { name: "report", description: "One entry for each bug that you got." },
  ],
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "tests"],
    properties: {
      summary: { type: "string", description: "What you changed, in at most three sentences." },
      tests: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["bug", "withdrawn", "reason", "file", "name", "command"],
          properties: {
            bug: { type: "string", description: "The bug's ID, as the context gives it." },
            withdrawn: {
              type: "boolean",
              description: "True when there is no such bug, so it needs no test.",
            },
            reason: { type: "string", description: "What you changed, or why you withdrew it." },
            ...TEST_FIELDS,
          },
        },
      },
    },
  },
};

/** One entry of a repair answer. */
export interface TestRepair {
  bug: string;
  withdrawn: boolean;
  reason: string;
  test: ReportedBug["test"];
}

/** The entries of a repair answer, by bug ID. */
export function parseRepairs(output: Record<string, unknown>): Map<string, TestRepair> {
  return new Map(
    records(output.tests).map((entry) => [
      text(entry.bug),
      {
        bug: text(entry.bug),
        withdrawn: entry.withdrawn === true,
        reason: text(entry.reason),
        test: {
          file: insidePath(text(entry.file)),
          name: text(entry.name),
          command: text(entry.command),
        },
      },
    ]),
  );
}

/**
 * The files of `tests` that the listed test files need, and the test files
 * themselves: a file counts when one that already counts names it, by its
 * file name with or without its extension. The engine takes no other file,
 * such as a test that no bug lists.
 */
export async function neededFiles(
  tests: readonly string[],
  candidates: readonly string[],
  root: string,
): Promise<string[]> {
  const needed = new Set(tests);
  const queue = [...needed];
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    const content = await readFile(join(root, path), "utf8").catch(() => "");
    for (const other of candidates) {
      if (needed.has(other)) continue;
      const name = posix.basename(other);
      const bare = name.replace(/\.[^.]+$/, "");
      const imported = new RegExp(
        `(?:^|[/'"\`.\\s])${bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.\\w+)*['"\`\\s)]`,
        "m",
      );
      if (!content.includes(name) && !imported.test(content)) continue;
      needed.add(other);
      queue.push(other);
    }
  }
  return [...needed].sort();
}
