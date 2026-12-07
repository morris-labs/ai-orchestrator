import { describe, expect, it } from "vitest";
import { formatReport, scoreRun, type AnswerKey } from "../src/index.js";
import { makeRun } from "./fixture.js";

const key: AnswerKey = {
  case: "sample",
  entries: [
    {
      id: "K-01",
      title: "Undo returns 500 after an edit",
      files: ["src/undo.ts"],
      symbol: "undoAction",
      severity: "P2",
      sources: ["hunt"],
      match: { files: ["src/undo.ts"], all: [["500"]] },
    },
    {
      id: "K-02",
      title: "Ignores the last completion",
      files: ["src/s.ts"],
      symbol: "f",
      severity: "P3",
      sources: ["hunt"],
      confirm: "Check the brief.",
      match: { files: ["src/s.ts"], all: [["completion"]] },
    },
  ],
};

describe("formatReport", () => {
  it("leads with recall and lists each entry's status, ranks, and the entries to confirm", async () => {
    const dir = makeRun({
      findings: [
        { id: "F-0001", file: "src/undo.ts", title: "500 after edit", severity: "P3" },
        { id: "F-0002", file: "src/s.ts", title: "completion", verdict: "disproved" },
      ],
      verifyOrder: ["F-0002", "F-0001"],
    });
    const text = formatReport(await scoreRun(dir, key), key);
    expect(text).toContain("Recall (found / total): all 1/2, settled 1/1, P2 1/1, P3 0/1");
    expect(text).toMatch(/K-01 +found +P3 \(under P2\) +verify 2 +final 1 +F-0001/);
    expect(text).toMatch(/K-02 +disproved .*F-0002/);
    expect(text).toContain("Missed, disproved, or declined by triage: K-02");
    expect(text).toContain("To confirm: K-02 (Check the brief.)");
  });
});
