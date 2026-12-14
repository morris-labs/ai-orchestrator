// The score report as plain text for a person.
import type { AnswerKey } from "./key.js";
import type { CostCell } from "./cost.js";
import { MISS_SORT_TEXT, type MissSort } from "./miss-sort.js";
import type { RecallCell, ScoreReport } from "./score.js";

const LABELS = ["all", "settled", "P1", "P2", "P3", "nit"] as const;

function whole(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

function cells(table: Record<string, CostCell>): string {
  return Object.entries(table)
    .map(([name, c]) => `${name} ${c.calls} calls, ${whole(c.weightedTokens)}`)
    .join("; ");
}

/** Formats `report`, scored against `key`, as text. */
export function formatReport(report: ScoreReport, key: AnswerKey): string {
  const out: string[] = [];
  const recall = LABELS.flatMap((label) => {
    const cell = report.recall[label] as RecallCell | undefined;
    return cell ? [`${label} ${cell.found}/${cell.total}`] : [];
  });
  out.push(`Case ${report.case}`);
  out.push(`Recall (found / total): ${recall.join(", ")}`);
  const raised = report.recall.all;
  if (raised) out.push(`Raised at all, found or pending: ${raised.raised}/${raised.total}`);
  const r = report.ranks;
  out.push(
    `Key bugs in the final list's top 10: ${r.inTop10}; last found rank: ${r.lastFoundRank ?? "none"} of ${r.finalListLength}; verify order length: ${r.verifyOrderLength}`,
  );
  const s = report.severityAccuracy;
  out.push(`Severity at or above the key's minimum: ${s.meets} of ${s.judged} found`);
  out.push("");
  for (const e of report.entries) {
    const entry = key.entries.find((k) => k.id === e.id);
    const severity =
      e.severity === null
        ? "-"
        : `${e.severity} (${e.severityVerdict === "meets" ? "meets" : "under"} ${entry?.severity})`;
    out.push(
      [
        e.id.padEnd(6),
        e.status.padEnd(15),
        severity.padEnd(16),
        `verify ${e.verifyRank ?? "-"}`.padEnd(11),
        `final ${e.finalRank ?? "-"}`.padEnd(10),
        e.findings.join(",") || "-",
      ].join(" "),
    );
  }
  out.push("");
  const lost = report.entries.filter(
    (e) => e.status === "missed" || e.status === "disproved" || e.status === "triage_declined",
  );
  out.push(
    `Missed, disproved, or declined by triage: ${lost.map((e) => e.id).join(", ") || "none"}`,
  );
  if (report.misses) {
    const counts = (Object.keys(MISS_SORT_TEXT) as MissSort[])
      .map((sort) => [sort, report.misses?.filter((m) => m.sort === sort).length ?? 0] as const)
      .filter(([, n]) => n > 0)
      .map(([sort, n]) => `${n} ${MISS_SORT_TEXT[sort]}`);
    out.push(`Miss sort: ${counts.join(", ") || "no misses"}`);
    for (const m of report.misses) {
      const hunks =
        m.hunks
          .map(
            (h) =>
              `${h.round > 1 ? `round ${h.round} ` : ""}${h.hunkId} ${h.verdict} [${h.areas.join(", ")}]${h.reason ? ` ${h.reason}` : ""}`,
          )
          .join("; ") || "no hunk covers its lines";
      out.push(`  ${m.id} ${MISS_SORT_TEXT[m.sort]}: ${hunks}`);
    }
  }
  const confirm = report.entries.filter((e) => e.confirm);
  if (confirm.length > 0) {
    out.push(`To confirm: ${confirm.map((e) => `${e.id} (${e.confirm})`).join("; ")}`);
  }
  const o = report.outsideKey;
  const bySeverity = Object.entries(o.bySeverity)
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  out.push(
    `Confirmed outside the key: ${o.confirmed} (${o.representatives} cluster representatives; ${bySeverity || "none"})`,
  );
  const c = report.cost;
  out.push("");
  out.push(
    `Cost: ${whole(c.weightedTokens)} weighted tokens, ${c.calls} calls (${c.failedCalls} failed), ${c.wallMinutes} wall minutes, ${c.agentMinutes} agent minutes`,
  );
  out.push(`By role: ${cells(c.byRole)}`);
  out.push(`By round: ${cells(c.byRound)}`);
  out.push(`By kind: ${cells(c.byKind)}`);
  return `${out.join("\n")}\n`;
}
