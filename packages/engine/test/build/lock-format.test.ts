// Locked tests and the project's lint through the engine build API. A test
// dispute's amendment that fails the lint goes back to the Test engineer
// before the engine locks it. A Developer can run the formatter on a locked
// test that fails the lint: the gate accepts a change that only reformats it,
// and the engine locks the reformatted file once the gate passes. Without
// both, a locked test that fails the lint fails every attempt: putting it
// back fails the lint, and reformatting it fails the lock.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILD_PIPELINE } from "../../src/build/index.js";
import { LOCKED_FORMAT_NOTE } from "../../src/build/gate.js";
import {
  CART_DONE,
  REPORT,
  buildWorld,
  cartPlan,
  startedCall,
  type MockResponse,
} from "./harness.js";

const TEST_FILE = "test/cart.test.mjs";

/** A wrong test for AC1: it wants double the sum. */
const WRONG_TEST = [
  "// AC1: the cart reports the sum of its item prices.",
  'import assert from "node:assert/strict";',
  'import { total } from "../src/cart.mjs";',
  "assert.equal(total([{ price: 2 }, { price: 3 }]), 10);",
  "",
].join("\n");

/** The right test for AC1, with a line longer than the format check allows. */
const LONG_TEST = [
  "// AC1: the cart reports the sum of its item prices.",
  'import assert from "node:assert/strict";',
  'import { total } from "../src/cart.mjs";',
  "assert.equal(total([{ price: 2 }, { price: 3 }, { price: 0 }]), 5);",
  "",
].join("\n");

/** `LONG_TEST` as a formatter lays it out: the same tokens, a trailing comma, and single quotes. */
const FORMATTED_TEST = [
  "// AC1: the cart reports the sum of its item prices.",
  "import assert from 'node:assert/strict';",
  "import { total } from '../src/cart.mjs';",
  "assert.equal(",
  "  total([{ price: 2 }, { price: 3 }, { price: 0 }]),",
  "  5,",
  ");",
  "",
].join("\n");

/** A reformat that also drops an item: it passes the format check but isn't formatting-only. */
const REWRITTEN_TEST = [
  "// AC1: the cart reports the sum of its item prices.",
  'import assert from "node:assert/strict";',
  'import { total } from "../src/cart.mjs";',
  "assert.equal(",
  "  total([{ price: 2 }, { price: 3 }]),",
  "  5,",
  ");",
  "",
].join("\n");

/** A format check, as a lint script: no line of the test longer than 60 characters. */
const FORMAT_CHECK = [
  'import { readFileSync } from "node:fs";',
  'const lines = readFileSync("test/cart.test.mjs", "utf8").split("\\n");',
  "if (lines.some((line) => line.length > 60)) {",
  '  console.error("[warn] test/cart.test.mjs: Code style issues found.");',
  "  process.exit(1);",
  "}",
  "",
].join("\n");

const AC1_TEST = {
  file: TEST_FILE,
  name: "AC1: the cart reports the sum of its item prices",
  criterion: "AC1",
  command: `node ${TEST_FILE}`,
};

const DISPUTE_REASON = "AC1 asks for the sum of the prices, 5, but the test wants 10.";

function testsFirst(content: string): MockResponse {
  return {
    match: "round 1 of",
    output: { summary: "Wrote the tests first.", tests: [AC1_TEST] },
    writeFiles: { [TEST_FILE]: content },
  };
}

/** The Test engineer's amendment of the disputed test. */
function amend(content: string, times?: number): MockResponse {
  return {
    match: "test dispute",
    ...(times !== undefined ? { times } : {}),
    output: {
      verdict: "amend",
      reason: "The test wanted double the sum.",
      changesCriterion: false,
    },
    writeFiles: { [TEST_FILE]: content },
  };
}

/** The Test engineer's turn that fixes the lint problems of its amendment. */
function lintFix(content: string): MockResponse {
  return {
    match: "lint commands fail",
    output: { verdict: "amend", reason: "Formatted the test.", changesCriterion: false },
    writeFiles: { [TEST_FILE]: content },
  };
}

function disputing(): MockResponse {
  return {
    match: "attempt 1 of",
    times: 1,
    output: { ...REPORT, dispute: { test: TEST_FILE, reason: DISPUTE_REASON } },
    writeFiles: { "src/cart.mjs": CART_DONE },
  };
}

/** A Developer answer with the right code; `files` adds more changes. */
function developer(match: string | undefined, files: Record<string, string> = {}): MockResponse {
  return {
    ...(match !== undefined ? { match } : {}),
    output: REPORT,
    writeFiles: { "src/cart.mjs": CART_DONE, ...files },
  };
}

const DEBUGGER: MockResponse = {
  match: "You are the Debugger",
  output: {
    summary: "The lint fails on the locked test.",
    cause: "test/cart.test.mjs has a line longer than 60 characters.",
    fix: "Run the formatter on the test.",
    evidence: ["The lint names test/cart.test.mjs."],
  },
};

