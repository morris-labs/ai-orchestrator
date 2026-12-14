// The test and lint gate (design.md, pre-push steps 1 and 7): a baseline at
// preflight, a rerun after each fix, and regression detection against the
// baseline.
//
// The gate runs in the checkout under review, not in an engine checkout:
// test and lint commands need the dependencies and build caches that live
// there as ignored files. A person or the box's session can work in that
// checkout while the commands run, so the gate never deletes a file there.
// It reports the untracked files that appeared instead.
import { join } from "node:path";
import type { PolicyCommand, PolicyFile } from "@aio/contracts";
import type { CommandRunner } from "../core.js";

/** The kind of a gate command. Only a build's preflight runs `setup` commands. */
export type GateCommandKind = "setup" | "test" | "typecheck" | "lint";

export interface GateCommandResult {
  kind: GateCommandKind;
  command: string;
  cwd: string | null;
  exitCode: number;
  passed: boolean;
  timedOut: boolean;
  /** True when a per-test command exited 0 but ran no tests, which fails it. */
  noTests?: boolean;
  /** Normalized failure lines, for comparing two runs of a failing command. */
  failures: string[];
  /** The last lines of the output, for reports and the fixer prompt. */
  outputTail: string;
  /**
   * The whole output without colors, when the caller asked for it with
   * `GateOptions.keepOutput`. Output longer than `KEPT_OUTPUT_LIMIT` keeps its
   * start and its end, so a failure's header and the run's summary both
   * survive a long diff between them.
   */
  output?: string;
  /**
   * Every diagnostic line of the output, normalized by `diagnosticLines()`,
   * when the caller asked for them with `GateOptions.diagnostics`.
   */
  diagnostics?: string[];
  /**
   * The `DIAGNOSTICS_FORMAT` that `diagnostics` has. Absent in a result from
   * an engine before format 2, whose lines `newDiagnostics()` compares as a
   * set.
   */
  diagnosticsFormat?: number;
}

export interface GateRun {
  passed: boolean;
  commands: GateCommandResult[];
  /**
   * Untracked files that git doesn't ignore and that appeared while the
   * commands ran, such as build output. The gate leaves them in place: it
   * can't tell its commands' files from a person's. Absent when the gate
   * didn't check.
   */
  leftovers?: string[];
}

export interface Regression {
  command: string;
  reason: string;
  newFailures: string[];
  outputTail: string;
}

export interface GateComparison {
  regressed: boolean;
  regressions: Regression[];
}

// A failure word, a failure mark, or a TypeScript diagnostic such as
// `error TS2305`, which tsc prints in lowercase.
const FAILURE_RE =
  /\b(FAIL(?:ED|URE)?|ERROR|Error|failed|AssertionError|Traceback|not ok)\b|\berror TS\d+\b|✗|✖|×/;
// A passing test's line, such as vitest's `✓ retries a failed call`, the
// Node.js test runner's `✔`, TAP's `ok 4 - ...`, or jest's `PASS file`, after
// an optional `pnpm -r` prefix such as `packages/engine test: `. Its name can
// hold a failure word, and vitest lists only the slow passing tests, so such
// a line comes and goes between runs and would look flaky.
const PASS_RE = /^(?:\S+ \S+: )?\s*(?:[✓✔√]|ok \d+\b|PASS\b)/;
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;
// A runner's count line, such as vitest's `Tests  2 failed | 40 passed (42)`,
// jest's `Tests: 1 failed, 5 passed, 6 total`, or eslint's `3 problems`.
// Prettier's `Code style issues found in 3 files` and Ruff's `2 fixable`
// count too.
const COUNT_WORDS =
  "failed|failing|failures?|passed|passing|errors?|skipped|pending|todo|total|tests?|warnings?|problems?|files?|issues?|fixable";
const SUMMARY_RE = new RegExp(`\\b\\d+\\s+(${COUNT_WORDS})\\b`, "i");
// A count line after `extractFailures()` replaced its numbers with `N`.
const COUNT_LINE_RE = new RegExp(`\\bN\\s+(${COUNT_WORDS})\\b`, "i");

// A line that names one failing test, such as vitest's `× merges 2 files`,
// jest's `✕`, `FAIL file > name`, pytest's `FAILED`, TAP's `not ok 3 -`,
// mocha's `1) `, or Go's `--- FAIL:`, after an optional `pnpm -r` prefix.
// Its name can hold a count, as in `merges 2 files`, so it can look like a
// count line. ESLint's `✖ 3 problems` is a count line, so `✖` isn't here.
const NAMED_FAILURE_RE =
  /^(?:\S+ \S+: )?\s*(?:[×✗✕]|not ok\b|(?:\d+|N)\) |FAIL(?:ED)?\b|--- FAIL\b)/;

