// Builds a small run folder in a temporary directory, shaped like the
// engine's: findings.json, rounds/N/*.json, rounds/N/calls/*.json, and
// events.jsonl.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BenchRecord } from "../src/index.js";

export interface FixtureFinding {
  id: string;
  title: string;
  file: string;
  severity?: "P1" | "P2" | "P3" | "nit";
  verdict?: "pending" | "confirmed" | "disproved" | "fixed" | "waived";
  failureCase?: string;
  symbol?: string;
  lines?: [number, number];
  round?: number;
  duplicateOf?: string;
}

export interface FixtureCall {
  round?: number;
  key: string;
  role: "reviewer" | "disprover" | "confirmer" | "fixer" | "sweeper";
  time: string;
  elapsedMs?: number;
  /** When the call started; adds an `agent.started` event at that time. */
  startedAt?: string;
  tokens: { fresh: number; cacheWrite: number; cacheRead: number; out: number };
}

export interface FixtureRun {
  findings: FixtureFinding[];
  /** Finding ids in the order verify.json lists their results. */
  verifyOrder?: string[];
  /** Representative ids in batch order, for verify-batches.json. */
  verifyBatches?: string[][];
  calls?: FixtureCall[];
  /** Round 1's file groups, for groups.json: each hunk's id, file, and lines. */
  hunks?: Array<{ id: string; file: string; start: number; end: number }>;
  /** Round 1's ledger entries, for ledger.json, as one reviewer's. */
  ledger?: Array<{ hunkId: string; verdict: string; reason?: string; areas?: string[] }>;
  /** Saved prompts by call key, such as `find-G01-claude`, written to round 1's `calls` folder. */
  prompts?: Record<string, string>;
  /** The run's `state.json`, as the engine saves it. */
  state?: Record<string, unknown>;
  /** `agent.started` events, one per call that started. */
  started?: Array<{ role: string; tier: string; vendor: string; model: string }>;
  /** The engine version that the engine records in `engine-version.json`. */
  engineVersion?: string;
  /** More fields for each finding, by finding id. */
  findingFields?: Record<string, Record<string, unknown>>;
}

