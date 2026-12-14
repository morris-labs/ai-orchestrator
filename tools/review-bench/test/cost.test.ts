// The cost reader on events that a crash, a pause, or a restart left.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { activeMinutes, readCost } from "../src/cost.js";
import { tempDir } from "./tmp.js";

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
const MIN = 60_000;

describe("the cost reader", () => {
  it("skips an agent.finished line that a crash cut short", async () => {
    const dir = tempDir("review-bench-cost-");
    const finished = {
      time: at(1),
      type: "agent.finished",
      agentId: "a1",
      vendor: "claude",
      role: "reviewer",
      round: 1,
      outcome: "ok",
      tokens: { fresh: 100, cacheWrite: 0, cacheRead: 0, out: 10 },
    };
    writeFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify(finished)}\n{"time":"${at(2)}","type":"agent.finished","vendor":"cl\n`,
    );
    const cost = await readCost(dir, []);
    expect(cost.calls).toBe(1);
  });

  it("stops counting a call as running once the run stops or another engine takes over", () => {
    // A call starts at 0 and never finishes; the engine dies, and the run is
    // resumed by another engine an hour later. Only the first 5 minutes and
    // the last minute count.
    expect(
      activeMinutes([
        { ms: 0, agentStarted: "a1", stream: "s1" },
        { ms: 5 * MIN, stream: "s1" },
        { ms: 65 * MIN, stream: "s2" },
        { ms: 125 * MIN, stream: "s2" },
        { ms: 126 * MIN, stream: "s2" },
      ]),
    ).toBe(6);
    // The run fails while the call is in flight; a person resumes it later.
    expect(
      activeMinutes([
        { ms: 0, agentStarted: "a1" },
        { ms: 5 * MIN, idle: true },
        { ms: 65 * MIN },
        { ms: 66 * MIN },
      ]),
    ).toBe(6);
  });

  it("reads a run's status from its run.changed events", async () => {
    const dir = tempDir("review-bench-cost-");
    const line = (o: Record<string, unknown>) => `${JSON.stringify({ streamId: "s1", ...o })}\n`;
    writeFileSync(
      join(dir, "events.jsonl"),
      line({ time: at(0), type: "agent.started", agentId: "a1" }) +
        line({ time: at(5), type: "run.changed", run: { id: "R", status: "paused" } }) +
        line({ time: at(65), type: "run.changed", run: { id: "R", status: "running" } }) +
        line({ time: at(66), type: "stage.changed" }),
    );
    expect((await readCost(dir, [])).wallMinutes).toBe(6);
  });
});
