// The yield rules in a run: the find stage's focused reviewers and gated
// continuations, the sweep's patterns, and batched verification at the
// thorough depth.
import type { FileGroup, Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { ReviewOutputSchema, type VendorAdapter } from "../../src/core.js";
import { YIELD_QUESTIONS } from "../../src/prompts/templates.js";
import { mergeInto, runFind, runSweep, toCandidates } from "../../src/state/steps.js";
import { isBriefCall, isConversionCall, reviewText } from "./brief-reviewer.js";
import { makeRun } from "./harness.js";

function group(id: string, files: string[]): FileGroup {
  return {
    id,
    files,
    kind: "major",
    changedLines: 10,
    riskPath: false,
    hunks: files.map((file, i) => ({ id: `${id}-H0${i + 1}`, file, start: 1, end: 5 })),
    tier: "large",
    tierReason: "The run uses the large tier.",
  };
}

const groups = [
  group("G01", ["src/orders.ts"]),
  group("G02", ["tests/orders.test.ts"]),
  group("G03", ["Dockerfile", "README.md"]),
];

/** A reviewer finding with severity fields, as a reviewer sends it. */
const raw = (file: string, title: string, kind: string, reach = "unusual_input_or_timing") => ({
  title,
  file,
  lines: [1, 2],
  failure_case: "It fails.",
  category: "correctness",
  introduced: true,
  impact: "wrong_result",
  reach,
  kind,
});

interface Call {
  model: string | undefined;
  prompt: string;
  continued: boolean;
}

/**
 * A reviewer whose first pass finds a P3 product bug in `src/orders.ts`, a
 * P3 test gap in the test, and nothing in the Dockerfile group.
 */
function reviewer(calls: Call[], vendor: Vendor): VendorAdapter {
  const answer = (prompt: string, continued: boolean) => {
    if (continued) return { findings: [], ledger: [] };
    if (prompt.includes("file group G01")) {
      return { findings: [raw("src/orders.ts", "Totals skip refunds", "product_bug")], ledger: [] };
    }
    if (prompt.includes("file group G02")) {
      return {
        findings: [raw("tests/orders.test.ts", "The total test checks nothing", "test_gap")],
        ledger: [],
      };
    }
    return { findings: [], ledger: [] };
  };
  const call =
    (resumed: boolean) =>
    async (request: { prompt: string; model?: string; sessionId?: string }) => {
      // Ledger follow-ups resume the session too; only "Keep reviewing" continues.
      const continued = request.prompt.startsWith("Keep reviewing");
      calls.push({ model: request.model, prompt: request.prompt, continued });
      const group = /file group (G\d+)/.exec(request.prompt)?.[1] ?? "";
      // A Claude reviewer of a product code group takes the brief: a prose
      // review that finds nothing, and its conversion.
      const output = isBriefCall(request)
        ? reviewText([])
        : isConversionCall(request)
          ? { findings: [], ledger: [] }
          : ReviewOutputSchema.parse(answer(request.prompt, continued || resumed));
      return {
        output,
        model: request.model ?? vendor,
        sessionId: resumed ? request.sessionId : `session ${group}`,
        tokens: { in: 1, out: 1 },
        usage: [],
        premiumRequests: 0,
        costEstimate: 0,
      };
    };
  return {
    vendor,
    review: call(false),
    continueReview: call(true),
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

/**
 * Runs the find stage with one reviewer of `vendor`. The structured finder's
 * mechanics (the full brief, ledgers, and continuations) apply to a Codex
 * reviewer; a Claude reviewer takes them only for a focused-question group.
 */
async function find(request: Record<string, unknown> = {}, vendor: Vendor = "codex") {
  const calls: Call[] = [];
  const { ctx } = await makeRun({
    adapters: { [vendor]: reviewer(calls, vendor) },
    request: { modelTier: "large", continuationCap: 1, ...request },
  });
  ctx.state.round = 1;
  ctx.state.roles.reviewer = [vendor];
  const out = await runFind(ctx, groups);
  const first = (id: string) =>
    calls.find((c) => !c.continued && c.prompt.includes(`file group ${id}`));
  const task = (id: string) => out.tasks.find((t) => t.groupId === id);
  return { calls, first, task };
}

describe("a group of only tests, config, or docs", () => {
  it("gets a medium-tier reviewer with one focused question at the thorough depth", async () => {
    const { first } = await find({}, "claude");
    expect(first("G02")?.model).toBe("claude-sonnet-5-5");
    expect(first("G02")?.prompt).toContain(YIELD_QUESTIONS.test);
    expect(first("G02")?.prompt).not.toContain("Cover every area");
    expect(first("G03")?.model).toBe("claude-sonnet-5-5");
    expect(first("G03")?.prompt).toContain(YIELD_QUESTIONS.config);
    expect(first("G03")?.prompt).toContain(YIELD_QUESTIONS.doc);
  });

  it("leaves a product code group with the full brief at its own tier", async () => {
    const { first } = await find();
    expect(first("G01")?.model).toBe("gpt-6.1-sol");
    expect(first("G01")?.prompt).toContain("Cover every area");
  });

  it("keeps the full brief and the group's tier when the request turns the rule off", async () => {
    const { first } = await find({ yieldRules: { lowYieldGroups: false } });
    expect(first("G02")?.model).toBe("gpt-6.1-sol");
    expect(first("G02")?.prompt).toContain("Cover every area");
  });

  it("keeps the full brief at the standard depth", async () => {
    const { first } = await find({ depth: "standard" });
    expect(first("G02")?.prompt).not.toContain(YIELD_QUESTIONS.test);
  });
});

describe("continuations", () => {
  it("run only for a group whose first pass found a product bug at P3 or above", async () => {
    const { calls, task } = await find();
    const continued = calls.filter((c) => c.continued).length;
    expect(continued).toBe(1);
    expect(task("G01")?.continuation).toEqual({ calls: 1 });
    expect(task("G02")?.continuation).toEqual({
      calls: 0,
      skipped:
        "The first pass found 1 finding, not a product bug at P3 or above, so the reviewer didn't continue.",
    });
    expect(task("G03")?.continuation?.skipped).toMatch(/found no product bug/);
  });

  it("run for every group when the request turns the rule off", async () => {
    const { calls, task } = await find({ yieldRules: { continuations: false } });
    expect(calls.filter((c) => c.continued)).toHaveLength(3);
    expect(task("G02")?.continuation).toEqual({ calls: 1 });
  });
});

/** A sweeper that records its prompts and finds nothing. */
function sweeper(prompts: string[]): VendorAdapter {
  return {
    vendor: "codex" as Vendor,
    sweep: async (request: { prompt: string; model?: string }) => {
      prompts.push(request.prompt);
      return {
        output: { findings: [] },
        model: request.model ?? "codex",
        sessionId: null,
        tokens: { in: 1, out: 1 },
        usage: [],
        premiumRequests: 0,
        costEstimate: 0,
      };
    },
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

/** A run with one confirmed finding of this round per entry of `confirmed`. */
async function sweep(
  confirmed: Array<{ title: string; reach: string; kind: string }>,
  request: Record<string, unknown> = {},
) {
  const prompts: string[] = [];
  const { ctx } = await makeRun({ adapters: { codex: sweeper(prompts) }, request });
  ctx.state.round = 1;
  ctx.state.roles.reviewer = ["codex"];
  const raws = confirmed.map((c, i) => ({
    finding: ReviewOutputSchema.parse({
      findings: [
        { ...raw("shop/cart.py", c.title, c.kind, c.reach), lines: [i * 10 + 1, i * 10 + 2] },
      ],
    }).findings[0]!,
    vendor: "claude" as const,
    model: "claude",
    groupId: null,
  }));
  await mergeInto(ctx, await toCandidates(ctx, raws, "reviewer", []), "merge");
  for (const f of ctx.findings) {
    await ctx.setVerdict(
      f,
      "confirmed",
      { kind: "agent", vendor: "codex", role: "disprover" },
      "Seen.",
    );
  }
  const out = await runSweep(ctx, []);
  const saved = await ctx.store.readJson(ctx.store.roundFile(1, "sweep"));
  return { prompts, out, saved, ctx };
}

describe("the sweep", () => {
  const p3 = {
    title: "Totals skip refunds",
    reach: "unusual_input_or_timing",
    kind: "product_bug",
  };
  const nit = { title: "Totals log twice", reach: "default_path", kind: "maintainability" };
  const gap = { title: "The total test checks nothing", reach: "default_path", kind: "test_gap" };

  it("takes only product bugs at P3 or above as patterns", async () => {
    const { prompts } = await sweep([p3, nit, gap]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(p3.title);
    expect(prompts[0]).not.toContain(nit.title);
    expect(prompts[0]).not.toContain(gap.title);
  });

  it("takes a confirmed P3 product bug below the verification floor as a pattern", async () => {
    const { prompts, ctx } = await sweep([p3], { verifyFloor: "P2" });
    expect(ctx.findings[0]).toMatchObject({ severity: "P3", verdict: "confirmed" });
    expect(ctx.findings[0]?.floorBypassReason).toBeUndefined();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(p3.title);
  });

  it("is skipped, with the reason saved, when no product bug at P3 or above was confirmed", async () => {
    const { prompts, out, saved } = await sweep([nit, gap]);
    expect(prompts).toHaveLength(0);
    expect(out).toBeNull();
    expect(saved).toEqual({
      skipped: true,
      reason:
        "This round confirmed 2 findings, none a product bug at P3 or above, so the sweep had no pattern (yield rules).",
    });
  });

  it("takes every confirmed finding when the request turns the rule off", async () => {
    const { prompts } = await sweep([nit, gap], { yieldRules: { sweep: false } });
    expect(prompts[0]).toContain(nit.title);
    expect(prompts[0]).toContain(gap.title);
  });
});
