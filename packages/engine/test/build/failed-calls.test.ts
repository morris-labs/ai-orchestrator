// The usage of a call that fails or that the engine stops (#100). The Codex
// adapter reads what the call spent from its rollout file, and the Claude
// adapter from its stream; the call settles its lease with those tokens, and
// the build writes a call record for it. The mock Codex CLI writes its
// rollouts in a temporary account folder, never in the real `~/.codex`.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILD_PIPELINE } from "../../src/build/index.js";
import { tempDir } from "../tmp.js";
import { REPORT, buildWorld, type BuildWorld, type MockResponse } from "./harness.js";

const DEVELOPER: MockResponse = { match: "Task T1", output: REPORT };
const CLOSING: MockResponse = {
  match: "closing record",
  output: { record: "The owner stopped the build during tests first." },
};

interface SettledLease {
  type: string;
  seat?: string;
  step?: string;
  tokens: { in: number; out: number };
}

/** The tokens of the build's settled leases, by seat and step, from its events file. */
function usageBySeatAndStep(world: BuildWorld, slug: string): Record<string, number[]> {
  const usage: Record<string, number[]> = {};
  for (const line of world.file(slug, "events.jsonl").split("\n")) {
    if (!line.includes('"lease.settled"')) continue;
    const event = JSON.parse(line) as SettledLease;
    const key = `${event.seat}/${event.step}`;
    const row = usage[key] ?? [0, 0];
    usage[key] = [row[0]! + event.tokens.in, row[1]! + event.tokens.out];
  }
  return usage;
}

/** True once the mock Codex CLI wrote a rollout file under `home`. */
function hasRollout(home: string): boolean {
  const walk = (dir: string): boolean =>
    existsSync(dir) &&
    readdirSync(dir, { withFileTypes: true }).some((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : e.name.startsWith("rollout-"),
    );
  return walk(join(home, "sessions"));
}

describe("a Codex call that fails or stops", () => {
  it("records the tokens a failed call's rollout reports, in its lease and a call record", async () => {
    const home = tempDir("aio-codex-home-");
    const world = await buildWorld({ steps: BUILD_PIPELINE, accountDirs: { codex: () => home } });
    world.script({
      codex: [{ match: "round 1 of", error: "crash", tokens: { input: 5000, output: 70 } }],
      claude: [DEVELOPER],
    });

    await world.start("cart-failed");
    const state = await world.settle("cart-failed");

    expect(state.status).toBe("waiting_escalation");
    const failed = world.jsonFiles("cart-failed", "calls/failed");
    // The call failed, and so did its one retry.
    expect(failed).toHaveLength(2);
    for (const record of failed) {
      expect(record).toMatchObject({
        vendor: "codex",
        seat: "test-engineer",
        step: "tests_first",
        outcome: "error",
        tokens: { in: 5000, out: 70 },
      });
    }
    expect(world.events.ofType("agent.finished")).toEqual([
      expect.objectContaining({ outcome: "error", tokens: expect.objectContaining({ in: 5000 }) }),
      expect.objectContaining({ outcome: "error", tokens: expect.objectContaining({ in: 5000 }) }),
    ]);
    expect(usageBySeatAndStep(world, "cart-failed")).toEqual({
      "test-engineer/tests_first": [10_000, 140],
    });
    // A failed call's record doesn't stand in for a finished one.
    expect(world.jsonFiles("cart-failed", "calls")).toEqual([]);
  });

  it("records the tokens of a call the engine stops", async () => {
    const home = tempDir("aio-codex-home-");
    const world = await buildWorld({ steps: BUILD_PIPELINE, accountDirs: { codex: () => home } });
    world.script({
      codex: [
        { match: "round 1 of", delayMs: 20_000, tokens: { input: 4000, output: 30 } },
        CLOSING,
      ],
      claude: [DEVELOPER],
    });

    await world.start("cart-stopped");
    const end = Date.now() + 20_000;
    while (!hasRollout(home) && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    await world.manager.cancel("cart-stopped");
    await world.waitFor("cart-stopped", (s) => s.closingRecord !== undefined);

    expect(world.jsonFiles("cart-stopped", "calls/failed")).toEqual([
      expect.objectContaining({
        vendor: "codex",
        seat: "test-engineer",
        step: "tests_first",
        outcome: "cancelled",
        tokens: expect.objectContaining({ in: 4000, out: 30 }),
      }),
    ]);
    const usage = usageBySeatAndStep(world, "cart-stopped");
    expect(usage["test-engineer/tests_first"]).toEqual([4000, 30]);
    expect(readFileSync(join(world.dir("cart-stopped"), "events.jsonl"), "utf8")).toContain(
      '"outcome":"cancelled"',
    );
  });
});

describe("a Claude call that the engine stops", () => {
  it("records the tokens its stream reported, in its lease and a call record", async () => {
    const world = await buildWorld();
    world.script({
      claude: [{ match: "Task T1", delayMs: 20_000, tokens: { input: 3000, output: 40 } }, CLOSING],
      codex: [CLOSING],
    });

    await world.start("cart-stopped");
    await world.waitFor("cart-stopped", () => world.calls().length > 0);
    // The mock streams its model response right after it logs the call.
    await new Promise((r) => setTimeout(r, 500));
    await world.manager.cancel("cart-stopped");
    await world.waitFor("cart-stopped", (s) => s.closingRecord !== undefined);

    expect(world.jsonFiles("cart-stopped", "calls/failed")).toEqual([
      expect.objectContaining({
        vendor: "claude",
        seat: "developer",
        step: "tasks",
        outcome: "cancelled",
        tokens: expect.objectContaining({ in: 3000, out: 40 }),
      }),
    ]);
    expect(usageBySeatAndStep(world, "cart-stopped")["developer/tasks"]).toEqual([3000, 40]);
  });
});

describe("a read-only call that changes the checkout", () => {
  it("records the tokens the call spent, though its answer came back", async () => {
    const world = await buildWorld();
    world.script({
      claude: [
        {
          match: "You are the Analyst",
          output: { title: "Cart" },
          delayMs: 1500,
          tokens: { input: 6000, output: 80 },
        },
      ],
    });

    const settled = world.manager
      .plan({
        projectId: "proj-shop",
        boxId: "box-1",
        slug: "cart-stray",
        seat: "analyst",
        brief: "Add a total to the cart.",
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    // Something else changes the checkout while each call runs, as another
    // box's package install did in a measured build. The planning seats run
    // in the planning checkout at the build's base.
    const checkout = join(world.root, ".worktrees", "plan-cart-stray");
    for (let n = 1; n <= 2; n += 1) {
      const end = Date.now() + 20_000;
      while (world.calls().length < n && Date.now() < end)
        await new Promise((r) => setTimeout(r, 25));
      writeFileSync(join(checkout, `stray-${n}.txt`), "left behind\n");
    }
    expect(String(await settled)).toMatch(/changed the worktree/);

    const failed = world.jsonFiles("cart-stray", "calls/failed");
    expect(failed.length).toBeGreaterThan(0);
    for (const record of failed) {
      expect(record).toMatchObject({
        seat: "analyst",
        step: "planning",
        outcome: "error",
        error: expect.stringContaining("changed the worktree"),
        tokens: expect.objectContaining({ in: 6000, out: 80 }),
      });
    }
    const leases = world.events.ofType("lease.settled");
    expect(leases.length).toBe(failed.length);
    for (const event of leases) {
      expect(event).toMatchObject({ tokens: expect.objectContaining({ in: 6000, out: 80 }) });
    }
  });
});
