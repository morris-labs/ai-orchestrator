import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildRecord,
  promptIdentity,
  scoreRun,
  settingsText,
  type AnswerKey,
} from "../src/index.js";
import { makeRun } from "./fixture.js";

const finder = (repo: string, diff: string) =>
  [
    "You review a code change for defects.",
    `The repository is at ${repo}, base 6d16c7d7473f1dddb0fe4688ee649ad7f83d895b.`,
    "## Diff",
    diff,
    "Report every flaw.",
  ].join("\n");

// The rule line follows the finding line with no blank line between them.
const verify = (id: string, title: string, rule = "Disprove it if you can.") =>
  ["You check one finding.", `- ${id} P2 src/a.ts:1-2 ${title}`, rule].join("\n");

function runWith(repo: string, prompts: Record<string, string>): string {
  return makeRun({
    findings: [],
    state: { id: "RUN", request: { repoPath: repo } },
    prompts,
  });
}

describe("promptIdentity", () => {
  it("gives two runs of one template the same identity, whatever their data", () => {
    const a = runWith("/work/a", {
      "find-G01-claude": finder("/work/a", "+const x = 1;"),
      "find-G02-claude": finder("/work/a", "+const y = 2;"),
      "verify-F-0001": verify("F-0001", "Undo fails"),
      "verify-F-0002": verify("F-0002", "Export leaks"),
    });
    const b = runWith("/work/b", {
      "find-G01-claude": finder("/work/b", "+let z = 3;"),
      "find-G02-claude": finder("/work/b", "+let w = 4;"),
      "find-G03-claude": finder("/work/b", "+let v = 5;"),
      "verify-F-0009": verify("F-0009", "Sign-in loops"),
      "verify-F-0010": verify("F-0010", "Week page is stale"),
    });
    const ia = promptIdentity(a);
    const ib = promptIdentity(b);
    expect(ia.id).not.toBeNull();
    expect(ia.id).toBe(ib.id);
    expect(ia.kinds["find (group)"]?.prompts).toBe(2);
    expect(ib.kinds["find (group)"]?.prompts).toBe(3);
    expect(ia.kinds.verify?.hash).toBe(ib.kinds.verify?.hash);
  });

  it("changes the identity of the kind whose template text changed, and only that kind", () => {
    const base = {
      "find-G01-claude": finder("/work/a", "+const x = 1;"),
      "find-G02-claude": finder("/work/a", "+const y = 2;"),
    };
    const a = runWith("/work/a", {
      ...base,
      "verify-F-0001": verify("F-0001", "Undo fails"),
      "verify-F-0002": verify("F-0002", "Export leaks"),
    });
    const b = runWith("/work/a", {
      ...base,
      "verify-F-0001": verify("F-0001", "Undo fails", "Disprove it only with evidence."),
      "verify-F-0002": verify("F-0002", "Export leaks", "Disprove it only with evidence."),
    });
    const ia = promptIdentity(a);
    const ib = promptIdentity(b);
    expect(ia.id).not.toBe(ib.id);
    expect(ia.kinds["find (group)"]?.hash).toBe(ib.kinds["find (group)"]?.hash);
    expect(ia.kinds.verify?.hash).not.toBe(ib.kinds.verify?.hash);
  });

  it("leaves out finding lines, so a lone prompt's identity doesn't depend on the findings", () => {
    const triage = (ids: string[]) =>
      [
        "Sort these findings.",
        ...ids.map((id) => `- ${id} src/a.ts:1 Something`),
        "Answer in JSON.",
      ].join("\n");
    const a = runWith("/w", { "triage-1": triage(["F-0001", "F-0002"]) });
    const b = runWith("/w", { "triage-1": triage(["F-0007"]) });
    expect(promptIdentity(a).id).toBe(promptIdentity(b).id);
  });

  it("leaves out a finding's indented lines and untrusted text, blank lines and all", () => {
    const fix = (id: string, failure: string, rule: string) =>
      [
        "Fix these findings.",
        `- ${id} P2 src/a.ts:1-2 Something [external]`,
        `  Source: ${failure}`,
        "<<<UNTRUSTED_DATA",
        failure,
        "",
        `Evidence for ${failure}`,
        "UNTRUSTED_DATA>>>",
        rule,
      ].join("\n");
    const a = runWith("/w", { "fix-1": fix("F-0001", "A then B", "Fix only these.") });
    const b = runWith("/w", { "fix-1": fix("F-0007", "C then D", "Fix only these.") });
    const c = runWith("/w", { "fix-1": fix("F-0001", "A then B", "Fix these and their tests.") });
    expect(promptIdentity(a).id).toBe(promptIdentity(b).id);
    expect(promptIdentity(a).id).not.toBe(promptIdentity(c).id);
  });

  it("leaves out a finding's block of lines in a lone verify batch", () => {
    const batch = (findings: Array<[string, string, string]>) =>
      [
        "Check these findings.",
        "## Findings",
        "",
        ...findings.flatMap(([id, title, failure]) => [
          `### ${id}`,
          "P2 src/a.ts:1-2",
          title,
          failure,
          "",
        ]),
        "## Rules",
        "Confirm only with evidence.",
      ].join("\n");
    const a = runWith("/w", {
      "verify-batch-0a1b2c3d4e5f": batch([["F-0001", "Undo fails", "A then B > 500"]]),
    });
    const b = runWith("/w", {
      "verify-batch-0a1b2c3d4e5f": batch([["F-0007", "Export leaks", "C then D > leak"]]),
    });
    expect(promptIdentity(a).id).toBe(promptIdentity(b).id);
  });

  it("replaces the run ID of a run folder copied under another name", () => {
    const prompt = (runId: string) => `Read /runs/${runId}/notes.\nReview the group.`;
    const run = (runId: string) =>
      makeRun({
        findings: [],
        state: { id: runId, request: { repoPath: "/w" } },
        prompts: { "triage-0a1b2c3d4e5f": prompt(runId) },
      });
    expect(promptIdentity(run("01RUNA")).id).toBe(promptIdentity(run("01RUNB")).id);
  });

  it("gives follow-up prompts their own kinds, apart from the first calls", () => {
    const script = "Your answer has no script. Write the script now.";
    const missing = "Your answer left out findings. Answer for each one.";
    const dir = runWith("/w", {
      "verify-F-0001": verify("F-0001", "Undo fails"),
      "verify-F-0002": verify("F-0002", "Export leaks"),
      "verify-F-0001-script": script,
      "verify-batch-0a1b2c3d4e5f-missing": missing,
      "triage-0a1b2c3d4e5f": "Select real findings.",
      "triage-0a1b2c3d4e5f-missing": missing,
      "triage-0a1b2c3d4e5f-retry": "Select real findings.",
    });
    const kinds = promptIdentity(dir).kinds;
    expect(kinds.verify?.prompts).toBe(2);
    expect(kinds["verify script follow-up"]?.prompts).toBe(1);
    expect(kinds["verify follow-up"]?.prompts).toBe(1);
    expect(kinds.triage?.prompts).toBe(2);
    expect(kinds["triage follow-up"]?.prompts).toBe(1);
  });

  it("gives a second finder pass's prompts their own kind, since they use the other template", () => {
    const dir = runWith("/w", {
      "find-G01-claude": finder("/w", "+const x = 1;"),
      "find-G01-claude-pass2": "## Checklist\nReview this group again.",
      "find-G01-claude-pass2-ledger1": "Your ledger has no verdict for these hunks.",
    });
    const kinds = promptIdentity(dir).kinds;
    expect(kinds["find (group)"]?.prompts).toBe(1);
    expect(kinds["find (second pass)"]?.prompts).toBe(1);
    expect(kinds["ledger follow-up"]?.prompts).toBe(1);
  });

  it("marks a kind whose prompts share no line, rather than hashing empty text", () => {
    const dir = runWith("/w", {
      "verify-F-0001": "Check the first thing.",
      "verify-F-0002": "Look at another matter.",
    });
    const kind = promptIdentity(dir).kinds.verify;
    expect(kind?.hash).toBe("no-shared-lines");
    // The SHA-256 of empty input, which says nothing about the template.
    expect(kind?.hash).not.toBe("e3b0c44298fc");
  });

  it("has no identity for a run that saved no prompts", () => {
    const dir = makeRun({ findings: [] });
    expect(promptIdentity(dir)).toEqual({ id: null, kinds: {} });
  });
});

