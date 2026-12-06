// The answer key of a benchmark case: the bugs a review of the case should
// find, with hints that let the scorer match findings to them.
import { readFileSync } from "node:fs";
import { REVIEW_AREAS, isReviewArea, type Severity } from "@aio/contracts";

/** How the scorer recognizes a finding as a report of one key entry. */
export interface MatchHints {
  /** Paths, relative to the repository root. A finding's file must equal or end with one. */
  files: string[];
  /**
   * Keyword groups. Each group must hit the finding's title, symbol, or
   * failure case: at least one term of the group, case ignored. A term
   * written as `/PATTERN/` is a regular expression.
   */
  all: string[][];
  /** Terms that rule a finding out when any of them hits. */
  none?: string[];
  /** Symbols near the bug, reported as location agreement. They don't decide a match. */
  symbols?: string[];
  /** Line ranges at the case's tip, reported as location agreement. They don't decide a match. */
  lines?: Array<{ file: string; start: number; end: number }>;
}

/** One bug of the answer key. */
export interface KeyEntry {
  id: string;
  /** The failure, in one line. */
  title: string;
  files: string[];
  symbol: string;
  /** The lowest severity label a review should give the bug. */
  severity: Severity;
  /** Where the bug comes from: a bug hunt, a held-out test, or a run's finding. */
  sources: string[];
  /** Why a person must confirm the entry before it counts. Absent when it's settled. */
  confirm?: string;
  /**
   * The review areas of the checklist finder template that the bug falls
   * under, such as `state`, for the miss sort. Absent: any listed area counts.
   */
  areas?: string[];
  match: MatchHints;
}

export interface AnswerKey {
  case: string;
  entries: KeyEntry[];
}

const SEVERITIES: readonly string[] = ["P1", "P2", "P3", "nit"];

/** Reads and checks an answer key file. Throws with the first problem found. */
export function loadKey(path: string): AnswerKey {
  const key = JSON.parse(readFileSync(path, "utf8")) as AnswerKey;
  checkKey(key, path);
  return key;
}

/** Throws when `key` lacks a field the scorer needs. */
export function checkKey(key: AnswerKey, where = "the answer key"): void {
  if (typeof key.case !== "string" || !Array.isArray(key.entries)) {
    throw new Error(`${where} must have a case name and an entries list.`);
  }
  const ids = new Set<string>();
  for (const e of key.entries) {
    const label = `${where}, entry ${e.id ?? "(no id)"}`;
    if (typeof e.id !== "string" || ids.has(e.id)) throw new Error(`${label}: give a unique id.`);
    ids.add(e.id);
    if (!SEVERITIES.includes(e.severity)) {
      throw new Error(`${label}: severity must be one of ${SEVERITIES.join(", ")}.`);
    }
    if (e.areas !== undefined && (!Array.isArray(e.areas) || !e.areas.every(isReviewArea))) {
      throw new Error(`${label}: areas must list review area codes: ${REVIEW_AREAS.join(", ")}.`);
    }
    if (!Array.isArray(e.match?.files) || e.match.files.length === 0) {
      throw new Error(`${label}: match.files must name at least one file.`);
    }
    if (!Array.isArray(e.match.all) || e.match.all.some((g) => !Array.isArray(g) || !g.length)) {
      throw new Error(`${label}: match.all must be a list of non-empty keyword groups.`);
    }
  }
}
