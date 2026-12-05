// The cluster step before verify: folds reports of one flaw into a cluster,
// so one disprover call checks the cluster's representative and its verdict
// applies to every member. Deterministic keys find close paraphrases for
// free; a cheap cluster call that reads only titles, failure cases, and
// locations finds the rest. Pure and deterministic, so a plan can be saved
// and resumed.
import { severityFromFields, type Finding, type Severity } from "@aio/contracts";
import type { ClusterOutput } from "../core.js";
import { linesNear } from "../merge/merge.js";

/** How similar two claims must be (`claimSimilarity`) for the keys to link them. */
export const CLUSTER_SIMILARITY = 0.5;

/**
 * How many lines apart two findings in one file can be and still be linked
 * by the keys. Reports of one flaw point at overlapping lines; two flaws in
 * one function can sit 20 lines apart and share most of their words, so a
 * wider gap is left to the cluster call.
 */
export const CLUSTER_LINE_WINDOW = 5;

/** How similar two claims must be to go to the same cluster call. */
export const CLUSTER_HINT_SIMILARITY = 0.35;

/** The most findings one cluster call reads. */
export const CLUSTER_CALL_LIMIT = 80;

/**
 * The fewest findings a verify stage clusters with a call. Below it, the
 * merge and the keys already fold the reports one call could, and the call
 * would cost more time than the disprover calls it saves.
 */
export const CLUSTER_CALL_MIN_FINDINGS = 8;

/** Why two findings are in one cluster: the deterministic keys or the cluster call. */
export type ClusterSource = "keys" | "model";

/** Two findings that report the same flaw. */
export interface ClusterLink {
  a: string;
  b: string;
  source: ClusterSource;
  /** The cluster call's one-line root cause. */
  rootCause?: string;
}

/** A cluster: one disprover call checks the representative, and its verdict applies to the members. */
export interface VerifyCluster {
  representative: string;
  /** The other findings, by id. Empty for a finding alone. */
  members: string[];
  /** The cluster call's root cause, or the representative's title. */
  rootCause: string;
  source: ClusterSource;
}

const SEVERITY_RANK: Record<Severity, number> = { P1: 0, P2: 1, P3: 2, nit: 3 };

const STOPWORDS = new Set(
  (
    "a an the in on of to for when is are be with and or can may might could its it this that " +
    "from by at as not no so if then than but every any one two after before only into which " +
    "while does doesn't don't isn't"
  ).split(" "),
);

function stem(word: string): string {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 4) {
      return word.slice(0, -suffix.length);
    }
  }
  return word;
}

/** The words of a finding's claim: its title, weighted twice, and its failure case. */
function claimWords(f: Finding): string[] {
  const text = `${f.title} ${f.title} ${f.failureCase}`.toLowerCase();
  const words = text.match(/[\p{L}_][\p{L}\p{N}_]+|\b\d{3}\b/gu) ?? [];
  return words.filter((w) => !STOPWORDS.has(w)).map(stem);
}

/**
 * The similarity of two findings' claims, from 0 to 1: the cosine of their
 * word weights, where a word weighs less the more findings in `corpus` use
 * it. Common words of the project, such as its entity names, count little;
 * the words that name one failure count most.
 */
export function claimSimilarity(corpus: readonly Finding[]): (a: Finding, b: Finding) => number {
  const docs = new Map(corpus.map((f) => [f.id, claimWords(f)]));
  const frequency = new Map<string, number>();
  for (const words of docs.values()) {
    for (const w of new Set(words)) frequency.set(w, (frequency.get(w) ?? 0) + 1);
  }
  const n = docs.size;
  const vectors = new Map<string, Map<string, number>>();
  const vector = (f: Finding): Map<string, number> => {
    const known = vectors.get(f.id);
    if (known) return known;
    const counts = new Map<string, number>();
    for (const w of docs.get(f.id) ?? claimWords(f)) counts.set(w, (counts.get(w) ?? 0) + 1);
    const v = new Map<string, number>();
    let norm = 0;
    for (const [w, count] of counts) {
      const idf = Math.log((n + 1) / ((frequency.get(w) ?? 0) + 1)) + 1;
      const weight = (1 + Math.log(count)) * idf;
      v.set(w, weight);
      norm += weight * weight;
    }
    const length = Math.sqrt(norm) || 1;
    for (const [w, weight] of v) v.set(w, weight / length);
    vectors.set(f.id, v);
    return v;
  };
  return (a, b) => {
    const va = vector(a);
    const vb = vector(b);
    let sum = 0;
    for (const [w, weight] of va) sum += weight * (vb.get(w) ?? 0);
    return sum;
  };
}

