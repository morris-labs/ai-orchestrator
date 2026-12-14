// Scores a review run folder against a case's answer key.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Severity, Verdict } from "@aio/contracts";
import { readCost, type RunCost } from "./cost.js";
import type { AnswerKey } from "./key.js";
import { matchesEntry, type MatchableFinding } from "./match.js";
import { sortMisses, type Miss } from "./miss-sort.js";

/** A finding as the scorer reads it from `findings.json`. */
export interface RunFinding extends MatchableFinding {
  id: string;
  severity: Severity;
  verdict: Verdict;
  round?: number;
  duplicateOf?: string;
  /** Why a pending finding has no verdict, such as `triage_declined`. */
  unverifiedReason?: string;
}

/**
 * What a run did with one key entry. `triage_declined`: every pending match
 * was declined by a P3 triage call, so no disprover checked it; it doesn't
 * count as raised.
 */
export type EntryStatus = "found" | "raised" | "triage_declined" | "disproved" | "missed";

export interface EntryScore {
  id: string;
  status: EntryStatus;
  /** The ids of the findings that match the entry. */
  findings: string[];
  /** 1-based place of the entry's first matched finding, or its representative, in the verify order. */
  verifyRank: number | null;
  /** 1-based place of the entry's first confirmed match, or its representative, in the final list. */
  finalRank: number | null;
  /** The strongest severity among the confirmed matches, or `null` when none is confirmed. */
  severity: Severity | null;
  /** Whether `severity` reaches the key's minimum label. */
  severityVerdict: "meets" | "under" | null;
  /** Copied from the key: why a person must confirm the entry. */
  confirm?: string;
}

/** Severity of the found key entries against the key's minimum labels. */
export interface SeverityAccuracy {
  judged: number;
  meets: number;
  under: number;
}

/** Confirmed findings that match no key entry, for a person to review for precision. */
export interface OutsideKey {
  confirmed: number;
  /** Those that aren't folded under another finding's cluster. */
  representatives: number;
  bySeverity: Partial<Record<Severity, number>>;
  ids: string[];
}

/** Where the key bugs landed in the run's two orders. */
export interface RankSummary {
  verifyOrderLength: number;
  finalListLength: number;
  /** Found key entries in the final list's top 10. */
  inTop10: number;
  /** The final-list rank of the lowest-placed found entry, or `null` when none was found. */
  lastFoundRank: number | null;
}

/** Key entries at one severity: how many there are, found (confirmed), and raised at all. */
export interface RecallCell {
  total: number;
  found: number;
  raised: number;
}

export interface ScoreReport {
  case: string;
  entries: EntryScore[];
  /**
   * Recall by the key's severity label, over `all` entries, and over the
   * `settled` ones that need no person to confirm them. Labels with no
   * entries are left out.
   */
  recall: Partial<Record<Severity | "all" | "settled", RecallCell>>;
  ranks: RankSummary;
  severityAccuracy: SeverityAccuracy;
  outsideKey: OutsideKey;
  cost: RunCost;
  /**
   * Each missed entry, sorted by what the coverage ledger says about the
   * hunks it points to (`sortMisses`). Absent when the run's ledger records
   * no review areas.
   */
  misses?: Miss[];
}

/** Reads the findings of a run folder, in the shape the engine saves or a bare list. */
export function readFindings(runDir: string): RunFinding[] {
  const saved = JSON.parse(readFileSync(join(runDir, "findings.json"), "utf8")) as
    RunFinding[] | { findings: RunFinding[] };
  return Array.isArray(saved) ? saved : saved.findings;
}

function statusOf(matched: readonly RunFinding[]): EntryStatus {
  if (matched.length === 0) return "missed";
  if (matched.some((f) => f.verdict === "confirmed" || f.verdict === "fixed")) return "found";
  const open = matched.filter((f) => f.verdict === "pending" || f.verdict === "waived");
  if (open.some((f) => f.verdict === "waived" || f.unverifiedReason !== "triage_declined")) {
    return "raised";
  }
  if (open.length > 0) return "triage_declined";
  return "disproved";
}

