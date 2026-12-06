import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { evidenceKindOf, finderTemplate, thoroughShape, type Finding } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import type { GrantingBroker, MemoryEventSink } from "../../src/core.js";
import { RunStore } from "../../src/run/store.js";
import { adaptFindings, adaptRunState } from "../../src/run/state-version.js";
import { RunController } from "../../src/state/controller.js";
import { makeRun } from "./harness.js";

const fixtures = join(import.meta.dirname, "../run/fixtures");

describe("saved state compatibility", () => {
  for (const fixture of readdirSync(fixtures)) {
    it(`resumes saved example ${fixture} through the review pipeline`, async () => {
      const { repo, deps, run } = await makeRun({ request: { readOnly: true } });
      const saved = JSON.parse(readFileSync(join(fixtures, fixture), "utf8"));
      const store = new RunStore(repo, run.id);
      await store.writeJson("state.json", {
        ...saved,
        id: run.id,
        request: { ...saved.request, repoPath: repo, readOnly: true },
      });
      const loaded = await RunController.load(run.id, { projectRoot: repo }, deps);
      expect(loaded.state).toMatchObject({ status: "paused", stage: "preflight" });
      await loaded.resume();
      for (let attempt = 0; attempt < 600 && loaded.running; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(loaded.state).toMatchObject({ status: "finished", stage: "done" });
      expect(loaded.state.error).toBeUndefined();
    });
  }

  it("keeps a version 4 run's budget when it loads", async () => {
    const { repo, deps, run } = await makeRun({ request: { readOnly: true } });
    const saved = JSON.parse(readFileSync(join(fixtures, "v4.json"), "utf8"));
    const store = new RunStore(repo, run.id);
    await store.writeJson("state.json", {
      ...saved,
      id: run.id,
      request: { ...saved.request, repoPath: repo },
    });
    const loaded = await RunController.load(run.id, { projectRoot: repo }, deps);
    expect(loaded.state.request.budget).toEqual({
      weightedTokens: 50_000_000,
      calls: 1000,
      minutes: 600,
    });
  });

  it("loads a version 8 run with the current finder template, and keeps a version 9 run's", () => {
    const v8 = adaptRunState(JSON.parse(readFileSync(join(fixtures, "v8.json"), "utf8")));
    expect(v8.request.finderTemplate).toBeUndefined();
    expect(finderTemplate(v8.request)).toBe("current");
    const v9 = adaptRunState(JSON.parse(readFileSync(join(fixtures, "v9.json"), "utf8")));
    expect(v9.request.finderTemplate).toBe("checklist");
  });

  it("loads a thorough run saved before version 10 with the full shape, and keeps a newer run lean", () => {
    // v8 predates depths, so it is a thorough run.
    const v8 = adaptRunState(JSON.parse(readFileSync(join(fixtures, "v8.json"), "utf8")));
    expect(thoroughShape(v8.request)).toBe("full");
    const saved = JSON.parse(readFileSync(join(fixtures, "v9.json"), "utf8"));
    const thorough = adaptRunState({ ...saved, request: { ...saved.request, depth: "thorough" } });
    expect(thorough.request.thoroughShape).toBe("full");
    // A standard run gets no shape.
    expect(adaptRunState(saved).request.thoroughShape).toBeUndefined();
    const v10 = adaptRunState(JSON.parse(readFileSync(join(fixtures, "v10.json"), "utf8")));
    expect(v10.request.thoroughShape).toBeUndefined();
    expect(thoroughShape(v10.request)).toBe("lean");
  });

  it("keeps a version 5 run's derived flows and its choice to derive them", () => {
    const saved = JSON.parse(readFileSync(join(fixtures, "v5.json"), "utf8"));
    const state = adaptRunState(saved);
    expect(state.request.deriveFlows).toBe(true);
    expect(state.derivedFlows?.flows.map((f) => [f.id, f.writers])).toEqual([
      ["state-orders", ["shop/inventory.py", "shop/pricing.py"]],
    ]);
  });

  it("loads a version 4 run, which predates derived flows, without them", () => {
    const saved = JSON.parse(readFileSync(join(fixtures, "v4.json"), "utf8"));
    const state = adaptRunState(saved);
    expect(state.derivedFlows).toBeUndefined();
    expect(state.request.deriveFlows).toBeUndefined();
  });

  it("keeps a version 6 run's intent when it loads", () => {
    const saved = JSON.parse(readFileSync(join(fixtures, "v6.json"), "utf8"));
    expect(adaptRunState(saved).request.intent).toEqual({
      source: "owner",
      text: "The cart total is the sum of the item prices, after the discount code.",
    });
  });

  it("keeps a version 7 run's yield rules when it loads", () => {
    const saved = JSON.parse(readFileSync(join(fixtures, "v7.json"), "utf8"));
    expect(adaptRunState(saved).request.yieldRules).toEqual({ continuations: false });
  });

  it("loads a version 6 run, which predates the yield rules, with every rule off", () => {
    const saved = JSON.parse(readFileSync(join(fixtures, "v6.json"), "utf8"));
    expect(adaptRunState(saved).request.yieldRules).toEqual({
      lowYieldGroups: false,
      continuations: false,
      sweep: false,
      batchVerify: false,
    });
  });

  it("loads version 7 findings without an evidence kind, and keeps version 8 kinds", () => {
    const saved = {
      id: "F-0001",
      fingerprint: "fp",
      severity: "P2",
      title: "Undo after an edit returns 500",
      file: "src/undo.ts",
      lines: [97, 105],
      failureCase: "Complete, edit, Undo.",
      category: "correctness",
      introduced: true,
      reportedBy: "claude-opus",
      alsoReportedBy: [],
      verdict: "confirmed",
      verification: "script",
      evidence: "Engine rerun at tip: exit 1.",
      runId: "01JB0000000000000000000001",
      round: 1,
      groupId: "G01",
      hunkIds: [],
      origin: "reviewer",
      history: [],
    };
    const [v7] = adaptFindings([saved], 7);
    expect(v7).not.toHaveProperty("evidenceKind");
    expect(evidenceKindOf(v7 as Finding)).toBe("static-script");
    const [v8] = adaptFindings([{ ...saved, evidenceKind: "executed" }], 8);
    expect(v8?.evidenceKind).toBe("executed");
    const v8State = JSON.parse(readFileSync(join(fixtures, "v8.json"), "utf8"));
    expect(adaptRunState(v8State).request.yieldRules).toEqual({
      continuations: false,
      sweep: true,
    });
  });

  it("loads version 4 findings without severity fields, and keeps version 6 fields", () => {
    const old = {
      id: "F-0001",
      fingerprint: "fp",
      severity: "P3",
      title: "Undo after an edit returns 500",
      file: "src/undo.ts",
      lines: [97, 105],
      failureCase: "Complete, edit, Undo.",
      category: "correctness",
      introduced: true,
      reportedBy: "claude-opus",
      alsoReportedBy: [],
      verdict: "confirmed",
      verification: "code-reading",
      evidence: "Rare edge case.",
      runId: "01JB0000000000000000000001",
      round: 1,
      groupId: "G01",
      hunkIds: [],
      origin: "reviewer",
      history: [],
    };
    const [v4] = adaptFindings([old], 4);
    expect(v4?.severity).toBe("P3");
    expect(v4).not.toHaveProperty("severityFields");
    const fields = { impact: "request_fails", reach: "ordinary_sequence", kind: "product_bug" };
    const change = {
      from: "P2",
      to: "P2",
      fields: [{ field: "kind", from: "test_gap", to: "product_bug", reason: "The 500 ships." }],
    };
    const [v6] = adaptFindings(
      [
        {
          ...old,
          severity: "P2",
          severityFields: fields,
          intentQuestion: "Which rule is meant?",
          history: [
            {
              time: "2026-12-05T09:00:00.000Z",
              verdict: "confirmed",
              actor: { kind: "agent", role: "disprover" },
              severityChange: change,
            },
            {
              time: "2026-12-05T10:00:00.000Z",
              verdict: "confirmed",
              actor: { kind: "human" },
              intentAnswer: { answer: "not_intended", note: "Count from the last completion." },
            },
          ],
        },
      ],
      6,
    );
    expect(v6?.severityFields).toEqual(fields);
    expect(v6?.intentQuestion).toBe("Which rule is meant?");
    expect(v6?.history[0]?.severityChange).toEqual(change);
    expect(v6?.history[1]?.intentAnswer).toEqual({
      answer: "not_intended",
      note: "Count from the last completion.",
    });
  });

  it("moves a version 2 run's flow reviewers out of its build option without changing the input", () => {
    const saved = JSON.parse(readFileSync(join(fixtures, "v2-build-flows.json"), "utf8"));
    const before = structuredClone(saved);
    const state = adaptRunState(saved);
    expect(saved).toEqual(before);
    expect(state.request.flowReviews).toEqual([
      expect.objectContaining({ id: "M1", title: "Cart total", files: ["src/**"] }),
    ]);
    expect(state.request.build).toMatchObject({ buildId: "01JB0000000000000000000002" });
    expect(state.request.build).not.toHaveProperty("flowReviews");
  });

  it("keeps the flow reviewers of a version 3 run", () => {
    const saved = JSON.parse(readFileSync(join(fixtures, "v3.json"), "utf8"));
    expect(adaptRunState(saved).request.flowReviews).toEqual(saved.request.flowReviews);
  });

  it("continues a saved run's lease and agent ids through the shared call core", async () => {
    const { repo, deps, run } = await makeRun({ request: { readOnly: true } });
    const saved = JSON.parse(readFileSync(join(fixtures, "v2.json"), "utf8"));
    const store = new RunStore(repo, run.id);
    await store.writeJson("state.json", {
      ...saved,
      id: run.id,
      request: { ...saved.request, repoPath: repo, readOnly: true },
    });
    // The engine.json fields the agent-call core reads, as the engine wrote
    // them before the core moved out of the run context: the ids it handed
    // out and a limit that has passed.
    const engine = await store.readJson<Record<string, unknown>>("engine.json");
    await store.writeJson("engine.json", {
      ...engine,
      counters: { finding: 0, agent: 4, lease: 5 },
      limitedVendors: { codex: { until: "2020-01-01T00:00:00.000Z", message: "usage limit" } },
    });
    const loaded = await RunController.load(run.id, { projectRoot: repo }, deps);
    await loaded.resume();
    for (let attempt = 0; attempt < 600 && loaded.running; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(loaded.state.error).toBeUndefined();
    expect(loaded.state).toMatchObject({ status: "finished", stage: "done" });
    const leases = (deps.broker as GrantingBroker).requests.map((r) => r.leaseId);
    expect(leases[0]).toBe(`${run.id}-L6`);
    const agents = (deps.events as MemoryEventSink).ofType("agent.started").map((e) => e.agentId);
    expect(agents[0]).toBe(`${run.id}-A5`);
  });
});
