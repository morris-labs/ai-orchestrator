// What a run spent, from its events and its saved call files.
import { createReadStream, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { weightedTokens, type TokenKinds, type Vendor } from "@aio/contracts";

/** Calls and weighted tokens for one slice of the run. */
export interface CostCell {
  calls: number;
  weightedTokens: number;
}

export interface RunCost {
  /** Every agent call's tokens by kind, weighted as the run budget counts them (cache reads at 0.1). */
  weightedTokens: number;
  calls: number;
  /** Calls that ended in an error, a timeout, a usage limit, or a cancel. */
  failedCalls: number;
  byRole: Record<string, CostCell>;
  byRound: Record<string, CostCell>;
  /** By call-file key: find (group), find (flow), continuation, cluster, verify, triage, sweep, other. */
  byKind: Record<string, CostCell>;
  /**
   * The run's active minutes: the time between consecutive events, without
   * a gap longer than `IDLE_GAP_MINUTES` while no agent call runs, such as a
   * pause or a wait for a person. See `activeMinutes()`.
   */
  wallMinutes: number;
  /** The sum of the agent calls' own elapsed times. */
  agentMinutes: number;
}

interface CallTokens {
  in?: number;
  out?: number;
  fresh?: number;
  cacheWrite?: number;
  cacheRead?: number;
}

function weigh(vendor: string, t: CallTokens | undefined): number {
  if (!t) return 0;
  const breakdown =
    t.fresh !== undefined || t.cacheWrite !== undefined || t.cacheRead !== undefined;
  const kinds: TokenKinds = {
    fresh: breakdown ? (t.fresh ?? 0) : (t.in ?? 0),
    cacheWrite: t.cacheWrite ?? 0,
    cacheRead: t.cacheRead ?? 0,
    out: t.out ?? 0,
  };
  const known: readonly string[] = ["claude", "codex", "copilot"];
  return weightedTokens((known.includes(vendor) ? vendor : "claude") as Vendor, kinds);
}

function add(table: Record<string, CostCell>, name: string, weighted: number): void {
  const cell = (table[name] ??= { calls: 0, weightedTokens: 0 });
  cell.calls += 1;
  cell.weightedTokens += weighted;
}

/**
 * The kind of call a call file's key names. The pattern sweep's calls are
 * `sweep` for one batch and `sweep-1`, `sweep-2`, and so on for more; a key
 * such as `sweep-verify-...` names no sweep call.
 */
export function callKind(key: string): string {
  if (/^find-.*-(more|ledger)\d+$/.test(key)) return "continuation";
  if (key.startsWith("find-flow-")) return "find (flow)";
  if (key.startsWith("find-")) return "find (group)";
  if (key.startsWith("cluster-")) return "cluster";
  if (key.startsWith("verify-")) return "verify";
  if (key.startsWith("triage-")) return "triage";
  // Older engines numbered sweep batches; newer ones key them by a hash.
  if (/^sweep(-\d+|-[0-9a-f]{8})?$/.test(key)) return "sweep";
  if (key === "requirements") return "requirements";
  return "other";
}

const TIME = /"time":"([^"]+)"/;
const AGENT_ID = /"agentId":"([^"]+)"/;
const STREAM_ID = /"streamId":"([^"]+)"/;

/** The parsed JSON line, or `undefined` for a line that a crash or a full disk cut short. */
function parseEvent<T>(line: string): T | undefined {
  try {
    return JSON.parse(line) as T;
  } catch {
    return undefined;
  }
}

/**
 * The longest gap between two events that counts as active time when no
 * agent call runs across it. A running run writes events at least every
 * few minutes; a longer silence with no call in flight means that the run
 * was paused, waited for a person, or stopped until someone cancelled it.
 */
export const IDLE_GAP_MINUTES = 15;

/** One event's time, and whether it starts or finishes an agent call. */
export interface TimedEvent {
  ms: number;
  agentStarted?: string;
  agentFinished?: string;
  /** The engine process that wrote the event, as its `streamId`. */
  stream?: string;
  /** True for an event that shows the run not running, such as paused, failed, or cancelled. */
  idle?: boolean;
}

