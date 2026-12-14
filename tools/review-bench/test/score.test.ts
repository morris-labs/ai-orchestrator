import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { callKind, checkKey, formatReport, scoreRun, type AnswerKey } from "../src/index.js";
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
      sources: ["hunt bug 1"],
      match: { files: ["src/undo.ts"], all: [["500", "UNIQUE"], ["edit"]] },
    },
    {
      id: "K-02",
      title: "Editing N ignores the last completion",
      files: ["src/scheduling.ts"],
      symbol: "recalculatedDueDate",
      severity: "P3",
      sources: ["hunt bug 4"],
      match: { files: ["src/scheduling.ts"], all: [["last completion"]] },
    },
    {
      id: "K-03",
      title: "Time zone accepts offsets",
      files: ["src/dates.ts"],
      symbol: "isValidTimeZone",
      severity: "P3",
      sources: ["hunt bug 8"],
      match: { files: ["src/dates.ts"], all: [["time zone"]] },
    },
  ],
};

describe("scoreRun", () => {
  it("marks a key entry found, disproved, or missed from the matched findings' verdicts", async () => {
    const dir = makeRun({
      findings: [
        {
          id: "F-0001",
          file: "src/undo.ts",
          title: "Undo fails with a UNIQUE error after an edit",
        },
        {
          id: "F-0002",
          file: "src/scheduling.ts",
          title: "Editing N resets the due date",
          failureCase: "It ignores the last Completion.",
          verdict: "disproved",
        },
        { id: "F-0003", file: "src/other.ts", title: "Unrelated" },
      ],
    });
    const report = await scoreRun(dir, key);
    const status = Object.fromEntries(report.entries.map((e) => [e.id, e.status]));
    expect(status).toEqual({ "K-01": "found", "K-02": "disproved", "K-03": "missed" });
    expect(report.entries.find((e) => e.id === "K-01")?.findings).toEqual(["F-0001"]);
  });

  it("reports recall by the key's severity, counting confirmed matches as found and pending ones as raised", async () => {
    const dir = makeRun({
      findings: [
        { id: "F-0001", file: "src/undo.ts", title: "Undo returns 500 after an edit" },
        {
          id: "F-0002",
          file: "src/scheduling.ts",
          title: "Ignores the last completion",
          verdict: "pending",
        },
        {
          id: "F-0003",
          file: "src/dates.ts",
          title: "Time zone in another case is stored as typed",
          verdict: "confirmed",
        },
      ],
    });
    const excluding: AnswerKey = {
      ...key,
      entries: key.entries.map((e) =>
        e.id === "K-03" ? { ...e, match: { ...e.match, none: ["another case"] } } : e,
      ),
    };
    const report = await scoreRun(dir, excluding);
    expect(report.entries.find((e) => e.id === "K-02")?.status).toBe("raised");
    expect(report.entries.find((e) => e.id === "K-03")?.status).toBe("missed");
    expect(report.recall).toEqual({
      P2: { total: 1, found: 1, raised: 1 },
      P3: { total: 2, found: 0, raised: 1 },
      all: { total: 3, found: 1, raised: 2 },
      settled: { total: 3, found: 1, raised: 2 },
    });
  });

  it("marks a key entry that a triage call declined apart from raised ones, and doesn't count it as raised", async () => {
    const dir = makeRun({
      findings: [
        {
          id: "F-0001",
          file: "src/scheduling.ts",
          title: "Ignores the last completion",
          severity: "P3",
          verdict: "pending",
        },
        {
          id: "F-0002",
          file: "src/dates.ts",
          title: "Time zone accepts offsets",
          severity: "P3",
          verdict: "pending",
        },
      ],
      findingFields: {
        "F-0001": {
          unverifiedReason: "triage_declined",
          triageDecline: { basis: "cannot_happen", evidence: "src/scheduling.ts:9 guards it." },
        },
        "F-0002": { unverifiedReason: "below_verify_floor" },
      },
    });
    const report = await scoreRun(dir, key);
    const status = Object.fromEntries(report.entries.map((e) => [e.id, e.status]));
    expect(status).toEqual({ "K-01": "missed", "K-02": "triage_declined", "K-03": "raised" });
    expect(report.recall.P3).toEqual({ total: 2, found: 0, raised: 1 });
    expect(formatReport(report, key)).toMatch(/K-02\s+triage_declined/);
  });

  it("ranks each key bug in the verify batch order and in the final list, through its cluster representative", async () => {
    const dir = makeRun({
      findings: [
        { id: "F-0001", file: "src/a.ts", title: "Other P2", severity: "P2" },
        {
          id: "F-0002",
          file: "src/undo.ts",
          title: "Undo cluster rep, 500 after edit",
          severity: "P3",
        },
        {
          id: "F-0003",
          file: "src/undo.ts",
          title: "UNIQUE error after an edit",
          severity: "P3",
          duplicateOf: "F-0002",
        },
        { id: "F-0004", file: "src/b.ts", title: "Nit", severity: "nit" },
        {
          id: "F-0005",
          file: "src/scheduling.ts",
          title: "Ignores the last completion",
          severity: "P3",
          verdict: "disproved",
        },
      ],
      verifyBatches: [["F-0001"], ["F-0005", "F-0004"], ["F-0002"]],
    });
    const report = await scoreRun(dir, key);
    const k1 = report.entries.find((e) => e.id === "K-01");
    expect(k1).toMatchObject({ verifyRank: 4, finalRank: 2 });
    expect(report.entries.find((e) => e.id === "K-02")).toMatchObject({
      verifyRank: 2,
      finalRank: null,
    });
    expect(report.ranks).toEqual({
      verifyOrderLength: 4,
      finalListLength: 3,
      inTop10: 1,
      lastFoundRank: 2,
    });
  });

  it("ranks findings checked outside a batch and in the triage stages after the batches", async () => {
    const dir = makeRun({
      findings: [
        { id: "F-0001", file: "src/a.ts", title: "Other" },
        { id: "F-0002", file: "src/a.ts", title: "Other two" },
        { id: "F-0003", file: "src/undo.ts", title: "500 after an edit" },
      ],
      verifyBatches: [["F-0001"]],
      verifyOrder: ["F-0001", "F-0002"],
    });
    writeFileSync(
      join(dir, "rounds", "1", "triage-verify.json"),
      JSON.stringify([{ findingId: "F-0003" }]),
    );
    const report = await scoreRun(dir, key);
    expect(report.ranks.verifyOrderLength).toBe(3);
    expect(report.entries.find((e) => e.id === "K-01")?.verifyRank).toBe(3);
  });

  it("refuses labels that name a finding or a key entry that doesn't exist", async () => {
    const dir = makeRun({ findings: [{ id: "F-0001", file: "src/undo.ts", title: "500" }] });
    await expect(scoreRun(dir, key, { labels: { "F-0009": ["K-01"] } })).rejects.toThrow(
      /the run has no finding F-0009/,
    );
    await expect(scoreRun(dir, key, { labels: { "F-0001": ["K-99"] } })).rejects.toThrow(
      /the key has no entry K-99/,
    );
  });

  it("falls back to the order of verify.json when the run saved no batches", async () => {
    const dir = makeRun({
      findings: [
        { id: "F-0001", file: "src/undo.ts", title: "500 after an edit" },
        { id: "F-0002", file: "src/a.ts", title: "Other" },
      ],
      verifyOrder: ["F-0002", "F-0001"],
    });
    const report = await scoreRun(dir, key);
    expect(report.entries.find((e) => e.id === "K-01")?.verifyRank).toBe(2);
  });

  it("compares the best confirmed severity with the key's minimum and counts confirmed findings outside the key", async () => {
    const dir = makeRun({
      findings: [
        { id: "F-0001", file: "src/undo.ts", title: "500 after an edit", severity: "P3" },
        { id: "F-0002", file: "src/undo.ts", title: "UNIQUE error after an edit", severity: "nit" },
        { id: "F-0003", file: "src/dates.ts", title: "Time zone accepts offsets", severity: "P2" },
        { id: "F-0004", file: "src/a.ts", title: "Other", severity: "P3" },
        {
          id: "F-0005",
          file: "src/a.ts",
          title: "Other again",
          severity: "P3",
          duplicateOf: "F-0004",
        },
        { id: "F-0006", file: "src/b.ts", title: "Wrong", severity: "P2", verdict: "disproved" },
      ],
    });
    const report = await scoreRun(dir, key);
    expect(report.entries.find((e) => e.id === "K-01")).toMatchObject({
      severity: "P3",
      severityVerdict: "under",
    });
    expect(report.entries.find((e) => e.id === "K-03")).toMatchObject({
      severity: "P2",
      severityVerdict: "meets",
    });
    expect(report.entries.find((e) => e.id === "K-02")).toMatchObject({
      severity: null,
      severityVerdict: null,
    });
    expect(report.severityAccuracy).toEqual({ judged: 2, meets: 1, under: 1 });
    expect(report.outsideKey).toEqual({
      confirmed: 2,
      representatives: 1,
      bySeverity: { P3: 2 },
      ids: ["F-0004", "F-0005"],
    });
  });

  it("reports cost: weighted tokens with cache reads at a tenth, calls by role and by kind, and wall time", async () => {
    const dir = makeRun({
      findings: [],
      calls: [
        {
          key: "find-G01-claude",
          role: "reviewer",
          time: "2026-01-01T10:00:00.000Z",
          elapsedMs: 60_000,
          tokens: { fresh: 1000, cacheWrite: 0, cacheRead: 10_000, out: 100 },
        },
        {
          key: "find-flow-M1-claude",
          role: "reviewer",
          time: "2026-01-01T10:10:00.000Z",
          elapsedMs: 60_000,
          tokens: { fresh: 0, cacheWrite: 0, cacheRead: 0, out: 200 },
        },
        {
          key: "verify-F-0001",
          role: "disprover",
          time: "2026-01-01T10:20:00.000Z",
          round: 2,
          elapsedMs: 120_000,
          tokens: { fresh: 0, cacheWrite: 800, cacheRead: 0, out: 0 },
        },
      ],
    });
    const { cost } = await scoreRun(dir, key);
    expect(cost.weightedTokens).toBe(4500);
    expect(cost.calls).toBe(3);
    expect(cost.byRole).toEqual({
      reviewer: { calls: 2, weightedTokens: 3500 },
      disprover: { calls: 1, weightedTokens: 1000 },
    });
    expect(cost.byRound).toEqual({
      "1": { calls: 2, weightedTokens: 3500 },
      "2": { calls: 1, weightedTokens: 1000 },
    });
    expect(cost.byKind).toEqual({
      "find (group)": { calls: 1, weightedTokens: 2500 },
      "find (flow)": { calls: 1, weightedTokens: 1000 },
      verify: { calls: 1, weightedTokens: 1000 },
    });
    expect(cost.wallMinutes).toBe(20);
    expect(cost.agentMinutes).toBe(4);
  });

  it("counts each batch of the pattern sweep as a sweep call, and no verify call of the sweep's findings", async () => {
    const tokens = { fresh: 0, cacheWrite: 0, cacheRead: 0, out: 100 };
    const call = (k: string) => ({
      key: k,
      role: "sweeper" as const,
      time: "2026-01-01T10:00:00.000Z",
      elapsedMs: 60_000,
      tokens,
    });
    const dir = makeRun({
      findings: [],
      calls: [call("sweep"), call("sweep-1"), call("sweep-2"), call("cluster-sweep-verify-1")],
    });
    const { cost } = await scoreRun(dir, key);
    expect(cost.byKind).toEqual({
      sweep: { calls: 3, weightedTokens: 1500 },
      cluster: { calls: 1, weightedTokens: 500 },
    });
    expect(callKind("sweep-12")).toBe("sweep");
    expect(callKind("sweep-0a1b2c3d")).toBe("sweep");
    expect(callKind("sweep-verify-batch-0123abcd")).toBe("other");
  });

  describe("wall minutes", () => {
    const call = (time: string, startedAt?: string) => ({
      key: "find-G01-claude",
      role: "reviewer" as const,
      time,
      ...(startedAt ? { startedAt } : {}),
      tokens: { fresh: 1, cacheWrite: 0, cacheRead: 0, out: 0 },
    });

    it("leaves out a gap of more than 15 minutes between events while no call runs", async () => {
      const dir = makeRun({
        findings: [],
        calls: [
          call("2026-01-01T10:00:00.000Z"),
          call("2026-01-01T10:10:00.000Z"),
          // The run waited, paused, for most of a day before it went on.
          call("2026-01-01T22:00:00.000Z"),
          call("2026-01-01T22:05:00.000Z"),
        ],
      });
      expect((await scoreRun(dir, key)).cost.wallMinutes).toBe(15);
    });

    it("keeps a long quiet gap while a call runs", async () => {
      const dir = makeRun({
        findings: [],
        calls: [
          call("2026-01-01T10:00:00.000Z"),
          call("2026-01-01T10:45:00.000Z", "2026-01-01T10:05:00.000Z"),
        ],
      });
      expect((await scoreRun(dir, key)).cost.wallMinutes).toBe(45);
    });
  });

  it("credits one finding to every key entry that it matches", async () => {
    const both: AnswerKey = {
      case: "sample",
      entries: [
        key.entries[0]!,
        { ...key.entries[0]!, id: "K-09", match: { files: ["src/undo.ts"], all: [["edit"]] } },
      ],
    };
    const dir = makeRun({
      findings: [{ id: "F-0001", file: "src/undo.ts", title: "Undo returns 500 after an edit" }],
    });
    const report = await scoreRun(dir, both);
    expect(report.entries.map((e) => [e.id, e.status, e.findings])).toEqual([
      ["K-01", "found", ["F-0001"]],
      ["K-09", "found", ["F-0001"]],
    ]);
  });

  it("applies a person's labels over the automatic matches", async () => {
    const dir = makeRun({
      findings: [
        { id: "F-0001", file: "src/undo.ts", title: "500 after an edit" },
        { id: "F-0002", file: "src/elsewhere.ts", title: "Due date ignores history" },
      ],
    });
    const report = await scoreRun(dir, key, { labels: { "F-0001": [], "F-0002": ["K-02"] } });
    expect(report.entries.find((e) => e.id === "K-01")?.status).toBe("missed");
    expect(report.entries.find((e) => e.id === "K-02")).toMatchObject({
      status: "found",
      findings: ["F-0002"],
    });
  });

  it("keeps recall over settled entries apart from entries a person must still confirm", async () => {
    const dir = makeRun({
      findings: [{ id: "F-0001", file: "src/dates.ts", title: "Time zone accepts offsets" }],
    });
    const unsure: AnswerKey = {
      ...key,
      entries: key.entries.map((e) => (e.id === "K-03" ? { ...e, confirm: "Design choice?" } : e)),
    };
    const report = await scoreRun(dir, unsure);
    expect(report.recall.all).toEqual({ total: 3, found: 1, raised: 1 });
    expect(report.recall.settled).toEqual({ total: 2, found: 0, raised: 0 });
    expect(report.entries.find((e) => e.id === "K-03")?.confirm).toBe("Design choice?");
  });

  describe("the miss sort", () => {
    const entry = (id: string, file: string, start: number, areas?: string[]) => ({
      id,
      title: `Bug ${id}`,
      files: [file],
      symbol: "x",
      severity: "P3" as const,
      sources: ["hunt"],
      ...(areas ? { areas } : {}),
      match: {
        files: [file],
        all: [[`never-${id}`]],
        lines: [{ file, start, end: start + 1 }],
      },
    });
    const missKey: AnswerKey = {
      case: "sample",
      entries: [
        entry("M-01", "src/a.ts", 10, ["state"]),
        entry("M-02", "src/a.ts", 30, ["access"]),
        entry("M-03", "src/b.ts", 5, ["logic"]),
        entry("M-04", "src/c.ts", 2, ["errors"]),
        entry("M-05", "src/a.ts", 30),
      ],
    };
    const hunks = [
      { id: "G01-H01", file: "src/a.ts", start: 8, end: 12 },
      { id: "G01-H02", file: "src/a.ts", start: 28, end: 40 },
      { id: "G01-H03", file: "src/b.ts", start: 1, end: 9 },
      { id: "G01-H04", file: "src/c.ts", start: 1, end: 3 },
    ];

    it("sorts each missed entry by the ledger entries of the hunks its lines point to", async () => {
      const dir = makeRun({
        findings: [],
        hunks,
        ledger: [
          { hunkId: "G01-H01", verdict: "sound", reason: "Checked.", areas: ["state", "logic"] },
          { hunkId: "G01-H02", verdict: "sound", reason: "Checked.", areas: ["logic"] },
          { hunkId: "G01-H03", verdict: "missing", areas: [] },
          { hunkId: "G01-H04", verdict: "findings", areas: ["errors"] },
        ],
      });
      const report = await scoreRun(dir, missKey);
      const sorts = Object.fromEntries((report.misses ?? []).map((m) => [m.id, m.sort]));
      expect(sorts).toEqual({
        "M-01": "listed_and_sound",
        "M-02": "area_not_listed",
        "M-03": "no_ledger_entry",
        "M-04": "listed_other_findings",
        // An entry that names no area counts any listed area.
        "M-05": "listed_and_sound",
      });
      expect(report.misses?.find((m) => m.id === "M-02")?.hunks).toEqual([
        { round: 1, hunkId: "G01-H02", verdict: "sound", areas: ["logic"], reason: "Checked." },
      ]);
      const text = formatReport(report, missKey);
      expect(text).toContain(
        "Miss sort: 2 listed and marked sound, 1 area not listed, 1 no ledger entry, 1 listed with other findings",
      );
      expect(text).toContain("M-02 area not listed: G01-H02 sound [logic] Checked.");
    });

    it("keeps one reviewer's sound verdict on a listed area when another raised findings", async () => {
      const dir = makeRun({
        findings: [],
        hunks,
        ledger: [
          { hunkId: "G01-H01", verdict: "sound", reason: "Checked.", areas: ["state"] },
          { hunkId: "G01-H01", verdict: "findings", areas: ["logic"] },
        ],
      });
      const report = await scoreRun(dir, missKey);
      expect(report.misses?.find((m) => m.id === "M-01")?.sort).toBe("listed_and_sound");
    });

    it("reads each round's ledger against that round's hunks", async () => {
      const dir = makeRun({
        findings: [],
        hunks,
        ledger: [{ hunkId: "G01-H01", verdict: "missing", areas: [] }],
      });
      // Round 2 numbers its hunks from G01-H01 again, for other code.
      const round2 = join(dir, "rounds", "2");
      mkdirSync(round2);
      writeFileSync(
        join(round2, "groups.json"),
        JSON.stringify([
          {
            id: "G01",
            files: ["src/z.ts"],
            hunks: [{ id: "G01-H01", file: "src/z.ts", start: 1, end: 5 }],
          },
        ]),
      );
      writeFileSync(
        join(round2, "ledger.json"),
        JSON.stringify([
          {
            key: "G01-claude",
            vendor: "claude",
            groupId: "G01",
            entries: [
              {
                hunkId: "G01-H01",
                verdict: "sound",
                reason: "Fine.",
                areas: ["state"],
                reviewers: [],
                file: "src/z.ts",
              },
            ],
          },
        ]),
      );
      const report = await scoreRun(dir, missKey);
      const m01 = report.misses?.find((m) => m.id === "M-01");
      expect(m01?.sort).toBe("no_ledger_entry");
      expect(m01?.hunks).toEqual([
        { round: 1, hunkId: "G01-H01", verdict: "missing", areas: [], reason: "" },
      ]);
    });

    it("sorts a miss whose examined hunks state no area at all as unexamined areas", async () => {
      const dir = makeRun({
        findings: [],
        hunks,
        ledger: [
          { hunkId: "G01-H01", verdict: "sound", reason: "Checked.", areas: [] },
          { hunkId: "G01-H02", verdict: "sound", reason: "Checked.", areas: ["logic"] },
        ],
      });
      const report = await scoreRun(dir, missKey);
      const sorts = Object.fromEntries((report.misses ?? []).map((m) => [m.id, m.sort]));
      expect(sorts["M-01"]).toBe("unexamined_areas");
      expect(sorts["M-02"]).toBe("area_not_listed");
      expect(formatReport(report, missKey)).toContain("1 unexamined areas");
    });

    it("needs the areas of a key entry to be review area codes", () => {
      expect(() => checkKey(missKey)).not.toThrow();
      const bad = { ...missKey, entries: [{ ...missKey.entries[0]!, areas: ["security"] }] };
      expect(() => checkKey(bad)).toThrow(/review area codes/);
    });

    it("is left out for a run whose ledger records no areas", async () => {
      const dir = makeRun({
        findings: [],
        hunks,
        ledger: [{ hunkId: "G01-H01", verdict: "sound", reason: "Checked." }],
      });
      const report = await scoreRun(dir, missKey);
      expect(report.misses).toBeUndefined();
      expect(formatReport(report, missKey)).not.toContain("Miss sort");
    });
  });
});
