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

function hits(text: string, term: string): boolean {
  if (term.length > 2 && term.startsWith("/") && term.endsWith("/")) {
    return new RegExp(term.slice(1, -1), "i").test(text);
  }
  return text.toLowerCase().includes(term.toLowerCase());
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
