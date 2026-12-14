// A result record: one scored run, with what produced it and what it scored,
// in a shape that later runs can be compared with.
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { basename, join } from "node:path";
import { evidenceKindOf, type Finding } from "@aio/contracts";
import { promptIdentity, type PromptIdentity } from "./prompt-identity.js";
import { readFindings, type EntryStatus, type RecallCell, type ScoreReport } from "./score.js";

/** The run settings that decide what a review run does. A setting the run doesn't record is `null`. */
export interface RecordSettings {
  depth: string | null;
  /** `lean` or `full` for a thorough run, `null` at the standard depth. */
  thoroughShape: string | null;
  finderTemplate: string | null;
  /**
   * The finder passes per file group reviewer: 1, or 2 for the experimental
   * second pass (`finderPasses`). Absent from records made before the option.
   */
  finderPasses?: number | null;
  /** Whether the run took the requirements inventory. Absent from records made before the option. */
  requirementsInventory?: boolean | null;
  /**
   * The account of each vendor that the run asked for, by account id, or
   * `null` for a run on the default accounts. Absent from records made before
   * the option.
   */
  accounts?: Record<string, string> | null;
  /**
   * The single vendor, the one vendor whose calls the run started, or
   * `mixed`; `null` when the run asked for no single vendor and started no
   * call. Role overrides alone don't set it, because the roles they leave
   * out take the profile's vendors.
   */
  vendor: string | null;
  profile: string | null;
  modelTier: string | null;
  verifyFloor: string | null;
  roundCap: number | null;
  continuationCap: number | null;
  stopAfter: string | null;
  budget: { weightedTokens?: number; calls?: number; minutes?: number } | null;
}

/** The figures that `review-bench score` reports, flattened for a table. */
export interface RecordMetrics {
  found: number;
  /** Key entries found or still pending. */
  raised: number;
  total: number;
  settledFound: number;
  settledTotal: number;
  /** Recall by the key's severity label. */
  recall: Partial<Record<string, RecallCell>>;
  top10: number;
  lastRank: number | null;
  finalListLength: number;
  severityMet: number;
  severityJudged: number;
  /** Findings confirmed or fixed, inside the key or not. */
  confirmed: number;
  disproved: number;
  /** Findings that ask a person about intent. */
  intentQuestions: number;
  /**
   * Pending findings that a P3 triage call declined, so no disprover checked
   * them. Absent from records made before the field existed.
   */
  triageDeclined?: number;
  outsideKey: number;
  weightedTokens: number;
  calls: number;
  failedCalls: number;
  wallMinutes: number;
  /** Findings by what their verdict rests on, as `evidenceKindOf()` reads it. */
  evidence: Partial<Record<string, number>>;
}

export interface BenchRecord {
  case: string;
  runId: string;
  runDir: string;
  /** When the run started, or `null` when the run has no state file. */
  date: string | null;
  scoredAt: string;
  status: string | null;
  /** The engine version and content hash from `engine-version.json`, or `null` for a run from before it. */
  engineVersion: string | null;
  settings: RecordSettings;
  /** Calls started, by `role/tier`, then by `vendor/model`. */
  models: Record<string, Record<string, number>>;
  prompt: PromptIdentity;
  metrics: RecordMetrics;
  /** Each key entry's status. */
  keys: Record<string, EntryStatus>;
}

export interface RecordOptions {
  /** When the score ran. Default: now. */
  scoredAt?: string;
}

interface SavedState {
  id?: string;
  status?: string;
  createdAt?: string;
  stateVersion?: number;
  request?: Record<string, unknown>;
}

function readJsonIf<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** The run's vendor: its single vendor, or the one vendor whose calls it started, or `mixed`. */
function vendorOf(request: Record<string, unknown>, models: BenchRecord["models"]): string | null {
  const single = str(request.singleVendor);
  if (single) return single;
  const vendors = new Set(
    Object.values(models).flatMap((byModel) => Object.keys(byModel).map((m) => m.split("/")[0])),
  );
  if (vendors.size === 0) return null;
  return vendors.size === 1 ? String([...vendors][0]) : "mixed";
}

/** The state version from which a thorough run without a shape is `lean`. */
const LEAN_STATE_VERSION = 10;

function settingsOf(state: SavedState | undefined, models: BenchRecord["models"]): RecordSettings {
  const request = state?.request;
  if (!request) {
    return {
      depth: null,
      thoroughShape: null,
      finderTemplate: null,
      finderPasses: null,
      requirementsInventory: null,
      accounts: null,
      vendor: null,
      profile: null,
      modelTier: null,
      verifyFloor: null,
      roundCap: null,
      continuationCap: null,
      stopAfter: null,
      budget: null,
    };
  }
  // A stored run without a depth predates depths and is thorough.
  const depth = str(request.depth) ?? "thorough";
  // A thorough run saved before state version 10 has the full shape.
  const shape =
    depth !== "thorough"
      ? null
      : (str(request.thoroughShape) ??
        ((state.stateVersion ?? 0) >= LEAN_STATE_VERSION ? "lean" : "full"));
  const budget = request.budget;
  return {
    depth,
    thoroughShape: shape,
    // A run without a finder template predates it and used the current one.
    finderTemplate: str(request.finderTemplate) ?? "current",
    // A run without the option made one pass.
    finderPasses: num(request.finderPasses) ?? 1,
    // The inventory is off unless the request turned it on.
    requirementsInventory: request.requirementsInventory === true,
    accounts:
      request.accounts && typeof request.accounts === "object"
        ? (request.accounts as Record<string, string>)
        : null,
    vendor: vendorOf(request, models),
    profile: str(request.profile),
    modelTier: str(request.modelTier),
    verifyFloor: str(request.verifyFloor),
    roundCap: num(request.roundCap),
    continuationCap: num(request.continuationCap),
    stopAfter: str(request.stopAfter),
    budget: budget && typeof budget === "object" ? (budget as RecordSettings["budget"]) : null,
  };
}

