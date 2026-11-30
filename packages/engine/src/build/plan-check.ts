// The checks a build plan must pass before a freeze or a start: the plan
// keeps to its size's task limit, unless a version before the limit froze it, every task's role has a role file, every
// specialty a task names exists, and no seat's placement breaks the
// single-vendor setting.
//
// A freeze also checks the plan for gaps in its ownership and order, which
// would fail a task's gate on every attempt (see `planGaps()`).
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import {
  TASK_LIMITS,
  taskLimitText,
  type BuildPlan,
  type BuildTask,
  type RoleDefinition,
} from "@aio/contracts";
import { EngineError } from "../api/core-interface.js";
import { isPathGlob, pathMatcher } from "./paths.js";
import {
  checkPlanSpecialties,
  SpecialtyPlanError,
  type SpecialtySources,
} from "./specialties/index.js";

/**
 * Throws `EngineError` `validation` when `plan` has more tasks than its
 * size allows, names a role or a specialty that doesn't exist, or places a
 * seat on a vendor that its single-vendor setting excludes: that seat could
 * never be placed. With `taskLimit` `false`, for a plan that a version before
 * the task limit froze, it skips the task limit.
 */
export async function checkPlan(
  plan: Pick<BuildPlan, "tasks"> & Partial<Pick<BuildPlan, "size" | "singleVendor" | "placements">>,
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

/** A plan's tasks and shared files, which `planGaps()` reads. */
type PlanOwnership = Pick<BuildPlan, "tasks"> & Partial<Pick<BuildPlan, "sharedFiles">>;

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
  return gaps;
}

/**
 * Throws `EngineError` `validation` that lists every gap that `planGaps()`
 * finds, so that a freeze doesn't lock in a plan whose tasks would fail
 * their gates.
 */
export async function refusePlanGaps(plan: PlanOwnership, repoRoot: string): Promise<void> {
  const gaps = await planGaps(plan, repoRoot);
  if (gaps.length === 0) return;
  throw new EngineError(
    "validation",
    [
      "The build plan has gaps that would fail its tasks' gates. Close each one in the plan, or ask the Architect to, and freeze again:",
      ...gaps.map((gap) => `- ${gap}`),
    ].join("\n"),
  );
}
