// The lean shape of a thorough run: the checklist finder template by
// default, the large tier for reviewers and medium for disprovers,
// continuations only while a reviewer still finds P3 or worse, and P3
// findings below the P2 floor sent to one triage call.
import { readFileSync } from "node:fs";
import { FindingInputSchema, type FileGroup, type Finding, type Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { ReviewOutputSchema, type VendorAdapter } from "../../src/core.js";
import { runFind, syncFloorLabels, triageBelowFloor } from "../../src/state/steps.js";
import { makeRun } from "./harness.js";

const group: FileGroup = {
  id: "G01",
  files: ["src/orders.ts"],
  kind: "major",
  changedLines: 20,
  riskPath: false,
  hunks: [
    { id: "G01-H01", file: "src/orders.ts", start: 1, end: 5 },
    { id: "G01-H02", file: "src/orders.ts", start: 20, end: 30 },
  ],
  tier: "medium",
  tierReason: "src/orders.ts: changes code",
};

/** A finding as a checklist reviewer sends it; the engine computes its label from the fields. */
const flaw = (title: string, reach = "unusual_input_or_timing", kind = "product_bug") => ({
  title,
  file: "src/orders.ts",
  lines: [1, 2],
  failure_case: `${title}: an empty cart, then checkout.`,
  category: "logic",
  introduced: true,
  impact: kind === "product_bug" ? "wrong_result" : "no_user_effect",
  reach,
  kind,
});

/** A reviewer that answers each pass in turn with `passes`, then with nothing. */
function reviewer(passes: unknown[][], prompts: string[], models: string[]): VendorAdapter {
  let pass = 0;
  const call = async (request: { prompt: string; model?: string }) => {
    prompts.push(request.prompt);
    models.push(request.model ?? "");
    const findings = passes[pass++] ?? [];
    return {
      output: ReviewOutputSchema.parse({
        findings,
        ledger:
          pass === 1
            ? [
                { hunkId: "G01-H01", verdict: "findings", reason: "", areas: ["logic"] },
                { hunkId: "G01-H02", verdict: "sound", reason: "Totals sum.", areas: ["logic"] },
              ]
            : [],
      }),
      model: request.model ?? "claude",
      sessionId: "session",
      tokens: { in: 1, out: 1 },
      usage: [],
      premiumRequests: 0,
      costEstimate: 0,
    };
  };
  return {
    vendor: "claude" as Vendor,
    review: call,
    continueReview: call,
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

async function find(passes: unknown[][], request: Record<string, unknown> = {}) {
  const prompts: string[] = [];
  const models: string[] = [];
  const made = await makeRun({
    adapters: { claude: reviewer(passes, prompts, models) },
    request: { thoroughShape: "lean", modelTier: "auto", ...request },
  });
  const { ctx } = made;
  ctx.state.round = 1;
  ctx.state.roles.reviewer = ["claude"];
  const out = await runFind(ctx, [group]);
  const record = JSON.parse(
    readFileSync(ctx.store.path("rounds/1/calls/find-G01-claude.json"), "utf8"),
  ) as { tier?: { tier: string } };
  return { prompts, out, ctx, tier: record.tier?.tier };
}

describe("the find stage of a lean thorough run", () => {
  it("gives the reviewer the checklist prompt on the large tier when the request names neither", async () => {
    const { prompts, tier, ctx } = await find([[]]);
    expect(ctx.state.request.finderTemplate).toBe("checklist");
    expect(prompts[0]).toContain("## Checklist");
    expect(tier).toBe("large");
  });

  it("keeps a tier and a template the request names", async () => {
    const { prompts, tier } = await find([[]], { modelTier: "medium", finderTemplate: "current" });
    expect(prompts[0]).not.toContain("## Checklist");
    expect(tier).toBe("medium");
  });

  it("continues while each pass adds a P3 or worse, and stops after a pass that adds none", async () => {
    const { prompts, out } = await find([
      [flaw("Empty cart totals NaN")],
      [flaw("Refunds count twice")],
      [flaw("A comment names the wrong field", "default_path", "docs")],
      [flaw("Never asked for")],
    ]);
    const continuations = prompts.slice(1);
    // The second continuation adds only a nit, so no third one runs.
    expect(continuations).toHaveLength(2);
    expect(continuations[0]).toContain("Keep reviewing");
    expect(out.tasks[0]?.findings.map((f) => f.title)).toEqual([
      "Empty cart totals NaN",
      "Refunds count twice",
      "A comment names the wrong field",
    ]);
  });

  it("spends no continuation when the first pass finds no product bug", async () => {
    const { prompts } = await find([[flaw("A comment is stale", "default_path", "docs")]]);
    expect(prompts).toHaveLength(1);
  });

  it("stops at three continuations", async () => {
    const passes = Array.from({ length: 6 }, (_, i) => [flaw(`Distinct flaw ${i + 1}`)]);
    const { prompts } = await find(passes);
    expect(prompts).toHaveLength(4);
  });
});

function finding(n: number, runId: string, severity: Finding["severity"]): Finding {
  const id = `F-${String(n).padStart(4, "0")}`;
  return FindingInputSchema.parse({
    id,
    fingerprint: id,
    severity,
    title: `Unrelated problem number ${n} with word${n}`,
    file: `shop/file${n}.py`,
    lines: [1, 2],
    failureCase: `Input ${n} gives wrong output ${n * 7}.`,
    category: "correctness",
    introduced: true,
    reportedBy: "claude-opus",
    verdict: "pending",
    evidence: "",
    runId,
    round: 1,
    groupId: "G01",
    origin: "reviewer",
  });
}

describe("verification in a lean thorough run", () => {
  it("leaves P3 findings below the P2 floor to one triage call, and nits unchecked", async () => {
    const prompts: string[] = [];
    const disprover = {
      vendor: "claude" as Vendor,
      verifyBatch: async (request: { prompt: string; model?: string }) => {
        prompts.push(request.prompt);
        return {
          output: {
            verdicts: [
              {
                id: "F-0002",
                verdict: "confirmed",
                verification: "code-reading",
                evidence: "The code path shows what happens with this input.",
                presentAtBase: false,
                script: null,
              },
            ],
          },
          model: request.model ?? "claude",
          sessionId: "s",
          tokens: { in: 1, out: 1 },
          usage: [],
          premiumRequests: 0,
          costEstimate: 0,
        };
      },
      detectLimit: () => null,
    } as unknown as VendorAdapter;
    const { ctx } = await makeRun({
      adapters: { claude: disprover },
      request: { thoroughShape: "lean", readOnly: true, singleVendor: "claude" },
    });
    expect(ctx.state.request.verifyFloor).toBe("P2");
    ctx.state.round = 1;
    ctx.findings = [
      finding(1, ctx.state.id, "P3"),
      finding(2, ctx.state.id, "P3"),
      finding(3, ctx.state.id, "nit"),
    ];
    await ctx.store.saveGroups([], 1);
    await syncFloorLabels(ctx);
    expect(await triageBelowFloor(ctx)).toBe(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("F-0001");
    expect(prompts[0]).not.toContain("F-0003");
    expect(ctx.findings[1]).toMatchObject({ verdict: "confirmed" });
    expect(ctx.findings[2]).toMatchObject({
      verdict: "pending",
      unverifiedReason: "below_verify_floor",
    });
  });
});
