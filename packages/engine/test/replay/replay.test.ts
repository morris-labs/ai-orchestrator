// The replay harness over a small synthetic fixture: a one-task cart build
// that tools/replay exported from a harness build. The tests copy the
// fixture, change the copy, and check how the replay matches calls by key,
// answers the plan's commands, and compares the final state.
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ExpectedState } from "@aio/replay";
import { tempDir } from "../tmp.js";
import { compareStates, fixtureDirs, replayFixture } from "./replay.js";

const FIXTURE = join(import.meta.dirname, "fixtures", "cart-total");

/** A copy of the cart fixture, with `change` applied to each JSON file it names. */
function fixtureCopy(change: Record<string, (value: never) => unknown> = {}): string {
  const dir = join(tempDir("aio-replay-fixture-"), "cart-total");
  cpSync(FIXTURE, dir, { recursive: true });
  for (const [file, edit] of Object.entries(change)) {
    const path = join(dir, file);
    writeFileSync(
      path,
      `${JSON.stringify(edit(JSON.parse(readFileSync(path, "utf8")) as never), null, 2)}\n`,
    );
  }
  return dir;
}

const FINISHED: ExpectedState = {
  status: "finished",
  step: "release_ready",
  tasks: { T1: { status: "done", attempts: 1 } },
  escalations: [],
  lockedTests: ["test/cart.test.mjs > AC1: the cart reports the sum of its item prices"],
};

describe("a replay", () => {
  it("answers each call by its key, applies its patch, and finishes as recorded", async () => {
    const result = await replayFixture(fixtureCopy());

    expect(result.failures).toEqual([]);
    expect(result.mismatches).toEqual([]);
    expect(result).toMatchObject({ ended: "settled", passed: true, unusedCalls: [] });
    expect(result.calls).toEqual(["tests-first-round-1", "T1-attempt-1", "release-scribe"]);
    expect(result.actual).toEqual(FINISHED);
    // Every plan command took a recorded result.
    expect(result.unrecordedCommands).toEqual([]);
  }, 60_000);

  it("fails on a call that the fixture doesn't hold, and names its key", async () => {
    const dir = fixtureCopy({
      "calls.json": (calls: { key: string }[]) => calls.filter((c) => c.key !== "T1-attempt-1"),
    });

    const result = await replayFixture(dir);

    expect(result.ended).toBe("unknown_call");
    expect(result.failures).toEqual([
      "The engine made call T1-attempt-1, which the fixture doesn't hold.",
    ]);
    expect(result.passed).toBe(false);
  }, 60_000);

  it("answers a renamed call key through the fixture's aliases", async () => {
    const dir = fixtureCopy({
      "calls.json": (calls: { key: string }[]) =>
        calls.map((c) => (c.key === "T1-attempt-1" ? { ...c, key: "T1-first-try" } : c)),
      "gates.json": (phases: { after: string | null }[]) =>
        phases.map((p) => (p.after === "T1-attempt-1" ? { ...p, after: "T1-first-try" } : p)),
      "fixture.json": (fixture: object) => ({
        ...fixture,
        aliases: { "T1-attempt-1": "T1-first-try" },
      }),
    });

    const result = await replayFixture(dir);

    expect(result.failures).toEqual([]);
    expect(result.calls).toContain("T1-first-try");
    expect(result.passed).toBe(true);
  }, 60_000);

  it("reports each way the final state differs from the expected state", async () => {
    const dir = fixtureCopy({
      "fixture.json": (fixture: { expected: ExpectedState }) => ({
        ...fixture,
        expected: {
          ...fixture.expected,
          tasks: { T1: { status: "done", attempts: 2 } },
          escalations: ["release_ready"],
        },
      }),
    });

    const result = await replayFixture(dir);

    expect(result.failures).toEqual([]);
    expect(result.mismatches).toEqual([
      "task T1 attempts: expected 2, got 1",
      "escalation kinds: expected [release_ready], got []",
    ]);
    expect(result.passed).toBe(false);
  }, 60_000);

  it("stops at a cut fixture's end call with the state the build had then", async () => {
    const dir = fixtureCopy({
      "fixture.json": (fixture: object) => ({
        ...fixture,
        end: { call: "release-scribe" },
        expected: {
          status: "running",
          step: "release_ready",
          tasks: null,
          escalations: [],
          lockedTests: null,
        },
      }),
      "calls.json": (calls: { key: string }[]) => calls.filter((c) => c.key !== "release-scribe"),
    });

    const result = await replayFixture(dir);

    expect(result.failures).toEqual([]);
    expect(result.mismatches).toEqual([]);
    expect(result).toMatchObject({ ended: "end_call", passed: true });
  }, 60_000);

  it("fails a command with exit code 127 when the fixture holds no result for it", async () => {
    const dir = fixtureCopy({ "gates.json": () => [] });

    const result = await replayFixture(dir);

    expect(result.unrecordedCommands[0]).toMatch(/^node .* \(after the start\)$/);
    expect(result.passed).toBe(false);
  }, 60_000);
});

describe("compareStates", () => {
  it("finds no difference between equal states", () => {
    expect(compareStates(FINISHED, FINISHED)).toEqual([]);
  });

  it("skips the parts the expected state leaves out as null", () => {
    const loose: ExpectedState = { ...FINISHED, step: null, tasks: null, lockedTests: null };
    expect(
      compareStates(loose, { ...FINISHED, step: "review", tasks: {}, lockedTests: [] }),
    ).toEqual([]);
  });

  it("names a missing task, a changed status, and locked tests on each side", () => {
    const actual: ExpectedState = {
      ...FINISHED,
      status: "waiting_escalation",
      tasks: { T2: { status: "done", attempts: 1 } },
      lockedTests: ["test/other.test.mjs > AC2: other"],
    };

    expect(compareStates(FINISHED, actual)).toEqual([
      "status: expected finished, got waiting_escalation",
      'task T1: expected {"status":"done","attempts":1}, got none',
      'task T2: expected none, got {"status":"done","attempts":1}',
      "locked tests missing (1): test/cart.test.mjs > AC1: the cart reports the sum of its item prices",
      "locked tests not expected (1): test/other.test.mjs > AC2: other",
    ]);
  });

  it("compares escalation kinds in order", () => {
    expect(
      compareStates(
        { ...FINISHED, escalations: ["preflight", "release_ready"] },
        { ...FINISHED, escalations: ["release_ready", "preflight"] },
      ),
    ).toEqual([
      "escalation kinds: expected [preflight, release_ready], got [release_ready, preflight]",
    ]);
  });
});

describe("fixtureDirs", () => {
  it("finds the fixture folders in a folder, or the folder itself when it is one", () => {
    const root = tempDir("aio-replay-root-");
    cpSync(FIXTURE, join(root, "b"), { recursive: true });
    cpSync(FIXTURE, join(root, "a"), { recursive: true });

    expect(fixtureDirs(root)).toEqual([join(root, "a"), join(root, "b")]);
    expect(fixtureDirs(join(root, "a"))).toEqual([join(root, "a")]);
    expect(fixtureDirs(join(root, "missing"))).toEqual([]);
  });
});