/**
 * Sums the gaps between consecutive events, in time order, and leaves out
 * each gap longer than `IDLE_GAP_MINUTES` while no agent call is in flight.
 * A gap that a running call spans always counts, however long, so a long
 * call that writes no events stays in. A call stops counting as in flight
 * when the run stops running, and before the first event that another
 * engine process writes, because a call doesn't outlive its engine.
 */
export function activeMinutes(events: readonly TimedEvent[]): number {
  const sorted = [...events].sort((a, b) => a.ms - b.ms);
  const running = new Set<string>();
  let stream: string | undefined;
  let activeMs = 0;
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const e = sorted[i] as TimedEvent;
    if (e.stream !== undefined) {
      if (stream !== undefined && e.stream !== stream) running.clear();
      stream = e.stream;
    }
    if (e.idle) running.clear();
    if (e.agentStarted) running.add(e.agentStarted);
    if (e.agentFinished) running.delete(e.agentFinished);
    const next = sorted[i + 1] as TimedEvent;
    const gap = next.ms - e.ms;
    // When another engine writes the next event, this engine's calls ended
    // somewhere in the gap, so they don't hold it open.
    const handover = stream !== undefined && next.stream !== undefined && next.stream !== stream;
    if (gap <= IDLE_GAP_MINUTES * 60_000 || (running.size > 0 && !handover)) activeMs += gap;
  }
  return Math.round((activeMs / 60_000) * 10) / 10;
}

/**
 * Reads the run's cost. `events.jsonl` gives every call, failed ones
 * included, by role and round; the call files under `rounds/N/calls/` give
 * the finished calls by kind. The events file of a long run is large, so
 * the reader parses only `agent.finished` and `run.changed` lines in full,
 * and skips a line that a crash cut short.
 */
export async function readCost(runDir: string, rounds: readonly number[]): Promise<RunCost> {
  const cost: RunCost = {
    weightedTokens: 0,
    calls: 0,
    failedCalls: 0,
    byRole: {},
    byRound: {},
    byKind: {},
    wallMinutes: 0,
    agentMinutes: 0,
  };
  const timed: TimedEvent[] = [];
  let agentMs = 0;
  const eventsFile = join(runDir, "events.jsonl");
  if (existsSync(eventsFile)) {
    const lines = createInterface({ input: createReadStream(eventsFile), crlfDelay: Infinity });
    for await (const line of lines) {
      const head = line.slice(0, 1000);
      const time = TIME.exec(head)?.[1];
      const ms = time ? Date.parse(time) : NaN;
      if (Number.isFinite(ms)) {
        const agentId = AGENT_ID.exec(head)?.[1];
        const event: TimedEvent = { ms };
        const stream = STREAM_ID.exec(head)?.[1];
        if (stream) event.stream = stream;
        if (agentId && head.includes('"type":"agent.started"')) event.agentStarted = agentId;
        if (agentId && head.includes('"type":"agent.finished"')) event.agentFinished = agentId;
        if (head.includes('"type":"run.changed"')) {
          const status = parseEvent<{ run?: { status?: string } }>(line)?.run?.status;
          if (status !== undefined && status !== "running") event.idle = true;
        }
        timed.push(event);
      }
      if (!line.includes('"type":"agent.finished"')) continue;
      const e = parseEvent<{
        vendor: string;
        role: string;
        round?: number;
        outcome?: string;
        elapsedMs?: number;
        tokens?: CallTokens;
      }>(line);
      if (!e) continue;
      const weighted = weigh(e.vendor, e.tokens);
      cost.calls += 1;
      cost.weightedTokens += weighted;
      if (e.outcome && e.outcome !== "ok") cost.failedCalls += 1;
      agentMs += e.elapsedMs ?? 0;
      add(cost.byRole, e.role, weighted);
      add(cost.byRound, String(e.round ?? 0), weighted);
    }
  }
  for (const round of rounds) {
    const dir = join(runDir, "rounds", String(round), "calls");
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".json")) continue;
      const call = parseEvent<{ vendor?: string; tokens?: CallTokens }>(
        readFileSync(join(dir, name), "utf8"),
      );
      if (!call) continue;
      add(cost.byKind, callKind(name.slice(0, -5)), weigh(call.vendor ?? "claude", call.tokens));
    }
  }
  cost.wallMinutes = activeMinutes(timed);
  cost.agentMinutes = Math.round((agentMs / 60_000) * 10) / 10;
  return cost;
}