/**
 * True for a failure line that only counts failures, such as
 * `Tests N failed | N passed`. A count line doesn't name a test, so the
 * test baseline ignores it. A line that names a failing test is never one.
 */
export function isCountLine(line: string): boolean {
  return COUNT_LINE_RE.test(line) && !NAMED_FAILURE_RE.test(line);
}

/**
 * Failure lines from a command's output, with timings, addresses, and colors
 * removed. Count lines keep their words but not their numbers, so a run with
 * fewer failures than the baseline doesn't look like it has a new failure.
 * A line that names a failing test keeps its numbers, as in `× uploads 2
 * files`, so tests whose names differ only in a number stay apart.
 */
export function extractFailures(output: string): string[] {
  const seen = new Set<string>();
  for (const raw of output.replace(ANSI_RE, "").split("\n")) {
    if (!FAILURE_RE.test(raw) || PASS_RE.test(raw)) continue;
    let line = raw
      .replace(/\(?\b\d+(\.\d+)?\s?(ms|s|sec|seconds)\b\)?/g, "")
      .replace(/0x[0-9a-f]+/gi, "0x")
      .replace(/\s+/g, " ")
      .trim();
    if (SUMMARY_RE.test(line) && !NAMED_FAILURE_RE.test(line)) line = line.replace(/\d+/g, "N");
    if (line) seen.add(line);
  }
  return [...seen].sort();
}

/**
 * Failure line `line` as an engine before 3.31.13 wrote it. Those engines
 * also replaced the numbers of a named failing test's line that held a count
 * word, as in `× uploads N files`, and a stored baseline can still hold such
 * a line.
 */
export function legacyFailureLine(line: string): string {
  return SUMMARY_RE.test(line) ? line.replace(/\d+/g, "N") : line;
}

/** True when `known` holds failure line `line`, as this engine or an earlier one wrote it. */
export function isKnownFailure(known: ReadonlySet<string>, line: string): boolean {
  return known.has(line) || known.has(legacyFailureLine(line));
}

/** The most diagnostic lines that `diagnosticLines()` keeps. */
export const DIAGNOSTIC_LINE_LIMIT = 5000;

/**
 * The format of `diagnosticLines()`. Format 2 keeps a line each time it
 * repeats, names the file on each line of ESLint's stylish output, and
 * replaces a line number that stands alone.
 */
export const DIAGNOSTICS_FORMAT = 2;

/** A line that names only a file, such as the heading of ESLint's stylish output. */
const FILE_HEADING_RE = /^\S*[/\\.]\S*$/;
/** A diagnostic under a file heading, such as `  12:5  error  Unexpected var  no-var`. */
const UNDER_HEADING_RE = /^\s+\d+:\d+\s/;
/** The file that format 2 puts before a line under a file heading. */
const HEADED_RE = /^\S+ (?=L:C\b)/;
/**
 * A position that `normalizeDiagnostic()` wrote, such as `L:C`, `(L,C)`,
 * `file.py:L`, or `line L`. A line with one names a problem, not a count,
 * even when its message counts, as in Pylint's `Similar lines in 2 files`.
 */
const POSITION_RE = /\bL:C\b|\(L,C\)|\.[A-Za-z0-9]+:L\b|\bline L\b/;
/** A summary line without a count word: a bare count, or Pylint's score. */
const SCORE_RE = /^N$|\brated at -?N\b/;

