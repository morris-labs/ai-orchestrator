// The finder template a run request selects, and the review areas of the
// checklist template.
import { describe, expect, it } from "vitest";
import {
  BrokerDriveReviewStartRequestSchema,
  BrokerReviewStartRequestSchema,
  EngineRunCreateSchema,
  FLOW_REVIEW_AREAS,
  REVIEW_AREAS,
  RunRequestSchema,
  finderTemplate,
} from "../src/index.js";
import { RUN } from "./fixtures.js";

const create = (extra: Record<string, unknown> = {}) =>
  EngineRunCreateSchema.parse({ runId: RUN, projectId: "p", repoPath: "/repo", ...extra });

describe("the finder template", () => {
  it("is checklist for a standard request that names none", () => {
    const r = create();
    expect(r.finderTemplate).toBe("checklist");
    expect(finderTemplate(r)).toBe("checklist");
  });

  it("keeps the current template a request names", () => {
    expect(finderTemplate(create({ finderTemplate: "current" }))).toBe("current");
  });

  it("is current for a saved request without the field", () => {
    expect(finderTemplate({})).toBe("current");
  });

  it("keeps the checklist template a request names", () => {
    expect(finderTemplate(create({ finderTemplate: "checklist" }))).toBe("checklist");
  });

  it("refuses a template it doesn't know", () => {
    expect(() => create({ finderTemplate: "fancy" })).toThrow();
  });

  it("is checklist for a thorough request that names none", () => {
    expect(finderTemplate(create({ depth: "thorough" }))).toBe("checklist");
  });

  it("accepts the checklist template at the thorough depth", () => {
    const r = RunRequestSchema.safeParse({
      projectId: "p",
      repoPath: "/repo",
      depth: "thorough",
      finderTemplate: "checklist",
    });
    expect(r.success).toBe(true);
  });

  it("passes through the box review and drive review start requests", () => {
    expect(
      BrokerReviewStartRequestSchema.parse({ boxId: "b", finderTemplate: "checklist" })
        .finderTemplate,
    ).toBe("checklist");
    expect(
      BrokerDriveReviewStartRequestSchema.parse({
        boxId: "b",
        projectId: "p",
        finderTemplate: "checklist",
      }).finderTemplate,
    ).toBe("checklist");
  });
});

describe("the review areas", () => {
  it("are the 12 checklist areas, and flow reviewers get six of them", () => {
    expect(REVIEW_AREAS).toEqual([
      "contract",
      "logic",
      "errors",
      "state",
      "access",
      "input",
      "exposure",
      "resources",
      "concurrency",
      "ui",
      "build",
      "intent",
    ]);
    expect(FLOW_REVIEW_AREAS).toEqual([
      "contract",
      "errors",
      "state",
      "access",
      "concurrency",
      "intent",
    ]);
  });
});
