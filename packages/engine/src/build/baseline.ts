// The test baseline: the known failing and flaky tests of a build, in the
// build's `baseline.json` file. Preflight records it from three runs of the
// plan's test commands, and the task gate and the final gate add the tests
// they find flaky.
//
// A test is a failure line of a test command (see `extractFailures()`),
// keyed by the command and its directory. Count lines, such as
// `Tests N failed`, name no test, so the baseline ignores them. A known
// failing or flaky test doesn't fail the task gate, except a test that names
// one of the task's own tests: the task exists to make those pass.
import type { PolicyCommand } from "@aio/contracts";
import {
  isCountLine,
  isKnownFailure,
  newDiagnostics,
  type GateCommandKind,
  type GateCommandResult,
} from "../gate/gate.js";
import type { BuildStore } from "./store.js";

/**
 * Where a flaky test showed: across the preflight runs, in a task gate's
 * rerun, or in the release ready step's final gate.
 */
export type FlakySource =
  { at: "preflight" } | { at: "gate"; taskId: string; attempt: number } | { at: "release" };

/** The failing tests of one test command. */
export interface BaselineTests {
  command: string;
  cwd: string | null;
  failures: string[];
}

/** A quarantined test: its result differed between runs of the same code. */
export interface FlakyTest {
  command: string;
  cwd: string | null;
  failure: string;
  source: FlakySource;
}

/** A type check or lint command that failed at preflight, with its diagnostic lines. */
export interface BaselineCheck {
  kind: Exclude<GateCommandKind, "setup" | "test">;
  command: string;
  cwd: string | null;
  /** The lines `diagnosticLines()` read from the command's output. */
  lines: string[];
  /** The `DIAGNOSTICS_FORMAT` of `lines`; absent from an engine before format 2. */
  format?: number;
}

/** The build's `baseline.json` file. */
export interface TestBaseline {
  version: 1;
  /** Tests that failed in every preflight run. */
  knownFailing: BaselineTests[];
  /** Quarantined tests, in the order the engine found them. */
  flaky: FlakyTest[];
  /**
   * Type check and lint commands that failed at preflight. A later run that
   * fails only on these lines doesn't fail the task gate. Absent in a
   * baseline from before the engine recorded them.
   */
  checks?: BaselineCheck[];
}

/** The baseline file's name in the build directory. */
export const BASELINE_FILE = "baseline.json";

/** An empty baseline, for a build that started before preflight existed. */
export function emptyBaseline(): TestBaseline {
  return { version: 1, knownFailing: [], flaky: [] };
}

/** The key of a command in the baseline: its command line and directory. */
export function commandKey(c: { command: string; cwd?: string | null }): string {
  return `${c.command}\0${c.cwd ?? ""}`;
}

/** The test failure lines of a command's run, without count lines. Empty when it passed. */
export function testFailures(result: GateCommandResult): string[] {
  return result.passed ? [] : result.failures.filter((line) => !isCountLine(line));
}

/**
 * Classifies the preflight runs, each a result per test command: a failure
 * line in every run is known failing, and one in some runs only is flaky.
 */
export function classifyRuns(runs: readonly (readonly GateCommandResult[])[]): TestBaseline {
  const baseline = emptyBaseline();
  const byCommand = new Map<string, { command: string; cwd: string | null; runs: Set<string>[] }>();
  for (const run of runs) {
    for (const result of run) {
      const key = commandKey(result);
      let entry = byCommand.get(key);
      if (!entry) {
        entry = { command: result.command, cwd: result.cwd, runs: [] };
        byCommand.set(key, entry);
      }
      entry.runs.push(new Set(testFailures(result)));
    }
  }
  for (const { command, cwd, runs: seen } of byCommand.values()) {
    const all = [...new Set(seen.flatMap((lines) => [...lines]))].sort();
    const always = all.filter((line) => seen.every((lines) => lines.has(line)));
    if (always.length > 0) baseline.knownFailing.push({ command, cwd, failures: always });
    for (const failure of all.filter((line) => !always.includes(line))) {
      baseline.flaky.push({ command, cwd, failure, source: { at: "preflight" } });
    }
  }
  return baseline;
}

