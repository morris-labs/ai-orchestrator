// Collects the command results that a build's record files hold, for a
// replay with `gates: recorded`. Each step records its commands in its own
// shape (preflight's setup and test runs, a task gate's commands, a red
// check's tests, a UI check's tests), so the collector walks every record
// file and takes each object that names a command and its result.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { GatePhase, GateRecord } from "./fixture.js";

/** Build files and folders that hold no command results, or hold someone else's. */
const SKIPPED = new Set([
  "calls",
  "planning",
  "plans",
  "meetings",
  "messages",
  "scratch",
  "digests",
  "handoffs",
  "engine-defects",
  "plan.json",
  "planning.json",
  "sessions.json",
  "state.json",
  "inbox.json",
  "pm-sessions.json",
  "engine.json",
  "test-lock.json",
  "baseline.json",
]);

/** A record file with its command results. */
interface RecordFile {
  path: string;
  /** The call key that the file names at its top, if any. */
  callKey: string | null;
  mtimeMs: number;
  results: GateRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The result of one command run, or `null` when `value` isn't one. */
function resultOf(value: Record<string, unknown>, source: string): GateRecord | null {
  if (typeof value.command !== "string") return null;
  const hasExit = typeof value.exitCode === "number" || value.exitCode === null;
  if (!hasExit && typeof value.passed !== "boolean") return null;
  const output =
    typeof value.output === "string" && value.output !== ""
      ? value.output
      : typeof value.outputTail === "string"
        ? value.outputTail
        : "";
  const failures = Array.isArray(value.failures)
    ? value.failures.filter((f): f is string => typeof f === "string")
    : [];
  return {
    command: value.command,
    exitCode: hasExit ? (value.exitCode as number | null) : value.passed ? 0 : 1,
    timedOut: value.timedOut === true,
    output,
    source,
    ...(typeof value.outcome === "string" ? { outcome: value.outcome } : {}),
    ...(failures.length > 0 ? { failures } : {}),
  };
}

/** Every command result in `value`, in the order the step ran them: a rerun's first run before it. */
function collect(value: unknown, source: string, into: GateRecord[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collect(item, source, into);
    return;
  }
  if (!isRecord(value)) return;
  if (isRecord(value.firstRun)) collect(value.firstRun, source, into);
  const result = resultOf(value, source);
  if (result) into.push(result);
  for (const [key, child] of Object.entries(value)) {
    // An agent's answer can name commands too, but none that the engine ran.
    if (key === "firstRun" || key === "answer") continue;
    collect(child, source, into);
  }
}

function recordFiles(buildDir: string, dir = buildDir): RecordFile[] {
  const files: RecordFile[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (dir === buildDir && SKIPPED.has(name)) continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      files.push(...recordFiles(buildDir, path));
      continue;
    }
    if (!name.endsWith(".json")) continue;
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      continue;
    }
    const source = relative(buildDir, path);
    const results: GateRecord[] = [];
    collect(data, source, results);
    if (results.length === 0) continue;
    const callKey = isRecord(data) && typeof data.callKey === "string" ? data.callKey : null;
    files.push({ path: source, callKey, mtimeMs: stat.mtimeMs, results });
  }
  return files;
}

/** A call, for placing record files between calls. */
export interface PhaseCall {
  key: string;
  at: string | null;
}

/**
 * The command results of the build folder, grouped by the call they ran
 * after. A file that names its call key belongs to that call; any other
 * file belongs to the last call that ended before the file was last
 * written, or before every call. `calls` must be in the order they ended.
 */
export function gatePhases(buildDir: string, calls: readonly PhaseCall[]): GatePhase[] {
  const known = new Set(calls.map((c) => c.key));
  const phaseOf = (file: RecordFile): string | null => {
    if (file.callKey && known.has(file.callKey)) return file.callKey;
    let last: string | null = null;
    for (const call of calls) {
      if (call.at !== null && Date.parse(call.at) <= file.mtimeMs) last = call.key;
    }
    return last;
  };
  const byPhase = new Map<string | null, RecordFile[]>();
  for (const file of recordFiles(buildDir)) {
    const phase = phaseOf(file);
    byPhase.set(phase, [...(byPhase.get(phase) ?? []), file]);
  }
  const order: (string | null)[] = [null, ...calls.map((c) => c.key)];
  return order
    .filter((key) => byPhase.has(key))
    .map((key) => ({
      after: key,
      results: byPhase
        .get(key)!
        .sort((a, b) => a.mtimeMs - b.mtimeMs)
        .flatMap((f) => f.results),
    }));
}
