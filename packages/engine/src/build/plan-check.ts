// The checks a build plan must pass before a freeze or a start: the plan
// keeps to its size's task limit, unless a version before the limit froze it, every task's role has a role file, every
// specialty a task names exists, and no seat's placement breaks the
// single-vendor setting.
//
// A freeze also checks the plan for gaps in its ownership and order, which
// would fail a task's gate, or the Contracts step's, on every attempt (see
// `planGaps()`). The freeze and the start run the plan-approval check: every
// criterion needs a step that can prove it, every `command` criterion needs
// a proof that the fresh-clone check can run, and every step that writes
// needs files (see `provableProblems()`).
import { readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  TASK_LIMITS,
  taskLimitText,
  type BuildCriterion,
  type BuildPlan,
  type BuildTask,
  type RoleDefinition,
  type VerificationMethod,
} from "@aio/contracts";
import { EngineError } from "../api/core-interface.js";
import { isPathGlob, pathMatcher } from "./paths.js";
import {
  checkPlanSpecialties,
  SpecialtyPlanError,
  type SpecialtySources,
} from "./specialties/index.js";
import { stepsForFlow } from "./steps/index.js";
import type { EngineSteps } from "./steps/types.js";

/**
 * Throws `EngineError` `validation` when `plan` has more tasks than its
 * size allows, names a role or a specialty that doesn't exist, or places a
 * seat on a vendor that its single-vendor setting excludes: that seat could
 * never be placed. With `taskLimit` `false`, for a plan that a version before
 * the task limit froze, it skips the task limit.
 */
export async function checkPlan(
  plan: Pick<BuildPlan, "tasks"> &
    Partial<Pick<BuildPlan, "size" | "singleVendor" | "placements" | "criteria">>,
  roles: ReadonlyMap<string, RoleDefinition>,
  sources: SpecialtySources,
  { taskLimit = true }: { taskLimit?: boolean } = {},
): Promise<void> {
  const size = plan.size ?? "medium";
  const limit = TASK_LIMITS[size];
  if (taskLimit && limit !== null && plan.tasks.length > limit) {
    throw new EngineError(
      "validation",
      `The build plan has ${plan.tasks.length} tasks, but ${taskLimitText(size)}. The Contracts step doesn't count as a task. Merge tasks until ${limit} or fewer remain, or change the plan's size.`,
    );
  }
  const single = plan.singleVendor ?? null;
  for (const [seat, placement] of Object.entries(plan.placements ?? {})) {
    if (single && placement.vendor !== undefined && placement.vendor !== single) {
      throw new EngineError(
        "validation",
        `The build plan sets placements.${seat}.vendor to ${placement.vendor}, but its singleVendor setting is ${single}. Remove placements.${seat}.vendor, set it to ${single}, or set singleVendor to null.`,
      );
    }
  }
  for (const task of plan.tasks) {
    if (!roles.has(task.role)) {
      throw new EngineError(
        "validation",
        `Task ${task.id} names the role ${task.role}, which no role file defines.`,
      );
    }
  }
  try {
    await checkPlanSpecialties(plan.tasks, sources);
  } catch (error) {
    if (error instanceof SpecialtyPlanError) throw new EngineError("validation", error.message);
    throw error;
  }
}

/**
 * The problems that keep the fresh-clone check from proving `criteria`, each
 * as a sentence that starts with the rule's name and says how to fix the
 * plan:
 *
 * - `command-without-proof`: a `command` criterion has no proof.
 * - `proof-without-command`: a criterion of another method has a proof.
 * - `proof-bad-output`: a proof's output pattern isn't a valid regular
 *   expression.
 * - `proof-ready-and-exit`: a proof has a ready probe and an exit status or
 *   an output pattern.
 */
