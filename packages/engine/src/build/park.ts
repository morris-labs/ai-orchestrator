// The `park` resolution's checks and evidence. The Project manager parks
// criteria when the work is done but an engine defect keeps the engine from
// tracing or locking the proof. A writing step's defect, where the work
// itself can't be done, still pauses the build, so only an escalation of a
// proof step that names the criteria it can't prove takes a park.
//
// The evidence for a criterion is every test that the engine's records list
// for it, from the test lock, the UI check rounds, and the tests first
// rounds, whose file mentions the criterion's ID. The criteria trace runs
// them for each criterion that no locked test proves, and saves its run,
// pass or fail, in `TRACE_RUN_FILE`. The engine refuses the Project
// manager's park of a criterion unless such a test passed in its last run:
//
// - At harden and at release ready, in the last UI check round of either step
//   or the last trace run. Harden's only criteria are the UI check's: its
//   fresh-clone escalations name none, so nobody can park one.
// - In tests first, no code exists yet, so no test can pass. The criterion
//   needs a test in the last round that names it, and the trace at release
//   ready needs that test, or another one that mentions the ID, to pass. A
//   park also locks the last round, so each criterion that it doesn't name
//   needs a test there that passed the red check.
//
// The owner can park a criterion without the evidence.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Escalation, EscalationKind, EscalationResolve } from "@aio/contracts";
import { EngineError } from "../api/core-interface.js";
import { CHECK_STEPS } from "./check-steps.js";
import type { BuildContext } from "./context.js";
import type { ListedTest } from "./red-check.js";
import { readTestLock } from "./test-lock.js";
import { latestCheckedRound, passedRedCheck, roundFile } from "./steps/tests-first.js";
import { uiCheckRoundFile, type UiCheckRound } from "./steps/ui-check.js";

/** The escalation kinds of the steps that prove criteria, which take a park. */
const PARK_KINDS: readonly EscalationKind[] = ["tests_first", "harden", "release_ready"];

/** The last run of the criteria trace, pass or fail, relative to the build directory. */
export const TRACE_RUN_FILE = "release/trace-run.json";

/** One test in a criterion's trace, with whether it passed. */
export interface TracedTest extends ListedTest {
  passed: boolean;
  /** `false` for a test that mentions the criterion but that no test lock holds. */
  locked?: false;
}

/** The trace run's shape, as far as the checks read it. */
interface TraceRun {
  criteria: Array<{ id: string; tests: TracedTest[] }>;
}

function refuse(message: string): never {
  throw new EngineError("validation", message);
}

