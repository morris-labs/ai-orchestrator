// The usage guards on a review run: the budget in the request, the verify
// projection after the find stage, the stop-after option, and the single
// automatic resume after a usage-window reset for a run with no live owner.
import { describe, expect, it } from "vitest";
import {
  FakeClock,
  GrantingBroker,
  MemoryEventSink,
  type EngineDeps,
  type LeaseBroker,
} from "../../src/core.js";
import { ExecaRunner } from "../../src/range/exec.js";
import { InvalidStateError, RunController } from "../../src/state/controller.js";
import type { Vendor } from "@aio/contracts";
import {
  VERIFY_WEIGHTED_TOKENS_PER_CANDIDATE,
  measuredPerCall,
  projectVerify,
} from "../../src/state/budget.js";
import { Scenario, buildSampleRepo } from "./scenario.js";
import { uniqueRunId } from "./run-ids.js";

interface Setup {
  scenario: Scenario;
  clock: FakeClock;
  deps: EngineDeps;
  run: RunController;
}

async function create(
  request: Record<string, unknown>,
  options: {
    scenario?: Scenario;
    broker?: (clock: FakeClock) => LeaseBroker;
    deps?: Partial<EngineDeps>;
  } = {},
): Promise<Setup> {
  const repo = buildSampleRepo();
  const scenario = options.scenario ?? new Scenario();
  const clock = new FakeClock();
  const deps: EngineDeps = {
    adapters: scenario.adapters(),
    broker: options.broker?.(clock) ?? new GrantingBroker(clock),
    events: new MemoryEventSink("engine:test", "s", clock),
    runner: new ExecaRunner(),
    clock,
    container: "aio-agent-proj-sample",
    ...options.deps,
  };
  const run = await RunController.create(
    {
      runId: uniqueRunId(),
      projectId: "sample",
      repoPath: repo,
      depth: "thorough",
      finderPasses: 1,
      base: "origin/main",
      readOnly: true,
      ...request,
    },
    { projectRoot: repo },
    deps,
  );
  return { scenario, clock, deps, run };
}

const agentCalls = (scenario: Scenario) => scenario.calls.length;

describe("the run budget", () => {
  it("stops at a budget decision when the run reaches its call limit, keeping its findings", async () => {
    const { run, scenario } = await create({ budget: { calls: 3 } });
    await run.start();
    const state = await run.settled();
    expect(state.status).toBe("waiting_decision");
    expect(state.decision).toMatchObject({ kind: "budget", options: ["resume", "cancel"] });
    expect(state.decision?.message).toMatch(/3 of 3 calls/);
    expect(state.decision?.budget).toMatchObject({
      limits: { calls: 3 },
      spent: { calls: 3 },
    });
    expect(state.decision?.budget?.projected).toBeUndefined();
    expect(agentCalls(scenario)).toBe(3);
  });

  it("refuses a resume that leaves the run at its limit, and goes on once a person raises it", async () => {
    const { run } = await create({ budget: { calls: 3 } });
    await run.start();
    await run.settled();
    await expect(run.decide({ option: "resume", waiveFindingIds: [] })).rejects.toBeInstanceOf(
      InvalidStateError,
    );
    expect(run.state.status).toBe("waiting_decision");
    await run.decide({ option: "resume", waiveFindingIds: [], budget: { calls: 1000 } });
    const state = await run.settled();
    expect(state).toMatchObject({ status: "finished", stopReason: "findings_reported" });
    expect(state.request.budget).toEqual({ calls: 1000 });
  });

  it("counts weighted tokens toward the limit", async () => {
    const { run, scenario } = await create({ budget: { weightedTokens: 1 } });
    await run.start();
    const state = await run.settled();
    expect(state.decision?.kind).toBe("budget");
    expect(state.decision?.message).toMatch(/weighted tokens/);
    // The first calls ran before any tokens were counted; no call starts after.
    const started = agentCalls(scenario);
    expect(started).toBeGreaterThan(0);
    await run.decide({ option: "cancel", waiveFindingIds: [] });
    expect(run.state.status).toBe("cancelled");
    expect(agentCalls(scenario)).toBe(started);
  });

  it("counts the time since the run started toward its minutes", async () => {
    const { run, scenario, clock } = await create({ budget: { minutes: 1 } });
    clock.advance(2 * 60_000);
    await run.start();
    const state = await run.settled();
    expect(state.decision).toMatchObject({ kind: "budget" });
    expect(state.decision?.message).toMatch(/minutes/);
    expect(agentCalls(scenario)).toBe(0);
  });
});