export function proofProblems(criteria: readonly BuildCriterion[]): string[] {
  const problems: string[] = [];
  for (const c of criteria) {
    if (c.verification === "command" && !c.proof) {
      problems.push(
        `command-without-proof: Criterion ${c.id} takes the command method but has no proof, so the fresh-clone check can't prove it. Give it a proof with the command the owner runs and what it must do, such as { "command": "pnpm start", "expect": { "ready": { "port": 3000 } } }, or give it another verification method.`,
      );
    }
    if (c.verification !== "command" && c.proof) {
      problems.push(
        `proof-without-command: Criterion ${c.id} has a proof, but its verification method is ${c.verification}. Only a command criterion has a proof: change its method to command, or remove the proof.`,
      );
    }
    const pattern = c.proof?.expect.output;
    if (pattern) {
      try {
        new RegExp(pattern, "m");
      } catch {
        problems.push(
          `proof-bad-output: The proof of criterion ${c.id} has the output pattern ${JSON.stringify(pattern)}, which isn't a valid regular expression.`,
        );
      }
    }
    if (c.proof?.expect.ready && (c.proof.expect.exitCode != null || c.proof.expect.output)) {
      problems.push(
        `proof-ready-and-exit: The proof of criterion ${c.id} has a ready probe and an exit status or output pattern. A proof with a ready probe passes when the probe succeeds while the command runs, so remove exitCode and output.`,
      );
    }
  }
  return problems;
}

/** The IDs of the tasks that each task depends on, directly or through other tasks. */
function dependencies(tasks: readonly BuildTask[]): Map<string, Set<string>> {
  const direct = new Map(tasks.map((t) => [t.id, t.dependsOn]));
  const all = new Map<string, Set<string>>();
  for (const task of tasks) {
    const seen = new Set<string>();
    const queue = [...task.dependsOn];
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      if (seen.has(id)) continue;
      seen.add(id);
      queue.push(...(direct.get(id) ?? []));
    }
    all.set(task.id, seen);
  }
  return all;
}

/** The relative module paths that a source file imports or requires. */
function relativeImports(source: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /\bfrom\s*["'](\.{1,2}\/[^"']+)["']/g,
    /\bimport\s*["'](\.{1,2}\/[^"']+)["']/g,
    /\b(?:import|require)\s*\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) if (match[1]) found.add(match[1]);
  }
  return [...found];
}

/**
 * The repository paths that an import of `spec` from the file at `from` can
 * name: the path itself, its TypeScript source for a `.js` name, and the
 * file or index for a name without an extension.
 */
function importCandidates(from: string, spec: string): string[] {
  const path = posix.normalize(posix.join(posix.dirname(from), spec));
  const ext = posix.extname(path);
  const sources: Record<string, string[]> = {
    ".js": [".ts", ".tsx"],
    ".jsx": [".tsx"],
    ".mjs": [".mts"],
    ".cjs": [".cts"],
  };
  if (ext !== "") {
    const stem = path.slice(0, -ext.length);
    return [path, ...(sources[ext] ?? []).map((e) => stem + e)];
  }
  const exts = [".ts", ".tsx", ".js", ".mjs", ".jsx"];
  return [...exts.map((e) => path + e), ...exts.map((e) => `${path}/index${e}`)];
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/** A plan's tasks, shared files, and size, which `planGaps()` reads. */
type PlanOwnership = Pick<BuildPlan, "tasks"> & Partial<Pick<BuildPlan, "sharedFiles" | "size">>;

/** Directories that the test file search skips: dependencies, output, and tool state. */
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "out",
  ".worktrees",
  ".aio",
  ".claude",
  ".next",
  ".turbo",
  "target",
  "vendor",
]);

/** The most files the test file search reads, so that a huge repository stays quick. */
const SEARCH_LIMIT = 50_000;

/** A JavaScript or TypeScript test file by its name or its directory. */
const TEST_FILE = /(?:^|\/)(?:__tests__|tests?)\/.*\.[cm]?[jt]sx?$|\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** The JavaScript and TypeScript test files in `root`, as repository paths. */
async function repoTestFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  let seen = 0;
  const queue = [""];
  for (let dir = queue.shift(); dir !== undefined && seen < SEARCH_LIMIT; dir = queue.shift()) {
    let entries;
    try {
      entries = await readdir(join(root, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) queue.push(path);
      else if (entry.isFile() && TEST_FILE.test(path)) found.push(path);
    }
  }
  return found;
}