export function makeRun(run: FixtureRun): string {
  const dir = mkdtempSync(join(tmpdir(), "review-bench-"));
  const findings = run.findings.map((f) => ({
    id: f.id,
    severity: f.severity ?? "P3",
    title: f.title,
    file: f.file,
    ...(f.symbol ? { symbol: f.symbol } : {}),
    lines: f.lines ?? [1, 1],
    failureCase: f.failureCase ?? "",
    verdict: f.verdict ?? "confirmed",
    round: f.round ?? 1,
    reportedBy: "claude-model",
    alsoReportedBy: [],
    history: [],
    ...(f.duplicateOf ? { duplicateOf: f.duplicateOf } : {}),
    ...run.findingFields?.[f.id],
  }));
  writeFileSync(join(dir, "findings.json"), JSON.stringify({ stateVersion: 1, findings }));
  const round = join(dir, "rounds", "1");
  mkdirSync(join(round, "calls"), { recursive: true });
  if (run.verifyOrder) {
    writeFileSync(
      join(round, "verify.json"),
      JSON.stringify(run.verifyOrder.map((findingId) => ({ findingId }))),
    );
  }
  if (run.verifyBatches) {
    writeFileSync(
      join(round, "verify-batches.json"),
      JSON.stringify({
        batches: run.verifyBatches.map((ids, i) => ({ id: `B${i + 1}`, ids })),
        duplicates: {},
      }),
    );
  }
  if (run.hunks) {
    writeFileSync(
      join(round, "groups.json"),
      JSON.stringify([
        { id: "G01", files: [...new Set(run.hunks.map((h) => h.file))], hunks: run.hunks },
      ]),
    );
  }
  if (run.ledger) {
    const file = (id: string) => run.hunks?.find((h) => h.id === id)?.file ?? "";
    writeFileSync(
      join(round, "ledger.json"),
      JSON.stringify([
        {
          key: "G01-claude",
          vendor: "claude",
          groupId: "G01",
          entries: run.ledger.map((e) => ({
            reason: "",
            reviewers: [],
            ...e,
            file: file(e.hunkId),
          })),
        },
      ]),
    );
  }
  for (const [key, text] of Object.entries(run.prompts ?? {})) {
    writeFileSync(join(round, "calls", `${key}.prompt.txt`), text);
  }
  if (run.state) writeFileSync(join(dir, "state.json"), JSON.stringify(run.state));
  if (run.engineVersion) {
    writeFileSync(
      join(dir, "engine-version.json"),
      JSON.stringify({ engineVersion: run.engineVersion, recordedAt: "2026-01-05T10:00:00.000Z" }),
    );
  }
  const events: string[] = [];
  for (const s of run.started ?? []) {
    events.push(
      JSON.stringify({ type: "agent.started", time: "2026-01-05T10:00:00.000Z", round: 1, ...s }),
    );
  }
  (run.calls ?? []).forEach((c, i) => {
    const r = c.round ?? 1;
    const agentId = `RUN-A${i + 1}`;
    if (c.startedAt) {
      events.push(
        JSON.stringify({
          type: "agent.started",
          time: c.startedAt,
          runId: "RUN",
          agentId,
          vendor: "claude",
          role: c.role,
          round: r,
        }),
      );
    }
    mkdirSync(join(dir, "rounds", String(r), "calls"), { recursive: true });
    writeFileSync(
      join(dir, "rounds", String(r), "calls", `${c.key}.json`),
      JSON.stringify({ vendor: "claude", model: "claude-model", tokens: tokensOf(c), output: {} }),
    );
    events.push(
      JSON.stringify({
        type: "agent.finished",
        time: c.time,
        runId: "RUN",
        agentId,
        vendor: "claude",
        role: c.role,
        round: r,
        outcome: "ok",
        elapsedMs: c.elapsedMs ?? 1000,
        tokens: tokensOf(c),
      }),
    );
  });
  writeFileSync(join(dir, "events.jsonl"), events.map((e) => `${e}\n`).join(""));
  return dir;
}

function tokensOf(c: FixtureCall) {
  const t = c.tokens;
  return { in: t.fresh + t.cacheWrite + t.cacheRead, ...t };
}

/** A result record with sample values, changed by `over`. */
export function sampleRecord(over: Partial<BenchRecord> = {}): BenchRecord {
  return {
    case: "sample",
    runId: "01RUNA",
    runDir: "/runs/01RUNA",
    date: "2026-01-05T10:00:00.000Z",
    scoredAt: "2026-01-06T00:00:00.000Z",
    status: "finished",
    engineVersion: "3.18.4+0123456789ab",
    settings: {
      depth: "thorough",
      thoroughShape: "lean",
      finderTemplate: "checklist",
      vendor: "claude",
      profile: "offload",
      modelTier: "auto",
      verifyFloor: "P2",
      roundCap: 1,
      continuationCap: 3,
      stopAfter: null,
      budget: { weightedTokens: 40000000 },
    },
    models: { "reviewer/large": { "claude/claude-opus-5-5": 24 } },
    prompt: { id: "aaaaaaaaaaaa", kinds: { verify: { prompts: 20, hash: "111111111111" } } },
    metrics: {
      found: 9,
      raised: 10,
      total: 15,
      settledFound: 7,
      settledTotal: 11,
      recall: { P2: { total: 6, found: 3, raised: 3 }, P3: { total: 9, found: 6, raised: 7 } },
      top10: 4,
      lastRank: 31,
      finalListLength: 35,
      severityMet: 8,
      severityJudged: 9,
      confirmed: 35,
      disproved: 0,
      intentQuestions: 6,
      outsideKey: 26,
      weightedTokens: 21_500_000,
      calls: 88,
      failedCalls: 0,
      wallMinutes: 12.6,
      evidence: { reading: 35 },
    },
    keys: { "K-01": "found", "K-02": "missed" },
    ...over,
  };
}