function external(f: Finding): boolean {
  return f.origin === "pr_comment" || f.origin === "check_run";
}

/**
 * Two findings whose claims differ too much to share a verdict: an imported
 * finding, which the post-push loop answers on its own, or a claim of another
 * category, such as a crash and a slow path in the same code.
 */
export function claimsDiffer(a: Finding, b: Finding): boolean {
  return external(a) || external(b) || a.category !== b.category;
}

/**
 * The deterministic keys: two findings in one file and one category, at lines
 * within `CLUSTER_LINE_WINDOW` of each other in the same code version, whose
 * claims are at least `CLUSTER_SIMILARITY` alike. `corpus` sets the word
 * weights; pass every finding of the run.
 */
export function keyLinks(findings: readonly Finding[], corpus: readonly Finding[]): ClusterLink[] {
  const similar = claimSimilarity(corpus);
  const byFile = new Map<string, Finding[]>();
  for (const f of findings) {
    if (f.file === null || external(f)) continue;
    byFile.set(f.file, [...(byFile.get(f.file) ?? []), f]);
  }
  const links: ClusterLink[] = [];
  for (const group of byFile.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i] as Finding;
        const b = group[j] as Finding;
        if (claimsDiffer(a, b)) continue;
        if (a.linesAt === undefined || a.linesAt !== b.linesAt) continue;
        if (!linesNear(a.lines, b.lines, CLUSTER_LINE_WINDOW)) continue;
        if (similar(a, b) >= CLUSTER_SIMILARITY) links.push({ a: a.id, b: b.id, source: "keys" });
      }
    }
  }
  return links;
}

/**
 * Links from a cluster call's answer: the findings of each cause, with its
 * title as the root cause. Ids the call wasn't sent, and an id it already
 * placed under an earlier cause, are dropped.
 */
export function modelLinks(output: ClusterOutput, sent: readonly Finding[]): ClusterLink[] {
  const known = new Set(sent.map((f) => f.id));
  const placed = new Set<string>();
  const links: ClusterLink[] = [];
  for (const cause of output.causes) {
    const ids = cause.findingIds.filter((id) => known.has(id) && !placed.has(id));
    for (const id of ids) placed.add(id);
    const [first, ...rest] = ids;
    for (const id of rest) {
      links.push({ a: first as string, b: id, source: "model", rootCause: cause.title });
    }
  }
  return links;
}

/** How many reviewers reported a finding: its reporter and the ones the merge folded in. */
function reports(f: Finding): number {
  return 1 + f.alsoReportedBy.length;
}

/**
 * The label a finding ranks by: the one its severity fields compute, so a
 * stale label can't move it, or its own label when it has no fields.
 */
function rankLabel(f: Finding): Severity {
  return f.severityFields ? severityFromFields(f.severityFields) : f.severity;
}

/** Sorts findings most important first: by severity, then by reports, then by id. */
function byRank(extra: ReadonlyMap<string, number>): (a: Finding, b: Finding) => number {
  const reach = (f: Finding) => reports(f) + (extra.get(f.id) ?? 0);
  return (a, b) =>
    SEVERITY_RANK[rankLabel(a)] - SEVERITY_RANK[rankLabel(b)] ||
    reach(b) - reach(a) ||
    a.id.localeCompare(b.id);
}

/**
 * Representatives in the order to verify them: the most severe first, then
 * the ones with the most reports, counting `memberReports`, the reports of
 * each representative's members, then by id. A budget that runs out cuts the
 * least important clusters.
 */
export function rankRepresentatives(
  representatives: readonly Finding[],
  memberReports: ReadonlyMap<string, number>,
): Finding[] {
  return [...representatives].sort(byRank(memberReports));
}

/**
 * Builds clusters from `links`: each connected set of findings, split so no
 * member's claim differs from its representative's (`claimsDiffer`). The
 * representative is the most severe member, then the most reported, then
 * the first. Clusters come in rank order.
 */
