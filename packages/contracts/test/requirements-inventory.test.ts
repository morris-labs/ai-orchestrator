// The run option that turns on the requirements inventory.
import { describe, expect, it } from "vitest";
import {
  EngineRunCreateSchema,
  RUN_REQUIREMENTS_INVENTORY_CAPABILITY,
  RunRequestSchema,
  takesRequirementsInventory,
} from "../src/index.js";
import { RUN } from "./fixtures.js";

const create = (extra: Record<string, unknown> = {}) =>
  EngineRunCreateSchema.parse({ runId: RUN, projectId: "p", repoPath: "/repo", ...extra });

describe("the requirements inventory option", () => {
  it("is off for a request that doesn't name it, at either depth", () => {
    expect(takesRequirementsInventory(create())).toBe(false);
    expect(takesRequirementsInventory(create({ depth: "thorough" }))).toBe(false);
    expect(create().requirementsInventory).toBeUndefined();
  });

  it("is on when the request turns it on, and survives a second parse", () => {
    const once = RunRequestSchema.parse({
      projectId: "p",
      repoPath: "/repo",
      requirementsInventory: true,
    });
    const twice = RunRequestSchema.parse(once);
    expect(takesRequirementsInventory(twice)).toBe(true);
  });

  it("takes only a boolean", () => {
    expect(() => create({ requirementsInventory: "yes" })).toThrow();
  });

  it("has a capability that a server lists when it forwards the field", () => {
    expect(RUN_REQUIREMENTS_INVENTORY_CAPABILITY).toBe("runs.requirements-inventory.v1");
  });
});
