#!/usr/bin/env node
// Replays the cluster step's deterministic part over a saved review run, with
// no model calls, and reports how many disprover calls it would save.
//
// Usage: node tools/replay/cluster-replay.mjs RUN_DIR [--budget CALLS] [--key F-0001,F-0002]
//
// RUN_DIR is a run folder that holds `findings.json`. Build the engine first
// (`corepack pnpm build`): the script imports its compiled modules.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, "../../packages/engine/dist");
const { buildClusters, clusterChunks, keyLinks, claimSimilarity, rankRepresentatives } =
  await import(join(dist, "verify/cluster.js"));
const { rootCauseDuplicates } = await import(join(dist, "verify/batch.js"));

const args = process.argv.slice(2);
const runDir = args[0];
if (!runDir) {
  console.error("Usage: node tools/replay/cluster-replay.mjs RUN_DIR [--budget CALLS] [--key IDS]");
  process.exit(2);
}
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const budget = Number(option("--budget") ?? 100);
const keyIds = (option("--key") ?? "").split(",").filter(Boolean);

const saved = JSON.parse(readFileSync(join(runDir, "findings.json"), "utf8"));
const findings = Array.isArray(saved) ? saved : saved.findings;
const roundDir = join(runDir, "rounds", "1");
const readRound = (name) =>
  existsSync(join(roundDir, name)) ? JSON.parse(readFileSync(join(roundDir, name), "utf8")) : null;
const raised = [readRound("merge.json"), readRound("sweep.json")]
  .filter(Boolean)
  .reduce(
    (n, m) => n + (Array.isArray(m.created) ? m.created.length : m.created) + m.duplicates.length,
    0,
  );
const callsDir = join(roundDir, "calls");
const disproverCalls = existsSync(callsDir)
  ? readdirSync(callsDir).filter((f) => f.startsWith("verify-")).length
  : null;
const checked = findings.filter((f) =>
  f.history.some((h) => h.actor?.kind === "agent" && h.actor.role === "disprover"),
).length;

// Every finding as the verify stage first saw it: pending and in no cluster.
const pending = findings.map((f) => ({ ...f, verdict: "pending", duplicateOf: undefined }));
const byId = new Map(findings.map((f) => [f.id, f]));
const links = [
  ...keyLinks(pending, pending),
  ...[...rootCauseDuplicates(pending)].map(([id, primary]) => ({
    a: primary,
    b: id,
    source: "keys",
  })),
];
const clusters = buildClusters(pending, links);
const multi = clusters.filter((c) => c.members.length > 0);
const reps = clusters.map((c) => byId.get(c.representative));
const listedNits = reps.filter((f) => f.severity === "nit").length;

// What a cluster call would add, assumed: it finds at least the clusters of a
// looser lexical key across files (one category; similarity 0.45 in one
// file, 0.55 across files). The real call can find more, or split some.
const similar = claimSimilarity(pending);
const loose = [];
for (let i = 0; i < pending.length; i++) {
  for (let j = i + 1; j < pending.length; j++) {
    const a = pending[i];
    const b = pending[j];
    if (a.category !== b.category) continue;
    const threshold = a.file && a.file === b.file ? 0.45 : 0.55;
    if (similar(a, b) >= threshold) loose.push({ a: a.id, b: b.id, source: "model" });
  }
}
const withModel = buildClusters(pending, [...links, ...loose]);
const chunks = clusterChunks(pending, pending);

const verdictsOf = (c) =>
  new Set(
    [c.representative, ...c.members]
      .map((id) => byId.get(id).verdict)
      .filter((v) => v !== "pending"),
  );
const mixed = multi.filter((c) => verdictsOf(c).size > 1);

const memberReports = new Map(clusters.map((c) => [c.representative, c.members.length]));
const ranked = rankRepresentatives(reps, memberReports);
const cut = ranked.slice(0, budget);
const severities = (list) =>
  list.reduce((m, f) => ({ ...m, [f.severity]: (m[f.severity] ?? 0) + 1 }), {});
const clusterOf = new Map(
  clusters.flatMap((c) => [c.representative, ...c.members].map((id) => [id, c])),
);

const out = [];
out.push(`Run folder: ${runDir}`);
out.push(
  `Candidates raised: ${raised || "unknown"}; findings after the merge: ${findings.length}.`,
);
out.push(
  `Disprover calls in the run: ${disproverCalls ?? "unknown"}; findings a disprover checked: ${checked}.`,
);
out.push("");
out.push("Deterministic keys (no model call):");
out.push(
  `  Clusters: ${clusters.length}; with more than one finding: ${multi.length}; largest: ${Math.max(...clusters.map((c) => c.members.length + 1))}.`,
);
out.push(
  `  Disprover calls: ${clusters.length}, saving ${findings.length - clusters.length} of ${findings.length}.`,
);
out.push(`  Clusters whose saved verdicts disagreed: ${mixed.length}.`);
for (const c of mixed) {
  out.push(
    `    ${[c.representative, ...c.members].map((id) => `${id} ${byId.get(id).verdict}`).join(", ")}`,
  );
}
out.push(
  `  With a P3 floor, nit clusters listed without a disprover: ${listedNits}, leaving ${clusters.length - listedNits} calls.`,
);
out.push("");
out.push("Assumed cluster call (looser lexical key across files):");
out.push(
  `  Clusters: ${withModel.length}, saving ${findings.length - withModel.length}; cluster calls: ${chunks.length} of at most ${Math.max(...chunks.map((c) => c.length))} findings.`,
);
out.push(
  `  With a P3 floor: ${withModel.filter((c) => byId.get(c.representative).severity !== "nit").length} calls.`,
);
out.push("");
out.push(`Rank order with a budget of ${budget} disprover calls (keys only):`);
out.push(
  `  Verified: ${JSON.stringify(severities(cut))}; cut: ${JSON.stringify(severities(ranked.slice(budget)))}.`,
);
for (const id of keyIds) {
  const c = clusterOf.get(id);
  if (!c) {
    out.push(`  ${id}: not in the run.`);
    continue;
  }
  const position = ranked.findIndex((f) => f.id === c.representative) + 1;
  out.push(
    `  ${id}: cluster of ${c.representative} (${c.members.length + 1} findings), rank ${position}${position <= budget ? "" : ", cut"}.`,
  );
}
console.log(out.join("\n"));
