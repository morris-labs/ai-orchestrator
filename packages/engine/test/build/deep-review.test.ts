// The build review run's depth by build size: a large build's run reads the
// diff at the thorough depth with large-tier models, plus one reviewer per
// milestone that reads the milestone's files as one feature flow.
import { describe, expect, it } from "vitest";
import { BuildPlanSchema, type RunState } from "@aio/contracts";
import { buildReviewIntent, milestoneFlowReviews } from "../../src/build/steps/review.js";
import { CART_DONE, REPORT, buildWorld, cartPlan, type MockResponse } from "./harness.js";

/** A clean review: the Developer writes the cart total, and every reviewer finds nothing. */
const CLEAN: MockResponse[] = [
  { match: "Task T1", output: REPORT, writeFiles: { "src/cart.mjs": CART_DONE } },
  { output: { findings: [] } },
];

/** The cart plan as a large build with one milestone. */
function largePlan(overrides: Parameters<typeof cartPlan>[0] = {}) {
  return cartPlan({
    size: "large",
    milestones: [
      { id: "M1", title: "Cart total", goal: "The cart shows its total.", tasks: ["T1"] },
    ],
    ...overrides,
  });
}

async function reviewRun(
  plan: ReturnType<typeof cartPlan>,
  script: MockResponse[] = CLEAN,
): Promise<{
  run: RunState | null;
  prompts: string[];
  vendors: Set<string>;
}> {
  const world = await buildWorld({ review: true });
  world.script({ claude: script, codex: script });
  await world.start("cart-total", plan);
  const state = await world.settle("cart-total");
  expect(state).toMatchObject({ step: "release_ready", status: "paused" });
  const { runId } = JSON.parse(world.file("cart-total", "review/run.json")) as { runId: string };
  const run = await world.runs.get(runId);
  const started = world.events.ofType("agent.started");
  return {
    run,
    prompts: world.calls().map((c) => c.prompt),
    vendors: new Set(started.map((e) => e.vendor)),
  };
}

describe("the build review run's settings", () => {
  it("keeps a small build's run at the standard depth with no flow reviewer", async () => {
    const { run, prompts } = await reviewRun(cartPlan());
    expect(run?.request).toMatchObject({ depth: "standard", modelTier: "auto", roundCap: 2 });
    expect(run?.request.flowReviews).toBeUndefined();
    // With no milestone flows, the run derives flows from shared state as
    // any run does; the cart writes none.
    expect(run?.request.deriveFlows).toBeUndefined();
    expect(prompts.some((p) => p.includes("## Flow"))).toBe(false);
  });

  it("gives a large build's run the thorough depth, large-tier models, and a flow reviewer per milestone", async () => {
    const { run, prompts } = await reviewRun(largePlan());
    expect(run).toMatchObject({ status: "finished", stopReason: "clean" });
    expect(run?.request).toMatchObject({
      profile: "balanced",
      depth: "thorough",
      modelTier: "large",
      roundCap: 5,
      verifyFloor: "P3",
    });
    expect(run?.request.flowReviews).toEqual([
      expect.objectContaining({ id: "M1", title: "Cart total" }),
    ]);
    expect(run?.request.build).not.toHaveProperty("flowReviews");
    // Flows from shared state cross the milestones, beside them.
    expect(run?.request.deriveFlows).toBe(true);
    expect(run?.tasks?.map((t) => t.label)).toContain("Review flow M1");
    const flow = prompts.find((p) => p.includes('Review the "Cart total" flow'));
    expect(flow).toBeDefined();
    expect(flow).toContain("behavior that breaks when two features meet");
    expect(flow).toContain("AC1: The cart reports the sum of its item prices.");
    expect(flow).toContain("test/cart.test.mjs");
  });

  it("keeps a single-vendor large build's run, flow reviewer included, on its vendor", async () => {
    const { run, vendors } = await reviewRun(largePlan({ singleVendor: "claude" }));
    expect(run).toMatchObject({ status: "finished", stopReason: "clean" });
    expect(run?.request).toMatchObject({
      singleVendor: "claude",
      depth: "thorough",
      modelTier: "large",
    });
    expect(run?.tasks?.find((t) => t.label === "Review flow M1")?.vendor).toBe("claude");
    expect(vendors).toEqual(new Set(["claude"]));
  });

  it("has a Claude flow reviewer read even a very large diff with Git", async () => {
    // About 300 KB of changed lines: more than a flow prompt holds inline.
    const big = Array.from({ length: 6000 }, (_, i) => `// line ${i} ${"x".repeat(40)}`);
    const { run, prompts } = await reviewRun(largePlan(), [
      {
        match: "Task T1",
        output: REPORT,
        writeFiles: { "src/cart.mjs": `${CART_DONE}${big.join("\n")}\n` },
      },
      { output: { findings: [] } },
    ]);
    expect(run).toMatchObject({ status: "finished", stopReason: "clean" });
    // A Claude reviewer's brief never carries the diff.
    const flow = prompts.find((p) => p.includes('Review the "Cart total" flow'));
    expect(flow).toContain("# Review a code change");
    expect(flow).toMatch(/Run `git diff \S+ \S+ -- PATH` in the checkout/);
    expect(flow).not.toContain("line 5999");
  });

  it("has another vendor's flow reviewer read a diff too large for its prompt with Git", async () => {
    const big = Array.from({ length: 6000 }, (_, i) => `// line ${i} ${"x".repeat(40)}`);
    const { run, prompts } = await reviewRun(largePlan({ singleVendor: "codex" }), [
      {
        match: "Task T1",
        output: REPORT,
        writeFiles: { "src/cart.mjs": `${CART_DONE}${big.join("\n")}\n` },
      },
      { output: { findings: [] } },
    ]);
    expect(run).toMatchObject({ status: "finished", stopReason: "clean" });
    const flow = prompts.find((p) => p.includes('Review the "Cart total" flow'));
    expect(flow).toContain("The diff is too large to include here.");
    expect(flow).not.toContain("line 5999");
  });

  it("takes the settings the plan's review field names over the size's", async () => {
    const { run, prompts } = await reviewRun(
      largePlan({ review: { depth: "standard", modelTier: "auto", flowReviews: false } }),
    );
    expect(run?.request).toMatchObject({ depth: "standard", modelTier: "auto", roundCap: 2 });
    expect(run?.request.flowReviews).toBeUndefined();
    expect(run?.request.deriveFlows).toBe(false);
    expect(prompts.some((p) => p.includes('"Cart total" flow'))).toBe(false);
  });

  it("passes the yield rules the plan turns off to the run, and none otherwise", async () => {
    const off = await reviewRun(largePlan({ review: { yieldRules: { continuations: false } } }));
    expect(off.run?.request.yieldRules).toEqual({ continuations: false });
    const plain = await reviewRun(largePlan());
    expect(plain.run?.request.yieldRules).toBeUndefined();
  });
});