/** The names that a source file exports by declaration or by an export list without `from`. */
function exportedNames(source: string): Set<string> {
  const names = new Set<string>();
  const declared =
    /\bexport\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:const|let|var|function\*?|class|enum|abstract\s+class)\s+([A-Za-z_$][\w$]*)/g;
  for (const match of source.matchAll(declared)) if (match[1]) names.add(match[1]);
  for (const match of source.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from)/g)) {
    for (const item of (match[1] ?? "").split(",")) {
      const name = item
        .trim()
        .split(/\s+as\s+/)
        .at(-1);
      if (name) names.add(name);
    }
  }
  return names;
}

/** One name that a source file imports from a module: `{ imported as local } from spec`. */
interface NamedImport {
  spec: string;
  imported: string;
  local: string;
}

/** The named imports of a source file. */
function namedImports(source: string): NamedImport[] {
  const found: NamedImport[] = [];
  const pattern = /\bimport\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(pattern)) {
    const spec = match[2] ?? "";
    for (const item of (match[1] ?? "").split(",")) {
      const [imported, local] = item
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/);
      if (imported) found.push({ spec, imported, local: local ?? imported });
    }
  }
  return found;
}

/**
 * True when `source` lists the entries of `name`: `Object.keys(name)`,
 * `Object.entries(name)`, `Object.values(name)`, or a `for ... in name` loop.
 */
function enumerates(source: string, name: string): boolean {
  const n = name.replace(/\$/g, "\\$");
  return (
    new RegExp(`\\bObject\\.(?:keys|entries|values)\\(\\s*${n}\\s*\\)`).test(source) ||
    new RegExp(`\\bfor\\s*\\(\\s*(?:const|let|var)\\s+[\\w$]+\\s+in\\s+${n}\\b`).test(source)
  );
}

/** The name in the nearest `package.json` file above `path` in `root`, or `null`. */
async function packageName(root: string, path: string): Promise<string | null> {
  for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
    const text = await readText(join(root, dir, "package.json"));
    if (text !== null) {
      try {
        const name = (JSON.parse(text) as { name?: unknown }).name;
        return typeof name === "string" ? name : null;
      } catch {
        return null;
      }
    }
    if (dir === "." || dir === "/" || dir === "") return null;
  }
}

/**
 * The gaps of existing tests that enumerate a contract: a test in
 * `repoRoot` that imports a name from a contract file and lists its
 * entries, such as a catalog test with a case for every route, fails when
 * the Contracts step adds an entry. The step can change only contract files
 * and the tasks' owned files that aren't test paths, so the test must be in
 * a task's contracts.
 */
async function enumeratingTestGaps(plan: PlanOwnership, repoRoot: string): Promise<string[]> {
  const contracts = [...new Set(plan.tasks.flatMap((t) => t.contracts))];
  if ((plan.size ?? "medium") === "small" || contracts.length === 0) return [];
  const isContract = new Set(contracts);
  const isTestPath = pathMatcher(plan.tasks.flatMap((t) => t.tests));
  const owned = pathMatcher(plan.tasks.flatMap((t) => t.ownedFiles));
  const listed = plan.tasks.flatMap((t) => t.tests).filter((p) => !isPathGlob(p));
  const tests = [...new Set([...listed, ...(await repoTestFiles(repoRoot))])]
    .filter((test) => !isContract.has(test) && (isTestPath(test) || !owned(test)))
    .sort();
  const sources = new Map<string, string>();
  for (const test of tests) {
    const source = await readText(join(repoRoot, test));
    if (source !== null) sources.set(test, source);
  }
  const gaps: string[] = [];
  for (const contract of contracts) {
    if (isPathGlob(contract)) continue;
    const source = await readText(join(repoRoot, contract));
    if (source === null) continue;
    const exported = exportedNames(source);
    if (exported.size === 0) continue;
    const pkg = await packageName(repoRoot, contract);
    const users = plan.tasks.filter((t) => t.contracts.includes(contract)).map((t) => t.id);
    const which =
      users.length === 1
        ? `task ${users[0]}, which lists`
        : `one of tasks ${users.join(", ")}, which list`;
    for (const [test, text] of sources) {
      const names = namedImports(text)
        .filter(
          ({ spec, imported }) =>
            exported.has(imported) &&
            (spec.startsWith(".")
              ? importCandidates(test, spec).includes(contract)
              : pkg !== null && (spec === pkg || spec.startsWith(`${pkg}/`))),
        )
        .filter(({ local }) => enumerates(text, local))
        .map(({ imported }) => imported);
      if (names.length === 0) continue;
      gaps.push(
        `The existing test ${test} enumerates ${[...new Set(names)].join(", ")} from the contract file ${contract}, so a contract change that adds an entry to it fails the test until the test gets a case for the entry. The Contracts step can't change the test, because it is a test path or no task owns it. Add ${test} to the contracts of ${which} ${contract}, so that the Contracts step can add the case.`,
      );
    }
  }
  return gaps;
}

