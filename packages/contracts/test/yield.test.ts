// The yield rules of a review run: which ones a request or a build plan turns off.
import { describe, expect, it } from "vitest";
import {
  BuildPlanSchema,
  EngineRunCreateSchema,
  buildReviewSettings,
  yieldRules,
} from "../src/index.js";
import { RUN } from "./fixtures.js";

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

const create = (extra: Record<string, unknown> = {}) =>
  EngineRunCreateSchema.parse({ runId: RUN, projectId: "p", repoPath: "/repo", ...extra });

describe("yield rules", () => {
  it("are all on for a request that names none", () => {
    expect(yieldRules(create())).toEqual({
      lowYieldGroups: true,
      continuations: true,
      sweep: true,
      batchVerify: true,
    });
  });

  it("stay on except the ones a request turns off", () => {
    const request = create({ yieldRules: { continuations: false, batchVerify: false } });
    expect(request.yieldRules).toEqual({ continuations: false, batchVerify: false });
    expect(yieldRules(request)).toEqual({
      lowYieldGroups: true,
      continuations: false,
      sweep: true,
      batchVerify: false,
    });
  });

  it("refuse a rule the engine doesn't know", () => {
    expect(() => create({ yieldRules: { tests: false } })).toThrow();
  });

  it("come from the build plan's review settings", () => {
    const plan = BuildPlanSchema.parse({ ...PLAN, review: { yieldRules: { sweep: false } } });
    expect(plan.review?.yieldRules).toEqual({ sweep: false });
    expect(buildReviewSettings("large", plan.review).yieldRules).toEqual({ sweep: false });
    expect(buildReviewSettings("large")).not.toHaveProperty("yieldRules");
  });
});
