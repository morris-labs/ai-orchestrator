// Builds a small run folder in a temporary directory, shaped like the
// engine's: findings.json, rounds/N/*.json, rounds/N/calls/*.json, and
// events.jsonl.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  const events: string[] = [];
  for (const c of run.calls ?? []) {
    const r = c.round ?? 1;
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
        vendor: "claude",
        role: c.role,
        round: r,
        outcome: "ok",
        elapsedMs: c.elapsedMs ?? 1000,
        tokens: tokensOf(c),
      }),
    );
  }
  writeFileSync(join(dir, "events.jsonl"), events.map((e) => `${e}\n`).join(""));
  return dir;
}

function tokensOf(c: FixtureCall) {
  const t = c.tokens;
  return { in: t.fresh + t.cacheWrite + t.cacheRead, ...t };
}