/**
 * The gaps in a plan's ownership and order that would fail a task's gate on
 * every attempt, each as a sentence that says how to close it:
 *
 * - A shared file that no task owns: after the Contracts step, no task can
 *   change it, such as to add an entry to a route list or a contract index.
 * - A task that lists a contract file that another task owns, without
 *   depending on that task: it can start before the owner's changes.
 * - A task whose test file another task owns.
 * - A task's test that exists in `repoRoot`, the code the build starts
 *   from, and imports a file that another task owns, without a dependency
 *   on that task.
 * - An existing test that enumerates a contract, such as a catalog test with
 *   a case for every route, that no task lists in its contracts: the
 *   Contracts step adds an entry and can't change the test (see
 *   `enumeratingTestGaps()`).
 *
 * Tests that don't exist yet can't be read. The task gate's escalation for
 * unowned files catches what they need (see `steps/tasks.ts`).
 */
export async function planGaps(plan: PlanOwnership, repoRoot: string): Promise<string[]> {
  const gaps: string[] = [];
  const owners = (path: string, other: string) =>
    plan.tasks.filter((t) => t.id !== other && pathMatcher(t.ownedFiles)(path));
  const before = dependencies(plan.tasks);
  for (const shared of plan.sharedFiles ?? []) {
    if (isPathGlob(shared) || owners(shared, "").length > 0) continue;
    gaps.push(
      `No task owns the shared file ${shared}, so after the Contracts step no task can change it. Give it to the task that changes it, such as the task that adds entries to a route list or a contract index, and make the tasks that need those changes depend on that task, or remove it from sharedFiles when no task changes it.`,
    );
  }
  for (const task of plan.tasks) {
    const deps = before.get(task.id) ?? new Set<string>();
    const ownsItself = pathMatcher(task.ownedFiles);
    for (const contract of task.contracts) {
      if (isPathGlob(contract) || ownsItself(contract)) continue;
      for (const owner of owners(contract, task.id).filter((o) => !deps.has(o.id))) {
        gaps.push(
          `Task ${task.id} lists ${contract} in its contracts, which task ${owner.id} owns, but ${task.id} doesn't depend on ${owner.id}. Add ${owner.id} to ${task.id}'s dependsOn, so that ${task.id} starts from ${owner.id}'s changes to it.`,
        );
      }
    }
    for (const test of task.tests) {
      if (isPathGlob(test)) continue;
      for (const owner of owners(test, task.id)) {
        gaps.push(
          `Task ${task.id} lists the test ${test}, which task ${owner.id} owns. Give each task test files of its own.`,
        );
      }
      const source = await readText(join(repoRoot, test));
      if (source === null) continue;
      for (const spec of relativeImports(source)) {
        const candidate = importCandidates(test, spec).find(
          (path) => owners(path, task.id).length > 0,
        );
        if (!candidate) continue;
        for (const owner of owners(candidate, task.id).filter((o) => !deps.has(o.id))) {
          gaps.push(
            `Task ${task.id}'s test ${test} imports ${candidate}, which task ${owner.id} owns, but ${task.id} doesn't depend on ${owner.id}. Add ${owner.id} to ${task.id}'s dependsOn, or move the test to ${owner.id}.`,
          );
        }
      }
    }
  }
  gaps.push(...(await enumeratingTestGaps(plan, repoRoot)));
  return gaps;
}

