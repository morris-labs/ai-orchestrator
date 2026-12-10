// The run option that gives each file group a second, independent finder
// pass, on by default at the thorough depth.
import { describe, expect, it } from "vitest";
import {
  EngineRunCreateSchema,
  estimateRunTokens,
  finderPasses,
  RunRequestSchema,
} from "../src/index.js";
import { RUN } from "./fixtures.js";

const create = (extra: Record<string, unknown> = {}) =>
  EngineRunCreateSchema.parse({ runId: RUN, projectId: "p", repoPath: "/repo", ...extra });

describe("the finderPasses option", () => {
  it("is one pass at the standard depth and two at the thorough depth", () => {
    expect(create().finderPasses).toBeUndefined();
    expect(finderPasses(create())).toBe(1);
    expect(create({ depth: "thorough" }).finderPasses).toBe(2);
    expect(finderPasses(create({ depth: "thorough", finderPasses: 1 }))).toBe(1);
  });

  it("is one pass for the full thorough shape and a saved request without the field", () => {
    expect(finderPasses(create({ depth: "thorough", thoroughShape: "full" }))).toBe(1);
    expect(finderPasses({})).toBe(1);
  });

  it("takes 1 or 2, and survives a second parse", () => {
    expect(finderPasses(create({ finderPasses: 1 }))).toBe(1);
    const once = RunRequestSchema.parse({ projectId: "p", repoPath: "/repo", finderPasses: 2 });
    expect(finderPasses(RunRequestSchema.parse(once))).toBe(2);
  });

  it("rejects 0, 3, a fraction, and a string", () => {
    expect(() => create({ finderPasses: 0 })).toThrow();
    expect(() => create({ finderPasses: 3 })).toThrow();
    expect(() => create({ finderPasses: 1.5 })).toThrow();
    expect(() => create({ finderPasses: "2" })).toThrow();
  });
});

describe("the token estimate of a run with two finder passes", () => {
  const groups = Array.from({ length: 10 }, () => ({
    tier: "medium" as const,
    changedLines: 1000,
  }));
  const input = { depth: "standard", scope: "whole", readOnly: true, groups } as const;

  it("counts both passes' review tokens and leaves the other stages as they are", () => {
    const one = estimateRunTokens(input);
    const two = estimateRunTokens({ ...input, finderPasses: 2 });
    expect(one.lines[0]?.label).toBe("Review");
    expect(two.lines[0]?.tokens).toBe(1_400_000);
    expect(two.lines[0]?.tokens).toBe(2 * (one.lines[0]?.tokens ?? 0));
    expect(two.lines[1]).toEqual(one.lines[1]);
  });

  it("counts both passes on the older rate too", () => {
    const older = { depth: "thorough", scope: "range", readOnly: true, groups } as const;
    const one = estimateRunTokens(older);
    const two = estimateRunTokens({ ...older, finderPasses: 2 });
    // The older rate's figure per group is mostly review: 19 million tokens
    // for one pass, 38 million for two, after rounding to two figures.
    expect(one.tokens).toBe(19_000_000);
    expect(two.tokens).toBe(38_000_000);
  });
});