/**
 * The lines of `file`, read a block at a time, so a file larger than the
 * longest string Node can hold still reads.
 */
function* fileLines(file: string): Generator<string> {
  const fd = openSync(file, "r");
  try {
    const block = Buffer.alloc(1 << 20);
    const decoder = new StringDecoder("utf8");
    let rest = "";
    for (;;) {
      const n = readSync(fd, block, 0, block.length, null);
      if (n === 0) break;
      const lines = (rest + decoder.write(block.subarray(0, n))).split("\n");
      rest = lines.pop() ?? "";
      yield* lines;
    }
    rest += decoder.end();
    if (rest !== "") yield rest;
  } finally {
    closeSync(fd);
  }
}

/** Counts the calls that started, by role and tier, then by vendor and model. */
function modelsOf(runDir: string): BenchRecord["models"] {
  const file = join(runDir, "events.jsonl");
  const out: BenchRecord["models"] = {};
  if (!existsSync(file)) return out;
  for (const line of fileLines(file)) {
    if (!line.includes('"type":"agent.started"')) continue;
    let e: { role?: string; tier?: string; vendor?: string; model?: string };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue;
    }
    const slot = `${e.role ?? "unknown"}/${e.tier ?? "unknown"}`;
    const model = `${e.vendor ?? "unknown"}/${e.model ?? "unknown"}`;
    const cell = (out[slot] ??= {});
    cell[model] = (cell[model] ?? 0) + 1;
  }
  return out;
}

function metricsOf(runDir: string, report: ScoreReport): RecordMetrics {
  const findings = readFindings(runDir) as unknown as Array<
    Pick<
      Finding,
      "verdict" | "verification" | "evidenceKind" | "intentQuestion" | "unverifiedReason"
    >
  >;
  const evidence: RecordMetrics["evidence"] = {};
  for (const f of findings) {
    const kind = evidenceKindOf({
      verdict: f.verdict,
      verification: f.verification ?? null,
      ...(f.evidenceKind ? { evidenceKind: f.evidenceKind } : {}),
    });
    if (kind) evidence[kind] = (evidence[kind] ?? 0) + 1;
  }
  const all = report.recall.all ?? { total: 0, found: 0, raised: 0 };
  const settled = report.recall.settled ?? { total: 0, found: 0, raised: 0 };
  const recall: RecordMetrics["recall"] = {};
  for (const label of ["P1", "P2", "P3", "nit"] as const) {
    const cell = report.recall[label];
    if (cell) recall[label] = cell;
  }
  return {
    found: all.found,
    raised: all.raised,
    total: all.total,
    settledFound: settled.found,
    settledTotal: settled.total,
    recall,
    top10: report.ranks.inTop10,
    lastRank: report.ranks.lastFoundRank,
    finalListLength: report.ranks.finalListLength,
    severityMet: report.severityAccuracy.meets,
    severityJudged: report.severityAccuracy.judged,
    confirmed: findings.filter((f) => f.verdict === "confirmed" || f.verdict === "fixed").length,
    disproved: findings.filter((f) => f.verdict === "disproved").length,
    intentQuestions: findings.filter((f) => f.intentQuestion).length,
    triageDeclined: findings.filter(
      (f) => f.verdict === "pending" && f.unverifiedReason === "triage_declined",
    ).length,
    outsideKey: report.outsideKey.confirmed,
    weightedTokens: Math.round(report.cost.weightedTokens),
    calls: report.cost.calls,
    failedCalls: report.cost.failedCalls,
    wallMinutes: report.cost.wallMinutes,
    evidence,
  };
}

/** Builds the result record of the run in `runDir`, which `report` scored. */
export function buildRecord(
  runDir: string,
  report: ScoreReport,
  options: RecordOptions = {},
): BenchRecord {
  const state = readJsonIf<SavedState>(join(runDir, "state.json"));
  const engine = readJsonIf<{ engineVersion?: unknown }>(join(runDir, "engine-version.json"));
  const models = modelsOf(runDir);
  return {
    case: report.case,
    runId: str(state?.id) ?? basename(runDir),
    runDir,
    date: str(state?.createdAt),
    scoredAt: options.scoredAt ?? new Date().toISOString(),
    status: str(state?.status),
    engineVersion: str(engine?.engineVersion),
    settings: settingsOf(state, models),
    models,
    prompt: promptIdentity(runDir),
    metrics: metricsOf(runDir, report),
    keys: Object.fromEntries(report.entries.map((e) => [e.id, e.status])),
  };
}