/** One output line with colors, timings, addresses, and positions removed. */
function normalizeDiagnostic(raw: string): string {
  return raw
    .replace(/\(?\b\d+(\.\d+)?\s?(ms|s|sec|seconds)\b\)?/g, "")
    .replace(/0x[0-9a-f]+/gi, "0x")
    .replace(/\(\d+,\d+\)/g, "(L,C)")
    .replace(/(^|[\s:])\d+:\d+(?=$|[\s:])/g, "$1L:C")
    .replace(/(\.[A-Za-z0-9]+):\d+(?=$|[\s:,)])/g, "$1:L")
    .replace(/\bline \d+\b/g, "line L")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Every line of a type check or lint command's output, so a run can be
 * compared with an earlier run of the same command: colors, timings, and
 * addresses removed, positions replaced with `L:C` or `L`, and summary lines,
 * such as `Found 3 errors` or Prettier's `Code style issues found in 2
 * files`, left out. A line under a file heading, as ESLint prints them,
 * starts with the file. A line that repeats stays as often as it appears, so
 * one more of the same problem counts. Unlike `extractFailures()`, it keeps
 * lines without a failure word, such as `error TS2322` or `1:1 error`.
 */
export function diagnosticLines(output: string): string[] {
  const lines: string[] = [];
  let heading: string | undefined;
  for (const raw of output.replace(ANSI_RE, "").split("\n")) {
    if (raw.trim() === "") {
      heading = undefined;
      continue;
    }
    let line = normalizeDiagnostic(raw);
    if (FILE_HEADING_RE.test(raw)) heading = line;
    else if (heading !== undefined && UNDER_HEADING_RE.test(raw)) line = `${heading} ${line}`;
    if (!POSITION_RE.test(line) && /\d/.test(line)) {
      const counted = line.replace(/\d+/g, "N");
      if (isCountLine(counted) || SCORE_RE.test(counted)) continue;
    }
    lines.push(line);
    if (lines.length >= DIAGNOSTIC_LINE_LIMIT) break;
  }
  return lines.sort();
}

/** A format 2 line as an engine before format 2 wrote it, less its line numbers. */
function legacyDiagnostic(line: string): string {
  return normalizeDiagnostic(line.replace(HEADED_RE, ""));
}

/**
 * The lines of `current` that `known` doesn't account for. Each known line
 * accounts for one current line, so a problem that appears more often than
 * it did counts. `knownFormat` is the `DIAGNOSTICS_FORMAT` of `known`; lines
 * from an older engine compare as a set, without files or line numbers.
 */
export function newDiagnostics(
  known: readonly string[],
  current: readonly string[],
  knownFormat: number | undefined,
): string[] {
  if (knownFormat !== DIAGNOSTICS_FORMAT) {
    const seen = new Set(known.map(legacyDiagnostic));
    return current.filter((line) => !seen.has(legacyDiagnostic(line)));
  }
  const left = new Map<string, number>();
  for (const line of known) left.set(line, (left.get(line) ?? 0) + 1);
  return current.filter((line) => {
    const n = left.get(line) ?? 0;
    if (n === 0) return true;
    left.set(line, n - 1);
    return false;
  });
}

/** The most characters of a command's output that `GateCommandResult.output` keeps. */
export const KEPT_OUTPUT_LIMIT = 512 * 1024;

/** `text` without colors, cut to its first and last `limit / 2` characters when longer than `limit`. */
export function keptOutput(text: string, limit = KEPT_OUTPUT_LIMIT): string {
  const plain = text.replace(ANSI_RE, "");
  if (plain.length <= limit) return plain;
  const half = Math.floor(limit / 2);
  return `${plain.slice(0, half)}\n[... output cut ...]\n${plain.slice(-half)}`;
}

function tail(text: string, lines = 40): string {
  return text.replace(ANSI_RE, "").trimEnd().split("\n").slice(-lines).join("\n");
}

export interface GateOptions {
  repoPath: string;
  shell: CommandRunner;
  /**
   * Runs `git`. When present, the gate lists the untracked files that
   * appeared while its commands ran in `GateRun.leftovers`, so a report can
   * say why the tree is dirty afterwards. It never deletes them.
   */
  git?: CommandRunner;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Adds every diagnostic line of the output to the result, as `diagnosticLines()` reads it. */
  diagnostics?: boolean;
  /** Adds the whole output to the result, as `keptOutput()` cuts it. */
  keepOutput?: boolean;
}

/** Runs one gate command in `options.repoPath` and reports its result. */
export async function runGateCommand(
  kind: GateCommandKind,
  cmd: PolicyCommand,
  options: GateOptions,
): Promise<GateCommandResult> {
  const result = await options.shell.run(cmd.command, [], {
    cwd: cmd.cwd ? join(options.repoPath, cmd.cwd) : options.repoPath,
    timeoutMs: options.timeoutMs ?? 30 * 60_000,
    signal: options.signal,
    env: GATE_ENV,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  return {
    kind,
    command: cmd.command,
    cwd: cmd.cwd ?? null,
    exitCode: result.exitCode,
    passed: result.exitCode === 0 && !result.timedOut,
    timedOut: result.timedOut,
    failures: extractFailures(output),
    outputTail: tail(output),
    ...(options.keepOutput ? { output: keptOutput(output) } : {}),
    ...(options.diagnostics
      ? { diagnostics: diagnosticLines(output), diagnosticsFormat: DIAGNOSTICS_FORMAT }
      : {}),
  };
}

/**
 * Environment for the gate's commands that keeps them from writing build
 * output into the tree: Python skips its `__pycache__` directories.
 */
export const GATE_ENV: Record<string, string> = { PYTHONDONTWRITEBYTECODE: "1" };

/**
 * Untracked files that git doesn't ignore, relative to the repository,
 * without the engine's own `.aio/` directory. `null` when git fails.
 */
export async function untrackedFiles(
  git: CommandRunner,
  repoPath: string,
): Promise<Set<string> | null> {
  const r = await git.run("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: repoPath,
    timeoutMs: 60_000,
  });
  if (r.exitCode !== 0) return null;
  return new Set(r.stdout.split("\0").filter((p) => p !== "" && !p.startsWith(".aio/")));
}

/**
 * Runs every test, type check, and lint command of the policy, in order, with
 * the diagnostic lines of each type check and lint command. When
 * `options.git` is set, lists the untracked files that appeared meanwhile
 * in `leftovers`, without deleting any.
 */
export async function runGate(policy: PolicyFile, options: GateOptions): Promise<GateRun> {
  const before = options.git ? await untrackedFiles(options.git, options.repoPath) : null;
  const commands: GateCommandResult[] = [];
  // A type check or lint names its problems on lines without a failure word,
  // such as Prettier's `[warn] FILE`, so the gate keeps all of their lines.
  const checks = { ...options, diagnostics: true };
  for (const cmd of policy.tests) commands.push(await runGateCommand("test", cmd, options));
  for (const cmd of policy.typecheck ?? []) {
    commands.push(await runGateCommand("typecheck", cmd, checks));
  }
  for (const cmd of policy.lint) commands.push(await runGateCommand("lint", cmd, checks));
  const run: GateRun = { passed: commands.every((c) => c.passed), commands };
  if (options.git && before) {
    const after = await untrackedFiles(options.git, options.repoPath);
    if (after) run.leftovers = [...after].filter((path) => !before.has(path)).sort();
  }
  return run;
}

function key(c: Pick<GateCommandResult, "kind" | "command" | "cwd">): string {
  return `${c.kind}\0${c.command}\0${c.cwd ?? ""}`;
}

/** Failure lines of a test command that a gate comparison doesn't count, such as a build's flaky tests. */
export interface ExcusedFailures {
  command: string;
  cwd: string | null;
  failures: readonly string[];
}

/**
 * The lines of a failing command that its failing baseline run didn't have.
 * A type check or lint compares its diagnostic lines when both runs have
 * them: its failure lines can miss a problem, such as a file that Prettier
 * reports on a `[warn]` line. Any other command compares its failure lines,
 * less the `allowed` ones.
 */
function newLines(
  before: GateCommandResult,
  current: GateCommandResult,
  allowed: ReadonlySet<string> | undefined,
): string[] {
  if (current.kind !== "test" && before.diagnostics && current.diagnostics) {
    return newDiagnostics(before.diagnostics, current.diagnostics, before.diagnosticsFormat);
  }
  const known = new Set([...before.failures, ...(allowed ?? [])]);
  return current.failures.filter((f) => !isKnownFailure(known, f));
}

/**
 * Compares a gate run with the baseline. A command that passed and now
 * fails is a regression; so is a command that failed at the baseline and
 * now fails with new failure lines, or, for a type check or lint, new
 * diagnostic lines. Failures the baseline already had are not,
 * nor are the `excused` failure lines of a test command. A test command that
 * fails only on excused lines isn't a regression, unless it timed out or
 * names no failing test.
 */
export function compareGate(
  baseline: GateRun,
  current: GateRun,
  excused: readonly ExcusedFailures[] = [],
): GateComparison {
  const before = new Map(baseline.commands.map((c) => [key(c), c]));
  const excusedLines = new Map<string, Set<string>>();
  for (const e of excused) {
    const k = key({ kind: "test", command: e.command, cwd: e.cwd });
    excusedLines.set(k, new Set([...(excusedLines.get(k) ?? []), ...e.failures]));
  }
  const regressions: Regression[] = [];
  for (const c of current.commands) {
    if (c.passed) continue;
    const allowed = excusedLines.get(key(c));
    if (allowed && !c.timedOut) {
      const lines = c.failures.filter((line) => !isCountLine(line));
      if (lines.length > 0 && lines.every((line) => isKnownFailure(allowed, line))) continue;
    }
    const b = before.get(key(c));
    if (!b || b.passed) {
      regressions.push({
        command: c.command,
        reason: c.timedOut ? "timed out" : `exits ${c.exitCode}; it passed at the baseline`,
        newFailures: c.failures,
        outputTail: c.outputTail,
      });
      continue;
    }
    const fresh = newLines(b, c, allowed);
    if (fresh.length > 0 || (c.timedOut && !b.timedOut)) {
      regressions.push({
        command: c.command,
        reason: c.timedOut ? "timed out" : "fails with failures the baseline didn't have",
        newFailures: fresh,
        outputTail: c.outputTail,
      });
    }
  }
  return { regressed: regressions.length > 0, regressions };
}

/** A report of the regressions for the fixer prompt. */
export function formatRegressions(comparison: GateComparison): string {
  return comparison.regressions
    .map((r) =>
      [
        `Command: ${r.command} (${r.reason})`,
        r.newFailures.length > 0
          ? `New failures:\n${r.newFailures.map((f) => `  ${f}`).join("\n")}`
          : "",
        `Output tail:\n${r.outputTail}`,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
}
