// A single-vendor review run: every agent call goes to the one vendor, on the
// sample repository, with adapters for every vendor configured.
import type { LeaseRequest } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { FakeClock, GrantingBroker, MemoryEventSink, type EngineDeps } from "../../src/core.js";
import { ExecaRunner } from "../../src/range/exec.js";
import { InvalidStateError, RunController } from "../../src/state/controller.js";
import { contextOf } from "./harness.js";
import { Scenario, buildSampleRepo } from "./scenario.js";
import { uniqueRunId } from "./run-ids.js";

function setup(scenario: Scenario, adapters?: EngineDeps["adapters"]) {
  const clock = new FakeClock();
  const granting = new GrantingBroker(clock);
  const events = new MemoryEventSink("engine:test", "s", clock);
  const leases: LeaseRequest[] = [];
  const deps: EngineDeps = {
    adapters: adapters ?? scenario.adapters(),
    broker: {
      settle: granting.settle.bind(granting),
      acquire: (req) => {
        leases.push(req);
        return granting.acquire(req);
      },
    },
    events,
    runner: new ExecaRunner(),
    clock,
    container: "c",
  };
  return { deps, events, leases };
}

function create(repo: string, deps: EngineDeps, extra: Record<string, unknown> = {}) {
  return RunController.create(
    { runId: uniqueRunId(), projectId: "sample", repoPath: repo, depth: "thorough", ...extra },
    { projectRoot: repo },
    deps,
  );
}

describe("a single-vendor review run", () => {
  it("makes every call on Claude, with the cross-vendor rule off", async () => {
    const repo = buildSampleRepo();
    // Claude reports what the scenario has Codex find, so every stage has work.
    const scenario = new Scenario({
      forceReports: ["B1", "B4", "B7"].map((bugId) => ({ vendor: "claude", round: 1, bugId })),
    });
    const { deps, events, leases } = setup(scenario);
    const run = await create(repo, deps, {
      profile: "offload",
      singleVendor: "claude",
      rootCauses: true,
    });
    expect(run.state.request).toMatchObject({ singleVendor: "claude", crossVendor: false });
    expect(run.state.roles).toEqual({
      reviewer: ["claude"],
      disprover: "claude",
      confirmer: "claude",
      fixer: "claude",
    });
    await run.start();
    const state = await run.settled();
    expect(state.status).toBe("finished");
    const started = events.ofType("agent.started");
    expect(started.length).toBeGreaterThan(0);
    expect(new Set(started.map((e) => e.vendor))).toEqual(new Set(["claude"]));
    // The run made more than review calls: disprovers, the fixer, and the confirmer.
    expect(new Set(started.map((e) => e.role))).toEqual(
      new Set(["reviewer", "disprover", "fixer", "confirmer", "sweeper"]),
    );
    expect(new Set(leases.map((l) => l.vendor))).toEqual(new Set(["claude"]));
    // No lease lets the server move a call to another vendor.
    for (const lease of leases) expect(lease.exclude).toEqual(["codex", "copilot"]);
    expect(events.ofType("role.reassigned")).toEqual([]);
  });

  it("refuses an assignment to another vendor and finishing with Claude on another vendor", async () => {
    const repo = buildSampleRepo();
    const { deps } = setup(new Scenario());
    const run = await create(repo, deps, { singleVendor: "claude" });
    await expect(run.assign("disprover", ["codex"])).rejects.toBeInstanceOf(InvalidStateError);
    await expect(run.assign("disprover", ["codex"])).rejects.toThrow(/only claude/);
    await expect(run.assign("disprover", ["claude"])).resolves.toMatchObject({
      roles: { disprover: "claude" },
    });
  });

  it("refuses to retry a failed single-vendor Codex run by finishing with Claude", async () => {
    const repo = buildSampleRepo();
    const { deps } = setup(new Scenario());
    const run = await create(repo, deps, { singleVendor: "codex" });
    contextOf(run).state.status = "failed";
    await expect(run.retry({ finishWithClaude: true })).rejects.toThrow(/only codex/);
    expect(run.state.status).toBe("failed");
    expect(run.state.roles.disprover).toBe("codex");
  });

  it("refuses a single vendor that has no adapter", async () => {
    const repo = buildSampleRepo();
    const scenario = new Scenario();
    const { deps } = setup(scenario, scenario.adapters(["codex", "copilot"]));
    await expect(create(repo, deps, { singleVendor: "claude" })).rejects.toMatchObject({
      code: "validation",
      message: "No adapter is configured for claude.",
    });
  });
});
