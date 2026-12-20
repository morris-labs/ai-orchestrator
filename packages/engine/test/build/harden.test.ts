// The harden step through the engine build API: the fresh-clone check and
// the UI check run before the review, so their fixes and tests are part of
// what it reads, and release ready still runs what the review can break.
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BuildPlanInput, EscalationResolveInput } from "@aio/contracts";
import { FRESH_CLONE_FIXES } from "../../src/build/fresh-clone.js";
import { BUILD_PIPELINE } from "../../src/build/index.js";
import { UI_CHECK_ROUNDS } from "../../src/build/steps/ui-check.js";
import { tempDir } from "../tmp.js";
import {
  CART_DONE,
  REPORT,
  STEPS_BEFORE_HARDEN,
  buildWorld,
  cartPlan,
  startedCall,
  type BuildWorld,
  type BuildWorldOptions,
  type MockCall,
  type MockResponse,
} from "./harness.js";

const SLUG = "cart-total";

/** Every step of the pipeline, with the review and the release ready step. */
const ALL: BuildWorldOptions = { steps: BUILD_PIPELINE, review: true, release: true };

/** A server that listens on `PORT` until it is stopped. */
const SERVER = [
  'import { createServer } from "node:http";',
  'createServer((_req, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");',
  "",
].join("\n");

/** A browser-style check for AC3 that passes once the cart total exists. */
const UI_TEST = [
  "// AC3: the checkout page shows the cart total.",
  'import assert from "node:assert/strict";',
  'import { total } from "../src/cart.mjs";',
  'assert.equal(`Total: ${total([{ price: 2 }, { price: 3 }])}`, "Total: 5");',
  'console.log("ok - AC3 the checkout page shows the cart total");',
  "",
].join("\n");

/** The Developer of T1, which meets every criterion and writes `files` beside the cart total. */
function developer(files: Record<string, string> = {}): MockResponse {
  return {
    key: "T1-attempt-1",
    output: {
      ...REPORT,
      criteria: ["AC1", "AC2", "AC3"].map((id) => ({ id, met: true })),
    },
    writeFiles: { "src/cart.mjs": CART_DONE, ...files },
  };
}

/** The Test engineer's first tests first round: the red test for AC1. */
const TEST_ENGINEER: MockResponse = {
  match: "round 1 of",
  output: {
    summary: "Wrote the tests first.",
    tests: [
      {
        file: "test/cart.test.mjs",
        name: "AC1: the cart reports the sum of its item prices",
        criterion: "AC1",
        command: "node test/cart.test.mjs",
      },
    ],
  },
  writeFiles: {
    "test/cart.test.mjs": [
      "// AC1: the cart reports the sum of its item prices.",
      'import assert from "node:assert/strict";',
      'import { total } from "../src/cart.mjs";',
      "assert.equal(total([{ price: 2 }, { price: 3 }]), 5);",
      "",
    ].join("\n"),
  },
};

const SCRIBE: MockResponse = {
  match: "Task release",
  output: {
    summary: "Recorded the cart total.",
    pullRequest: { title: "feat(cart): add the cart total", body: "Adds `total()` to the cart." },
    records: [{ path: "CHANGELOG.md", kind: "changelog" }],
  },
  writeFiles: { "CHANGELOG.md": "# Changelog\n\n- Add the cart total.\n" },
};

/** Review answers that find nothing. */
const CLEAN_REVIEW: MockResponse = { output: { findings: [] } };

/** A fresh-clone fix that adds the missing server. */
const SERVER_FIX: MockResponse = {
  match: "Task fresh-clone",
  output: { summary: "Added the server.", criteria: [] },
  writeFiles: { "server.mjs": SERVER },
};

/** A fresh-clone fix that changes nothing. */
const NO_FIX: MockResponse = {
  match: "Task fresh-clone",
  output: { summary: "Found nothing to change.", criteria: [] },
};

