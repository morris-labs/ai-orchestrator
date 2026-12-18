// The requirements inventory in a run: the one call before the find stage,
// what the run folder records, and the requirements that each reviewer gets.
import { existsSync, readFileSync } from "node:fs";
import type { FileGroup, Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { ReviewOutputSchema, type AdapterRequest, type VendorAdapter } from "../../src/core.js";
import { REQUIREMENTS_OUTPUT_JSON_SCHEMA } from "../../src/prompts/requirements.js";
import { inventoryRequirements, runFind } from "../../src/state/steps.js";
import { makeRun } from "./harness.js";
import { isBriefCall, reviewText } from "./brief-reviewer.js";

const brief = "Each member signs in with a 4 to 8 digit PIN.\nOne command starts the app.";

const groups: FileGroup[] = [
  {
    id: "G01",
    files: ["src/pin.ts"],
    kind: "major",
    changedLines: 10,
    riskPath: false,
    hunks: [{ id: "G01-H01", file: "src/pin.ts", start: 1, end: 5 }],
    tier: "large",
    tierReason: "The run uses the large tier.",
  },
  {
    id: "G02",
    files: ["src/other.ts"],
    kind: "major",
    changedLines: 10,
    riskPath: false,
    hunks: [{ id: "G02-H01", file: "src/other.ts", start: 1, end: 5 }],
    tier: "large",
    tierReason: "The run uses the large tier.",
  },
];

const answer = {
  requirements: [
    {
      id: "R-01",
      text: "A PIN has 4 to 8 digits.",
      quote: "a 4 to 8 digit PIN",
      actor: "member",
      paths: ["src/pin.ts"],
      inferred: false,
    },
    {
      id: "R-02",
      text: "A PIN locks after 5 tries.",
      quote: "locks after 5 tries",
      actor: "member",
      paths: ["src/pin.ts"],
      inferred: false,
    },
  ],
  conflicts: ["None of the statements conflict, but this one is listed for the test."],
};

/** One vendor that answers the inventory call and records every request. */
function vendor(calls: { method: string; request: AdapterRequest }[]): VendorAdapter {
  const reply = (output: unknown, request: AdapterRequest) => ({
    output,
    model: request.model ?? "claude",
    sessionId: "session",
    tokens: { in: 1, out: 1 },
    usage: [],
    premiumRequests: 0,
    costEstimate: 0,
  });
  return {
    vendor: "claude" as Vendor,
    cluster: async (request: AdapterRequest) => {
      calls.push({ method: "cluster", request });
      return reply(request.output ? request.output.schema.parse(answer) : answer, request);
    },
    // A Claude reviewer answers the brief in prose, then a call turns it into findings.
    review: async (request: AdapterRequest) => {
      calls.push({ method: "review", request });
      return reply(
        isBriefCall(request) ? reviewText([]) : ReviewOutputSchema.parse({ findings: [] }),
        request,
      );
    },
    continueReview: async (request: AdapterRequest) => {
      calls.push({ method: "continueReview", request });
      return reply(ReviewOutputSchema.parse({ findings: [], ledger: [] }), request);
    },
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

async function run(request: Record<string, unknown>) {
  const calls: { method: string; request: AdapterRequest }[] = [];
  const made = await makeRun({
    adapters: { claude: vendor(calls) },
    request: { depth: "standard", modelTier: "large", continuationCap: 0, ...request },
  });
  const { ctx } = made;
  ctx.state.round = 1;
  ctx.state.roles.reviewer = ["claude"];
  return { ...made, calls };
}

/** The brief of the reviewer whose files include `file`. */
const reviewPrompt = (calls: { method: string; request: AdapterRequest }[], file: string): string =>
  calls.find((c) => isBriefCall(c.request) && c.request.prompt.includes(`- ${file} (`))?.request
    .prompt ?? "";

describe("the requirements inventory", () => {
  it("lists the requirements in one call and gives each reviewer those of its files", async () => {
    const { ctx, calls, events } = await run({
      requirementsInventory: true,
      intent: { source: "owner", text: brief },
    });
    await inventoryRequirements(ctx, groups);
    await runFind(ctx, groups);

    const inventory = calls.filter((c) => c.method === "cluster");
    expect(inventory).toHaveLength(1);
    expect(inventory[0]?.request.prompt).toMatch(/^List the requirements that this statement/);
    expect(inventory[0]?.request.prompt).toContain("- src/pin.ts");
    expect(inventory[0]?.request.output?.json).toBe(REQUIREMENTS_OUTPUT_JSON_SCHEMA);

    // The run folder keeps what the call returned, after the quote check.
    const saved = JSON.parse(readFileSync(ctx.store.path("requirements.json"), "utf8"));
    expect(saved.requirements.map((r: { id: string }) => r.id)).toEqual(["R-01"]);
    expect(saved.dropped).toEqual([
      { id: "R-02", reason: "The quote isn't in the statement of intent." },
    ]);
    expect(saved.conflicts).toEqual(answer.conflicts);
    expect(existsSync(ctx.store.path("rounds/1/calls/requirements.prompt.txt"))).toBe(true);
    expect(events.events.some((e) => e.type === "handoff" && e.artifact === "requirements")).toBe(
      true,
    );

    expect(reviewPrompt(calls, "src/pin.ts")).toContain("- R-01: A PIN has 4 to 8 digits.");
    expect(reviewPrompt(calls, "src/pin.ts")).not.toContain("R-02");
    expect(reviewPrompt(calls, "src/other.ts")).not.toContain("## Requirements");
  });

  it("makes no second call when the stage runs again, as on a resume", async () => {
    const { ctx, calls } = await run({
      requirementsInventory: true,
      intent: { source: "owner", text: brief },
    });
    await inventoryRequirements(ctx, groups);
    await inventoryRequirements(ctx, groups);
    expect(calls.filter((c) => c.method === "cluster")).toHaveLength(1);
  });

  it("is off by default", async () => {
    const { ctx, calls } = await run({ intent: { source: "owner", text: brief } });
    await inventoryRequirements(ctx, groups);
    await runFind(ctx, groups);
    expect(calls.filter((c) => c.method === "cluster")).toHaveLength(0);
    expect(existsSync(ctx.store.path("requirements.json"))).toBe(false);
    expect(reviewPrompt(calls, "src/pin.ts")).not.toContain("## Requirements");
  });

  it("makes no call for a run without a statement of intent, and says so", async () => {
    const { ctx, calls } = await run({ requirementsInventory: true });
    await inventoryRequirements(ctx, groups);
    expect(calls.filter((c) => c.method === "cluster")).toHaveLength(0);
    expect(ctx.state.notices).toContain(
      "The run asked for a requirements inventory but has no statement of intent, so it took none.",
    );
  });
});