describe("the verify projection", () => {
  it("stops before verifying when the projected verify cost passes the budget", async () => {
    const { run, scenario } = await create({ budget: { calls: 12 } });
    await run.start();
    const state = await run.settled();
    expect(state.stage).toBe("verify");
    expect(state.decision?.kind).toBe("budget");
    expect(state.decision?.message).toMatch(/raised 6 candidates in 6 clusters/);
    expect(state.decision?.budget).toMatchObject({
      limits: { calls: 12 },
      spent: { calls: 8 },
      projected: { candidates: 6, calls: 6 },
    });
    expect(scenario.count("verify")).toBe(0);
    expect(run.findings.length).toBeGreaterThan(0);
    expect(run.findings.every((f) => f.verdict === "pending")).toBe(true);
  });

  it("verifies after a person resumes without raising the budget, up to the limit", async () => {
    const { run, scenario } = await create({ budget: { calls: 12 } });
    await run.start();
    await run.settled();
    await run.decide({ option: "resume", waiveFindingIds: [] });
    const state = await run.settled();
    expect(scenario.count("verify")).toBeGreaterThan(0);
    // The limit still holds: the run stops at it again.
    expect(agentCalls(scenario)).toBe(12);
    expect(state).toMatchObject({
      status: "waiting_decision",
      decision: { kind: "budget", budget: { limits: { calls: 12 }, spent: { calls: 12 } } },
    });
  });
});

/** Scenario adapters whose every call reports 10,000 tokens in, 9,000 of them cache reads. */
function heavyCalls(scenario: Scenario): EngineDeps["adapters"] {
  const out: EngineDeps["adapters"] = {};
  for (const [vendor, adapter] of Object.entries(scenario.adapters())) {
    out[vendor as Vendor] = new Proxy(adapter, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver) as unknown;
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const result = await (value as (...a: unknown[]) => Promise<{ tokens: unknown }>).apply(
            target,
            args,
          );
          return { ...result, tokens: { in: 10_000, out: 0, fresh: 1_000, cacheRead: 9_000 } };
        };
      },
    });
  }
  return out;
}

describe("the verify projection from measured calls", () => {
  it("projects from the run's own find calls when no disprover call settled", async () => {
    // Each call weighs 1,900 tokens: 8 find calls and 6 candidates project to
    // about 26,600, inside the budget. The 30,000-token starting figure per
    // candidate would project 195,200 and stop the run.
    const scenario = new Scenario();
    const { run } = await create(
      { budget: { weightedTokens: 100_000 } },
      { scenario, deps: { adapters: heavyCalls(scenario) } },
    );
    await run.start();
    const state = await run.settled();
    expect(scenario.count("verify")).toBeGreaterThan(0);
    expect(state.decision?.message ?? "").not.toMatch(/candidates would bring/);
  });

  it("prefers the measured disprover calls over the find calls", () => {
    expect(
      measuredPerCall({
        reviewer: { weightedTokens: 10_000, calls: 10 },
        disprover: { weightedTokens: 990_000, calls: 3 },
      }),
    ).toBe(330_000);
    expect(measuredPerCall({ reviewer: { weightedTokens: 10_000, calls: 10 } })).toBe(1_000);
    expect(measuredPerCall({})).toBeNull();
    expect(projectVerify(4, null).weightedTokens).toBe(4 * VERIFY_WEIGHTED_TOKENS_PER_CANDIDATE);
  });

  it("projects one disprover call per cluster, not per candidate", () => {
    const projection = projectVerify(10, 1_000, 4);
    expect(projection).toMatchObject({
      candidates: 10,
      clusters: 4,
      calls: 4,
      weightedTokens: 4_000,
    });
  });
});

