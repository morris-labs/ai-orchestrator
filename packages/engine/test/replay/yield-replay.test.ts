// The yield replay script over a small saved run: what it saves and what it loses.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../tmp.js";

const SCRIPT = resolve(import.meta.dirname, "../../../../tools/replay/yield-replay.mjs");

const tokens = { in: 100, out: 10, fresh: 0, cacheWrite: 40, cacheRead: 60 };
// 40 * 1.25 + 60 * 0.1 + 10 * 5 = 106 weighted tokens a call.
const WEIGHTED = 106;

function raw(title: string, file: string, severity: string, category = "correctness") {
  return { title, file, severity, category, lines: [1, 2], failure_case: "x", introduced: true };
}

function saved(id: string, f: ReturnType<typeof raw>, verdict: string, origin = "reviewer") {
  return {
    id,
    title: f.title,
    file: f.file,
    severity: f.severity,
    category: f.category,
    verdict,
    origin,
    groupId: f.file.startsWith("tests/") ? "G02" : "G01",
  };
}

/** A run with a product group, a test group, a sweep, and a disprover call per finding. */
function savedRun(): string {
  const dir = tempDir("yield-replay-");
  const calls = join(dir, "rounds/1/calls");
  mkdirSync(calls, { recursive: true });
  const call = (name: string, findings: unknown[]) =>
    writeFileSync(
      join(calls, `${name}.json`),
      JSON.stringify({ vendor: "claude", output: { findings }, tokens }),
    );
  const bug = raw("Totals skip refunds", "src/orders.ts", "P3");
  const more = raw("Totals round twice", "src/orders.ts", "P2");
  const nit = raw("The test name is vague", "tests/orders.test.ts", "nit");
  const late = raw("The refund test checks nothing", "tests/orders.test.ts", "P3");
  const swept = raw("Refund totals skip tax", "src/tax.ts", "P3");
  const vague = raw("The test name is vague in the tax test", "tests/tax.test.ts", "nit");
  call("find-G01-claude", [bug]);
  call("find-G01-claude-more1", [more]);
  call("find-G02-claude", [nit]);
  call("find-G02-claude-more1", [late]);
  call("sweep", [swept, vague]);
  const findings = [
    saved("F-0001", bug, "confirmed"),
    saved("F-0002", more, "confirmed"),
    saved("F-0003", nit, "confirmed"),
    saved("F-0004", late, "confirmed"),
    saved("F-0005", swept, "confirmed", "sweep"),
    saved("F-0006", vague, "confirmed", "sweep"),
  ];
  for (const f of findings) call(`verify-${f.id}`, []);
  writeFileSync(join(dir, "findings.json"), JSON.stringify({ stateVersion: 6, findings }));
  const group = (id: string, file: string) => ({
    id,
    files: [file],
    kind: "minor",
    changedLines: 5,
    riskPath: false,
    hunks: [{ id: `${id}-H01`, file, start: 1, end: 5 }],
  });
  writeFileSync(
    join(dir, "groups.json"),
    JSON.stringify([group("G01", "src/orders.ts"), group("G02", "tests/orders.test.ts")]),
  );
  return dir;
}

describe("the yield replay", () => {
  it("reports the calls and weighted tokens the rules save, and the findings they lose", () => {
    const out = execFileSync(process.execPath, [SCRIPT, savedRun(), "--json", "--key", "F-0002"], {
      encoding: "utf8",
    });
    const report = JSON.parse(out);
    expect(report.calls).toBe(11);
    expect(report.weightedTokens).toBe(11 * WEIGHTED);
    expect(report.rule1.groups).toEqual(["G02"]);
    // G01's first pass found a product bug, so only G02's continuation goes.
    expect(report.rule2.skippedTasks).toEqual(["G02-claude"]);
    expect(report.rule2.callsSaved).toBe(1);
    // F-0001 and F-0002 stay patterns; the nit and the lost test gap don't.
    expect(report.rule3.patternsAfter).toBe(2);
    // The refund sweep finding follows F-0001 and stays; the vague-name one
    // follows the nit F-0003 and goes.
    expect(report.rule3.sweepFindingsLost).toEqual({ "nit confirmed": 1 });
    expect(report.dropped.findings).toBe(2);
    expect(report.dropped.verifyCallsSaved).toBe(2);
    expect(report.dropped.confirmedP1P2Lost).toEqual([]);
    expect(report.dropped.confirmedProductBugsLost).toEqual({ continuation: [], sweep: [] });
    expect(report.callsSaved).toBe(3);
    expect(report.weightedSaved).toBe(3 * WEIGHTED);
    expect(report.keys).toEqual({ "F-0002": "kept" });
  });
});