/** The Test engineer's UI check entry for the browser test of AC3. */
const AC3_TEST = {
  file: "e2e/checkout.spec.mjs",
  name: "AC3 the checkout page shows the cart total",
  criterion: "AC3",
  command: "node e2e/checkout.spec.mjs",
};

/** The Test engineer's UI check answer, which lists the browser test that the Developer wrote. */
const UI_CHECK: MockResponse = {
  match: "Task ui-check",
  output: { summary: "Listed the UI check.", tests: [AC3_TEST] },
};

/**
 * A UI check answer whose test passes, with a stray entry that fails the
 * round. It stands in for an engine defect that keeps a proof that passes
 * out of the lock.
 */
const UI_CHECK_DEFECT: MockResponse = {
  match: "Task ui-check",
  output: {
    summary: "Listed the UI check.",
    tests: [AC3_TEST, { file: "e2e/checkout.spec.mjs", name: "AC3 again", criterion: "AC3" }],
  },
};

const FLAW = {
  severity: "P2",
  title: "total() ignores item quantity",
  file: "src/cart.mjs",
  lines: [1, 3],
  failure_case: "A cart with one item of price 2 and quantity 3 totals 2 instead of 6.",
  category: "correctness",
  introduced: true,
};

const VERDICT = {
  id: "F-0001",
  verdict: "confirmed",
  verification: "code-reading",
  evidence: "total() adds item.price and never reads item.quantity.",
};

/** The cart total with the planted flaw fixed. */
const CART_FIXED =
  "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price * (item.quantity ?? 1), 0);\n}\n";

/** Review answers that find the planted flaw once, and whose fixer also writes `files`. */
function reviewWithFix(files: Record<string, string>): MockResponse[] {
  return [
    {
      match: "Fix (these|the) confirmed findings",
      output: { fixed: ["F-0001"], notFixed: [], summary: "Counted the quantity." },
      writeFiles: { "src/cart.mjs": CART_FIXED, ...files },
      commit: "fix(cart): count item quantity (F-1)",
    },
    { match: "Another agent fixed", output: { incomplete: [], findings: [] } },
    { match: "[Dd]isprove", output: { verdicts: [VERDICT], ...VERDICT } },
    { match: "quantity", output: { findings: [] } },
    { times: 1, output: { findings: [FLAW] } },
    CLEAN_REVIEW,
  ];
}

/** Listens on `port` of 127.0.0.1, and returns what closes it, or `null` when the port is taken. */
async function hold(port: number): Promise<(() => Promise<void>) | null> {
  const server = createServer();
  const open = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => resolve(true));
  });
  return open ? () => new Promise((resolve) => server.close(() => resolve())) : null;
}

/** A free port below the range that the system gives to outgoing connections. */
async function freePort(): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const close = await hold(port);
    if (!close) continue;
    await close();
    return port;
  }
  throw new Error("No free port between 20000 and 32000.");
}

/** The cart plan with a server on `port` that the product starts with. */
function serverPlan(port: number, overrides: Partial<BuildPlanInput> = {}): BuildPlanInput {
  const plan = cartPlan({ push: false, ...overrides });
  return {
    ...plan,
    tasks: plan.tasks.map((t) => ({ ...t, ownedFiles: [...(t.ownedFiles ?? []), "server.mjs"] })),
    commands: {
      ...plan.commands,
      setup: [{ command: "node --version" }],
      start: [{ command: `PORT=${port} node server.mjs`, ready: { port } }],
    },
  };
}

/** The cart plan with AC3, a UI check criterion whose browser test the one task owns. */
function uiPlan(overrides: Partial<BuildPlanInput> = {}): BuildPlanInput {
  const plan = cartPlan({ push: false, ...overrides });
  return {
    ...plan,
    criteria: [
      ...plan.criteria,
      { id: "AC3", text: "The checkout page shows the cart total.", verification: "ui" },
    ],
    tasks: plan.tasks.map((t) => ({
      ...t,
      criteria: ["AC1", "AC3"],
      ownedFiles: [...(t.ownedFiles ?? []), "e2e/checkout.spec.mjs"],
    })),
  };
}

