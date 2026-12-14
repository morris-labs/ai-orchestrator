// Result records as text: a table across runs, and two runs side by side.
import type { BenchRecord, RecordSettings } from "./record.js";

function whole(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/** Lays out `rows` in columns padded to their widest cell, with two spaces between. */
function columns(rows: readonly (readonly string[])[]): string[] {
  const widths: number[] = [];
  for (const row of rows) row.forEach((c, i) => (widths[i] = Math.max(widths[i] ?? 0, c.length)));
  return rows.map((row) =>
    row
      .map((c, i) => (i === row.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
      .join("  ")
      .trimEnd(),
  );
}

/** The settings in one short phrase, such as `thorough-lean checklist offload auto P2 claude`. */
export function settingsText(s: RecordSettings): string {
  if (s.depth === null) return "unknown";
  const depth = s.thoroughShape ? `${s.depth}-${s.thoroughShape}` : s.depth;
  const inventory = s.requirementsInventory ? "inventory" : null;
  const passes = s.finderPasses === 2 ? "2-pass" : null;
  return [
    depth,
    s.finderTemplate,
    passes,
    inventory,
    s.profile,
    s.modelTier,
    s.verifyFloor,
    s.vendor,
  ]
    .filter((v): v is string => v !== null)
    .join(" ");
}

function dateText(date: string | null): string {
  return date ? `${date.slice(0, 10)} ${date.slice(11, 16)}` : "-";
}

function cell(found: number | undefined, total: number | undefined): string {
  return found === undefined || total === undefined ? "-" : `${found}/${total}`;
}

/** The records as a table, one row per run, oldest first. */
export function formatResultsTable(records: readonly BenchRecord[]): string {
  const sorted = [...records].sort((a, b) =>
    (a.date ?? a.scoredAt).localeCompare(b.date ?? b.scoredAt),
  );
  const rows: string[][] = [
    [
      "Run",
      "Date",
      "Case",
      "Settings",
      "Found",
      "Settled",
      "P2",
      "P3",
      "Top10",
      "Last",
      "Sev",
      "Conf",
      "Disp",
      "IQ",
      "Out",
      "Mtok",
      "Calls",
      "Min",
      "Exec",
      "Prompt",
      "Engine",
    ],
  ];
  for (const r of sorted) {
    const m = r.metrics;
    rows.push([
      r.runId,
      dateText(r.date),
      r.case,
      settingsText(r.settings),
      cell(m.found, m.total),
      cell(m.settledFound, m.settledTotal),
      cell(m.recall.P2?.found, m.recall.P2?.total),
      cell(m.recall.P3?.found, m.recall.P3?.total),
      String(m.top10),
      m.lastRank === null ? "-" : String(m.lastRank),
      cell(m.severityMet, m.severityJudged),
      String(m.confirmed),
      String(m.disproved),
      String(m.intentQuestions),
      String(m.outsideKey),
      (m.weightedTokens / 1_000_000).toFixed(1),
      String(m.calls),
      String(Math.round(m.wallMinutes)),
      String(m.evidence.executed ?? 0),
      r.prompt.id ?? "-",
      r.engineVersion ?? "-",
    ]);
  }
  return `${columns(rows).join("\n")}\n`;
}

const STATUS_ORDER = ["found", "raised", "triage_declined", "disproved", "missed"];

/** The metrics that `formatComparison` lines up, with how to read each from a record. */
const METRICS: ReadonlyArray<[string, (r: BenchRecord) => number | null]> = [
  ["Found", (r) => r.metrics.found],
  ["Raised", (r) => r.metrics.raised],
  ["Settled found", (r) => r.metrics.settledFound],
  ["P2 found", (r) => r.metrics.recall.P2?.found ?? null],
  ["P3 found", (r) => r.metrics.recall.P3?.found ?? null],
  ["In top 10", (r) => r.metrics.top10],
  ["Last found rank", (r) => r.metrics.lastRank],
  ["Final list length", (r) => r.metrics.finalListLength ?? null],
  ["Severity met", (r) => r.metrics.severityMet],
  ["Confirmed", (r) => r.metrics.confirmed],
  ["Disproved", (r) => r.metrics.disproved],
  ["Intent questions", (r) => r.metrics.intentQuestions],
  ["Outside the key", (r) => r.metrics.outsideKey],
  ["Executed evidence", (r) => r.metrics.evidence.executed ?? 0],
  ["Static script evidence", (r) => r.metrics.evidence["static-script"] ?? 0],
  ["Code reading evidence", (r) => r.metrics.evidence.reading ?? 0],
  ["Weighted tokens", (r) => r.metrics.weightedTokens],
  ["Calls", (r) => r.metrics.calls],
  ["Failed calls", (r) => r.metrics.failedCalls ?? null],
  ["Wall minutes", (r) => r.metrics.wallMinutes],
];

function numberText(n: number | null): string {
  if (n === null) return "-";
  return Number.isInteger(n) ? whole(n) : n.toFixed(1);
}

function deltaText(a: number | null, b: number | null): string {
  if (a === null || b === null) return "-";
  const d = Math.round((b - a) * 10) / 10;
  if (d === 0) return "0";
  return `${d > 0 ? "+" : "-"}${numberText(Math.abs(d))}`;
}

function valueText(v: unknown): string {
  if (v === null || v === undefined) return "-";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** Each `role/tier` slot's models, without the call counts. */
function modelText(r: BenchRecord, slot: string): string {
  const models = r.models[slot];
  return models ? Object.keys(models).sort().join(", ") : "-";
}

/** Two records side by side: key status changes, metric deltas, and what produced each. */
export function formatComparison(a: BenchRecord, b: BenchRecord): string {
  const out: string[] = [];
  out.push(`Comparing ${a.runId} (${dateText(a.date)}) with ${b.runId} (${dateText(b.date)})`);
  if (a.case !== b.case) out.push(`The runs score different cases: ${a.case} and ${b.case}.`);
  out.push("");
  const keys = [...new Set([...Object.keys(a.keys), ...Object.keys(b.keys)])].sort();
  const changed = keys.filter((k) => a.keys[k] !== b.keys[k]);
  if (changed.length === 0) {
    out.push("Key entries that changed: none");
  } else {
    out.push("Key entries that changed:");
    const rank = (s: string | undefined) => (s ? STATUS_ORDER.indexOf(s) : STATUS_ORDER.length);
    for (const k of changed) {
      const from = a.keys[k];
      const to = b.keys[k];
      // An entry that only one record has was added to or removed from the key.
      const way =
        from === undefined
          ? "added to the key"
          : to === undefined
            ? "removed from the key"
            : rank(to) < rank(from)
              ? "gained"
              : "lost";
      out.push(`  ${k}: ${from ?? "-"} -> ${to ?? "-"} (${way})`);
    }
  }
  out.push("");
  out.push(
    ...columns([
      ["Metric", a.runId, b.runId, "Change"],
      ...METRICS.map(([name, read]) => {
        const va = read(a);
        const vb = read(b);
        return [name, numberText(va), numberText(vb), deltaText(va, vb)];
      }),
    ]),
  );
  out.push("");
  const settingRows: string[][] = [];
  const names = Object.keys({ ...a.settings, ...b.settings }) as (keyof RecordSettings)[];
  for (const name of names) {
    const va = valueText(a.settings[name]);
    const vb = valueText(b.settings[name]);
    if (va !== vb) settingRows.push([name, va, vb]);
  }
  const slots = [...new Set([...Object.keys(a.models), ...Object.keys(b.models)])].sort();
  for (const slot of slots) {
    const va = modelText(a, slot);
    const vb = modelText(b, slot);
    if (va !== vb) settingRows.push([`models ${slot}`, va, vb]);
  }
  if (a.engineVersion !== b.engineVersion) {
    settingRows.push(["engine", valueText(a.engineVersion), valueText(b.engineVersion)]);
  }
  if (settingRows.length === 0) {
    out.push("Settings, models, and engine: the same");
  } else {
    out.push("Settings, models, and engine that differ:");
    out.push(...columns(settingRows).map((l) => `  ${l}`));
  }
  out.push("");
  if (a.prompt.id === b.prompt.id) {
    out.push(`Prompt identity: the same (${a.prompt.id ?? "none saved"})`);
  } else {
    out.push(`Prompt identity: ${a.prompt.id ?? "none saved"} and ${b.prompt.id ?? "none saved"}`);
    const kinds = [...new Set([...Object.keys(a.prompt.kinds), ...Object.keys(b.prompt.kinds)])];
    const rows = kinds
      .sort()
      .map((k) => [k, a.prompt.kinds[k]?.hash ?? "-", b.prompt.kinds[k]?.hash ?? "-"])
      .filter(([, ha, hb]) => ha !== hb);
    if (rows.length > 0) {
      out.push("  Call kinds whose prompts differ:");
      out.push(...columns(rows).map((l) => `    ${l}`));
    }
  }
  return `${out.join("\n")}\n`;
}