interface SavedLock {
  commit: string;
  files: { path: string; sha256: string }[];
  amendments?: { test: string; commit: string }[];
  reformats?: { taskId: string; attempt: number; test: string; commit: string }[];
}

interface SavedGate {
  passed: boolean;
  lock?: { passed: boolean; changed: string[]; reformatted?: string[] };
  commands: { kind: string; passed: boolean }[];
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type World = Awaited<ReturnType<typeof buildWorld>>;

function lockOf(world: World): SavedLock {
  return JSON.parse(world.file("cart-total", "test-lock.json")) as SavedLock;
}

function attemptGate(world: World, n: number): SavedGate {
  return (JSON.parse(world.file("cart-total", `tasks/T1/attempt-${n}.json`)) as { gate: SavedGate })
    .gate;
}

/** Commits the format check to the sample project's `main` branch. */
function addFormatCheck(world: World): void {
  writeFileSync(join(world.root, "format-check.mjs"), FORMAT_CHECK);
  world.git(world.root, "add", "format-check.mjs");
  world.git(world.root, "commit", "-q", "-m", "chore: check the test format");
}

/** A plan whose lint command runs the format check from the start. */
function formatCheckedPlan() {
  return cartPlan({
    tasks: [{ ...cartPlan().tasks[0]!, ownedFiles: ["src/cart.mjs", TEST_FILE] }],
    commands: {
      ...cartPlan().commands,
      lint: [{ command: "node lint.mjs && node format-check.mjs" }],
    },
  });
}

/**
 * A plan whose task adds the format check to the lint script, so a test
 * that a dispute amended and locked before the task's work fails the lint
 * afterwards: the state that a build paused on this deadlock is in.
 */
function lintAddingPlan() {
  return cartPlan({
    tasks: [{ ...cartPlan().tasks[0]!, ownedFiles: ["src/cart.mjs", "lint.mjs", TEST_FILE] }],
  });
}

describe("a test dispute's amendment that fails the lint", () => {
  it("goes back to the Test engineer, and the engine locks the formatted fix", async () => {
    const world = await buildWorld({ steps: BUILD_PIPELINE });
    addFormatCheck(world);
    world.script({
      codex: [testsFirst(WRONG_TEST), lintFix(FORMATTED_TEST), amend(LONG_TEST)],
      claude: [developer("test dispute 1 .*amended"), disputing()],
    });

    await world.start("cart-total", formatCheckedPlan());
    const state = await world.settle("cart-total");

    expect(state).toMatchObject({ step: "review", status: "paused" });
    expect(state.tasks[0]).toMatchObject({ status: "done", attempts: 1 });
    const prompts = world.calls().map((c) => c.prompt);
    const fix = prompts.find((p) => p.includes("lint commands fail"));
    expect(fix).toContain("test/cart.test.mjs: Code style issues found.");
    const record = JSON.parse(world.file("cart-total", "tasks/T1/dispute-1.json")) as Record<
      string,
      unknown
    >;
    expect(record).toMatchObject({ outcome: "amended", lint: [expect.any(String)] });
    const lock = lockOf(world);
    expect(lock.files).toEqual([{ path: TEST_FILE, sha256: sha256(FORMATTED_TEST) }]);
    expect(world.git(world.root, "show", `${lock.amendments![0]!.commit}:${TEST_FILE}`)).toBe(
      FORMATTED_TEST.trim(),
    );
    expect(attemptGate(world, 1).passed).toBe(true);
  });

  it("ends rejected when the Test engineer's second fix still fails the lint, and the test stands", async () => {
    const world = await buildWorld({ steps: BUILD_PIPELINE });
    addFormatCheck(world);
    world.script({
      codex: [testsFirst(WRONG_TEST), lintFix(LONG_TEST), amend(LONG_TEST)],
      claude: [disputing()],
    });

    await world.start("cart-total", formatCheckedPlan());
    await world.waitFor("cart-total", () => {
      try {
        return world.file("cart-total", "tasks/T1/dispute-1.json").includes('"settledAt"');
      } catch {
        return false;
      }
    });

    const record = JSON.parse(world.file("cart-total", "tasks/T1/dispute-1.json")) as Record<
      string,
      unknown
    >;
    expect(record).toMatchObject({
      outcome: "rejected",
      note: expect.stringContaining("fails the plan's lint commands"),
    });
    // The Test engineer gets one turn to fix the lint, not more.
    expect(world.calls().filter((c) => c.prompt.includes("lint commands fail"))).toHaveLength(1);
    const lock = lockOf(world);
    expect(lock.files).toEqual([{ path: TEST_FILE, sha256: sha256(WRONG_TEST) }]);
    expect(lock.amendments).toBeUndefined();
  });
});

describe("a locked test that fails the lint after a dispute amended it", () => {
  it("passes the gate when the Developer only reformats it, and the engine locks the reformatted test", async () => {
    const world = await buildWorld({ steps: BUILD_PIPELINE });
    world.script({
      codex: [testsFirst(WRONG_TEST), amend(LONG_TEST)],
      claude: [
        developer("test dispute 1 .*amended", {
          "lint.mjs": FORMAT_CHECK,
          [TEST_FILE]: FORMATTED_TEST,
        }),
        disputing(),
      ],
    });

    await world.start("cart-total", lintAddingPlan());
    const state = await world.settle("cart-total");

    expect(state).toMatchObject({ step: "review", status: "paused" });
    expect(state.tasks[0]).toMatchObject({ status: "done", attempts: 1 });
    expect(attemptGate(world, 1)).toMatchObject({
      passed: true,
      lock: { passed: true, changed: [], reformatted: [TEST_FILE] },
    });
    const lock = lockOf(world);
    expect(lock.files).toEqual([{ path: TEST_FILE, sha256: sha256(FORMATTED_TEST) }]);
    expect(lock.reformats).toEqual([
      expect.objectContaining({ taskId: "T1", attempt: 1, test: TEST_FILE, commit: lock.commit }),
    ]);
    expect(world.git(world.root, "show", `${lock.commit}:${TEST_FILE}`)).toBe(
      FORMATTED_TEST.trim(),
    );
    expect(world.git(world.root, "show", `build/cart-total:${TEST_FILE}`)).toBe(
      FORMATTED_TEST.trim(),
    );
  });

  it("still fails the lock for a reformat that also changes the test, and puts the test back", async () => {
    const world = await buildWorld({ steps: BUILD_PIPELINE });
    world.script({
      codex: [testsFirst(WRONG_TEST), amend(LONG_TEST)],
      claude: [
        {
          ...developer("attempt 2 of", { "lint.mjs": FORMAT_CHECK, [TEST_FILE]: FORMATTED_TEST }),
          delayMs: 1000,
        },
        developer("test dispute 1 .*amended", {
          "lint.mjs": FORMAT_CHECK,
          [TEST_FILE]: REWRITTEN_TEST,
        }),
        disputing(),
      ],
    });

    await world.start("cart-total", lintAddingPlan());
    // Attempt 2 starts from the test as the lock has it.
    const second = await startedCall(world, "attempt 2 of");
    expect(readFileSync(join(second.cwd, TEST_FILE), "utf8")).toBe(LONG_TEST);
    const state = await world.settle("cart-total");

    expect(state.tasks[0]).toMatchObject({ status: "done", attempts: 2 });
    expect(attemptGate(world, 1)).toMatchObject({
      passed: false,
      lock: { passed: false, changed: [TEST_FILE] },
    });
    expect(lockOf(world).reformats).toEqual([
      expect.objectContaining({ attempt: 2, test: TEST_FILE }),
    ]);
  });

  it("unblocks a task that hit the attempt cap on the deadlock: the retry reformats the test and the gate passes", async () => {
    const world = await buildWorld({ steps: BUILD_PIPELINE });
    world.script({
      codex: [testsFirst(WRONG_TEST), amend(LONG_TEST)],
      claude: [
        DEBUGGER,
        developer("attempt 5 of", { "lint.mjs": FORMAT_CHECK, [TEST_FILE]: FORMATTED_TEST }),
        disputing(),
        // Attempts 1 to 4 leave the locked test as it is, and the lint fails on it.
        developer(undefined, { "lint.mjs": FORMAT_CHECK }),
      ],
    });

    await world.start("cart-total", lintAddingPlan());
    const waiting = await world.settle("cart-total");
    expect(waiting).toMatchObject({ status: "waiting_escalation", step: "tasks" });
    expect(waiting.escalations[0]).toMatchObject({ kind: "attempt_cap", taskId: "T1" });
    const locked = lockOf(world);
    expect(locked.files).toEqual([{ path: TEST_FILE, sha256: sha256(LONG_TEST) }]);
    const capped = attemptGate(world, 4);
    expect(capped).toMatchObject({ passed: false, lock: { passed: true, changed: [] } });
    expect(capped.commands.find((c) => c.kind === "lint")?.passed).toBe(false);

    // The owner installs the fixed engine and resumes the build.
    await world.restart();
    await world.manager.resolve("cart-total", { escalation: "E1", action: "retry" });
    const state = await world.waitFor("cart-total", (s) => s.step === "review");

    expect(state.tasks[0]).toMatchObject({ status: "done", attempts: 5 });
    const retry = world.calls().find((c) => c.prompt.includes("attempt 5 of"));
    expect(retry?.prompt).toContain(LOCKED_FORMAT_NOTE);
    const lock = lockOf(world);
    expect(lock.files).toEqual([{ path: TEST_FILE, sha256: sha256(FORMATTED_TEST) }]);
    expect(lock.reformats).toEqual([
      expect.objectContaining({ taskId: "T1", attempt: 5, test: TEST_FILE }),
    ]);
    expect(world.git(world.root, "show", `build/cart-total:${TEST_FILE}`)).toBe(
      FORMATTED_TEST.trim(),
    );
  });
});