/**
 * A person's match decisions: for a finding id, the key entry ids it
 * reports. An empty list means it reports none. A labeled finding skips
 * automatic matching.
 */
export type Labels = Record<string, string[]>;

export interface ScoreOptions {
  labels?: Labels;
}

/**
 * Throws when `labels` names a finding the run doesn't have or a key entry
 * the key doesn't have: a typo would otherwise count an entry as missed.
 */
function checkLabels(labels: Labels, findings: ReadonlyMap<string, unknown>, key: AnswerKey): void {
  const entryIds = new Set(key.entries.map((e) => e.id));
  const problems: string[] = [];
  for (const [findingId, ids] of Object.entries(labels)) {
    if (!findings.has(findingId)) problems.push(`the run has no finding ${findingId}`);
    for (const id of ids) {
      if (!entryIds.has(id)) problems.push(`the key has no entry ${id} (labeled on ${findingId})`);
    }
  }
  if (problems.length > 0) throw new Error(`The labels don't fit: ${problems.join("; ")}.`);
}

/** Scores the run in `runDir` against `key`. */
export async function scoreRun(
  runDir: string,
  key: AnswerKey,
  options: ScoreOptions = {},
): Promise<ScoreReport> {
  const labels = options.labels ?? {};
  const findings = readFindings(runDir);
  const byId = new Map(findings.map((f) => [f.id, f]));
  checkLabels(labels, byId, key);
  const representative = (f: RunFinding) =>
    f.duplicateOf && byId.has(f.duplicateOf) ? f.duplicateOf : f.id;
  const verifyOrder = readVerifyOrder(runDir);
  const finalList = finalListOf(findings);
  const rankIn = (order: readonly string[], matched: readonly RunFinding[]) => {
    const places = matched.map((f) => order.indexOf(representative(f))).filter((i) => i >= 0);
    return places.length > 0 ? Math.min(...places) + 1 : null;
  };
  const matchedIds = new Set<string>();
  const entries = key.entries.map((entry): EntryScore => {
    const matched = findings.filter((f) =>
      labels[f.id] ? labels[f.id]?.includes(entry.id) : matchesEntry(f, entry.match),
    );
    matched.forEach((f) => matchedIds.add(f.id));
    const severity = strongest(matched.filter(isConfirmed).map((f) => f.severity));
    return {
      id: entry.id,
      status: statusOf(matched),
      findings: matched.map((f) => f.id),
      verifyRank: rankIn(verifyOrder, matched),
      finalRank: rankIn(
        finalList,
        matched.filter((f) => isConfirmed(f)),
      ),
      ...(entry.confirm ? { confirm: entry.confirm } : {}),
      severity,
      severityVerdict:
        severity === null
          ? null
          : SEVERITY_RANK[severity] <= SEVERITY_RANK[entry.severity]
            ? "meets"
            : "under",
    };
  });
  const judged = entries.filter((e) => e.severityVerdict !== null);
  const outside = findings.filter((f) => isConfirmed(f) && !matchedIds.has(f.id));
  const bySeverity: OutsideKey["bySeverity"] = {};
  for (const f of outside) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  const foundRanks = entries
    .filter((e) => e.status === "found" && e.finalRank !== null)
    .map((e) => e.finalRank as number);
  const misses = sortMisses(
    runDir,
    key.entries.filter((k) => entries.find((e) => e.id === k.id)?.status === "missed"),
  );
  return {
    case: key.case,
    ...(misses ? { misses } : {}),
    entries,
    recall: recallOf(key, entries),
    ranks: {
      verifyOrderLength: verifyOrder.length,
      finalListLength: finalList.length,
      inTop10: foundRanks.filter((r) => r <= 10).length,
      lastFoundRank: foundRanks.length > 0 ? Math.max(...foundRanks) : null,
    },
    severityAccuracy: {
      judged: judged.length,
      meets: judged.filter((e) => e.severityVerdict === "meets").length,
      under: judged.filter((e) => e.severityVerdict === "under").length,
    },
    outsideKey: {
      confirmed: outside.length,
      representatives: outside.filter((f) => !f.duplicateOf).length,
      bySeverity,
      ids: outside.map((f) => f.id),
    },
    cost: await readCost(runDir, roundNumbers(runDir)),
  };
}

