import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, PolicyFileSchema } from "../src/index.js";
import { policy } from "./fixtures.js";
import { roundTrip } from "./helpers.js";

describe("policy", () => {
  it("round-trips a policy file", () => {
    expect(roundTrip(PolicyFileSchema, policy)).toEqual(policy);
  });

  it("has a default with a 400-line group limit", () => {
    expect(DEFAULT_POLICY).toEqual({
      version: 1,
      riskPaths: [],
      rules: [],
      tests: [],
      lint: [],
      environmentLimits: [],
      groupSizeLimit: 400,
    });
  });

  it("accepts commentAuthors and rejects a non-list value", () => {
    expect(PolicyFileSchema.parse({ ...policy, commentAuthors: ["alice"] }).commentAuthors).toEqual(
      ["alice"],
    );
    expect(PolicyFileSchema.safeParse({ version: 1, commentAuthors: "alice" }).success).toBe(false);
  });

  it("accepts an optional type check command list", () => {
    const typecheck = [{ command: "npx tsc --noEmit", cwd: "web" }];
    expect(PolicyFileSchema.parse({ version: 1, typecheck }).typecheck).toEqual(typecheck);
    expect(PolicyFileSchema.parse({ version: 1 }).typecheck).toBeUndefined();
    expect(PolicyFileSchema.safeParse({ version: 1, typecheck: "tsc" }).success).toBe(false);
  });

  it("accepts an optional setup command list", () => {
    const setup = [{ command: "npm ci" }];
    expect(PolicyFileSchema.parse({ version: 1, setup }).setup).toEqual(setup);
    expect(PolicyFileSchema.parse({ version: 1 }).setup).toBeUndefined();
    expect(PolicyFileSchema.safeParse({ version: 1, setup: "npm ci" }).success).toBe(false);
  });

  it("accepts call timeouts by seat, call kind, or review role, in whole minutes", () => {
    const calls = { timeoutMinutes: { dispute: 10, "test-engineer": 45, reviewer: 15 } };
    expect(PolicyFileSchema.parse({ version: 1, calls }).calls).toEqual(calls);
    expect(PolicyFileSchema.parse({ version: 1, calls: {} }).calls).toEqual({ timeoutMinutes: {} });
    expect(PolicyFileSchema.parse({ version: 1 }).calls).toBeUndefined();
    for (const bad of [0, 1.5, 24 * 60 + 1]) {
      const parsed = PolicyFileSchema.safeParse({
        version: 1,
        calls: { timeoutMinutes: { dispute: bad } },
      });
      expect(parsed.success).toBe(false);
    }
    expect(
      PolicyFileSchema.safeParse({ version: 1, calls: { timeoutMinutes: { Dispute: 5 } } }).success,
    ).toBe(false);
    expect(PolicyFileSchema.safeParse({ version: 1, calls: { maxTokens: 5 } }).success).toBe(false);
  });

  it("accepts turn caps by review role, as whole numbers", () => {
    const calls = { timeoutMinutes: {}, maxTurns: { disprover: 40, fixer: 300 } };
    expect(PolicyFileSchema.parse({ version: 1, calls }).calls).toEqual(calls);
    for (const bad of [0, 2.5, 10_001]) {
      const parsed = PolicyFileSchema.safeParse({
        version: 1,
        calls: { maxTurns: { reviewer: bad } },
      });
      expect(parsed.success).toBe(false);
    }
    // A build seat has no turn cap: only the review run roles do.
    expect(
      PolicyFileSchema.safeParse({ version: 1, calls: { maxTurns: { developer: 50 } } }).success,
    ).toBe(false);
  });

  it("rejects an unknown version and an unknown key", () => {
    expect(PolicyFileSchema.safeParse({ version: 2 }).success).toBe(false);
    expect(PolicyFileSchema.safeParse({ version: 1, risk_paths: ["src/**"] }).success).toBe(false);
  });
});