/** "Criterion AC1 takes" or "Criteria AC1, AC2 take". */
function criteriaTake(ids: readonly string[]): string {
  return ids.length === 1 ? `Criterion ${ids[0]} takes` : `Criteria ${ids.join(", ")} take`;
}

/**
 * A test command or test path that can hold a browser test: a browser test
 * runner, an end-to-end test folder, or a component test file.
 */
const BROWSER_TEST =
  /playwright|cypress|puppeteer|webdriver|wdio|selenium|testcafe|nightwatch|e2e|browser|\.[cm]?[jt]sx$|\.vue$|\.svelte$/i;

/**
 * The problems that keep a build of `plan` from finishing on the engine
 * that `engine` describes, each as a sentence that starts with the rule's
 * name and says how to fix the plan. The plan-approval check runs it at the
 * freeze and the start, so that a plan that can't finish fails in seconds
 * instead of at release ready, hours later. Its rules:
 *
 * - `unproven-method`: no step of the plan's flow proves a criterion's
 *   verification method. Each step file declares what it proves (see
 *   `StepCapabilities`).
 * - `test-without-task`: no task serves a test criterion.
 * - `test-without-test-path`: in the pipeline flow, no task that serves a
 *   test criterion lists a test path for tests first to write in.
 * - `ui-without-browser-test`: no test command, test path, or owned test
 *   file can hold a browser test for a UI check criterion.
 * - `command-without-proof` and the other proof rules of
 *   `proofProblems()`: a `command` criterion has no proof, or a proof that
 *   the fresh-clone check can't run.
 * - `command-without-setup`: the plan has no setup commands for the fresh
 *   clone that runs a `command` criterion's proof.
 * - `empty-writable-set`: a step that writes gets no file from the plan.
 * - `unsupported-feature`: the plan uses a feature that a step lists as
 *   unsupported.
 */
