// The lean shape of a thorough run: the checklist finder template by
// default, the large tier for reviewers and medium for disprovers,
// continuations only while a reviewer still finds P3 or worse, and P3
// findings below the P2 floor sent to one triage call.
import { readFileSync } from "node:fs";
import { FindingInputSchema, type FileGroup, type Finding, type Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { ReviewOutputSchema, type AdapterRequest, type VendorAdapter } from "../../src/core.js";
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

/**
 * A Codex reviewer that answers each pass in turn with `passes`, then with
 * nothing. The structured finder's mechanics (the checklist template,
 * ledgers, and continuations) apply to a Codex reviewer; a Claude reviewer
 * of a code group takes the brief instead.
 */
function reviewer(
  passes: unknown[][],
  prompts: string[],
  models: string[],
  requests: AdapterRequest[] = [],
  ledgers: unknown[][] = [],
): VendorAdapter {
  let pass = 0;
  const call = async (request: AdapterRequest) => {
    prompts.push(request.prompt);
    models.push(request.model ?? "");
    requests.push(request);
    const findings = passes[pass] ?? [];
    const ledger =
      ledgers[pass] ??
      (pass === 0
        ? [
            { hunkId: "G01-H01", verdict: "findings", reason: "", areas: ["logic"] },
            { hunkId: "G01-H02", verdict: "sound", reason: "Totals sum.", areas: ["logic"] },
          ]
        : []);
    pass += 1;
    return {
      output: ReviewOutputSchema.parse({ findings, ledger }),
      model: request.model ?? "codex",
      sessionId: "session",
      tokens: { in: 1, out: 1 },
      usage: [],
      premiumRequests: 0,
      costEstimate: 0,
    };
  };
  return {
    vendor: "codex" as Vendor,
    review: call,
    continueReview: call,
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

async function find(
  passes: unknown[][],
  request: Record<string, unknown> = {},
  options: { group?: FileGroup; ledgers?: unknown[][] } = {},
) {
  const prompts: string[] = [];
  const models: string[] = [];
  const requests: AdapterRequest[] = [];
  const made = await makeRun({
    adapters: { codex: reviewer(passes, prompts, models, requests, options.ledgers) },
    // One finder pass, so the call counts below follow the first pass alone.
    request: { thoroughShape: "lean", modelTier: "auto", finderPasses: 1, ...request },
  });
  const { ctx } = made;
  ctx.state.round = 1;
  ctx.state.roles.reviewer = ["codex"];
  const out = await runFind(ctx, [options.group ?? group]);
  const tierOf = (key: string) =>
    (
      JSON.parse(readFileSync(ctx.store.path(`rounds/1/calls/${key}.json`), "utf8")) as {
        tier?: { tier: string };
      }
    ).tier?.tier;
  return { prompts, requests, out, ctx, tier: tierOf("find-G01-codex"), tierOf };
}

/** A group of only tests, which a yield rule once held to the medium tier. */
const testsGroup: FileGroup = {
  ...group,
  files: ["test/orders.test.ts"],
  hunks: [
    { id: "G01-H01", file: "test/orders.test.ts", start: 1, end: 5 },
    { id: "G01-H02", file: "test/orders.test.ts", start: 20, end: 30 },
  ],
  tierReason: "test/orders.test.ts: a test",
};

describe("the find stage of a lean thorough run", () => {
  it("gives the reviewer the checklist prompt on the large tier when the request names neither", async () => {
    const { prompts, tier, ctx } = await find([[]]);
    expect(ctx.state.request.finderTemplate).toBe("checklist");
    expect(prompts[0]).toContain("## Checklist");
    expect(tier).toBe("large");
  });

  it("gives a group of only tests the large tier, first pass and continuations alike", async () => {
    const testFlaw = { ...flaw("Test asserts the wrong total"), file: "test/orders.test.ts" };
    const { tierOf, prompts } = await find(
      [[testFlaw], [{ ...testFlaw, title: "Second distinct flaw" }]],
      {},
      { group: testsGroup },
    );
    expect(prompts.length).toBeGreaterThan(1);
    expect(tierOf("find-G01-codex")).toBe("large");
    expect(tierOf("find-G01-codex-more1")).toBe("large");
  });

  it("has every checklist reviewer call's answer schema require the areas of each ledger entry", async () => {
    const { requests } = await find([[flaw("Empty cart totals NaN")], []]);
    expect(requests.length).toBeGreaterThan(1);
    for (const r of requests) {
      const json = r.output?.json as {
        properties: { ledger: { items: { required: string[] } } };
      };
      expect(json.properties.ledger.items.required).toContain("areas");
    }
  });

  it("asks once for the areas of a sound code hunk whose entry states none", async () => {
    const noAreas = [
      { hunkId: "G01-H01", verdict: "sound", reason: "Fine." },
      { hunkId: "G01-H02", verdict: "sound", reason: "Totals sum.", areas: ["logic"] },
    ];
    const { prompts, out } = await find(
      [[], [], []],
      {},
      {
        ledgers: [
          noAreas,
          [{ hunkId: "G01-H01", verdict: "sound", reason: "Fine.", areas: ["input"] }],
        ],
      },
    );
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("G01-H01");
    expect(prompts[1]).not.toContain("G01-H02");
    expect(prompts[1]).toMatch(/areas/);
    expect(out.tasks[0]?.ledger.entries.map((e) => e.areas)).toEqual([["input"], ["logic"]]);
  });

  it("asks only once when the answer still states no areas", async () => {
    const noAreas = [
      { hunkId: "G01-H01", verdict: "sound", reason: "Fine." },
      { hunkId: "G01-H02", verdict: "sound", reason: "Totals sum." },
    ];
    const { prompts } = await find([[], [], []], {}, { ledgers: [noAreas, noAreas, noAreas] });
    expect(prompts).toHaveLength(2);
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
  it("leaves P3 findings and nits below the P2 floor to one triage call", async () => {
    const prompts: string[] = [];
    const disprover = {
      vendor: "claude" as Vendor,
      verifyBatch: async (request: { prompt: string; model?: string }) => {
        prompts.push(request.prompt);
        return {
          output: {
            verdicts: [
              {
                id: "F-0001",
                verdict: "disproved",
                verification: "code-reading",
                evidence: "The input never reaches this path.",
                presentAtBase: false,
                script: null,
              },
              {
                id: "F-0002",
                verdict: "confirmed",
                verification: "code-reading",
                evidence: "The code path shows what happens with this input.",
                presentAtBase: false,
                script: null,
              },
              {
                id: "F-0003",
                verdict: "confirmed",
                verification: "code-reading",
                evidence: "The name reads as a count but holds a list.",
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
    expect(prompts[0]).toContain("F-0003");
    expect(ctx.findings[1]).toMatchObject({ verdict: "confirmed" });
    // A selected nit is confirmed as a nit; it doesn't count as selected.
    expect(ctx.findings[2]).toMatchObject({ verdict: "confirmed", severity: "nit" });
    expect(ctx.findings[2]?.unverifiedReason).toBeUndefined();
  });
});