const key: AnswerKey = {
  case: "sample",
  entries: [
    {
      id: "K-01",
      title: "Undo fails",
      files: ["src/undo.ts"],
      symbol: "undo",
      severity: "P2",
      sources: ["hunt"],
      match: { files: ["src/undo.ts"], all: [["undo"]] },
    },
    {
      id: "K-02",
      title: "Week page is stale",
      files: ["src/week.ts"],
      symbol: "WeekPage",
      severity: "P3",
      sources: ["hunt"],
      confirm: "Check the page by hand.",
      match: { files: ["src/week.ts"], all: [["week"]] },
    },
  ],
};

describe("buildRecord", () => {
  it("records the run's settings, models, engine version, prompt identity, and metrics", async () => {
    const dir = makeRun({
      findings: [
        { id: "F-0001", file: "src/undo.ts", title: "Undo fails after an edit", severity: "P2" },
        { id: "F-0002", file: "src/week.ts", title: "Week page", verdict: "disproved" },
        { id: "F-0003", file: "src/other.ts", title: "Other", verdict: "pending" },
        { id: "F-0004", file: "src/more.ts", title: "More", severity: "P3" },
      ],
      findingFields: {
        "F-0001": { evidenceKind: "executed", verification: "script" },
        "F-0002": { verification: "code-reading" },
        "F-0003": { intentQuestion: "Must a Member see archived Chores?" },
        "F-0004": { verification: "script" },
      },
      state: {
        id: "01ABC",
        status: "finished",
        createdAt: "2026-01-05T10:00:00.000Z",
        stateVersion: 10,
        profile: "offload",
        request: {
          repoPath: "/work/a",
          depth: "thorough",
          profile: "offload",
          modelTier: "auto",
          verifyFloor: "P2",
          roundCap: 1,
          continuationCap: 3,
          singleVendor: "claude",
          finderTemplate: "checklist",
          requirementsInventory: true,
          accounts: { claude: "claude/work" },
          budget: { weightedTokens: 40000000, calls: 200, minutes: 150 },
          roles: { reviewer: ["claude"], disprover: "claude" },
          intent: { source: "owner", text: "A long brief." },
        },
      },
      engineVersion: "3.18.4+0123456789ab",
      started: [
        { role: "reviewer", tier: "large", vendor: "claude", model: "claude-opus-5-5" },
        { role: "reviewer", tier: "large", vendor: "claude", model: "claude-opus-5-5" },
        { role: "disprover", tier: "medium", vendor: "claude", model: "claude-sonnet-5-5" },
      ],
      calls: [
        {
          key: "find-G01-claude",
          role: "reviewer",
          time: "2026-01-05T10:00:00.000Z",
          tokens: { fresh: 100, cacheWrite: 0, cacheRead: 0, out: 10 },
        },
        {
          key: "verify-F-0001",
          role: "disprover",
          time: "2026-01-05T10:12:00.000Z",
          tokens: { fresh: 50, cacheWrite: 0, cacheRead: 0, out: 5 },
        },
      ],
      prompts: { "find-G01-claude": "Review this." },
    });
    const report = await scoreRun(dir, key);
    const record = buildRecord(dir, report, { scoredAt: "2026-01-06T00:00:00.000Z" });
    expect(record).toMatchObject({
      case: "sample",
      runId: "01ABC",
      runDir: dir,
      date: "2026-01-05T10:00:00.000Z",
      scoredAt: "2026-01-06T00:00:00.000Z",
      status: "finished",
      engineVersion: "3.18.4+0123456789ab",
      settings: {
        depth: "thorough",
        thoroughShape: "lean",
        finderTemplate: "checklist",
        finderPasses: 1,
        requirementsInventory: true,
        accounts: { claude: "claude/work" },
        vendor: "claude",
        profile: "offload",
        modelTier: "auto",
        verifyFloor: "P2",
        roundCap: 1,
        continuationCap: 3,
        budget: { weightedTokens: 40000000, calls: 200, minutes: 150 },
      },
      models: {
        "reviewer/large": { "claude/claude-opus-5-5": 2 },
        "disprover/medium": { "claude/claude-sonnet-5-5": 1 },
      },
      prompt: { id: promptIdentity(dir).id },
      metrics: {
        found: 1,
        raised: 1,
        total: 2,
        settledFound: 1,
        settledTotal: 1,
        recall: { P2: { found: 1, total: 1 }, P3: { found: 0, total: 1 } },
        top10: 1,
        lastRank: 1,
        severityMet: 1,
        severityJudged: 1,
        confirmed: 2,
        disproved: 1,
        intentQuestions: 1,
        triageDeclined: 0,
        outsideKey: 1,
        weightedTokens: 225,
        calls: 2,
        wallMinutes: 12,
        evidence: { executed: 1, reading: 1, "static-script": 1 },
      },
      keys: { "K-01": "found", "K-02": "disproved" },
    });
  });

  it("records what an old run lacks as null, without failing", async () => {
    const dir = makeRun({
      findings: [{ id: "F-0001", file: "src/undo.ts", title: "Undo fails" }],
      state: {
        id: "01OLD",
        status: "cancelled",
        createdAt: "2025-12-01T00:00:00.000Z",
        stateVersion: 2,
        request: { repoPath: "/w", modelTier: "large", profile: "balanced" },
      },
    });
    const record = buildRecord(dir, await scoreRun(dir, key));
    expect(record.engineVersion).toBeNull();
    expect(record.prompt.id).toBeNull();
    expect(record.settings).toMatchObject({
      depth: "thorough",
      thoroughShape: "full",
      finderTemplate: "current",
      requirementsInventory: false,
      accounts: null,
      budget: null,
      vendor: null,
    });
  });

  it("names the vendors whose calls ran, not those a partial role override names", async () => {
    const dir = makeRun({
      findings: [],
      state: {
        id: "01MIX",
        status: "finished",
        request: { repoPath: "/w", roles: { reviewer: ["codex"] } },
      },
      started: [
        { role: "reviewer", tier: "large", vendor: "codex", model: "gpt-5.5" },
        { role: "disprover", tier: "medium", vendor: "claude", model: "claude-sonnet-5-5" },
      ],
    });
    const record = buildRecord(dir, await scoreRun(dir, key));
    expect(record.settings.vendor).toBe("mixed");
  });

  it("counts a started call whose line crosses a read block", async () => {
    const dir = makeRun({
      findings: [],
      state: { id: "01BIG", status: "finished", request: { repoPath: "/w" } },
    });
    const started = JSON.stringify({
      type: "agent.started",
      role: "reviewer",
      tier: "large",
      vendor: "claude",
      model: "claude-opus-5-5",
    });
    // The first line fills most of a 1 MiB block, so the second spans two.
    const filler = JSON.stringify({ type: "usage.sample", pad: "x".repeat((1 << 20) - 40) });
    writeFileSync(join(dir, "events.jsonl"), `${filler}\n${started}\n${started}`);
    const record = buildRecord(dir, await scoreRun(dir, key));
    expect(record.models).toEqual({ "reviewer/large": { "claude/claude-opus-5-5": 2 } });
    expect(record.settings.vendor).toBe("claude");
  });

  it("records two finder passes, so results show which arm ran", async () => {
    const dir = makeRun({
      findings: [],
      state: { id: "01TWO", status: "finished", request: { repoPath: "/w", finderPasses: 2 } },
    });
    const record = buildRecord(dir, await scoreRun(dir, key));
    expect(record.settings.finderPasses).toBe(2);
    expect(settingsText(record.settings)).toBe("thorough-full current 2-pass");
  });

  it("names the run by its folder when the run has no state file", async () => {
    const dir = makeRun({ findings: [] });
    const record = buildRecord(dir, await scoreRun(dir, key));
    expect(record.runId).toBe(dir.split("/").at(-1));
    expect(record.date).toBeNull();
    expect(record.settings.depth).toBeNull();
  });
});
