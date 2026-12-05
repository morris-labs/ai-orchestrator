#!/usr/bin/env node
// Replays the yield rules over a saved review run, with no model calls, and
// reports the calls and weighted tokens they would save and the confirmed
// findings they would lose.
//
// Usage: node tools/replay/yield-replay.mjs RUN_DIR [--key F-0001,F-0002] [--json]
//
// RUN_DIR is a run folder that holds `findings.json`, `groups.json`, and
// `rounds/1/calls`. Build the engine first (`corepack pnpm build`): the
// script imports its compiled modules.
//
// The rules it applies, as the engine does:
//
// 1. lowYieldGroups: a group of only tests, config, or docs moves to the
//    medium tier. Weighted tokens count token kinds, not models, so the
//    replay reports what moves to the cheaper model rather than a saving.
// 2. continuations: a group or flow whose first pass (the first call and its
//    ledger follow-ups) found no product bug at P3 or above makes no "more"
//    call. The findings that only those calls raised are lost, and so are
//    their disprover calls.
// 3. sweep: the sweep takes only confirmed product bugs at P3 or above as
//    patterns. A sweep finding doesn't name its pattern, so the replay links
//    each one to the most similar pattern by title and failure case, and
//    counts it as lost when that pattern is no longer a pattern.
// 4. batchVerify (estimate): a group's P3 and nit findings that remain share
//    one disprover call when there are two or more of them.
//
// A run saved before severity fields has no finding kind. The replay infers
// one: `maintainability` by category, `test_gap` in a test file, `docs` in a
// doc file, and `product_bug` otherwise. It also reports the rule with
// severity alone, which is how the engine treats a finding without fields.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const engineDist = resolve(here, "../../packages/engine/dist");
const contractsDist = resolve(here, "../../packages/contracts/dist");
const { continuationSkipReason, isSweepPattern, lowYieldKinds, yieldKind, batchesAtThorough } =
  await import(join(engineDist, "state/yield.js"));
const { textSimilarity } = await import(join(engineDist, "merge/fingerprint.js"));
const { DEFAULT_POLICY, weightedTokens } = await import(join(contractsDist, "index.js"));

const args = process.argv.slice(2);
const runDir = args.find((a) => !a.startsWith("--"));
if (!runDir) {
  console.error("Usage: node tools/replay/yield-replay.mjs RUN_DIR [--key IDS] [--json]");
  process.exit(2);
}
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const keyIds = (option("--key") ?? "").split(",").filter(Boolean);
const asJson = args.includes("--json");

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const roundDir = join(runDir, "rounds", "1");
const groups = readJson(
  existsSync(join(roundDir, "groups.json"))
    ? join(roundDir, "groups.json")
    : join(runDir, "groups.json"),
);
const saved = readJson(join(runDir, "findings.json"));
const findings = Array.isArray(saved) ? saved : saved.findings;
const byId = new Map(findings.map((f) => [f.id, f]));

// Every call of round 1, with its weighted tokens.
const callsDir = join(roundDir, "calls");
const calls = readdirSync(callsDir)
  .filter((name) => name.endsWith(".json"))
  .map((name) => {
    const call = readJson(join(callsDir, name));
    const t = call.tokens ?? {};
    const weighted = weightedTokens(call.vendor ?? "claude", {
      fresh: t.fresh ?? 0,
      cacheWrite: t.cacheWrite ?? 0,
      cacheRead: t.cacheRead ?? 0,
      out: t.out ?? 0,
    });
    return { key: name.slice(0, -5), call, weighted, tokens: t };
  });
const sum = (list) => list.reduce((n, c) => n + c.weighted, 0);

// Find calls by reviewer task: `find-TASK`, `find-TASK-ledgerN`, `find-TASK-moreN`.
const tasks = new Map();
for (const c of calls) {
  const m = /^find-(.+?)(?:-(ledger|more)(\d+))?$/.exec(c.key);
  if (!m) continue;
  const [, task, step] = m;
  const entry = tasks.get(task) ?? { task, first: [], more: [] };
  (step === "more" ? entry.more : entry.first).push(c);
  tasks.set(task, entry);
}
const groupOf = (task) => /^(G\d+)-/.exec(task)?.[1] ?? null;

