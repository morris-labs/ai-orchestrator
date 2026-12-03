// The build review run's settings by build size, and the plan's changes to them.
import { describe, expect, it } from "vitest";
import {
  BUILD_REVIEW_BY_SIZE,
  BuildPlanSchema,
  BuildRunOptionSchema,
  buildReviewSettings,
} from "../src/index.js";

const PLAN = {
  title: "Cart total",
  criteria: [{ id: "AC1", text: "The cart reports the sum of its item prices." }],
  tasks: [
    {
      id: "T1",
      title: "Cart total",
      description: "Make total() return the sum.",
      ownedFiles: ["src/cart.mjs"],
      criteria: ["AC1"],
    },
  ],
  commands: { test: [{ command: "node test/cart.test.mjs" }] },
};

describe("the build review settings", () => {
  it("keep a small build at the standard depth with tiers chosen per group", () => {
    expect(buildReviewSettings("small")).toEqual({
      profile: "offload",
      depth: "standard",
      modelTier: "auto",
      flowReviews: false,
    });
  });

  it("give a medium build the thorough depth and a bounded round cap", () => {
    expect(buildReviewSettings("medium")).toEqual({
      profile: "balanced",
      depth: "thorough",
      modelTier: "auto",
      roundCap: 5,
      flowReviews: false,
    });
  });

  it("give a large build the thorough depth, large-tier reviewers, and flow reviewers", () => {
    expect(buildReviewSettings("large")).toEqual({
      profile: "balanced",
      depth: "thorough",
      modelTier: "large",
      roundCap: 5,
      flowReviews: true,
    });
  });

  it("take each setting the plan names over the size's", () => {
    expect(buildReviewSettings("large", { modelTier: "auto", flowReviews: false })).toEqual({
      ...BUILD_REVIEW_BY_SIZE.large,
      modelTier: "auto",
      flowReviews: false,
    });
    expect(buildReviewSettings("large", { depth: "standard" })).toMatchObject({
      depth: "standard",
      modelTier: "large",
    });
  });

  it("drop the size's round cap when the plan lowers the depth to standard", () => {
    expect(buildReviewSettings("large", { depth: "standard" }).roundCap).toBeUndefined();
    expect(buildReviewSettings("large", { depth: "standard", roundCap: 3 }).roundCap).toBe(3);
  });
});

describe("the build plan's review field", () => {
  it("is optional, so a plan without it keeps its shape", () => {
    expect(BuildPlanSchema.parse(PLAN)).not.toHaveProperty("review");
  });

  it("takes the settings a plan names and refuses an unknown one", () => {
    const plan = BuildPlanSchema.parse({ ...PLAN, review: { depth: "standard", roundCap: 2 } });
    expect(plan.review).toEqual({ depth: "standard", roundCap: 2 });
    expect(() => BuildPlanSchema.parse({ ...PLAN, review: { sweep: true } })).toThrow();
    expect(() => BuildPlanSchema.parse({ ...PLAN, review: { roundCap: 0 } })).toThrow();
  });
});

describe("the build run option's flow reviews", () => {
  const option = {
    buildId: "01M8SGJR43MB3TZKADDSC2T0B8",
    fixer: {
      placement: {
        vendor: "claude",
        tier: "large",
        effort: "medium",
        seat: "developer",
        sources: { vendor: "role", tier: "role", effort: "role" },
        fresh: true,
      },
      context: "The build.",
    },
  };

  it("are optional", () => {
    expect(BuildRunOptionSchema.parse(option)).not.toHaveProperty("flowReviews");
  });

  it("keep each flow's files and brief, and refuse a flow without files", () => {
    const flow = { id: "M1", title: "Sign-in", files: ["src/auth/**"], brief: "Check sign-in." };
    expect(BuildRunOptionSchema.parse({ ...option, flowReviews: [flow] }).flowReviews).toEqual([
      flow,
    ]);
    expect(() =>
      BuildRunOptionSchema.parse({ ...option, flowReviews: [{ ...flow, files: [] }] }),
    ).toThrow();
    expect(() =>
      BuildRunOptionSchema.parse({ ...option, flowReviews: [{ ...flow, id: "M 1" }] }),
    ).toThrow();
  });
});
