// The coverage statement of a real run on tools/sample-repo, read from the
// run's own files through the run controller.
import { CoverageStatementSchema } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { FakeClock, GrantingBroker, MemoryEventSink, type EngineDeps } from "../../src/core.js";
import { ExecaRunner } from "../../src/range/exec.js";
import { RunController } from "../../src/state/controller.js";
import { Scenario, buildSampleRepo } from "../state/scenario.js";
import { uniqueRunId } from "../state/run-ids.js";

async function finishedRun(request: Record<string, unknown>) {
  const repo = buildSampleRepo();
  const scenario = new Scenario();
  const clock = new FakeClock();
  const deps: EngineDeps = {
    adapters: scenario.adapters(),
    broker: new GrantingBroker(clock),
    events: new MemoryEventSink("engine:test", "s", clock),
    runner: new ExecaRunner(),
    clock,
    container: "aio-agent-proj-sample",
  };
  const run = await RunController.create(
    {
      runId: uniqueRunId(),
      projectId: "sample",
      repoPath: repo,
      base: "origin/main",
      readOnly: true,
      ...request,
    },
    { projectRoot: repo },
    deps,
  );
  await run.start();
  await run.settled();
  return run;
}

describe("RunController.coverage", () => {
  it("states what a finished read-only run reviewed and verified", async () => {
    const run = await finishedRun({ depth: "standard" });
    const s = CoverageStatementSchema.parse(await run.coverage());
    const groups = await run.groups();
    expect(s.runId).toBe(run.state.id);
    expect(s.settings).toMatchObject({
      depth: "standard",
      readOnly: true,
      rounds: run.state.round,
    });
    expect(s.rounds[0]).toMatchObject({
      round: 1,
      complete: true,
      groups: groups.length,
      unreviewed: [],
    });
    expect(s.rounds[0]?.reviewed.reduce((n, r) => n + r.groups, 0)).toBe(s.rounds[0]?.groups);
    expect(groups.length).toBeGreaterThan(0);
    expect(s.candidates.raised).toBeGreaterThan(0);
    expect(s.candidates.findings).toBe(run.findings.length);
    expect(s.settings.roles.map((r) => r.role)).toContain("reviewer");
    expect(s.settings.roles.find((r) => r.role === "reviewer")?.calls).toBeGreaterThan(0);
    expect(s.summary).toMatch(/^Reviewed \d+ of \d+ file groups/);
  });

  it("states that a stop-after-find run left verification undone", async () => {
    const run = await finishedRun({ depth: "standard", stopAfter: "find" });
    expect(run.state.stopReason).toBe("stopped_after_stage");
    const s = await run.coverage();
    expect(s.outcome).toBe("incomplete");
    expect(s.skipped).toContainEqual({
      kind: "stop_after",
      reason:
        "The run ended after the find stage of round 1, as the request asked, so no later stage ran.",
    });
    expect(s.candidates.verified).toBe(0);
  });
});
