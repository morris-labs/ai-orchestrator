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
  /** From the first event to the last, waits included. */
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

/** The kind of call a call file's key names. */
export function callKind(key: string): string {
  if (/^find-.*-(more|ledger)\d+$/.test(key)) return "continuation";
  if (key.startsWith("find-flow-")) return "find (flow)";
  if (key.startsWith("find-")) return "find (group)";
  if (key.startsWith("cluster-")) return "cluster";
  if (key.startsWith("verify-")) return "verify";
  if (key.startsWith("triage-")) return "triage";
  if (key.startsWith("sweep")) return "sweep";
  return "other";
}

const TIME = /"time":"([^"]+)"/;

/**
 * Reads the run's cost. `events.jsonl` gives every call, failed ones
 * included, by role and round; the call files under `rounds/N/calls/` give
 * the finished calls by kind. The events file of a long run is large, so
 * the reader parses only `agent.finished` lines in full.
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
  let first = Infinity;
  let last = -Infinity;
  let agentMs = 0;
  const eventsFile = join(runDir, "events.jsonl");
  if (existsSync(eventsFile)) {
    const lines = createInterface({ input: createReadStream(eventsFile), crlfDelay: Infinity });
    for await (const line of lines) {
      const time = TIME.exec(line.slice(0, 400))?.[1];
      if (time) {
        const ms = Date.parse(time);
        if (ms < first) first = ms;
        if (ms > last) last = ms;
      }
      if (!line.includes('"type":"agent.finished"')) continue;
      const e = JSON.parse(line) as {
        vendor: string;
        role: string;
        round?: number;
        outcome?: string;
        elapsedMs?: number;
        tokens?: CallTokens;
      };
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
      const call = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
        vendor?: string;
        tokens?: CallTokens;
      };
      add(cost.byKind, callKind(name.slice(0, -5)), weigh(call.vendor ?? "claude", call.tokens));
    }
  }
  if (Number.isFinite(first)) cost.wallMinutes = Math.round(((last - first) / 60_000) * 10) / 10;
  cost.agentMinutes = Math.round((agentMs / 60_000) * 10) / 10;
  return cost;
}