// Which saved finding each raw finding became: by title, through the merge's
// and the sweep's duplicates.
const intoByTitle = new Map(findings.map((f) => [f.title, f.id]));
for (const name of ["merge.json", "sweep.json"]) {
  const path = join(roundDir, name);
  if (!existsSync(path)) continue;
  const m = readJson(path);
  for (const d of m.duplicates ?? [])
    if (!intoByTitle.has(d.title)) intoByTitle.set(d.title, d.into);
}
const sources = new Map(); // finding id -> set of call keys that raised it
let unmatched = 0;
for (const c of calls) {
  if (!c.key.startsWith("find-") && c.key !== "sweep") continue;
  for (const raw of c.call.output?.findings ?? []) {
    const id = intoByTitle.get(raw.title);
    if (!id) {
      unmatched++;
      continue;
    }
    if (!sources.has(id)) sources.set(id, new Set());
    sources.get(id).add(c.key);
  }
}

/** The kind of a saved finding: its own, or inferred for a run saved before kinds. */
function kindOf(f) {
  if (f.severityFields?.kind) return f.severityFields.kind;
  if (f.category === "maintainability") return "maintainability";
  const kind = f.file ? yieldKind(f.file) : null;
  if (kind === "test") return "test_gap";
  if (kind === "doc") return "docs";
  return "product_bug";
}
/** A raw finding with the inferred kind, as a reviewer with severity fields sends it. */
function withKind(raw) {
  if (raw.severity_fields) return raw;
  const kind = kindOf({ category: raw.category, file: raw.file });
  return { ...raw, severity_fields: { impact: "wrong_result", reach: "default_path", kind } };
}

/** Rule 2 under one reading of the kinds: skipped continuation calls and lost findings. */
function gateContinuations(inferKinds) {
  const skipped = [];
  const ranAnyway = [];
  for (const t of tasks.values()) {
    if (t.more.length === 0) continue;
    const firstPass = t.first.flatMap((c) => c.call.output?.findings ?? []);
    const reason = continuationSkipReason(inferKinds ? firstPass.map(withKind) : firstPass);
    (reason ? skipped : ranAnyway).push({ ...t, reason });
  }
  const skippedKeys = new Set(skipped.flatMap((t) => t.more.map((c) => c.key)));
  const lost = [...sources]
    .filter(([, keys]) => [...keys].every((k) => skippedKeys.has(k)))
    .map(([id]) => byId.get(id));
  return { skipped, ranAnyway, skippedKeys, lost };
}

const verifyCallOf = new Map(
  calls.filter((c) => c.key.startsWith("verify-")).map((c) => [c.key.slice("verify-".length), c]),
);
const verifyCost = (list) => {
  const own = list.map((f) => verifyCallOf.get(f.id)).filter(Boolean);
  return { calls: own.length, weighted: sum(own) };
};

// Rule 1.
const lowYield = groups.filter((g) => lowYieldKinds(g, DEFAULT_POLICY) !== null);
const lowYieldIds = new Set(lowYield.map((g) => g.id));
const lowYieldFind = [...tasks.values()].filter((t) => lowYieldIds.has(groupOf(t.task)));
const lowYieldFindCalls = lowYieldFind.flatMap((t) => [...t.first, ...t.more]);
const lowYieldFindings = findings.filter((f) => lowYieldIds.has(f.groupId));

// Rule 2, both readings.
const inferred = gateContinuations(true);
const severityOnly = gateContinuations(false);

// Rule 3.
const sweepCall = calls.find((c) => c.key === "sweep");
const confirmedThisRound = findings.filter(
  (f) => f.verdict === "confirmed" && f.origin !== "sweep",
);
const lostByContinuation = new Set(inferred.lost.map((f) => f.id));
const sweepPatterns = confirmedThisRound.filter(
  (f) =>
    !lostByContinuation.has(f.id) &&
    isSweepPattern({ severity: f.severity, severityFields: { kind: kindOf(f) } }),
);
const kept = new Set(sweepPatterns.map((f) => f.id));
const textOf = (f) => `${f.title} ${f.failureCase ?? ""}`;
/** The pattern most like a sweep finding, which the replay takes as its source. */
const sourceOf = (f) => {
  let best = null;
  let score = -1;
  for (const p of confirmedThisRound) {
    const s = textSimilarity(textOf(f), textOf(p));
    if (s > score) [best, score] = [p, s];
  }
  return best;
};
const sweepFindings = findings.filter((f) => f.origin === "sweep");
const sweepLost = sweepFindings.filter((f) => !kept.has(sourceOf(f)?.id));

// Findings the rules drop, and what verifying them cost.
const dropped = new Map();
for (const f of inferred.lost) dropped.set(f.id, "continuation");
for (const f of sweepLost) if (!dropped.has(f.id)) dropped.set(f.id, "sweep");
const droppedFindings = [...dropped.keys()].map((id) => byId.get(id));
const droppedVerify = verifyCost(droppedFindings);

