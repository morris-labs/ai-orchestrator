// How one call follows its run's isolation (`CliRequest.isolation`), which
// the core sets from the run's `reviewIsolation` setting, and the rule that
// a call whose scratch folder is on the review volume never runs as the
// container user.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { planIsolation } from "../../src/adapters/isolation.js";
import type { ReviewIsolationStatus, ReviewRunner } from "../../src/adapters/review-runner.js";
import { AdapterError, type CliRequest } from "../../src/adapters/types.js";
import { REVIEW_PATHS, type ReviewPaths } from "../../src/review-run/paths.js";

const Output = z.object({});

function fakeRunner(status: ReviewIsolationStatus): ReviewRunner & { probes: number } {
  const runner = {
    probes: 0,
    probe: async () => {
      runner.probes += 1;
      return status;
    },
  };
  return runner as unknown as ReviewRunner & { probes: number };
}

const AVAILABLE: ReviewIsolationStatus = { available: true, engine: "e", reviewUid: 64900 };
const MISSING: ReviewIsolationStatus = {
  available: false,
  kind: "missing",
  reason: "No launcher.",
};

const paths: ReviewPaths = { ...REVIEW_PATHS, root: "/vol/aio-review" };

function req(extra: Partial<CliRequest<unknown>> = {}): CliRequest<unknown> {
  return {
    prompt: "p",
    cwd: "/w/repo",
    tools: "read-only",
    timeoutMs: 1000,
    outputSchema: Output,
    ...extra,
  };
}

describe("planIsolation with the run's isolation", () => {
  it("runs a call of a container-user run as the container user without probing", async () => {
    const runner = fakeRunner(AVAILABLE);
    const plan = await planIsolation(
      "codex",
      { runner, paths },
      req({ isolation: "container-user" }),
      "reviewer",
    );
    expect(plan.isolated).toBe(false);
    expect(runner.probes).toBe(0);
  });

  it("runs a call of a review-user run as the review user", async () => {
    const plan = await planIsolation(
      "codex",
      { runner: fakeRunner(AVAILABLE), paths },
      req({ isolation: "review-user" }),
      "disprover",
    );
    expect(plan).toMatchObject({ isolated: true, reviewUid: 64900 });
  });

  it("never falls back to the container user in a review-user run, even when the launcher went missing", async () => {
    await expect(
      planIsolation(
        "codex",
        { runner: fakeRunner(MISSING), paths },
        req({ isolation: "review-user" }),
        "reviewer",
      ),
    ).rejects.toMatchObject({ kind: "unavailable" });
    await expect(
      planIsolation("codex", undefined, req({ isolation: "review-user" }), "reviewer"),
    ).rejects.toBeInstanceOf(AdapterError);
  });

  it("keeps the fixer as the container user in a review-user run", async () => {
    const plan = await planIsolation(
      "codex",
      { runner: fakeRunner(AVAILABLE), paths },
      req({ isolation: "review-user", tools: "write" }),
      "fixer",
    );
    expect(plan.isolated).toBe(false);
  });
});

describe("a scratch folder on the review volume", () => {
  const scratchDir = join(paths.root, "runs", "R1", "scratch", "F-0001");

  it("refuses to run the call as the container user", async () => {
    const refusal = planIsolation(
      "codex",
      { runner: fakeRunner(AVAILABLE), paths },
      req({ isolation: "container-user", scratchDir }),
      "disprover",
    );
    await expect(refusal).rejects.toMatchObject({ kind: "unavailable" });
    await expect(refusal).rejects.toThrow(/review volume/);
    await expect(
      planIsolation(
        "copilot",
        { runner: fakeRunner(MISSING), paths },
        req({ scratchDir }),
        "disprover",
      ),
    ).rejects.toThrow(/review volume/);
  });

  it("runs the call as the review user", async () => {
    const plan = await planIsolation(
      "codex",
      { runner: fakeRunner(AVAILABLE), paths },
      req({ isolation: "review-user", scratchDir }),
      "disprover",
    );
    expect(plan.isolated).toBe(true);
  });

  it("leaves a scratch folder elsewhere to the run's user", async () => {
    const plan = await planIsolation(
      "codex",
      { runner: fakeRunner(AVAILABLE), paths },
      req({ isolation: "container-user", scratchDir: "/w/repo/.aio/runs/R1/scratch/F-0001" }),
      "disprover",
    );
    expect(plan.isolated).toBe(false);
  });
});