/** A key that names one listed test. */
export function testKey(t: ListedTest): string {
  return `${t.file}\0${t.name}\0${t.command}`;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/** True when the worktree's `file` exists and mentions criterion ID `id`. */
async function mentions(ctx: BuildContext, file: string, id: string): Promise<boolean> {
  return (await readText(join(ctx.worktree.path, file)))?.includes(id) ?? false;
}

/** The saved records of a numbered series of round files, from round 1 to the last one. */
async function rounds<T>(ctx: BuildContext, file: (n: number) => string): Promise<T[]> {
  const found: T[] = [];
  for (let n = 1; ; n += 1) {
    const record = await ctx.store.readJson<T>(ctx.store.path(file(n)));
    if (!record) return found;
    found.push(record);
  }
}

/**
 * Every test that the engine's records list, without repeats, and the last
 * result of each one that ran against the code: harden's UI check rounds',
 * then release ready's, then the last trace run's.
 */
async function recordedTests(
  ctx: BuildContext,
): Promise<{ listed: ListedTest[]; results: Map<string, boolean> }> {
  const listed = new Map<string, ListedTest>();
  const results = new Map<string, boolean>();
  const add = ({ file, name, criterion, command }: ListedTest) => {
    const test = { file, name, criterion, command };
    if (!listed.has(testKey(test))) listed.set(testKey(test), test);
  };
  for (const test of (await readTestLock(ctx.store))?.tests ?? []) add(test);
  type TestsFirstRound = { check?: { tests?: ListedTest[] } };
  for (const round of await rounds<TestsFirstRound>(ctx, roundFile)) {
    for (const test of round.check?.tests ?? []) add(test);
  }
  for (const step of CHECK_STEPS) {
    for (const round of await rounds<UiCheckRound>(ctx, (n) => uiCheckRoundFile(step, n))) {
      for (const test of round.check?.tests ?? []) {
        add(test);
        results.set(testKey(test), test.passed);
      }
    }
  }
  const run = await ctx.store.readJson<TraceRun>(ctx.store.path(TRACE_RUN_FILE));
  for (const test of run?.criteria.flatMap((c) => c.tests) ?? []) {
    add(test);
    results.set(testKey(test), test.passed);
  }
  return { listed: [...listed.values()], results };
}

/**
 * The tests that the engine's records list for criterion `id`, other than
 * the ones in `skip`, whose file exists and mentions the ID.
 */
export async function evidenceTests(
  ctx: BuildContext,
  id: string,
  skip: ReadonlySet<string> = new Set(),
): Promise<ListedTest[]> {
  const { listed } = await recordedTests(ctx);
  const found: ListedTest[] = [];
  for (const test of listed) {
    if (test.criterion !== id || skip.has(testKey(test))) continue;
    if (await mentions(ctx, test.file, id)) found.push(test);
  }
  return found;
}

/**
 * Refuses a park that doesn't fit `escalation`: one of a step that writes
 * the work, of an escalation that names no criteria, or of a criterion
 * without the evidence that the module comment describes.
 */
export async function checkPark(
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
): Promise<void> {
  if (!PARK_KINDS.includes(escalation.kind)) {
    refuse(
      `park is for proof only: it parks criteria that tests first, harden, or release ready can't prove. Escalation ${escalation.id} is a ${escalation.kind} escalation, from a step that writes the work, so an engine defect there pauses the build until the engine is fixed. Resolve it with retry --engine-defect --note "DEFECT".`,
    );
  }
  const named = request.criteria ?? [];
  if (escalation.bugs) {
    refuse(
      `Escalation ${escalation.id} is about ${escalation.bugs.join(", ")}, found by using the product. An open bug is work that fails, not proof that the engine can't trace, so nobody can park it. Retry, or ask the owner, who can accept a bug as known with retry --owner --changes scope --bugs IDS.`,
    );
  }
  if (!escalation.criteria) {
    refuse(
      `Escalation ${escalation.id} names no criteria that the engine can't prove, so it has nothing to park. park takes an escalation of the criteria trace, the UI check, or tests first's rounds. An escalation that an earlier engine raised names none: retry it, and park the escalation that the step raises.`,
    );
  }
  const unknown = named.filter((id) => !escalation.criteria?.includes(id));
  if (unknown.length > 0) {
    refuse(
      `Escalation ${escalation.id} can park only the criteria it names: ${escalation.criteria.join(", ")}. It doesn't name ${unknown.join(", ")}.`,
    );
  }
  if (escalation.kind === "tests_first") await checkTestsFirstPark(ctx, escalation, request);
  else if (request.by !== "owner") await checkProvenPark(ctx, named);
}

/**
 * A park at harden or release ready: each criterion needs a test that
 * mentions its ID and passed in its last run against the code.
 */
async function checkProvenPark(ctx: BuildContext, named: readonly string[]): Promise<void> {
  const { listed, results } = await recordedTests(ctx);
  const unproven: string[] = [];
  for (const id of named) {
    let shown = false;
    for (const test of listed.filter((t) => t.criterion === id)) {
      if (results.get(testKey(test)) === true && (await mentions(ctx, test.file, id))) {
        shown = true;
        break;
      }
    }
    if (!shown) unproven.push(id);
  }
  if (unproven.length > 0) {
    refuse(
      `No passing test that mentions ${unproven.join(", ")} shows that ${unproven.length === 1 ? "it holds" : "they hold"}, so the Project manager can't park ${unproven.length === 1 ? "it" : "them"}: park is for proof that the engine can't trace, not for work that fails. Retry, or hand the escalation to the owner, who can park a criterion without a passing test.`,
    );
  }
}

/**
 * A tests first park: the last checked round must hold a test that names
 * each parked criterion, unless the owner parks it, and a test that passed
 * the red check for each other criterion, because the park locks the round.
 */
async function checkTestsFirstPark(
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
): Promise<void> {
  const round = await latestCheckedRound(ctx);
  if (!round) refuse(`Tests first has no checked round for escalation ${escalation.id} to park.`);
  const named = new Set(request.criteria ?? []);
  const holds = new Set(ctx.plan.criteria.filter((c) => c.alreadyHolds).map((c) => c.id));
  if (request.by !== "owner") {
    const untested: string[] = [];
    for (const id of named) {
      const tests = round.check.tests.filter((t) => t.criterion === id);
      let found = false;
      for (const test of tests) {
        if (await mentions(ctx, test.file, id)) {
          found = true;
          break;
        }
      }
      if (!found) untested.push(id);
    }
    if (untested.length > 0) {
      refuse(
        `Round ${round.round} of tests first has no test that names ${untested.join(", ")} in a file that mentions the ID, so the Project manager can't park ${untested.length === 1 ? "it" : "them"}: park is for tests that the engine can't lock, not for missing tests. Retry, or hand the escalation to the owner.`,
      );
    }
  }
  const unchecked = (escalation.criteria ?? []).filter(
    (id) =>
      !named.has(id) &&
      !round.check.tests.some((t) => t.criterion === id && passedRedCheck(t, holds)),
  );
  if (unchecked.length > 0) {
    refuse(
      `A park locks round ${round.round} of tests first, and no test in it passed the red check for ${unchecked.join(", ")}. Park ${unchecked.length === 1 ? "that criterion" : "those criteria"} too, or retry.`,
    );
  }
}
