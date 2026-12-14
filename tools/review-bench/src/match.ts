// Matches a run's findings to the entries of an answer key, with no model
// calls: a file check, then keyword groups over the finding's own text.
import type { MatchHints } from "./key.js";

/** The fields of a finding that matching reads. */
export interface MatchableFinding {
  title: string;
  file: string;
  symbol?: string | null;
  lines?: [number, number] | number[];
  failureCase?: string;
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const UPPER = /\p{Lu}/u;
const LOWER_OR_DIGIT = /[\p{Ll}\p{N}]/u;

function wordChar(c: string | undefined): boolean {
  return c !== undefined && LETTER_OR_DIGIT.test(c);
}

/**
 * True when a word starts at `i` of `text`: after a character that is no
 * letter or digit, or at a camelCase hump, as `Zone` in `timeZone`.
 */
function startsWord(text: string, i: number): boolean {
  const before = text[i - 1];
  const at = text[i] ?? "";
  return !wordChar(before) || (UPPER.test(at) && LOWER_OR_DIGIT.test(before ?? ""));
}

/** True when a word ends before `j` of `text`, as `startsWord` reads one. */
function endsWord(text: string, j: number): boolean {
  const after = text[j];
  return !wordChar(after) || (UPPER.test(after ?? "") && LOWER_OR_DIGIT.test(text[j - 1] ?? ""));
}

/**
 * True when `term` occurs in `text` as whole words, with case ignored. A
 * plural `s` or `es` may follow. A term that ends with `*` is a prefix, such
 * as `deactivat*` for "deactivated", and `/PATTERN/` is a regular
 * expression. An underscore counts as a word break, so `old Assignee` finds
 * `old assignee_id`.
 */
export function hits(text: string, term: string): boolean {
  if (term.length > 2 && term.startsWith("/") && term.endsWith("/")) {
    return new RegExp(term.slice(1, -1), "i").test(text);
  }
  const prefix = term.length > 1 && term.endsWith("*");
  const word = prefix ? term.slice(0, -1) : term;
  const lower = text.toLowerCase();
  const sought = word.toLowerCase();
  const checkStart = wordChar(word[0]);
  const checkEnd = !prefix && wordChar(word.at(-1));
  for (let i = lower.indexOf(sought); i !== -1; i = lower.indexOf(sought, i + 1)) {
    if (checkStart && !startsWord(text, i)) continue;
    const j = i + sought.length;
    if (
      !checkEnd ||
      endsWord(text, j) ||
      (lower[j] === "s" && endsWord(text, j + 1)) ||
      (lower.startsWith("es", j) && endsWord(text, j + 2))
    ) {
      return true;
    }
  }
  return false;
}

function sameFile(findingFile: string, keyFile: string): boolean {
  return findingFile === keyFile || findingFile.endsWith(`/${keyFile}`);
}

/** True when `finding` reports the bug that `hints` describe. */
export function matchesEntry(finding: MatchableFinding, hints: MatchHints): boolean {
  if (!hints.files.some((f) => sameFile(finding.file, f))) return false;
  const text = [finding.title, finding.symbol ?? "", finding.failureCase ?? ""].join("\n");
  if ((hints.none ?? []).some((t) => hits(text, t))) return false;
  return hints.all.every((group) => group.some((t) => hits(text, t)));
}

/** True when the finding names one of the hint symbols or overlaps one of the hint line ranges. */
export function locationAgrees(finding: MatchableFinding, hints: MatchHints): boolean {
  const symbol = finding.symbol ?? "";
  if (symbol && (hints.symbols ?? []).some((s) => symbol.includes(s))) return true;
  const [start, end] = finding.lines ?? [];
  if (start === undefined) return false;
  return (hints.lines ?? []).some(
    (r) => sameFile(finding.file, r.file) && start <= r.end && (end ?? start) >= r.start,
  );
}