export function provableProblems(plan: BuildPlan, engine: EngineSteps): string[] {
  const flow = plan.flow ?? "pipeline";
  const steps = stepsForFlow(engine.steps, plan.flow).map((step) => ({
    step,
    can: engine.capabilities[step] ?? {},
  }));
  const proven = new Set(steps.flatMap(({ can }) => can.proves?.[flow] ?? []));
  const method = (c: BuildCriterion): VerificationMethod => c.verification;
  const problems: string[] = [];

  const byMethod = new Map<VerificationMethod, string[]>();
  for (const criterion of plan.criteria.filter((c) => !proven.has(method(c)))) {
    byMethod.set(method(criterion), [...(byMethod.get(method(criterion)) ?? []), criterion.id]);
  }
  const provable = [...proven].sort().join(", ") || "none";
  for (const [unproven, ids] of byMethod) {
    problems.push(
      `unproven-method: ${criteriaTake(ids)} the ${unproven} verification method, which no step of the ${flow.replace("_", "-")} flow proves in this engine version. Change ${ids.length === 1 ? "it" : "each"} to a method that a step proves (${provable}), or make ${ids.length === 1 ? "it an owner check" : "them owner checks"}.`,
    );
  }

  const servedBy = (id: string) => plan.tasks.filter((t) => t.criteria.includes(id));
  const tests = plan.criteria.filter((c) => method(c) === "test");
  const orphans = tests.filter((c) => servedBy(c.id).length === 0).map((c) => c.id);
  if (orphans.length > 0) {
    problems.push(
      `test-without-task: ${criteriaTake(orphans)} the test method, but no task serves ${orphans.length === 1 ? "it" : "them"}, so no Developer makes ${orphans.length === 1 ? "its test" : "their tests"} pass. Add each to the criteria of the task that delivers it.`,
    );
  }
  const testPaths = plan.tasks.flatMap((t) => t.tests);
  if (flow === "pipeline" && testPaths.length > 0) {
    for (const criterion of tests) {
      const tasks = servedBy(criterion.id);
      if (tasks.length === 0 || tasks.some((t) => t.tests.length > 0)) continue;
      const ids = tasks.map((t) => t.id);
      problems.push(
        `test-without-test-path: Criterion ${criterion.id} takes the test method, but its ${ids.length === 1 ? `task ${ids[0]} lists` : `tasks ${ids.join(", ")} list`} no test path, so tests first has nowhere to write its test. Add the test file or glob to the task's tests.`,
      );
    }
  }

  const ui = plan.criteria.filter((c) => method(c) === "ui").map((c) => c.id);
  // The UI check also takes a browser test that a Developer wrote in its owned files.
  const holders = [
    ...plan.commands.test.map((c) => c.command),
    ...testPaths,
    ...plan.tasks.flatMap((t) => t.ownedFiles).filter((p) => TEST_FILE.test(p) || /e2e/i.test(p)),
  ];
  if (ui.length > 0 && !holders.some((h) => BROWSER_TEST.test(h))) {
    problems.push(
      `ui-without-browser-test: ${criteriaTake(ui)} the ui method, but no test command, test path, or owned test file of the plan can hold a browser test, so no test can show ${ui.length === 1 ? "it" : "them"} in the running app. Add a browser test path, such as tests/e2e/**, to the tests of the task that builds the page, and a test command that runs it, such as npx playwright test, or make ${ui.length === 1 ? "it an owner check" : "them owner checks"}.`,
    );
  }

  problems.push(...proofProblems(plan.criteria));
  const commands = plan.criteria.filter((c) => method(c) === "command");
  if (commands.length > 0 && plan.commands.setup.length === 0) {
    const ids = commands.map((c) => c.id);
    problems.push(
      `command-without-setup: ${criteriaTake(ids)} the command method, but the plan has no setup commands, so the fresh clone that runs ${ids.length === 1 ? "its proof" : "their proofs"} has no dependencies. Add the install command to the plan's setup commands.`,
    );
  }

  for (const { step, can } of steps) {
    const writable = can.writable?.(plan);
    if (!writable || writable.length > 0) continue;
    problems.push(
      `empty-writable-set: The ${step} step writes ${can.writes ?? "files"}, but the plan gives it no file to change. Add the test files or globs to the tests of the tasks that serve those criteria.`,
    );
  }

  for (const { step, can } of steps) {
    for (const feature of can.unsupported ?? []) {
      if (feature.uses(plan))
        problems.push(`unsupported-feature: The ${step} step: ${feature.problem}`);
    }
  }
  return problems;
}

/**
 * Throws `EngineError` `validation` when `provableProblems()` finds a
 * problem, as the start of a build does.
 */
export function refuseUnprovable(plan: BuildPlan, engine: EngineSteps): void {
  const problems = provableProblems(plan, engine);
  if (problems.length === 0) return;
  throw new EngineError(
    "validation",
    [
      "The build plan has criteria or steps that this engine can't prove or run:",
      ...problems.map((problem) => `- ${problem}`),
      "Change the plan, freeze it again, and start the build from the new version.",
    ].join("\n"),
  );
}

/**
 * Throws `EngineError` `validation` that lists every gap that `planGaps()`
 * finds and every problem that `provableProblems()` finds, in one message,
 * so that a freeze doesn't lock in a plan that can't finish.
 */
export async function refuseUnfinishablePlan(
  plan: BuildPlan,
  repoRoot: string,
  engine: EngineSteps,
): Promise<void> {
  const gaps = await planGaps(plan, repoRoot);
  const problems = provableProblems(plan, engine);
  if (gaps.length === 0 && problems.length === 0) return;
  throw new EngineError(
    "validation",
    [
      ...(gaps.length > 0
        ? [
            "The build plan has gaps that would fail its tasks' gates:",
            ...gaps.map((gap) => `- ${gap}`),
          ]
        : []),
      ...(problems.length > 0
        ? [
            "The build plan has criteria or steps that this engine can't prove or run:",
            ...problems.map((problem) => `- ${problem}`),
          ]
        : []),
      "Close each one in the plan, or ask the Architect to, and freeze again.",
    ].join("\n"),
  );
}