describe("the milestone flow reviews", () => {
  it("give each milestone its tasks' files, criteria, and contracts, and skip a plan without milestones", () => {
    const plan = BuildPlanSchema.parse({
      ...cartPlan({ size: "large" }),
      criteria: [
        { id: "AC1", text: "The cart reports the sum of its item prices." },
        { id: "AC2", text: "The checkout charges the cart total." },
      ],
      tasks: [
        {
          id: "T1",
          title: "Cart total",
          description: "Sum the prices.",
          ownedFiles: ["src/cart.mjs"],
          contracts: ["src/types.mjs"],
          criteria: ["AC1"],
          tests: ["test/cart.test.mjs"],
        },
        {
          id: "T2",
          title: "Checkout",
          description: "Charge the total.",
          ownedFiles: ["src/checkout/**"],
          criteria: ["AC2"],
          tests: ["test/checkout.test.mjs"],
          dependsOn: ["T1"],
        },
      ],
      milestones: [
        { id: "M1", title: "Cart", goal: "The cart has a total.", tasks: ["T1"] },
        { id: "M.2", title: "Checkout", goal: "A customer pays.", tasks: ["T2"] },
      ],
    });
    const flows = milestoneFlowReviews(plan);
    expect(flows.map((f) => f.id)).toEqual(["M1", "M_2"]);
    expect(flows[0]?.files).toEqual(["src/cart.mjs", "test/cart.test.mjs", "src/types.mjs"]);
    expect(flows[1]?.files).toEqual(["src/checkout/**", "test/checkout.test.mjs"]);
    expect(flows[1]?.brief).toContain("Milestone M.2: Checkout. Goal: A customer pays.");
    expect(flows[1]?.brief).toContain("- T2: Checkout");
    expect(flows[1]?.brief).toContain("- AC2: The checkout charges the cart total.");
    expect(flows[0]?.brief).toContain("- src/types.mjs");
    expect(milestoneFlowReviews(BuildPlanSchema.parse(cartPlan({ size: "large" })))).toEqual([]);
  });
});

describe("the build review run's intent", () => {
  const plan = BuildPlanSchema.parse(
    cartPlan({
      ownerCriteria: [{ id: "1", text: "The total counts every item, discounted ones too." }],
      spec: {
        summary: "Show a total on the cart.",
        stories: ["As a shopper, I see what I pay."],
        edgeCases: ["An empty cart totals 0."],
      },
    }),
  );

  it("ranks the owner's criteria above the spec and the derived criteria", () => {
    const text = buildReviewIntent(plan);
    const owner = text.indexOf("The total counts every item, discounted ones too.");
    const spec = text.indexOf("As a shopper, I see what I pay.");
    const derived = text.indexOf("AC1: The cart reports the sum of its item prices.");
    expect(owner).toBeGreaterThanOrEqual(0);
    expect(spec).toBeGreaterThan(owner);
    expect(derived).toBeGreaterThan(spec);
    expect(text).toMatch(/derived/i);
  });

  it("ends with the brief tests' trace, so reviewers spend on what no test covers", () => {
    const trace = "Behavior tests that an agent wrote from the owner's brief pass.";
    const text = buildReviewIntent(plan, trace);
    expect(text.indexOf(trace)).toBeGreaterThan(
      text.indexOf("AC1: The cart reports the sum of its item prices."),
    );
    expect(buildReviewIntent(plan)).not.toContain("Behavior tests");
  });

  it("reaches the run's request and its reviewers", async () => {
    const { run, prompts } = await reviewRun(
      cartPlan({ ownerCriteria: [{ id: "1", text: "The total counts every item." }] }),
    );
    expect(run?.request.intent?.source).toBe("build");
    expect(run?.request.intent?.text).toContain("The total counts every item.");
    expect(prompts.some((p) => p.includes("## Intent") && p.includes("counts every item"))).toBe(
      true,
    );
  });
});
