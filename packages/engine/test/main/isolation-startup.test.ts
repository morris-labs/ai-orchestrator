// The engine's review isolation at startup: the launcher probe, `reap`, and
// the review volume sweep, which `off` skips, so a second engine beside a
// live one never kills the live engine's review calls.
import { describe, expect, it } from "vitest";
import type { ReviewRunner } from "../../src/adapters/review-runner.js";
import {
  REVIEW_ISOLATION_ENV,
  USAGE,
  engineIsolationOverride,
  startReviewIsolation,
} from "../../src/main/run.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function recorder() {
  const steps: string[] = [];
  const runner = {
    start: async () => {
      steps.push("probe", "reap");
      return {
        isolation: { available: true as const, engine: "e", reviewUid: 64900 },
        reap: { ok: true as const },
      };
    },
  } as unknown as ReviewRunner;
  const sweep = async () => {
    steps.push("sweep");
    return [];
  };
  return { steps, runner, sweep };
}

describe("review isolation at engine startup", () => {
  it("probes, reaps, and sweeps the review volume in auto and required", async () => {
    for (const mode of ["auto", "required"] as const) {
      const r = recorder();
      const probe = await startReviewIsolation({ ...r, mode, log: silent });
      expect(r.steps).toEqual(["probe", "reap", "sweep"]);
      expect(probe).toMatchObject({ kind: "available", reviewUid: 64900 });
    }
  });

  it("skips the probe, reap, and sweep when the setting is off", async () => {
    const r = recorder();
    const probe = await startReviewIsolation({ ...r, mode: "off", log: silent });
    expect(r.steps).toEqual([]);
    expect(probe.kind).toBe("off");
  });

  it("takes off from AIO_REVIEW_ISOLATION, which wins over the settings file", () => {
    expect(REVIEW_ISOLATION_ENV).toBe("AIO_REVIEW_ISOLATION");
    expect(engineIsolationOverride({ AIO_REVIEW_ISOLATION: "off" })).toBe("off");
    expect(engineIsolationOverride({ AIO_REVIEW_ISOLATION: "required" })).toBe("required");
    expect(engineIsolationOverride({})).toBeUndefined();
    expect(engineIsolationOverride({ AIO_REVIEW_ISOLATION: "" })).toBeUndefined();
    expect(() => engineIsolationOverride({ AIO_REVIEW_ISOLATION: "no" })).toThrow(
      /AIO_REVIEW_ISOLATION/,
    );
    expect(USAGE).toContain("AIO_REVIEW_ISOLATION");
  });
});