// Rule 4, an estimate over the findings that remain.
const remaining = findings.filter((f) => !dropped.has(f.id) && verifyCallOf.has(f.id));
const perGroup = new Map();
for (const f of remaining) {
  if (!batchesAtThorough(f)) continue;
  const key = f.groupId ?? "(none)";
  perGroup.set(key, [...(perGroup.get(key) ?? []), f]);
}
const verifyCalls = calls.filter((c) => c.key.startsWith("verify-"));
const avgCacheWrite =
  verifyCalls.reduce((n, c) => n + (c.tokens.cacheWrite ?? 0), 0) / Math.max(1, verifyCalls.length);
let batchCallsSaved = 0;
let batches = 0;
for (const list of perGroup.values()) {
  if (list.length < 2) continue;
  batches++;
  batchCallsSaved += list.length - 1;
}
const batchCacheWriteSaved = batchCallsSaved * avgCacheWrite * 1.25;

// Losses that matter: confirmed P1 or P2, and confirmed product bugs.
const confirmedLost = (list) => list.filter((f) => f.verdict === "confirmed");
const serious = (list) =>
  confirmedLost(list).filter((f) => f.severity === "P1" || f.severity === "P2");
const productBugs = (list) => confirmedLost(list).filter((f) => kindOf(f) === "product_bug");
const bySource = (source) => droppedFindings.filter((f) => dropped.get(f.id) === source);

const total = sum(calls);
const groupFind = sum(calls.filter((c) => /^find-G/.test(c.key)));
const verifyAll = sum(verifyCalls);
const lowYieldVerify = verifyCost(lowYieldFindings);
const M = (n) => `${(n / 1e6).toFixed(1)}M`;
const count = (list) =>
  list.reduce(
    (m, f) => ({
      ...m,
      [`${f.severity} ${f.verdict}`]: (m[`${f.severity} ${f.verdict}`] ?? 0) + 1,
    }),
    {},
  );
const line = (f) =>
  `    ${f.id} ${f.severity} ${f.verdict} ${kindOf(f)} ${f.file ?? ""}: ${f.title}`;