export function buildClusters(
  findings: readonly Finding[],
  links: readonly ClusterLink[],
): VerifyCluster[] {
  const byId = new Map(findings.map((f) => [f.id, f]));
  const parent = new Map(findings.map((f) => [f.id, f.id]));
  const root = (id: string): string => {
    let x = id;
    while (parent.get(x) !== x) x = parent.get(x) as string;
    parent.set(id, x);
    return x;
  };
  for (const link of links) {
    if (!byId.has(link.a) || !byId.has(link.b)) continue;
    parent.set(root(link.a), root(link.b));
  }
  const sets = new Map<string, Finding[]>();
  for (const f of findings) sets.set(root(f.id), [...(sets.get(root(f.id)) ?? []), f]);

  const clusters: Array<{ rep: Finding; members: Finding[] }> = [];
  for (const set of sets.values()) {
    let rest = [...set].sort(byRank(new Map()));
    while (rest.length > 0) {
      const rep = rest[0] as Finding;
      const members = rest.slice(1).filter((f) => !claimsDiffer(rep, f));
      clusters.push({ rep, members });
      const taken = new Set([rep, ...members]);
      rest = rest.filter((f) => !taken.has(f));
    }
  }
  const memberReports = new Map(
    clusters.map((c) => [c.rep.id, c.members.reduce((n, f) => n + reports(f), 0)]),
  );
  const order = rankRepresentatives(
    clusters.map((c) => c.rep),
    memberReports,
  );
  return order.map((rep) => {
    const cluster = clusters.find((c) => c.rep === rep) as { rep: Finding; members: Finding[] };
    const ids = new Set([rep.id, ...cluster.members.map((f) => f.id)]);
    const inside = links.filter((l) => ids.has(l.a) && ids.has(l.b));
    const model = inside.find((l) => l.source === "model");
    return {
      representative: rep.id,
      members: cluster.members.map((f) => f.id).sort(),
      rootCause: model?.rootCause ?? rep.title,
      source: model ? "model" : "keys",
    };
  });
}

/**
 * Splits findings into the cluster calls' lists of at most `limit`: findings
 * whose claims look alike (`CLUSTER_HINT_SIMILARITY`, one category, any file)
 * stay in one list, and lists follow the file paths, so one call compares
 * the findings of one area across its files.
 */
export function clusterChunks(
  findings: readonly Finding[],
  corpus: readonly Finding[],
  limit = CLUSTER_CALL_LIMIT,
): Finding[][] {
  const similar = claimSimilarity(corpus);
  const links: ClusterLink[] = [];
  for (let i = 0; i < findings.length; i++) {
    for (let j = i + 1; j < findings.length; j++) {
      const a = findings[i] as Finding;
      const b = findings[j] as Finding;
      if (!claimsDiffer(a, b) && similar(a, b) >= CLUSTER_HINT_SIMILARITY) {
        links.push({ a: a.id, b: b.id, source: "keys" });
      }
    }
  }
  const byPath = (a: Finding, b: Finding) =>
    (a.file ?? "").localeCompare(b.file ?? "") ||
    (a.lines?.[0] ?? 0) - (b.lines?.[0] ?? 0) ||
    a.id.localeCompare(b.id);
  const parent = new Map(findings.map((f) => [f.id, f.id]));
  const root = (id: string): string => {
    let x = id;
    while (parent.get(x) !== x) x = parent.get(x) as string;
    return x;
  };
  for (const l of links) parent.set(root(l.a), root(l.b));
  const blocks = new Map<string, Finding[]>();
  for (const f of findings) blocks.set(root(f.id), [...(blocks.get(root(f.id)) ?? []), f]);
  const ordered = [...blocks.values()]
    .map((b) => b.sort(byPath))
    .sort((a, b) => byPath(a[0] as Finding, b[0] as Finding));
  const chunks: Finding[][] = [];
  let current: Finding[] = [];
  for (const block of ordered) {
    for (let i = 0; i < block.length; i += limit) {
      const piece = block.slice(i, i + limit);
      if (current.length + piece.length > limit) {
        chunks.push(current);
        current = [];
      }
      current.push(...piece);
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}
