// The second finder pass (`finderPasses: 2`): a second,
// independent reviewer call per file group under the other finder template,
// with its own keys, continuations, and ledger, whose findings go through the
// same merge as every other reviewer's.
import { readFileSync, readdirSync, rmSync } from "node:fs";
import type { FileGroup, Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { ReviewOutputSchema, type VendorAdapter } from "../../src/core.js";
import { runFind, runMerge } from "../../src/state/steps.js";
import { makeRun } from "./harness.js";

const group: FileGroup = {
  id: "G01",
  files: ["src/orders.ts"],
  kind: "minor",
  changedLines: 20,
  riskPath: false,
  hunks: [
    { id: "G01-H01", file: "src/orders.ts", start: 1, end: 5 },
    { id: "G01-H02", file: "src/orders.ts", start: 20, end: 30 },
    { id: "G01-H03", file: "src/orders.ts", start: 40, end: 45 },
  ],
  tier: "large",
  tierReason: "The run uses the large tier.",
};

const bug = (title: string, lines: [number, number]) => ({
  title,
  file: "src/orders.ts",
  lines,
  failure_case: `${title} for an empty cart.`,
  category: "logic",
  introduced: true,
  impact: "wrong_result",
  reach: "unusual_input_or_timing",
  kind: "product_bug",
});

interface Call {
  method: "review" | "continueReview";
  prompt: string;
}

type Answer = (prompt: string) => {
  findings: ReturnType<typeof bug>[];
  ledger: { hunkId: string; verdict: string; reason: string }[];
};

const isChecklist = (prompt: string) => prompt.includes("## Checklist");

/**
 * A reviewer that answers each first call with `answer`, chosen by the
 * prompt, and each continuation with nothing.
 */
function reviewer(calls: Call[], answer: Answer): VendorAdapter {
  const reply = (output: unknown, request: { model?: string }, session: string) => ({
    output: ReviewOutputSchema.parse(output),
    model: request.model ?? "claude",
    sessionId: session,
    tokens: { in: 1, out: 1 },
    usage: [],
    premiumRequests: 0,
    costEstimate: 0,
  });
  return {
    vendor: "claude" as Vendor,
    review: async (request: { prompt: string; systemPrompt?: string; model?: string }) => {
      // A Claude reviewer's method arrives as its system prompt.
      const prompt = [request.systemPrompt, request.prompt].filter(Boolean).join("\n");
      calls.push({ method: "review", prompt });
      return reply(answer(prompt), request, `session-${calls.length}`);
    },
    continueReview: async (request: { prompt: string; model?: string; sessionId?: string }) => {
      calls.push({ method: "continueReview", prompt: request.prompt });
      return reply({ findings: [], ledger: [] }, request, request.sessionId ?? "");
    },
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

/** Pass one (current) finds the NaN total; the checklist pass finds it again and a refund bug. */
const twoReports: Answer = (prompt) =>
  isChecklist(prompt)
    ? {
        findings: [bug("Empty cart totals NaN", [1, 2]), bug("Refunds count twice", [40, 41])],
        ledger: [
          { hunkId: "G01-H01", verdict: "findings", reason: "" },
          { hunkId: "G01-H02", verdict: "sound", reason: "Checked." },
          { hunkId: "G01-H03", verdict: "findings", reason: "" },
        ],
      }
    : {
        findings: [bug("Empty cart totals NaN", [1, 2])],
        ledger: [
          { hunkId: "G01-H01", verdict: "findings", reason: "" },
          { hunkId: "G01-H02", verdict: "sound", reason: "Checked." },
        ],
      };

async function setup(request: Record<string, unknown>, answer: Answer = twoReports) {
  const calls: Call[] = [];
  const made = await makeRun({
    adapters: { claude: reviewer(calls, answer) },
    request: {
      depth: "standard",
      modelTier: "large",
      continuationCap: 0,
      finderTemplate: "current",
      ...request,
    },
  });
  const { ctx } = made;
  ctx.state.round = 1;
  ctx.state.roles.reviewer = ["claude"];
  return { ctx, calls };
}

function callFiles(ctx: Awaited<ReturnType<typeof setup>>["ctx"]): string[] {
  return readdirSync(ctx.store.path("rounds/1/calls"))
    .filter((n) => n.endsWith(".json"))
    .sort();
}

function hunkOrder(prompt: string): string[] {
  return [...prompt.matchAll(/^- (G01-H0\d):/gm)].map((m) => m[1] as string);
}

describe("one finder pass, the default", () => {
  it("makes one call per group under the same key as before", async () => {
    const { ctx, calls } = await setup({});
    const out = await runFind(ctx, [group]);
    expect(calls.map((c) => c.method)).toEqual(["review"]);
    expect(callFiles(ctx)).toEqual(["find-G01-claude.json"]);
    expect(out.tasks.map((t) => t.key)).toEqual(["G01-claude"]);
    expect(ctx.state.tasks?.map((t) => t.key)).toEqual(["find-G01-claude"]);
  });
});

describe("two finder passes", () => {
  it("makes a second call per group with its own key, the other template, and the hunks reversed", async () => {
    const { ctx, calls } = await setup({ finderPasses: 2 });
    const out = await runFind(ctx, [group]);
    expect(calls.map((c) => c.method)).toEqual(["review", "review"]);
    expect(callFiles(ctx)).toEqual(["find-G01-claude-pass2.json", "find-G01-claude.json"]);
    expect(out.tasks.map((t) => t.key)).toEqual(["G01-claude", "G01-claude-pass2"]);
    expect(ctx.state.tasks?.map((t) => t.key)).toEqual([
      "find-G01-claude",
      "find-G01-claude-pass2",
    ]);
    const first = readFileSync(ctx.store.path("rounds/1/calls/find-G01-claude.prompt.txt"), "utf8");
    const second = readFileSync(
      ctx.store.path("rounds/1/calls/find-G01-claude-pass2.prompt.txt"),
      "utf8",
    );
    // The run's template is `current`, so the second pass gets the checklist.
    expect(isChecklist(first)).toBe(false);
    expect(isChecklist(second)).toBe(true);
    expect(hunkOrder(first).slice(0, 3)).toEqual(["G01-H01", "G01-H02", "G01-H03"]);
    expect(hunkOrder(second).slice(0, 3)).toEqual(["G01-H03", "G01-H02", "G01-H01"]);
  });

  it("gives a run under the checklist template a second pass under the current one", async () => {
    const { ctx } = await setup({ finderPasses: 2, finderTemplate: "checklist" });
    await runFind(ctx, [group]);
    const first = readFileSync(ctx.store.path("rounds/1/calls/find-G01-claude.prompt.txt"), "utf8");
    const second = readFileSync(
      ctx.store.path("rounds/1/calls/find-G01-claude-pass2.prompt.txt"),
      "utf8",
    );
    expect(isChecklist(first)).toBe(true);
    expect(isChecklist(second)).toBe(false);
  });

  it("keeps a ledger for each pass, in the order of the group's hunks", async () => {
    const { ctx } = await setup({ finderPasses: 2 });
    const out = await runFind(ctx, [group]);
    const verdicts = out.tasks.map((t) => t.ledger.entries.map((e) => [e.hunkId, e.verdict]));
    expect(verdicts).toEqual([
      [
        ["G01-H01", "findings"],
        ["G01-H02", "sound"],
        ["G01-H03", "missing"],
      ],
      [
        ["G01-H01", "findings"],
        ["G01-H02", "sound"],
        ["G01-H03", "findings"],
      ],
    ]);
    const saved = JSON.parse(readFileSync(ctx.store.path("rounds/1/ledger.json"), "utf8"));
    expect(saved.map((l: { key: string }) => l.key)).toEqual(["G01-claude", "G01-claude-pass2"]);
  });

  it("gives each pass its own continuations", async () => {
    const { ctx, calls } = await setup({ finderPasses: 2, continuationCap: 1 });
    await runFind(ctx, [group]);
    expect(calls.filter((c) => c.method === "continueReview")).toHaveLength(2);
    expect(callFiles(ctx)).toEqual([
      "find-G01-claude-more1.json",
      "find-G01-claude-pass2-more1.json",
      "find-G01-claude-pass2.json",
      "find-G01-claude.json",
    ]);
  });

  it("merges both passes' findings, so a bug both passes report becomes one finding", async () => {
    const { ctx } = await setup({ finderPasses: 2 });
    const find = await runFind(ctx, [group]);
    const merge = await runMerge(ctx, find, [group]);
    expect(ctx.findings.map((f) => f.title).sort()).toEqual([
      "Empty cart totals NaN",
      "Refunds count twice",
    ]);
    expect(merge.created).toHaveLength(2);
    expect(merge.duplicates).toHaveLength(1);
    // One reviewer raised two distinct issues; its second report of the
    // first is no second issue and no overlap between reviewers.
    expect(merge.raisedByVendor).toEqual({ claude: 2 });
    expect(merge.overlapRate).toBe(0);
  });

  it("replays both passes on a resume and repeats no call", async () => {
    const { ctx, calls } = await setup({ finderPasses: 2, continuationCap: 1 });
    await runFind(ctx, [group]);
    expect(calls).toHaveLength(4);
    // A crash after the first pass's calls and before the second's.
    rmSync(ctx.store.path("rounds/1/find.json"));
    rmSync(ctx.store.path("rounds/1/calls/find-G01-claude-pass2.json"));
    rmSync(ctx.store.path("rounds/1/calls/find-G01-claude-pass2-more1.json"));
    const resumed = await runFind(ctx, [group]);
    expect(calls).toHaveLength(6);
    expect(calls.slice(4).map((c) => c.method)).toEqual(["review", "continueReview"]);
    expect(isChecklist(calls[4]?.prompt ?? "")).toBe(true);
    expect(resumed.tasks.map((t) => t.findings.length)).toEqual([1, 2]);
    // A crash after both passes, before the find file.
    rmSync(ctx.store.path("rounds/1/find.json"));
    const again = await runFind(ctx, [group]);
    expect(calls).toHaveLength(6);
    expect(again.tasks.map((t) => t.key)).toEqual(["G01-claude", "G01-claude-pass2"]);
  });
});
