import { describe, expect, it } from "vitest";
import { fileTier, groupTier, nextTier, roleTier, type FileSignals } from "../../src/group/tier.js";

function signals(patch: Partial<FileSignals>): FileSignals {
  return {
    path: "src/a.ts",
    noCode: false,
    lockSource: false,
    references: null,
    referencesSkipped: null,
    exportedChange: false,
    schemaPath: false,
    risky: null,
    riskPath: false,
    pinned: null,
    oldPathTier: null,
    ...patch,
  };
}

describe("the standard depth", () => {
  it("raises a group only for a risk path or a policy rule", () => {
    const big = signals({ schemaPath: true, risky: "parsing", exportedChange: true });
    expect(groupTier([big], "auto", "standard").tier).toBe("medium");
    expect(groupTier([big], "auto").tier).toBe("large");
    expect(groupTier([signals({ riskPath: true })], "auto", "standard").tier).toBe("large");
    expect(groupTier([signals({ pinned: "large" })], "auto", "standard").tier).toBe("large");
    expect(groupTier([signals({ noCode: true })], "auto", "standard").tier).toBe("small");
  });

  it("moves no role up, and lets a disprover stay small on a docs-only group", () => {
    const options = { choice: "auto", persisting: true, depth: "standard" } as const;
    const at = (tier: "small" | "medium" | "large") => ({ tier, reason: "group" });
    expect(roleTier(at("medium"), "disprover", options).tier).toBe("medium");
    expect(roleTier(at("medium"), "confirmer", options).tier).toBe("large");
    expect(roleTier(at("small"), "disprover", options).tier).toBe("small");
    expect(roleTier(at("small"), "fixer", options).tier).toBe("medium");
    expect(roleTier(at("small"), "confirmer", options).tier).toBe("large");
    expect(roleTier(at("large"), "fixer", options).tier).toBe("large");
    expect(roleTier(at("large"), "sweeper", options).tier).toBe("medium");
    expect(roleTier(null, "disprover", options).tier).toBe("medium");
  });
});

describe("the lean thorough shape", () => {
  const options = { choice: "auto", persisting: true, depth: "thorough", lean: true } as const;
  const at = (tier: "small" | "medium" | "large") => ({ tier, reason: "group" });

  it("gives every reviewer the large tier, whatever its group asks for", () => {
    expect(roleTier(at("small"), "reviewer", options).tier).toBe("large");
    expect(roleTier(at("medium"), "reviewer", options).tier).toBe("large");
    expect(roleTier(null, "reviewer", options).tier).toBe("large");
  });

  it("gives disprovers and sweepers medium, with no move up for persisting findings", () => {
    expect(roleTier(at("large"), "disprover", options).tier).toBe("medium");
    expect(roleTier(at("small"), "disprover", options).tier).toBe("medium");
    expect(roleTier(at("large"), "sweeper", options).tier).toBe("medium");
    expect(roleTier(null, "disprover", options).tier).toBe("medium");
  });

  it("gives a confirmer large and a fixer its group's tier, at medium or above", () => {
    expect(roleTier(at("small"), "confirmer", options).tier).toBe("large");
    expect(roleTier(at("small"), "fixer", options).tier).toBe("medium");
    expect(roleTier(at("large"), "fixer", options).tier).toBe("large");
  });

  it("keeps a tier the run names for every role", () => {
    const fixed = { ...options, choice: "medium" } as const;
    expect(roleTier(at("medium"), "reviewer", fixed).tier).toBe("medium");
    expect(roleTier(at("medium"), "disprover", { ...options, choice: "large" }).tier).toBe("large");
  });
});

