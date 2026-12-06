// Sorts the key entries that a run missed by what the run's coverage ledger
// says about the code they point to. It needs a ledger with review areas,
// which runs under the checklist finder template keep.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { KeyEntry } from "./key.js";

/**
 * Why a run missed a key entry, from the ledger entries of the hunks that
 * the entry's match lines point to:
 *
 * - `area_not_listed`: a reviewer examined a hunk but listed none of the
 *   entry's areas, which points at the prompt.
 * - `unexamined_areas`: reviewers examined the hunks but stated no area for
 *   any of them, so the ledger can't say which areas they checked.
 * - `listed_and_sound`: a reviewer listed an area of the entry for a hunk and
 *   marked it sound, which points at the model or its effort.
 * - `listed_other_findings`: a reviewer listed an area of the entry for a
 *   hunk and raised findings there, none of which matches the entry.
 * - `no_ledger_entry`: no reviewer gave the hunks a verdict, or no hunk
 *   covers the lines, which points at grouping.
 *
 * An entry that names no `areas` counts any area a reviewer listed.
 */
export type MissSort =
  | "area_not_listed"
  | "unexamined_areas"
  | "listed_and_sound"
  | "listed_other_findings"
  | "no_ledger_entry";

export const MISS_SORT_TEXT: Readonly<Record<MissSort, string>> = {
  listed_and_sound: "listed and marked sound",
  area_not_listed: "area not listed",
  unexamined_areas: "unexamined areas",
  no_ledger_entry: "no ledger entry",
  listed_other_findings: "listed with other findings",
};

/** What the ledger says about one hunk that a missed entry points to. */
export interface MissHunk {
  hunkId: string;
  verdict: string;
  areas: string[];
  reason: string;
}

export interface Miss {
  id: string;
  sort: MissSort;
  /** The hunks the entry's lines point to, with the ledger's verdict and areas for each. */
  hunks: MissHunk[];
}

interface SavedHunk {
  id: string;
  file: string;
  start: number;
  end: number;
}

interface SavedLedgerEntry {
  hunkId: string;
  verdict: string;
  reason?: string;
  areas?: string[];
}

function readJsonIf<T>(path: string): T | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
}

function sameFile(hunkFile: string, keyFile: string): boolean {
  return hunkFile === keyFile || hunkFile.endsWith(`/${keyFile}`);
}

/** The hunks and ledger entries of every round of a run folder. */
function readLedger(runDir: string): { hunks: SavedHunk[]; entries: SavedLedgerEntry[] } {
  const hunks: SavedHunk[] = [];
  const entries: SavedLedgerEntry[] = [];
  const rounds = join(runDir, "rounds");
  if (!existsSync(rounds)) return { hunks, entries };
  for (const round of readdirSync(rounds)) {
    const groups = readJsonIf<Array<{ hunks?: SavedHunk[] }>>(join(rounds, round, "groups.json"));
    for (const g of Array.isArray(groups) ? groups : []) hunks.push(...(g.hunks ?? []));
    const ledgers = readJsonIf<Array<{ entries?: SavedLedgerEntry[] }>>(
      join(rounds, round, "ledger.json"),
    );
    for (const l of Array.isArray(ledgers) ? ledgers : []) entries.push(...(l.entries ?? []));
  }
  return { hunks, entries };
}

/** The hunks an entry points to: those its match lines overlap, or every hunk of its files. */
function hunksOf(entry: KeyEntry, hunks: readonly SavedHunk[]): SavedHunk[] {
  const lines = entry.match.lines ?? [];
  if (lines.length === 0) {
    return hunks.filter((h) => entry.match.files.some((f) => sameFile(h.file, f)));
  }
  return hunks.filter((h) =>
    lines.some((r) => sameFile(h.file, r.file) && h.start <= r.end && h.end >= r.start),
  );
}

/** The ledger's verdict, areas, and reason for a hunk, across reviewers. */
function merged(hunkId: string, entries: readonly SavedLedgerEntry[]): MissHunk {
  const own = entries.filter((e) => e.hunkId === hunkId);
  const examined = own.filter((e) => e.verdict !== "missing");
  const verdict = examined.some((e) => e.verdict === "findings")
    ? "findings"
    : examined.length > 0
      ? "sound"
      : "missing";
  return {
    hunkId,
    verdict,
    areas: [...new Set(own.flatMap((e) => e.areas ?? []))],
    reason: examined.map((e) => e.reason ?? "").find((r) => r !== "") ?? "",
  };
}

/**
 * Sorts each missed entry of `missed`, or returns `undefined` when the run's
 * ledger records no areas, such as a run under the current finder template.
 */
export function sortMisses(runDir: string, missed: readonly KeyEntry[]): Miss[] | undefined {
  const { hunks, entries } = readLedger(runDir);
  if (!entries.some((e) => Array.isArray(e.areas))) return undefined;
  return missed.map((entry) => {
    const pointed = hunksOf(entry, hunks).map((h) => merged(h.id, entries));
    const listed = (h: MissHunk) =>
      entry.areas && entry.areas.length > 0
        ? h.areas.some((a) => entry.areas?.includes(a))
        : h.areas.length > 0;
    const examined = pointed.filter((h) => h.verdict !== "missing");
    const sort: MissSort = examined.some((h) => listed(h) && h.verdict === "sound")
      ? "listed_and_sound"
      : examined.some(listed)
        ? "listed_other_findings"
        : examined.length > 0
          ? examined.every((h) => h.areas.length === 0)
            ? "unexamined_areas"
            : "area_not_listed"
          : "no_ledger_entry";
    return { id: entry.id, sort, hunks: pointed };
  });
}