function isConfirmed(f: RunFinding): boolean {
  return f.verdict === "confirmed" || f.verdict === "fixed";
}

const SEVERITY_RANK: Record<Severity, number> = { P1: 0, P2: 1, P3: 2, nit: 3 };

function strongest(severities: readonly Severity[]): Severity | null {
  return severities.reduce<Severity | null>(
    (best, s) => (best === null || SEVERITY_RANK[s] < SEVERITY_RANK[best] ? s : best),
    null,
  );
}

/**
 * The list a person reads: confirmed findings that represent their cluster,
 * by severity, then by id, as the Review app's findings screen sorts them.
 */
function finalListOf(findings: readonly RunFinding[]): string[] {
  return findings
    .filter((f) => isConfirmed(f) && !f.duplicateOf)
    .sort(
      (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || a.id.localeCompare(b.id),
    )
    .map((f) => f.id);
}

function readJsonIf<T>(path: string): T | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
}

/** The round numbers that have a folder under `rounds/`, in order. */
export function roundNumbers(runDir: string): number[] {
  const dir = join(runDir, "rounds");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
}

/** The stages that verify findings, in the order a round runs them. */
const VERIFY_STAGES = ["verify", "triage-verify", "sweep-verify", "triage-sweep-verify"] as const;

/**
 * The order in which the run sent findings to disprovers: for each round,
 * each stage of `VERIFY_STAGES`. A stage that saved batches gives its
 * batches' representatives in batch order, which is the rank order since
 * v3.12.0, and then the findings its results add, which it checked outside
 * a batch; an older stage gives the order of its results.
 */

function readVerifyOrder(runDir: string): string[] {
  const order: string[] = [];
  const seen = new Set<string>();
  const push = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      order.push(id);
    }
  };
  for (const round of roundNumbers(runDir)) {
    // In the engine's order: a triage call's declines that a disprover
    // checks follow the stage the triage call read.
    for (const stage of VERIFY_STAGES) {
      const base = join(runDir, "rounds", String(round));
      const plan = readJsonIf<{ batches?: Array<{ ids: string[] }> }>(
        join(base, `${stage}-batches.json`),
      );
      (plan?.batches ?? []).forEach((b) => b.ids.forEach(push));
      // After the batches, the findings checked outside them, such as one
      // checked alone after a stop.
      const results = readJsonIf<Array<{ findingId: string }>>(join(base, `${stage}.json`));
      (Array.isArray(results) ? results : []).forEach((r) => push(r.findingId));
    }
  }
  return order;
}

const SEVERITY_ORDER: readonly Severity[] = ["P1", "P2", "P3", "nit"];

function recallOf(key: AnswerKey, entries: readonly EntryScore[]): ScoreReport["recall"] {
  const out: ScoreReport["recall"] = {};
  const add = (label: Severity | "all" | "settled", e: EntryScore) => {
    const cell = (out[label] ??= { total: 0, found: 0, raised: 0 });
    cell.total += 1;
    if (e.status === "found") cell.found += 1;
    if (e.status === "found" || e.status === "raised") cell.raised += 1;
  };
  for (const severity of SEVERITY_ORDER) {
    key.entries.forEach((k, i) => {
      if (k.severity === severity) add(severity, entries[i] as EntryScore);
    });
  }
  for (const e of entries) add("all", e);
  for (const e of entries) if (!e.confirm) add("settled", e);
  return out;
}