/**
 * The type check and lint commands that failed at preflight, with their
 * diagnostic lines. A run that timed out or printed nothing names no
 * diagnostic, so it isn't recorded.
 */
export function baselineChecks(checks: readonly GateCommandResult[]): BaselineCheck[] {
  return checks.flatMap((c) =>
    (c.kind === "typecheck" || c.kind === "lint") &&
    !c.passed &&
    !c.timedOut &&
    (c.diagnostics?.length ?? 0) > 0
      ? [
          {
            kind: c.kind,
            command: c.command,
            cwd: c.cwd,
            lines: [...(c.diagnostics ?? [])],
            ...(c.diagnosticsFormat !== undefined ? { format: c.diagnosticsFormat } : {}),
          },
        ]
      : [],
  );
}

/**
 * True when a failing type check or lint run prints only lines that the
 * same command printed at preflight. A run that timed out, or whose
 * diagnostics are unknown or empty, isn't excused.
 */
export function checkFailsOnlyOnBaseline(
  result: GateCommandResult,
  baseline: TestBaseline,
): boolean {
  if (result.passed || result.timedOut || !result.diagnostics?.length) return false;
  const known = baselineCheck(result, baseline);
  return known !== undefined && newBaselineLines(result, known).length === 0;
}

/** The preflight record of the type check or lint command that gave `result`. */
export function baselineCheck(
  result: Pick<GateCommandResult, "kind" | "command" | "cwd">,
  baseline: TestBaseline,
): BaselineCheck | undefined {
  return baseline.checks?.find(
    (c) => c.kind === result.kind && commandKey(c) === commandKey(result),
  );
}

/**
 * The diagnostic lines of `result` that its preflight record doesn't
 * account for, each repeat counted, as `newDiagnostics()` compares them.
 */
export function newBaselineLines(
  result: GateCommandResult,
  known: BaselineCheck | undefined,
): string[] {
  return newDiagnostics(known?.lines ?? [], result.diagnostics ?? [], known?.format);
}

/** Reads the build's baseline; an empty one when the build has none. */
export async function loadBaseline(store: BuildStore): Promise<TestBaseline> {
  return (await store.readJson<TestBaseline>(store.path(BASELINE_FILE))) ?? emptyBaseline();
}

/** Adds quarantined tests to the build's baseline file. */
export async function quarantine(store: BuildStore, flaky: readonly FlakyTest[]): Promise<void> {
  if (flaky.length === 0) return;
  const baseline = await loadBaseline(store);
  baseline.flaky.push(...flaky);
  await store.writeJson(store.path(BASELINE_FILE), baseline);
}

/**
 * The baseline's tests of one command: the failure lines that don't fail
 * the gate. Lines that name one of `protect`, the task's own tests, never
 * count as excused.
 */
export function excusedFailures(
  baseline: TestBaseline,
  cmd: PolicyCommand | GateCommandResult,
): Set<string> {
  const key = commandKey(cmd);
  return new Set([
    ...baseline.knownFailing.filter((e) => commandKey(e) === key).flatMap((e) => e.failures),
    ...baseline.flaky.filter((e) => commandKey(e) === key).map((e) => e.failure),
  ]);
}

/**
 * True when a failing test command's run fails only on baseline tests. A
 * run that timed out, or that names no failing test, isn't excused: the
 * engine can't tell which test failed. Nor is a command or a failure line
 * that names one of `protect`, the task's own tests.
 */
export function failsOnlyOnBaseline(
  result: GateCommandResult,
  excused: ReadonlySet<string>,
  protect: readonly string[],
): boolean {
  if (result.passed || result.timedOut) return false;
  if (protect.some((path) => result.command.includes(path))) return false;
  const lines = testFailures(result);
  if (lines.length === 0) return false;
  return lines.every(
    (line) => isKnownFailure(excused, line) && !protect.some((path) => line.includes(path)),
  );
}

/** True when a command didn't start: the shell couldn't find or run it, or its directory is missing. */
export function couldNotRun(result: GateCommandResult): boolean {
  return result.exitCode === 126 || result.exitCode === 127;
}