function json<T>(world: BuildWorld, path: string): T {
  return JSON.parse(world.file(SLUG, path)) as T;
}

/** The keys of the calls whose prompt holds `text`, oldest first. */
function keysOf(world: BuildWorld, text: string): (string | undefined)[] {
  return world
    .calls()
    .filter((c) => c.prompt.includes(text))
    .map((c) => c.callKey);
}

/** True for a call of the build's review run: every other call's key names its step or task. */
function isReviewCall(call: MockCall): boolean {
  return !/^(tests-first|T1|harden|fresh-clone|release)-/.test(call.callKey ?? "");
}

/** The steps that the build's events showed, in order. */
function stepsSeen(world: BuildWorld): string[] {
  return [...new Set(world.events.ofType("build.changed").map((e) => e.build.step as string))];
}

describe("the harden step's fresh-clone check", () => {
  it("fixes a failure before the review starts, so the review reads the fix", async () => {
    const world = await buildWorld(ALL);
    world.script({
      codex: [TEST_ENGINEER, SCRIBE, CLEAN_REVIEW],
      claude: [SERVER_FIX, developer(), CLEAN_REVIEW],
    });

    await world.start(SLUG, serverPlan(await freePort()));
    const state = await world.settle(SLUG);

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(state.escalations).toEqual([]);
    expect(stepsSeen(world)).toEqual([...BUILD_PIPELINE]);
    const calls = world.calls();
    const fix = calls.findIndex((c) => c.prompt.includes("Task fresh-clone"));
    const review = calls.findIndex(isReviewCall);
    expect(fix).toBeGreaterThan(0);
    expect(review).toBeGreaterThan(fix);
    expect(calls[review]?.prompt).toContain("server.mjs");
    expect(calls[fix]?.prompt).toContain("the review run hasn't started yet");
    expect(world.events.ofType("agent.started")).toContainEqual(
      expect.objectContaining({ seat: "developer", step: "harden" }),
    );
    // One fix call, at harden. Release ready's own run then passes without one.
    expect(keysOf(world, "Task fresh-clone")).toEqual(["harden-fresh-clone-fix-0-1"]);
    expect(json(world, "harden/fresh-clone-fixes.json")).toEqual({ round: 0, attempts: 1 });
    expect(json(world, "harden/fresh-clone.json")).toMatchObject({ passed: true });
    expect(json(world, "release/fresh-clone.json")).toMatchObject({ passed: true });
    expect(existsSync(join(world.dir(SLUG), "release/fresh-clone-fixes.json"))).toBe(false);
  }, 60_000);

  it("runs again at release ready after a review fix breaks the fresh clone", async () => {
    const world = await buildWorld(ALL);
    const review = reviewWithFix({ "server.mjs": "process.exit(1);\n" });
    world.script({
      codex: [TEST_ENGINEER, SCRIBE, ...review],
      claude: [SERVER_FIX, developer({ "server.mjs": SERVER }), ...review],
    });

    await world.start(SLUG, serverPlan(await freePort()));
    const state = await world.settle(SLUG);

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(state.escalations).toEqual([]);
    // Harden's check passed with no fix call, and release ready's has fix calls of its own.
    expect(json(world, "harden/fresh-clone.json")).toMatchObject({ passed: true });
    expect(keysOf(world, "Task fresh-clone")).toEqual(["fresh-clone-fix-0-1"]);
    const fix = world.calls().find((c) => c.prompt.includes("Task fresh-clone"));
    expect(fix?.prompt).toContain("Every task and the review run passed.");
    expect(json(world, "release/fresh-clone.json")).toMatchObject({ passed: true });
    expect(world.git(world.root, "show", `build/${SLUG}:server.mjs`)).toBe(SERVER.trim());
  }, 60_000);

  it("escalates past its fix calls, takes no park, and a retry gives new ones and files", async () => {
    const world = await buildWorld(ALL);
    world.script({
      codex: [TEST_ENGINEER, SCRIBE, CLEAN_REVIEW],
      claude: [
        { ...NO_FIX, times: FRESH_CLONE_FIXES },
        {
          match: "Task fresh-clone",
          output: { summary: "Added the proof file.", criteria: [] },
          writeFiles: { "proof.txt": "ok\n" },
        },
        developer({ "server.mjs": SERVER }),
        CLEAN_REVIEW,
      ],
    });
    const plan = serverPlan(await freePort());
    plan.criteria = [
      ...plan.criteria,
      {
        id: "AC2",
        text: "The shop ships its proof.",
        verification: "command",
        proof: { command: "cat proof.txt", expect: { output: "^ok$" } },
      },
    ];
    plan.tasks = plan.tasks.map((t) => ({ ...t, criteria: ["AC1", "AC2"] }));

    await world.start(SLUG, plan);
    const waiting = await world.settle(SLUG);

    expect(waiting).toMatchObject({ step: "harden", status: "waiting_escalation" });
    expect(waiting.escalations).toEqual([
      expect.objectContaining({
        id: "E1",
        kind: "harden",
        step: "harden",
        level: "project_manager",
      }),
    ]);
    expect(waiting.escalations[0]?.summary).toContain("doesn't work from a fresh clone: proof");
    expect(world.file(SLUG, "STATUS.md")).toContain("- Step: harden");
    expect(world.calls().some(isReviewCall)).toBe(false);
    // The branch doesn't work, so there is no proof for the engine to have missed.
    await expect(
      world.manager.resolve(SLUG, {
        escalation: "E1",
        action: "park",
        criteria: ["AC2"],
        cause: "engine_defect",
        note: "The proof is wrong.",
      }),
    ).rejects.toThrow(/names no criteria/);

    await world.manager.resolve(SLUG, { escalation: "E1", action: "retry", own: ["proof.txt"] });
    const state = await world.settle(SLUG);

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(state.escalations).toHaveLength(1);
    expect(keysOf(world, "Task fresh-clone")).toEqual([
      "harden-fresh-clone-fix-0-1",
      "harden-fresh-clone-fix-0-2",
      "harden-fresh-clone-fix-1-1",
    ]);
    expect(world.git(world.root, "show", `build/${SLUG}:proof.txt`)).toBe("ok");
  }, 60_000);

  it("escalates a blocked environment at once, with no fix call", async () => {
    const port = await freePort();
    const close = await hold(port);
    const world = await buildWorld(ALL);
    world.script({
      codex: [TEST_ENGINEER, SCRIBE, CLEAN_REVIEW],
      claude: [developer({ "server.mjs": SERVER }), CLEAN_REVIEW],
    });

    await world.start(SLUG, serverPlan(port));
    const waiting = await world.settle(SLUG);

    expect(waiting).toMatchObject({ step: "harden", status: "waiting_escalation" });
    expect(waiting.escalations).toEqual([expect.objectContaining({ id: "E1", kind: "harden" })]);
    expect(waiting.escalations[0]?.summary).toMatch(/fresh-clone check couldn't run: start/);
    expect(json(world, "harden/fresh-clone.json")).toMatchObject({ passed: false, blocked: true });
    expect(keysOf(world, "Task fresh-clone")).toEqual([]);

    await close?.();
    await world.manager.resolve(SLUG, { escalation: "E1", action: "retry" });
    const state = await world.settle(SLUG);

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(keysOf(world, "Task fresh-clone")).toEqual([]);
  }, 60_000);

  it("goes on after an engine restart during a fix call", async () => {
    const world = await buildWorld(ALL);
    world.script({
      codex: [TEST_ENGINEER, SCRIBE, CLEAN_REVIEW],
      claude: [{ ...SERVER_FIX, times: 1, delayMs: 10_000 }, SERVER_FIX, developer(), CLEAN_REVIEW],
    });

    await world.start(SLUG, serverPlan(await freePort()));
    await startedCall(world, "Task fresh-clone");
    await world.restart();
    const state = await world.settle(SLUG);

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(state.escalations).toEqual([]);
    expect(json(world, "harden/fresh-clone.json")).toMatchObject({ passed: true });
    expect(world.git(world.root, "show", `build/${SLUG}:server.mjs`)).toBe(SERVER.trim());
  }, 60_000);
});

describe("the harden step's UI check", () => {
  it("locks a test for each UI check criterion before the review, and release ready only reruns it", async () => {
    const world = await buildWorld(ALL);
    world.script({
      codex: [TEST_ENGINEER, UI_CHECK, SCRIBE, CLEAN_REVIEW],
      claude: [developer({ "e2e/checkout.spec.mjs": UI_TEST }), CLEAN_REVIEW],
    });

    await world.start(SLUG, uiPlan());
    const state = await world.settle(SLUG);

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(state.escalations).toEqual([]);
    const calls = world.calls();
    const check = calls.findIndex((c) => c.prompt.includes("Task ui-check"));
    expect(calls[check]?.prompt).toContain("the review run hasn't started yet");
    expect(calls.findIndex(isReviewCall)).toBeGreaterThan(check);
    expect(keysOf(world, "Task ui-check")).toEqual(["harden-ui-check-1"]);
    expect(world.jsonFiles(SLUG, "harden/ui-check")).toHaveLength(1);
    expect(world.jsonFiles(SLUG, "release/ui-check")).toEqual([]);
    const lock = json<{ tests: { criterion: string; file: string }[] }>(world, "test-lock.json");
    expect(lock.tests.map((t) => [t.criterion, t.file])).toEqual([
      ["AC1", "test/cart.test.mjs"],
      ["AC3", "e2e/checkout.spec.mjs"],
    ]);
    expect(json(world, "release/trace.json")).toMatchObject({
      passed: true,
      criteria: [
        { id: "AC1", passed: true },
        { id: "AC3", passed: true, tests: [{ file: "e2e/checkout.spec.mjs", passed: true }] },
      ],
    });
  }, 60_000);

  it("goes on from the finished fresh-clone check after an engine restart between the two checks", async () => {
    // Counts the runs of the setup command: preflight's, and each fresh clone's.
    const counter = join(tempDir("aio-setup-"), "runs");
    const world = await buildWorld(ALL);
    world.script({
      codex: [
        TEST_ENGINEER,
        { ...UI_CHECK, times: 1, delayMs: 10_000 },
        UI_CHECK,
        SCRIBE,
        CLEAN_REVIEW,
      ],
      claude: [developer({ "e2e/checkout.spec.mjs": UI_TEST }), CLEAN_REVIEW],
    });
    const plan = uiPlan();
    plan.commands = { ...plan.commands, setup: [{ command: `echo run >> ${counter}` }] };

    await world.start(SLUG, plan);
    await startedCall(world, "Task ui-check");
    const record = join(world.dir(SLUG), "harden/fresh-clone.json");
    const written = statSync(record).mtimeMs;
    await world.restart();
    const state = await world.settle(SLUG);

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(state.escalations).toEqual([]);
    expect(statSync(record).mtimeMs).toBe(written);
    // Preflight, harden's check, and release ready's check.
    expect(readFileSync(counter, "utf8")).toBe("run\nrun\nrun\n");
    expect(world.jsonFiles(SLUG, "harden/ui-check")).toEqual([
      expect.objectContaining({ check: expect.objectContaining({ passed: true }) }),
    ]);
  }, 60_000);

  it("pauses for an engine defect, and the resume gives the Test engineer new rounds", async () => {
    const world = await buildWorld(ALL);
    world.script({
      codex: [
        TEST_ENGINEER,
        { ...UI_CHECK_DEFECT, times: UI_CHECK_ROUNDS },
        UI_CHECK,
        SCRIBE,
        CLEAN_REVIEW,
      ],
      claude: [developer({ "e2e/checkout.spec.mjs": UI_TEST }), CLEAN_REVIEW],
    });
    await world.start(SLUG, uiPlan());
    const waiting = await world.settle(SLUG);
    expect(waiting.escalations).toEqual([
      expect.objectContaining({ id: "E1", kind: "harden", criteria: ["AC3"] }),
    ]);

    const paused = await world.manager.resolve(SLUG, {
      escalation: "E1",
      action: "retry",
      cause: "engine_defect",
      note: "The UI check refuses a round for a stray entry.",
    });
    expect(paused).toMatchObject({ status: "paused", pausedBy: "engine_defect", step: "harden" });

    await world.manager.resume(SLUG);
    const state = await world.settle(SLUG);

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(keysOf(world, "Task ui-check")).toEqual([
      "harden-ui-check-1",
      "harden-ui-check-2",
      "harden-ui-check-3",
    ]);
  }, 60_000);
});

describe("a park at harden", () => {
  const PARK_AC3: EscalationResolveInput = {
    escalation: "E1",
    action: "park",
    criteria: ["AC3"],
    cause: "engine_defect",
    note: "The UI check refuses a round for a stray entry that names no test.",
  };

  /** Starts `uiPlan()` in a world whose UI check fails each round of harden, and waits for the escalation. */
  async function atHardenEscalation(
    review: MockResponse[],
    later: MockResponse[] = [],
  ): Promise<BuildWorld> {
    const world = await buildWorld(ALL);
    world.script({
      codex: [
        TEST_ENGINEER,
        { ...UI_CHECK_DEFECT, times: UI_CHECK_ROUNDS },
        ...later,
        SCRIBE,
        ...review,
      ],
      claude: [developer({ "e2e/checkout.spec.mjs": UI_TEST }), ...review],
    });
    await world.start(SLUG, uiPlan());
    const waiting = await world.settle(SLUG);
    expect(waiting).toMatchObject({ step: "harden", status: "waiting_escalation" });
    expect(waiting.escalations).toEqual([
      expect.objectContaining({ id: "E1", kind: "harden", criteria: ["AC3"] }),
    ]);
    return world;
  }

  it("goes on to the review, and the release ready trace marks the criterion parked", async () => {
    const world = await atHardenEscalation([CLEAN_REVIEW]);

    const resolved = await world.manager.resolve(SLUG, PARK_AC3);

    expect(resolved.status).not.toBe("paused");
    const state = await world.settle(SLUG);
    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(state.escalations).toHaveLength(1);
    expect(world.calls().some(isReviewCall)).toBe(true);
    // Neither step's UI check runs again for the parked criterion.
    expect(keysOf(world, "Task ui-check")).toEqual(["harden-ui-check-1", "harden-ui-check-2"]);
    expect(json(world, "release/trace.json")).toEqual({
      passed: true,
      criteria: [
        expect.objectContaining({ id: "AC1", passed: true }),
        expect.objectContaining({
          id: "AC3",
          passed: false,
          parked: { escalation: "E1", by: "project_manager", defectNote: "engine-defects/E1.md" },
          tests: [
            expect.objectContaining({ file: "e2e/checkout.spec.mjs", passed: true, locked: false }),
          ],
        }),
      ],
    });
    expect(world.file(SLUG, "release/pull-request.md")).toMatch(
      /^## Unproven criteria\n[\s\S]*AC3: [^\n]*Parked at E1/,
    );
  }, 60_000);

  it("doesn't stand once a review fix breaks the criterion's test, and a retry runs the UI check at release ready", async () => {
    const broken = UI_TEST.replace("Total: 5", "Total: 6");
    const world = await atHardenEscalation(reviewWithFix({ "e2e/checkout.spec.mjs": broken }), [
      { ...UI_CHECK, writeFiles: { "e2e/checkout.spec.mjs": UI_TEST } },
    ]);
    await world.manager.resolve(SLUG, PARK_AC3);

    const waiting = await world.settle(SLUG);

    expect(waiting).toMatchObject({ step: "release_ready", status: "waiting_escalation" });
    expect(waiting.escalations.at(-1)).toMatchObject({
      id: "E2",
      kind: "release_ready",
      criteria: ["AC3"],
    });
    expect(json<{ details: string }>(world, "escalations/E2.json").details).toContain(
      "It was parked at E1, but no test that mentions it passes",
    );

    await world.manager.resolve(SLUG, {
      escalation: "E2",
      action: "retry",
      own: ["e2e/checkout.spec.mjs"],
    });
    const state = await world.settle(SLUG);

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(keysOf(world, "Task ui-check").at(-1)).toBe("release-ui-check-1");
    expect(json(world, "release/trace.json")).toMatchObject({
      passed: true,
      criteria: [{ id: "AC1" }, { id: "AC3", passed: true }],
    });
  }, 60_000);
});

describe("harden in the single-session flow", () => {
  it("runs the fresh-clone check before the review, and no UI check", async () => {
    const world = await buildWorld(ALL);
    world.script({
      codex: [CLEAN_REVIEW],
      claude: [SERVER_FIX, developer({ "e2e/checkout.spec.mjs": UI_TEST }), CLEAN_REVIEW],
    });
    const server = serverPlan(await freePort());
    const plan = uiPlan({ flow: "single_session", commands: server.commands });
    plan.tasks = plan.tasks.map((t) => ({
      ...t,
      ownedFiles: [...(t.ownedFiles ?? []), "server.mjs"],
    }));

    await world.start(SLUG, plan);
    const state = await world.settle(SLUG);

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(state.escalations).toEqual([]);
    const calls = world.calls();
    const fix = calls.findIndex((c) => c.callKey === "harden-fresh-clone-fix-0-1");
    expect(fix).toBeGreaterThan(0);
    expect(calls.slice(0, fix).some(isReviewCall)).toBe(false);
    expect(calls.slice(fix).some(isReviewCall)).toBe(true);
    expect(keysOf(world, "Task ui-check")).toEqual([]);
    expect(existsSync(join(world.dir(SLUG), "harden/ui-check"))).toBe(false);
    expect(existsSync(join(world.dir(SLUG), "test-lock.json"))).toBe(false);
  }, 60_000);
});

describe("a build that an engine from before harden started", () => {
  it.each([
    { step: "review", late: false },
    { step: "release_ready", late: true },
  ])(
    "finishes from its $step step, with the UI check at release ready",
    async ({ step, late }) => {
      const options: BuildWorldOptions = { ...ALL, steps: STEPS_BEFORE_HARDEN };
      const world = await buildWorld(options);
      const slow = { times: 1, delayMs: 10_000 };
      world.script({
        codex: [
          TEST_ENGINEER,
          ...(late ? [{ ...UI_CHECK, ...slow }] : []),
          UI_CHECK,
          SCRIBE,
          ...(late ? [] : [{ ...CLEAN_REVIEW, ...slow }]),
          CLEAN_REVIEW,
        ],
        claude: [
          developer({ "e2e/checkout.spec.mjs": UI_TEST }),
          ...(late ? [] : [{ ...CLEAN_REVIEW, ...slow }]),
          CLEAN_REVIEW,
        ],
      });
      await world.start(SLUG, uiPlan());
      await world.waitFor(SLUG, (s) => s.step === step);
      if (late) await startedCall(world, "Task ui-check");

      // The installed engine knows harden, and the build is past it.
      await world.restart(() => {
        options.steps = BUILD_PIPELINE;
      });
      const state = await world.settle(SLUG);

      expect(state).toMatchObject({ step: "release_ready", status: "finished" });
      expect(state.escalations).toEqual([]);
      expect(stepsSeen(world)).not.toContain("harden");
      expect(existsSync(join(world.dir(SLUG), "harden"))).toBe(false);
      expect(new Set(keysOf(world, "Task ui-check"))).toEqual(new Set(["release-ui-check-1"]));
      expect(json(world, "release/trace.json")).toMatchObject({
        passed: true,
        criteria: [
          { id: "AC1", passed: true },
          { id: "AC3", passed: true },
        ],
      });
    },
    60_000,
  );
});