describe("fileTier", () => {
  it.each<[string, Partial<FileSignals>, string, RegExp]>([
    ["code", {}, "medium", /changes code/],
    ["doc", { noCode: true }, "small", /only docs/],
    ["doc on a risk path", { noCode: true, riskPath: true }, "large", /risk path/],
    ["2 references", { references: { symbol: "doWork", files: 2 } }, "medium", /changes code/],
    ["3 references", { references: { symbol: "doWork", files: 3 } }, "medium", /in 3 other/],
    ["9 references", { references: { symbol: "doWork", files: 9 } }, "medium", /in 9 other/],
    ["10 references", { references: { symbol: "doWork", files: 10 } }, "large", /in 10 other/],
    ["exported API that few files use", { exportedChange: true }, "medium", /exported/],
    [
      "exported API that 3 files use",
      { exportedChange: true, references: { symbol: "doWork", files: 3 } },
      "large",
      /exported/,
    ],
    [
      "exported API with an unfinished count",
      { exportedChange: true, referencesSkipped: "timeout" },
      "large",
      /exported.*ran out of time/,
    ],
    ["schema", { schemaPath: true }, "large", /schema/],
    ["concurrency", { risky: "concurrency" }, "large", /concurrency/],
    ["time limit", { referencesSkipped: "timeout" }, "medium", /ran out of time/],
    ["failed count", { referencesSkipped: "error" }, "medium", /count failed/],
    ["failed diff", { referencesSkipped: "diff" }, "medium", /function diff failed/],
    ["small pin on docs", { pinned: "small", noCode: true, riskPath: true }, "small", /tierPaths/],
    ["small pin on code", { pinned: "small" }, "medium", /code stays/],
    ["large pin", { pinned: "large", noCode: true }, "large", /tierPaths/],
    [
      "old path above the current path",
      { pinned: "small", oldPathTier: { tier: "large", why: "renamed from src/b.ts" } },
      "large",
      /renamed from/,
    ],
    [
      "old path below the current path",
      { riskPath: true, oldPathTier: { tier: "small", why: "renamed from src/b.ts" } },
      "large",
      /risk path/,
    ],
  ])("%s", (_name, patch, tier, reason) => {
    const got = fileTier(signals(patch));
    expect(got.tier).toBe(tier);
    expect(got.reason).toMatch(reason);
  });
});

describe("groupTier", () => {
  it("takes the strongest file, whatever the order", () => {
    const docs = signals({ path: "a.md", noCode: true });
    const risky = signals({ path: "b.ts", risky: "parsing" });
    expect(groupTier([docs, risky], "auto").tier).toBe("large");
    expect(groupTier([risky, docs], "auto")).toEqual(groupTier([docs, risky], "auto"));
  });

  it("uses a fixed tier", () => {
    expect(groupTier([signals({ riskPath: true })], "large").tier).toBe("large");
    expect(groupTier([signals({ noCode: true })], "small").tier).toBe("small");
  });

  it("keeps code at medium under a fixed small tier", () => {
    expect(groupTier([signals({})], "small").tier).toBe("medium");
    expect(groupTier([signals({ noCode: true }), signals({})], "small").tier).toBe("medium");
    expect(groupTier([], "small").tier).toBe("medium");
  });
});

describe("roleTier", () => {
  const small = { tier: "small" as const, reason: "r" };
  const medium = { tier: "medium" as const, reason: "r" };
  const large = { tier: "large" as const, reason: "r" };
  it.each([
    ["reviewer", small, false, "small"],
    ["disprover", small, false, "medium"],
    ["disprover", medium, false, "large"],
    ["confirmer", large, false, "large"],
    ["fixer", small, false, "medium"],
    ["fixer", large, false, "large"],
    ["sweeper", large, false, "medium"],
    ["reviewer", small, true, "medium"],
    ["fixer", small, true, "large"],
    ["reviewer", null, false, "medium"],
  ] as const)("auto: %s from %j, persisting %s gives %s", (role, base, persisting, tier) => {
    expect(roleTier(base, role, { choice: "auto", persisting }).tier).toBe(tier);
  });

  it.each([
    ["reviewer", "small", "medium"],
    ["disprover", "small", "medium"],
    ["fixer", "small", "medium"],
    ["disprover", "medium", "medium"],
    ["reviewer", "large", "large"],
  ] as const)("fixed: %s at %s gives %s", (role, choice, tier) => {
    expect(roleTier(large, role, { choice, persisting: true }).tier).toBe(tier);
  });

  it("keeps a reviewer small under a fixed small tier only without code", () => {
    const opts = { choice: "small", persisting: false } as const;
    expect(roleTier(small, "reviewer", opts).tier).toBe("small");
    expect(roleTier(medium, "reviewer", opts).tier).toBe("medium");
    expect(roleTier(null, "reviewer", opts).tier).toBe("medium");
    expect(roleTier(small, "fixer", opts).tier).toBe("medium");
  });

  it("stops at large", () => {
    expect(nextTier("large")).toBe("large");
  });
});

describe("roleTier edge cases", () => {
  const large = { tier: "large" as const, reason: "r" };

  it("keeps a sweeper at medium when findings persist", () => {
    expect(roleTier(large, "sweeper", { choice: "auto", persisting: true }).tier).toBe("medium");
    const small = { tier: "small" as const, reason: "r" };
    expect(roleTier(small, "sweeper", { choice: "auto", persisting: true }).tier).toBe("medium");
  });

  it("gives a disprover with no covering group the medium tier", () => {
    expect(roleTier(null, "disprover", { choice: "auto", persisting: false }).tier).toBe("medium");
  });
});
