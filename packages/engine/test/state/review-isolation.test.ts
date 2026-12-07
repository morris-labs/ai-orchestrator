// The `reviewIsolation` setting at a run's start: the preflight that
// decides and records the run's isolation, and the one record that every
// consumer follows: each agent call's request, and the verify stage's
// scratch folders, checkouts, and script reruns.
//
// "Available" runs use the fake sudo fixture
// (`test/verify/review-user-fixture.ts`), which runs the built launcher as
// the test's user.
import { join, sep } from "node:path";
import { FindingInputSchema, type Finding, type Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { toCliRequest } from "../../src/adapters/bridge.js";
import {
  IsolationRefused,
  decideRunIsolation,
} from "../../src/adapters/isolation.js";
import type { ReviewIsolationStatus, ReviewRunner } from "../../src/adapters/review-runner.js";
import type { AdapterRequest, EngineReviewIsolation, VendorAdapter } from "../../src/core.js";
import { EngineError } from "../../src/api/core-interface.js";
import { toApiError } from "../../src/state/manager.js";
import { verifyPending } from "../../src/state/steps.js";
import { RunController } from "../../src/state/controller.js";
import { reviewUserFixture } from "../verify/review-user-fixture.js";
import { makeRun } from "./harness.js";

const AVAILABLE: ReviewIsolationStatus = { available: true, engine: "e", reviewUid: 64900 };
const MISSING: ReviewIsolationStatus = {
  available: false,
  kind: "missing",
  reason: "The image has no review launcher at /usr/local/libexec/aio-review-run.",
};
const REFUSED: ReviewIsolationStatus = {
  available: false,
  kind: "refused",
  reason: "sudo: a password is required",
};

/** A probe that answers `status` and counts its calls. */
function probeOf(status: ReviewIsolationStatus) {
  const probe = Object.assign(
    async () => {
      probe.calls += 1;
      return status;
    },
    { calls: 0 },
  );
  return probe;
}

function fakeRunner(status: ReviewIsolationStatus): ReviewRunner {
  return { probe: async () => status } as unknown as ReviewRunner;
}

describe("decideRunIsolation", () => {
  it("runs review roles as the review user when the launcher answers, in auto and required", async () => {
    for (const mode of ["auto", "required"] as const) {
      expect(await decideRunIsolation(mode, probeOf(AVAILABLE))).toMatchObject({
        mode,
        effective: "review-user",
      });
    }
  });

  it("runs as the container user in auto on an image without the launcher, and says why", async () => {
    expect(await decideRunIsolation("auto", probeOf(MISSING))).toEqual({
      mode: "auto",
      effective: "container-user",
      reason: MISSING.reason,
    });
  });

  it("never probes when the setting is off", async () => {
    const probe = probeOf(AVAILABLE);
    expect(await decideRunIsolation("off", probe)).toMatchObject({
      mode: "off",
      effective: "container-user",
    });
    expect(probe.calls).toBe(0);
  });

  it("refuses in required when the launcher is missing, with the reason and the fix", async () => {
    const refusal = decideRunIsolation("required", probeOf(MISSING));
    await expect(refusal).rejects.toBeInstanceOf(IsolationRefused);
    await expect(refusal).rejects.toThrow(/required/);
    await expect(refusal).rejects.toThrow(MISSING.reason);
    await expect(refusal).rejects.toThrow(/build-image\.sh/);
    await expect(refusal).rejects.toThrow(/aio review isolation off/);
  });

  it("never falls back to the container user when the launcher refuses or mismatches", async () => {
    const mismatch: ReviewIsolationStatus = { available: false, kind: "mismatch", reason: "x" };
    for (const mode of ["auto", "required"] as const) {
      for (const status of [REFUSED, mismatch]) {
        await expect(decideRunIsolation(mode, probeOf(status))).rejects.toBeInstanceOf(
          IsolationRefused,
        );
      }
    }
  });
});

describe("a run's preflight", () => {
  const isolation = (status: ReviewIsolationStatus, mode?: "auto" | "required" | "off") =>
    ({
      runner: fakeRunner(status),
      ...(mode ? { mode: () => mode } : {}),
    }) satisfies EngineReviewIsolation;

  it("records the isolation the run chose in its state", async () => {
    const { ctx } = await makeRun({ deps: { reviewIsolation: isolation(MISSING) } });
    expect(ctx.state.isolation).toEqual({
      mode: "auto",
      effective: "container-user",
      reason: MISSING.reason,
    });
  });

  it("refuses to start a run in required when the launcher is missing", async () => {
    const refusal = makeRun({ deps: { reviewIsolation: isolation(MISSING, "required") } });
    await expect(refusal).rejects.toBeInstanceOf(IsolationRefused);
    const api = toApiError(new IsolationRefused("why"));
    expect(api).toBeInstanceOf(EngineError);
    expect((api as EngineError).code).toBe("invalid_state");
    expect((api as EngineError).message).toBe("why");
  });

  it("refuses to start a run in auto when the launcher refuses", async () => {
    await expect(
      makeRun({ deps: { reviewIsolation: isolation(REFUSED, "auto") } }),
    ).rejects.toBeInstanceOf(IsolationRefused);
  });

  it("runs as the container user in auto without review isolation, and refuses in required", async () => {
    const { ctx } = await makeRun();
    expect(ctx.state.isolation).toMatchObject({ mode: "auto", effective: "container-user" });
    await expect(
      makeRun({ deps: { reviewIsolation: { mode: () => "required" } as EngineReviewIsolation } }),
    ).rejects.toBeInstanceOf(IsolationRefused);
  });

  it("keeps the isolation a run started with when the setting changes", async () => {
    let mode: "auto" | "off" = "auto";
    const fixture = reviewUserFixture();
    const deps = {
      reviewIsolation: { runner: fixture.runner(), paths: fixture.paths, mode: () => mode },
    };
    const { ctx, repo } = await makeRun({ deps });
    mode = "off";
    const loaded = await RunController.load(ctx.state.id, { projectRoot: repo }, ctx.deps);
    expect(loaded.state.isolation?.effective).toBe("review-user");
  });
});

function finding(runId: string): Finding {
  return FindingInputSchema.parse({
    id: "F-0001",
    fingerprint: "F-0001",
    severity: "P2",
    severityFields: { impact: "wrong_result", reach: "ordinary_sequence", kind: "product_bug" },
    title: "Totals drop the last line",
    file: "shop/cart.py",
    lines: [1, 2],
    failureCase: "A cart of two lines totals the first line only.",
    category: "logic",
    introduced: true,
    reportedBy: "codex-gpt",
    verdict: "pending",
    runId,
    round: 1,
    groupId: "G01",
    origin: "reviewer",
  });
}

function disprover(requests: AdapterRequest[]): VendorAdapter {
  return {
    vendor: "claude" as Vendor,
    verify: async (request: AdapterRequest) => {
      requests.push(request);
      return {
        output: {
          verdict: "disproved",
          verification: "code-reading",
          evidence: "cart.py:2 sums every line.",
          presentAtBase: false,
          script: null,
        },
        model: "claude",
        sessionId: "s",
        tokens: { in: 1, out: 1 },
        usage: [],
        premiumRequests: 0,
        costEstimate: 0,
      };
    },
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

/** Runs one disprover call under `mode` with a launcher that answers. */
async function verifyUnder(mode: "auto" | "required" | "off") {
  const fixture = reviewUserFixture();
  const requests: AdapterRequest[] = [];
  const { ctx } = await makeRun({
    adapters: { claude: disprover(requests) },
    request: { thoroughShape: "lean", singleVendor: "claude" },
    deps: {
      reviewIsolation: { runner: fixture.runner(), paths: fixture.paths, mode: () => mode },
    },
  });
  ctx.state.round = 1;
  ctx.findings = [finding(ctx.state.id)];
  await ctx.store.saveGroups([], 1);
  await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
  const modes = fixture.invocations().map((argv) => argv[0]);
  return { ctx, requests, root: fixture.root, modes };
}

describe("one setting reaches every consumer", () => {
  it("puts a review-user run's calls and its scratch on the review user", async () => {
    const { ctx, requests, root, modes } = await verifyUnder("required");
    expect(ctx.state.isolation?.effective).toBe("review-user");
    const [request] = requests;
    expect(request?.isolation).toBe("review-user");
    expect(request?.scratchDir?.startsWith(`${root}${sep}`)).toBe(true);
    expect(modes).toContain("probe");
  });

  it("keeps an off run's calls and its scratch on the container user, though the launcher answers", async () => {
    const { ctx, requests, root, modes } = await verifyUnder("off");
    expect(ctx.state.isolation?.effective).toBe("container-user");
    const [request] = requests;
    expect(request?.isolation).toBe("container-user");
    expect(request?.scratchDir?.startsWith(root)).toBe(false);
    expect(request?.scratchDir?.startsWith(join(ctx.store.dir))).toBe(true);
    expect(modes).toEqual([]);
  });

  it("passes the run's isolation on to the vendor CLI request", () => {
    const cli = toCliRequest("verify", {
      prompt: "p",
      repoPath: "/w/repo",
      toolPolicy: "read-only",
      timeoutMs: 1,
      isolation: "review-user",
    });
    expect(cli.isolation).toBe("review-user");
  });
});
