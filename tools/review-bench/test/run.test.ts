import { describe, expect, it } from "vitest";
import { planStart, type StartOptions } from "../src/index.js";

const sample = {
  id: "sample",
  title: "Sample",
  base: "a".repeat(40),
  tip: "b".repeat(40),
  bundle: "repo.bundle",
  key: "key.json",
};

const options: StartOptions = {
  caseDef: sample,
  workDir: "/work/sample",
  project: "proj-1",
  budget: { weightedTokens: 2_000_000 },
};

describe("planStart", () => {
  it("refuses to start a run without a budget", () => {
    expect(() => planStart({ ...options, budget: {} })).toThrow(/budget/);
  });

  it("starts a bounded read-only round-1 review of the case's range with the budget", () => {
    expect(
      planStart({ ...options, budget: { weightedTokens: 2_000_000, calls: 40, minutes: 90 } }),
    ).toEqual([
      "review",
      "start",
      "--project",
      "proj-1",
      "--repo",
      "/work/sample",
      "--base",
      sample.base,
      "--exact-base",
      "--tip",
      "bench-tip",
      "--read-only",
      "--round-cap",
      "1",
      "--budget-tokens",
      "2000000",
      "--budget-calls",
      "40",
      "--budget-minutes",
      "90",
    ]);
  });

  it("adds a stop stage, a statement of intent, and other review options", () => {
    const argv = planStart({
      ...options,
      stopAfter: "find",
      intentFile: "/briefs/t4.md",
      extra: ["--depth", "standard"],
    });
    expect(argv.slice(-6)).toEqual([
      "--stop-after",
      "find",
      "--intent-file",
      "/briefs/t4.md",
      "--depth",
      "standard",
    ]);
  });

  it("refuses extra options that would lift the run's bounds", () => {
    const reserved = [
      "--budget-tokens",
      "--budget-calls",
      "--budget-minutes",
      "--round-cap",
      "--pipeline",
      "--pr",
      "--box",
      "--project",
      "--repo",
      "--base",
      "--tip",
      "--whole-project",
      "--include-worktree",
    ];
    for (const flag of reserved) {
      expect(() => planStart({ ...options, extra: [flag, "5"] })).toThrow(flag);
    }
    expect(() => planStart({ ...options, extra: ["--round-cap=5"] })).toThrow("--round-cap");
  });
});
