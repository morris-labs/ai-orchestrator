// The checklist finder template in a run's find stage: the prompts that
// reviewers get, the areas in the ledger, continuations, and the rendered
// prompt that each call records in the run folder.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import type { FileGroup, Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { ReviewOutputSchema, type VendorAdapter } from "../../src/core.js";
import { runFind } from "../../src/state/steps.js";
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
    { id: "G01-H03", file: "src/orders.ts", start: 40, end: 45 },
  ],
  tier: "large",
  tierReason: "The run uses the large tier.",
};

/** A P3 product bug at lines 1-2, as a checklist reviewer sends it. */
const p3 = (title: string) => ({
  title,
  file: "src/orders.ts",
  lines: [1, 2],
  failure_case: "An empty cart totals NaN.",
  category: "logic",
  introduced: true,
  impact: "wrong_result",
  reach: "unusual_input_or_timing",
  kind: "product_bug",
});

/** A reviewer whose first pass finds a P3 and whose continuation finds one more, then none. */
function reviewer(prompts: string[]): VendorAdapter {
  let more = 0;
  const call =
    (continued: boolean) =>
    async (request: { prompt: string; model?: string; sessionId?: string }) => {
      prompts.push(request.prompt);
      more += continued ? 1 : 0;
      const output = continued
        ? { findings: more === 1 ? [p3("Refunds count twice")] : [], ledger: [] }
        : {
            findings: [p3("Empty cart totals NaN")],
            ledger: [
              { hunkId: "G01-H01", verdict: "findings", reason: "", areas: ["state"] },
              {
                hunkId: "G01-H02",
                verdict: "sound",
                reason: "Lock released in finally.",
                areas: ["resources", "errors"],
              },
            ],
          };
      return {
        output: ReviewOutputSchema.parse(output),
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
    review: call(false),
    continueReview: call(true),
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

async function find(request: Record<string, unknown>) {
  const prompts: string[] = [];
  const made = await makeRun({
    adapters: { claude: reviewer(prompts) },
    request: { depth: "standard", modelTier: "large", ...request },
  });
  const { ctx } = made;
  ctx.state.round = 1;
  ctx.state.roles.reviewer = ["claude"];
  const out = await runFind(ctx, [group]);
  return { prompts, out, ctx };
}

describe("the find stage under the checklist template", () => {
  it("sends the checklist prompt and keeps the areas of each hunk in the ledger", async () => {
    const { prompts, out } = await find({ finderTemplate: "checklist" });
    expect(prompts[0]).toContain("## Checklist");
    const entries = out.tasks[0]?.ledger.entries ?? [];
    // The finding's own area joins the areas the reviewer listed.
    expect(entries.find((e) => e.hunkId === "G01-H01")).toMatchObject({
      verdict: "findings",
      areas: ["state", "logic"],
    });
    expect(entries.find((e) => e.hunkId === "G01-H02")).toMatchObject({
      verdict: "sound",
      areas: ["resources", "errors"],
    });
    expect(entries.find((e) => e.hunkId === "G01-H03")).toMatchObject({
      verdict: "missing",
      areas: [],
    });
  });

  it("continues while a continuation finds a P3, with no P1 or P2 cutoff", async () => {
    const { prompts, out } = await find({ finderTemplate: "checklist", continuationCap: 3 });
    const continuations = prompts.filter((p) => p.startsWith("Keep reviewing"));
    expect(continuations).toHaveLength(2);
    expect(continuations[0]).not.toMatch(/P1 or P2/);
    expect(out.tasks[0]?.findings.map((f) => f.title)).toEqual([
      "Empty cart totals NaN",
      "Refunds count twice",
    ]);
  });

  it("uses the checklist prompt for a standard run that names no template", async () => {
    const { prompts } = await find({});
    expect(prompts[0]).toContain("## Checklist");
    expect(prompts[0]).not.toContain("P1 or P2");
  });

  it("keeps the current prompt and no areas for a run that names the current template", async () => {
    const { prompts, out } = await find({ finderTemplate: "current" });
    expect(prompts[0]).not.toContain("## Checklist");
    expect(prompts[0]).toContain("P1 or P2");
    expect(out.tasks[0]?.ledger.entries[0]?.areas).toBeUndefined();
  });
});

describe("the rendered prompt of each call", () => {
  it("is saved beside the call's record in the round's calls folder", async () => {
    const { prompts, ctx } = await find({ finderTemplate: "checklist" });
    const dir = ctx.store.path("rounds/1/calls");
    const files = readdirSync(dir).sort();
    expect(files).toContain("find-G01-claude.json");
    expect(files).toContain("find-G01-claude.prompt.txt");
    expect(readFileSync(`${dir}/find-G01-claude.prompt.txt`, "utf8")).toBe(prompts[0]);
    expect(existsSync(`${dir}/find-G01-claude.prompt.txt.json`)).toBe(false);
  });
});
