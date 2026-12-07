// A review run that names its own account per vendor: every call on that
// vendor, follow-ups and continuations included, names the account, and
// every lease tells the server which accounts the run uses.
import type { LeaseRequest, Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import {
  FakeClock,
  GrantingBroker,
  MemoryEventSink,
  type AdapterRequest,
  type EngineDeps,
  type VendorAdapter,
} from "../../src/core.js";
import { ExecaRunner } from "../../src/range/exec.js";
import { RunController } from "../../src/state/controller.js";
import { Scenario, buildSampleRepo } from "./scenario.js";
import { uniqueRunId } from "./run-ids.js";

interface SeenCall {
  vendor: Vendor;
  method: string;
  account: string | undefined;
}

/** Wraps each adapter so the test sees the account every call names. */
function recording(adapters: EngineDeps["adapters"], seen: SeenCall[]): EngineDeps["adapters"] {
  const out: EngineDeps["adapters"] = {};
  for (const [vendor, adapter] of Object.entries(adapters) as Array<[Vendor, VendorAdapter]>) {
    out[vendor] = new Proxy(adapter, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== "function" || prop === "detectLimit" || prop === "isRetryable") {
          return value;
        }
        return (request: AdapterRequest & { account?: string }) => {
          seen.push({ vendor, method: String(prop), account: request.account });
          return (value as (r: AdapterRequest) => unknown).call(target, request);
        };
      },
    });
  }
  return out;
}

function setup(scenario: Scenario) {
  const clock = new FakeClock();
  const granting = new GrantingBroker(clock);
  const leases: LeaseRequest[] = [];
  const seen: SeenCall[] = [];
  const deps: EngineDeps = {
    adapters: recording(scenario.adapters(), seen),
    broker: {
      settle: granting.settle.bind(granting),
      acquire: (req) => {
        leases.push(req);
        return granting.acquire(req);
      },
    },
    events: new MemoryEventSink("engine:test", "s", clock),
    runner: new ExecaRunner(),
    clock,
    container: "c",
  };
  return { deps, leases, seen };
}

describe("a review run with its own accounts", () => {
  it("names the run's account on every call of that vendor and on every lease", async () => {
    const repo = buildSampleRepo();
    const { deps, leases, seen } = setup(new Scenario());
    const run = await RunController.create(
      {
        runId: uniqueRunId(),
        projectId: "sample",
        repoPath: repo,
        depth: "thorough",
        accounts: { claude: "claude/work", codex: "codex/work" },
      },
      { projectRoot: repo },
      deps,
    );
    expect(run.state.request.accounts).toEqual({ claude: "claude/work", codex: "codex/work" });
    await run.start();
    expect((await run.settled()).status).toBe("finished");

    for (const vendor of ["claude", "codex"] as const) {
      const calls = seen.filter((c) => c.vendor === vendor);
      expect(new Set(calls.map((c) => c.account))).toEqual(new Set([`${vendor}/work`]));
    }
    // Reviews, continuations, disprovers, fixes, and confirmers alike.
    const named = seen.filter((c) => c.vendor !== "copilot").map((c) => c.method);
    for (const method of ["review", "continueReview", "verify", "fix", "confirm"]) {
      expect(named).toContain(method);
    }
    // A vendor the run doesn't name keeps its default account.
    const others = seen.filter((c) => c.vendor === "copilot");
    expect(others.length).toBeGreaterThan(0);
    expect(new Set(others.map((c) => c.account))).toEqual(new Set([undefined]));
    expect(leases.length).toBeGreaterThan(0);
    for (const lease of leases) {
      expect(lease.accounts).toEqual({ claude: "claude/work", codex: "codex/work" });
    }
  });

  it("leaves calls and leases on the default accounts when the run names none", async () => {
    const repo = buildSampleRepo();
    const { deps, leases, seen } = setup(new Scenario());
    const run = await RunController.create(
      { runId: uniqueRunId(), projectId: "sample", repoPath: repo },
      { projectRoot: repo },
      deps,
    );
    await run.start();
    await run.settled();
    expect(new Set(seen.map((c) => c.account))).toEqual(new Set([undefined]));
    for (const lease of leases) expect(lease).not.toHaveProperty("accounts");
  });
});