const report = {
  runDir,
  calls: calls.length,
  weightedTokens: Math.round(total),
  groupFindWeighted: Math.round(groupFind),
  verifyWeighted: Math.round(verifyAll),
  unmatchedRawFindings: unmatched,
  rule1: {
    groups: lowYield.map((g) => g.id),
    findCalls: lowYieldFindCalls.length,
    findWeighted: Math.round(sum(lowYieldFindCalls)),
    verifyCalls: lowYieldVerify.calls,
    verifyWeighted: Math.round(lowYieldVerify.weighted),
    findings: count(lowYieldFindings),
  },
  rule2: {
    tasksWithContinuations: inferred.skipped.length + inferred.ranAnyway.length,
    skippedTasks: inferred.skipped.map((t) => t.task),
    callsSaved: inferred.skippedKeys.size,
    findWeightedSaved: Math.round(sum(calls.filter((c) => inferred.skippedKeys.has(c.key)))),
    lostFindings: count(inferred.lost),
    severityOnly: {
      skippedTasks: severityOnly.skipped.length,
      callsSaved: severityOnly.skippedKeys.size,
      findWeightedSaved: Math.round(sum(calls.filter((c) => severityOnly.skippedKeys.has(c.key)))),
      lostFindings: count(severityOnly.lost),
    },
  },
  rule3: {
    patternsBefore: confirmedThisRound.length,
    patternsAfter: sweepPatterns.length,
    sweepCallWeighted: Math.round(sweepCall?.weighted ?? 0),
    sweepFindings: count(sweepFindings),
    sweepFindingsLost: count(sweepLost),
  },
  dropped: {
    findings: droppedFindings.length,
    verifyCallsSaved: droppedVerify.calls,
    verifyWeightedSaved: Math.round(droppedVerify.weighted),
    confirmedP1P2Lost: serious(droppedFindings).map((f) => f.id),
    confirmedProductBugsLost: {
      continuation: productBugs(bySource("continuation")).map((f) => f.id),
      sweep: productBugs(bySource("sweep")).map((f) => f.id),
    },
  },
  rule4: {
    batches,
    callsSaved: batchCallsSaved,
    averageVerifyCacheWrite: Math.round(avgCacheWrite),
    cacheWriteWeightedSaved: Math.round(batchCacheWriteSaved),
  },
  keys: Object.fromEntries(
    keyIds.map((id) => {
      const f = byId.get(id);
      if (!f) return [id, "not in the run"];
      return [id, dropped.has(id) ? `lost (${dropped.get(id)})` : "kept"];
    }),
  ),
};
const saving = report.rule2.findWeightedSaved + report.dropped.verifyWeightedSaved;
report.weightedSaved = saving;
report.callsSaved = report.rule2.callsSaved + report.dropped.verifyCallsSaved;

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const out = [];
out.push(`Run folder: ${runDir}`);
out.push(
  `Round 1: ${calls.length} calls, ${M(total)} weighted tokens; group find ${M(groupFind)}, verify ${M(verifyAll)}.`,
);
out.push(`Raw findings the replay couldn't match to a saved finding: ${unmatched}.`);
out.push("");
out.push("Rule 1, low-yield groups (tests, config, docs) at the medium tier with one question:");
out.push(
  `  Groups: ${lowYield.length} of ${groups.length}: ${lowYield.map((g) => g.id).join(" ")}.`,
);
out.push(
  `  Their find calls: ${lowYieldFindCalls.length}, ${M(sum(lowYieldFindCalls))} weighted tokens, which move to the medium tier.`,
);
out.push(
  `  Their findings: ${lowYieldFindings.length} ${JSON.stringify(count(lowYieldFindings))}; their disprover calls: ${lowYieldVerify.calls}, ${M(lowYieldVerify.weighted)}.`,
);
out.push(
  `  Find and verify in these groups: ${M(sum(lowYieldFindCalls) + lowYieldVerify.weighted)} of ${M(groupFind + verifyAll)}.`,
);
out.push("");
out.push("Rule 2, continuations only after a first-pass product bug at P3 or above:");
out.push(
  `  Kinds inferred: ${inferred.skipped.length} of ${inferred.skipped.length + inferred.ranAnyway.length} reviewers skip; ${inferred.skippedKeys.size} calls and ${M(report.rule2.findWeightedSaved)} weighted tokens saved.`,
);
out.push(
  `  Findings only those calls raised: ${inferred.lost.length} ${JSON.stringify(count(inferred.lost))}.`,
);
out.push(
  `  Severity alone: ${severityOnly.skipped.length} reviewers skip; ${severityOnly.skippedKeys.size} calls and ${M(report.rule2.severityOnly.findWeightedSaved)} saved; ${severityOnly.lost.length} findings lost ${JSON.stringify(count(severityOnly.lost))}.`,
);
out.push("");
out.push("Rule 3, the sweep takes product bugs at P3 or above as patterns:");
out.push(`  Patterns: ${confirmedThisRound.length} before, ${sweepPatterns.length} after.`);
out.push(
  `  The sweep call cost ${M(sweepCall?.weighted ?? 0)}; a sweep over ${sweepPatterns.length} patterns still runs, so the replay doesn't count it as saved.`,
);
out.push(
  `  Sweep findings whose most similar pattern is dropped: ${sweepLost.length} of ${sweepFindings.length} ${JSON.stringify(count(sweepLost))}.`,
);
out.push("");
out.push("Findings rules 2 and 3 drop, and their disprover calls:");
out.push(
  `  ${droppedFindings.length} findings; ${droppedVerify.calls} disprover calls and ${M(droppedVerify.weighted)} weighted tokens saved.`,
);
out.push(`  Confirmed P1 or P2 lost: ${serious(droppedFindings).length}.`);
for (const f of serious(droppedFindings)) out.push(line(f));
for (const source of ["continuation", "sweep"]) {
  const lost = productBugs(bySource(source));
  out.push(
    `  Confirmed product bugs lost with the ${source} rule (kind inferred): ${lost.length}.`,
  );
  for (const f of lost) out.push(line(f));
}
out.push("");
out.push("Rule 4, batched verification of P3 and nit findings (estimate):");
out.push(
  `  ${batches} batches save ${batchCallsSaved} disprover calls; at ${Math.round(avgCacheWrite)} cache-write tokens a call, about ${M(batchCacheWriteSaved)} weighted tokens of cache writes. Batch calls read more per call, which the estimate leaves out.`,
);
out.push("");
out.push(
  `Rules 2 and 3 save ${report.callsSaved} calls and ${M(saving)} weighted tokens of ${M(total)} (${((100 * saving) / total).toFixed(1)}%).`,
);
for (const [id, state] of Object.entries(report.keys)) out.push(`  Key ${id}: ${state}.`);
console.log(out.join("\n"));