describe("the stop-after option", () => {
  it("ends the run after the find stage of round 1 with its candidates pending", async () => {
    const { run, scenario } = await create({ stopAfter: "find" });
    await run.start();
    const state = await run.settled();
    expect(state).toMatchObject({
      status: "finished",
      stopReason: "stopped_after_stage",
      round: 1,
    });
    expect(scenario.count("review")).toBeGreaterThan(0);
    expect(scenario.count("verify")).toBe(0);
    expect(run.findings.length).toBeGreaterThan(0);
    expect(run.findings.every((f) => f.verdict === "pending")).toBe(true);
  });

  it("ends a fixing run after the verify stage of round 1 without fixing", async () => {
    const { run, scenario } = await create({ stopAfter: "verify", readOnly: false });
    await run.start();
    const state = await run.settled();
    expect(state).toMatchObject({
      status: "finished",
      stopReason: "stopped_after_stage",
      round: 1,
    });
    expect(scenario.count("verify")).toBeGreaterThan(0);
    expect(scenario.count("sweep")).toBe(0);
    expect(scenario.count("fix")).toBe(0);
    expect(run.findings.some((f) => f.verdict === "confirmed")).toBe(true);
  });
});

/**
 * A broker that pauses every call for a usage-window reset two times: the
 * first reviewer call, and the first disprover call, each until three hours
 * after the clock at that moment.
 */
function pausingTwice(clock: FakeClock): LeaseBroker {
  const granting = new GrantingBroker(clock);
  const pauses = new Map<string, string>();
  return {
    settle: granting.settle.bind(granting),
    acquire: async (req) => {
      const role = req.role === "reviewer" || req.role === "disprover" ? req.role : null;
      if (role) {
        const until = pauses.get(role) ?? new Date(clock.now() + 3 * 3600_000).toISOString();
        pauses.set(role, until);
        if (clock.now() < Date.parse(until)) {
          return {
            decision: "pause",
            leaseId: req.leaseId,
            resumeAt: until,
            reason: "Over the ceiling.",
          };
        }
      }
      return granting.acquire(req);
    },
  };
}

describe("the automatic resume after a usage-window reset", () => {
  it("resumes a run with no live owner once, then waits for a person", async () => {
    const { run, scenario } = await create({}, { broker: pausingTwice });
    await run.start();
    const state = await run.settled();
    expect(state.status).toBe("waiting_decision");
    expect(state.decision?.kind).toBe("ceiling");
    expect(state.decision?.message).toMatch(/resumed once on its own/);
    expect(scenario.count("review")).toBeGreaterThan(0);
    expect(scenario.count("verify")).toBe(0);
    await run.decide({ option: "resume", waiveFindingIds: [] });
    expect((await run.settled()).status).toBe("finished");
  });

  it("keeps resuming a run whose box session is live", async () => {
    const { run } = await create(
      { boxId: "aio-agent-proj-sample-a1" },
      {
        broker: pausingTwice,
        deps: {
          owners: {
            liveBuild: () => false,
            liveBox: async (id) => id === "aio-agent-proj-sample-a1",
          },
        },
      },
    );
    await run.start();
    expect((await run.settled()).status).toBe("finished");
  });

  it("treats a run whose box session ended as having no live owner", async () => {
    const { run } = await create(
      { boxId: "aio-agent-proj-sample-a1" },
      {
        broker: pausingTwice,
        deps: { owners: { liveBuild: () => false, liveBox: async () => false } },
      },
    );
    await run.start();
    expect((await run.settled()).decision?.kind).toBe("ceiling");
  });
});
