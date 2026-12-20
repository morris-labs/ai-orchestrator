// Use and fix through the engine build API: an agent uses the finished
// product in a throwaway clone, the engine checks the bugs it reports, the
// Developer fixes them, and the owner can accept one as known.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BuildPlanInput, BuildStep } from "@aio/contracts";
import { tempDir } from "../tmp.js";
import { BUILD_PIPELINE } from "../../src/build/index.js";
import { UI_CHECK_ROUNDS } from "../../src/build/steps/ui-check.js";
import type { UseRecord } from "../../src/build/steps/harden-use.js";
import {
  CART_DONE,
  REPORT,
  buildWorld,
  cartPlan,
  startedCall,
  type BuildWorld,
  type MockResponse,
} from "./harness.js";

const SLUG = "cart-total";

/** The pipeline without the brief tests, which these scenarios don't need. */
const STEPS: readonly BuildStep[] = BUILD_PIPELINE.filter((step) => step !== "brief_tests");

const SERVER = [
  'import { createServer } from "node:http";',
  'createServer((_req, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");',
  "",
].join("\n");

/** The cart total that counts each item's quantity. */
const CART_QUANTITY =
  "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price * (item.quantity ?? 1), 0);\n}\n";

/** The cart total that counts quantities and leaves out negative prices. */
const CART_FIXED =
  "export function total(items) {\n  return items.reduce((sum, item) => sum + Math.max(0, item.price) * (item.quantity ?? 1), 0);\n}\n";

const QUANTITY_FILE = "test/bug-quantity.test.mjs";
const PRICE_FILE = "test/bug-price.test.mjs";

/** A test that `total(items)` is `sum`. */
function cartTest(items: string, sum: number, extra = ""): string {
  return [
    'import assert from "node:assert/strict";',
    'import { total } from "../src/cart.mjs";',
    extra,
    `assert.equal(total(${items}), ${sum});`,
    "",
  ].join("\n");
}

const QUANTITY_TEST = cartTest("[{ price: 2, quantity: 3 }]", 6);
const PRICE_TEST = cartTest("[{ price: 2 }, { price: -5 }]", 2);

const QUANTITY_BUG = {
  title: "The total ignores an item's quantity",
  severity: "medium",
  steps: ["Add an item of price 2 with quantity 3.", "Read the total."],
  expected: "The total is 6.",
  actual: "The total is 2.",
  basis: "AC1",
  test: {
    file: QUANTITY_FILE,
    name: "AC1: the total counts each item's quantity",
    command: `node ${QUANTITY_FILE}`,
  },
};

const PRICE_BUG = {
  ...QUANTITY_BUG,
  title: "A negative price lowers the total",
  severity: "low",
  expected: "The total is 2.",
  actual: "The total is -3.",
  test: { file: PRICE_FILE, name: "a negative price", command: `node ${PRICE_FILE}` },
};

function report(bugs: unknown[], more: Record<string, unknown> = {}) {
  return {
    summary: "Used the cart.",
    bugs,
    undefinedBehavior: [],
    tried: ["Totals with quantities"],
    notTried: ["The payment service, which is outside"],
    ...more,
  };
}

/** The exploring call of round `n`, which reports `bugs` and writes `files` in its clone. */
function uses(bugs: unknown[], files: Record<string, string>, n = 1): MockResponse {
  return { key: `harden-use-${n}-1`, output: report(bugs), writeFiles: files };
}

const FOUND_QUANTITY = uses([QUANTITY_BUG], { [QUANTITY_FILE]: QUANTITY_TEST });

/** The Test engineer's first tests first round: the red test for AC1. */
const TESTS_FIRST: MockResponse = {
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
  writeFiles: { "test/cart.test.mjs": `// AC1\n${cartTest("[{ price: 2 }, { price: 3 }]", 5)}` },
};

/** The coverage check of a medium or large build's tests. */
const COVERED: MockResponse = {
  key: "coverage-check",
  output: {
    summary: "Read the criterion.",
    criteria: [{ id: "AC1", checked: true, reason: "The test sums two prices." }],
  },
};

const DEVELOPER: MockResponse = {
  key: "T1-attempt-1",
  output: REPORT,
  writeFiles: { "src/cart.mjs": CART_DONE, "server.mjs": SERVER },
};

/** A fix call that writes `cart`. */
function fixes(key: string, cart: string, more: Partial<MockResponse> = {}): MockResponse {
  return {
    key,
    output: { summary: "Fixed the cart.", criteria: [] },
    writeFiles: { "src/cart.mjs": cart },
    ...more,
  };
}

const SCRIBE: MockResponse = {
  match: "Task release",
  output: {
    summary: "Recorded the cart total.",
    pullRequest: { title: "feat(cart): add the cart total", body: "Adds `total()` to the cart." },
    records: [{ path: "CHANGELOG.md", kind: "changelog" }],
  },
  writeFiles: { "CHANGELOG.md": "# Changelog\n\n- Add the cart total.\n" },
};

const CLEAN_REVIEW: MockResponse = { output: { findings: [] } };

/** Review answers whose fixer writes `files`. */
function reviewThatWrites(files: Record<string, string>): MockResponse[] {
  return [
    {
      match: "Fix (these|the) confirmed findings",
      output: { fixed: ["F-0001"], notFixed: [], summary: "Rewrote the total." },
      writeFiles: files,
      commit: "fix(cart): simplify the total (F-1)",
    },
    { match: "Another agent fixed", output: { incomplete: [], findings: [] } },
    {
      match: "[Dd]isprove",
      output: {
        verdicts: [
          {
            id: "F-0001",
            verdict: "confirmed",
            verification: "code-reading",
            evidence: "total() multiplies.",
          },
        ],
        id: "F-0001",
        verdict: "confirmed",
        verification: "code-reading",
        evidence: "total() multiplies.",
      },
    },
    {
      times: 1,
      output: {
        findings: [
          {
            severity: "P2",
            title: "total() multiplies by a quantity",
            file: "src/cart.mjs",
            lines: [1, 3],
            failure_case: "An item with quantity 3 counts three times.",
            category: "correctness",
            introduced: true,
          },
        ],
      },
    },
    CLEAN_REVIEW,
  ];
}

async function hold(port: number): Promise<(() => Promise<void>) | null> {
  const server = createServer();
  const open = await new Promise<boolean>((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => resolve(true));
  });
  return open ? () => new Promise((resolve) => server.close(() => resolve())) : null;
}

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

/** The cart plan as a medium build whose product starts on `port`. */
function usePlan(port: number, overrides: Partial<BuildPlanInput> = {}): BuildPlanInput {
  const plan = cartPlan({ push: false, size: "medium", ...overrides });
  return {
    ...plan,
    tasks: plan.tasks.map((t) => ({ ...t, ownedFiles: [...(t.ownedFiles ?? []), "server.mjs"] })),
    commands: {
      ...plan.commands,
      start: [{ command: `PORT=${port} node server.mjs`, ready: { port } }],
    },
  };
}

function json<T>(world: BuildWorld, path: string): T {
  return JSON.parse(world.file(SLUG, path)) as T;
}

function useRecord(world: BuildWorld): UseRecord {
  return json<UseRecord>(world, "harden/use.json");
}

function bugsOf(world: BuildWorld): [string, string][] {
  return useRecord(world).rounds.flatMap((r) =>
    r.bugs.map((b): [string, string] => [b.id, b.status]),
  );
}

function lockedTests(world: BuildWorld): string[] {
  if (!existsSync(join(world.dir(SLUG), "test-lock.json"))) return [];
  return json<{ tests: { criterion: string }[] }>(world, "test-lock.json").tests.map(
    (t) => t.criterion,
  );
}

/** The keys of the calls that use and fix made, oldest first. */
function useKeys(world: BuildWorld): (string | undefined)[] {
  return world
    .calls()
    .map((c) => c.callKey)
    .filter((key) => key?.startsWith("harden-use"));
}

function onBranch(world: BuildWorld, path: string): string {
  return world.git(world.root, "ls-tree", "--name-only", `build/${SLUG}`, path);
}

function show(world: BuildWorld, path: string): string {
  return world.git(world.root, "show", `build/${SLUG}:${path}`);
}

const worlds: BuildWorld[] = [];

/** Every clone folder that a world of this test left behind. */
function cloneFolders(world: BuildWorld): string[] {
  return world
    .calls()
    .filter((c) => /^harden-use-\d+-\d+$/.test(c.callKey ?? ""))
    .map((c) => c.cwd)
    .filter((cwd) => existsSync(cwd));
}

async function useWorld(
  codex: MockResponse[],
  claude: MockResponse[],
  plan?: BuildPlanInput,
): Promise<BuildWorld> {
  const world = await buildWorld({
    steps: STEPS,
    review: true,
    release: true,
    // Codex reports a running call's tokens in its rollout files there.
    env: { CODEX_HOME: tempDir("aio-codex-home-") },
  });
  worlds.push(world);
  world.script({
    codex: [TESTS_FIRST, ...codex, SCRIBE, CLEAN_REVIEW],
    claude: [COVERED, ...claude, DEVELOPER, CLEAN_REVIEW],
  });
  await world.start(SLUG, plan ?? usePlan(await freePort()));
  return world;
}

const FINISHED = { step: "release_ready", status: "finished" };
const AT_HARDEN = { step: "harden", status: "waiting_escalation" };

afterEach(() => {
  // No outcome leaves the throwaway clone behind.
  for (const world of worlds.splice(0)) expect(cloneFolders(world)).toEqual([]);
});

describe("use of the product", () => {
  it("goes on to the review when the agent finds no bug", async () => {
    const world = await useWorld([uses([], {})], []);
    const state = await world.settle(SLUG);

    expect(state).toMatchObject(FINISHED);
    expect(state.escalations).toEqual([]);
    expect(useKeys(world)).toEqual(["harden-use-1-1"]);
    const call = world.calls().find((c) => c.callKey === "harden-use-1-1");
    const developed = world.calls().find((c) => c.callKey === "T1-attempt-1")?.cwd;
    expect(call?.cwd).not.toBe(developed);
    expect(call?.cwd.startsWith(tmpdir())).toBe(true);
    expect(call?.prompt).toContain("node server.mjs");
    expect(call?.prompt).toContain("AC1");
    const keys = world.calls().map((c) => c.callKey ?? "");
    const review = world.calls().findIndex((c) => c.prompt.includes("Areas it didn't try:"));
    expect(review).toBeGreaterThan(keys.indexOf("harden-use-1-1"));
    expect(world.file(SLUG, "digests/release-ready.md")).toMatch(/Use of the product[^\n]*0 found/);
  }, 60_000);

  it("locks a bug's test and fixes the bug before the review", async () => {
    const world = await useWorld(
      [
        uses([QUANTITY_BUG, PRICE_BUG], {
          [QUANTITY_FILE]: QUANTITY_TEST,
          [PRICE_FILE]: PRICE_TEST,
          "src/cart.mjs": CART_FIXED,
          "notes.txt": "Not a test.",
        }),
      ],
      [fixes("harden-use-fix-1-0-1", CART_FIXED)],
    );
    const state = await world.settle(SLUG);

    expect(state).toMatchObject(FINISHED);
    expect(state.escalations).toEqual([]);
    expect(useKeys(world)).toEqual(["harden-use-1-1", "harden-use-fix-1-0-1"]);
    expect(bugsOf(world)).toEqual([
      ["BUG:1", "fixed"],
      ["BUG:2", "fixed"],
    ]);
    expect(lockedTests(world)).toEqual(["AC1", "BUG:1", "BUG:2"]);
    // The agent's own fix and its notes stay in the clone.
    const explored = useRecord(world).rounds[0]?.explored;
    expect(explored?.files).toEqual([PRICE_FILE, QUANTITY_FILE]);
    expect(explored?.ignored).toEqual([
      { path: "notes.txt", reason: "it's outside the plan's test folders" },
      { path: "src/cart.mjs", reason: "it's outside the plan's test folders" },
    ]);
    const fix = world.calls().find((c) => c.callKey === "harden-use-fix-1-0-1");
    expect(fix?.prompt).toContain("BUG:1 (medium): The total ignores an item's quantity");
    expect(fix?.prompt).toContain("BUG:2 (low): A negative price lowers the total");
    const intents = world.calls().filter((c) => c.prompt.includes("Bugs found and fixed"));
    expect(intents.length).toBeGreaterThan(0);
    expect(world.file(SLUG, "digests/release-ready.md")).toContain(
      "2 found, 2 fixed, 0 known, 0 unproven",
    );
    expect(world.file(SLUG, "release/pull-request.md")).toContain("2 found, 2 fixed");
  }, 60_000);

  it("never counts a bug's test as proof of the criterion that it names", async () => {
    const UI_FILE = "e2e/checkout.spec.mjs";
    const uiTest = `// AC3\n${cartTest("[{ price: 2 }]", 2)}`;
    const ui = {
      file: UI_FILE,
      name: "AC3: the page",
      criterion: "AC3",
      command: `node ${UI_FILE}`,
    };
    const lists = (tests: object[], more: Partial<MockResponse> = {}): MockResponse => ({
      match: "Task ui-check",
      output: { summary: "Listed the UI check.", tests },
      ...more,
    });
    const plan = usePlan(await freePort());
    plan.criteria = [
      ...plan.criteria,
      { id: "AC3", text: "The checkout page shows the total.", verification: "ui" },
    ];
    plan.tasks = plan.tasks.map((t) => ({
      ...t,
      criteria: ["AC1", "AC3"],
      ownedFiles: [...(t.ownedFiles ?? []), UI_FILE],
    }));
    const test = { ...QUANTITY_BUG.test, name: "AC3: the page counts quantities" };
    const review = reviewThatWrites({
      "src/cart.mjs": CART_FIXED,
      [UI_FILE]: uiTest.replace(", 2);", ", 3);"),
    });
    const world = await buildWorld({ steps: STEPS, review: true, release: true });
    worlds.push(world);
    world.script({
      codex: [
        TESTS_FIRST,
        // A stray entry keeps harden from locking the browser test, so the engine parks AC3.
        lists([ui, { file: UI_FILE, name: "AC3 again", criterion: "AC3" }], {
          times: UI_CHECK_ROUNDS,
        }),
        uses([{ ...QUANTITY_BUG, basis: "AC3", test }], {
          [QUANTITY_FILE]: `// AC3\n${QUANTITY_TEST}`,
        }),
        lists([{ ...test, criterion: "AC3" }], { times: 1 }),
        lists([ui], { writeFiles: { [UI_FILE]: uiTest } }),
        SCRIBE,
        ...review,
      ],
      claude: [
        COVERED,
        fixes("harden-use-fix-1-0-1", CART_QUANTITY),
        {
          ...DEVELOPER,
          output: { ...REPORT, criteria: ["AC1", "AC3"].map((id) => ({ id, met: true })) },
          writeFiles: { ...DEVELOPER.writeFiles, [UI_FILE]: uiTest },
        },
        ...review,
      ],
    });
    await world.start(SLUG, plan);
    expect((await world.settle(SLUG)).escalations).toMatchObject([{ id: "E1", criteria: ["AC3"] }]);
    await world.manager.resolve(SLUG, {
      escalation: "E1",
      action: "park",
      criteria: ["AC3"],
      cause: "engine_defect",
      note: "The UI check refuses a round for a stray entry.",
    });
    // The review's fix breaks the browser test. The bug's test names AC3 and
    // passes, and it's no evidence for the park.
    const waiting = await world.settle(SLUG);
    expect(bugsOf(world)).toEqual([["BUG:1", "fixed"]]);
    expect(waiting.escalations.at(-1)).toMatchObject({
      id: "E2",
      kind: "release_ready",
      criteria: ["AC3"],
    });

    await world.manager.resolve(SLUG, { escalation: "E2", action: "retry", own: [UI_FILE] });
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    const checks = world.calls().filter((c) => c.callKey?.startsWith("release-ui-check"));
    expect(checks).toHaveLength(2);
    expect(checks[0]?.prompt).not.toContain(`mentioned in ${QUANTITY_FILE}`);
    expect(checks[1]?.prompt).toContain("the file holds the test of a bug found in use");
  }, 90_000);

  it("moves a bug whose basis doesn't hold to undefined behavior", async () => {
    const world = await useWorld(
      [uses([{ ...QUANTITY_BUG, basis: "AC7" }], { [QUANTITY_FILE]: QUANTITY_TEST })],
      [],
    );
    const state = await world.settle(SLUG);

    expect(state).toMatchObject(FINISHED);
    expect(bugsOf(world)).toEqual([]);
    expect(useRecord(world).rounds[0]?.undefinedBehavior).toEqual([
      {
        title: QUANTITY_BUG.title,
        detail: expect.stringContaining('the basis "AC7", but the plan and the brief have no AC7'),
      },
    ]);
    expect(onBranch(world, QUANTITY_FILE)).toBe("");
    expect(world.file(SLUG, "digests/release-ready.md")).toContain("Undefined behavior: 1.");
  }, 60_000);

  it("doesn't take a change to a locked test from the clone", async () => {
    const weaker = "// A locked test that the agent emptied.\n";
    const world = await useWorld(
      [
        uses([QUANTITY_BUG], {
          [QUANTITY_FILE]: QUANTITY_TEST,
          "test/cart.test.mjs": weaker,
        }),
      ],
      [fixes("harden-use-fix-1-0-1", CART_QUANTITY)],
    );
    const state = await world.settle(SLUG);

    expect(state).toMatchObject(FINISHED);
    expect(useRecord(world).rounds[0]?.explored?.ignored).toEqual([
      { path: "test/cart.test.mjs", reason: "it's a locked test" },
    ]);
    expect(show(world, "test/cart.test.mjs")).toContain("price: 3");
    expect(lockedTests(world)).toEqual(["AC1", "BUG:1"]);
  }, 60_000);

  it("stops a server that the agent left on the start command's port", async () => {
    const port = await freePort();
    const world = await useWorld(
      [
        {
          ...FOUND_QUANTITY,
          run: `PORT=${port} setsid node server.mjs >/dev/null 2>&1 & sleep 1`,
        },
      ],
      [fixes("harden-use-fix-1-0-1", CART_QUANTITY)],
      usePlan(port),
    );
    const state = await world.settle(SLUG);

    // Release ready's fresh-clone check starts the product on the port again.
    expect(state).toMatchObject(FINISHED);
    expect(state.escalations).toEqual([]);
    const close = await hold(port);
    expect(close).not.toBeNull();
    await close?.();
  }, 60_000);

  it("escalates a port that another program holds, leaves the program alone, and goes on after a retry", async () => {
    const port = await freePort();
    const folder = tempDir("aio-foreign-");
    const script = join(folder, "server.mjs");
    writeFileSync(script, SERVER);
    const ready = join(folder, "started");
    // The agent's call starts a program that has no tie to the clone.
    const start = join(folder, "start.sh");
    writeFileSync(
      start,
      `cd ${folder}\nPORT=${port} setsid env -i PORT=${port} ${process.execPath} ${script} >/dev/null 2>&1 &\necho $! > ${ready}\nsleep 1\n`,
    );
    const world = await useWorld(
      [{ ...uses([], {}), run: `env -i PATH="$PATH" bash ${start}` }],
      [],
      usePlan(port),
    );
    const waiting = await world.settle(SLUG);
    expect(waiting).toMatchObject(AT_HARDEN);
    expect(waiting.escalations[0]?.summary).toContain(`a process holds port ${port}`);

    const pid = Number(readFileSync(ready, "utf8"));
    process.kill(pid, "SIGKILL");
    await world.manager.resolve(SLUG, { escalation: "E1", action: "retry" });
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    // The retry goes on from the saved report.
    expect(useKeys(world)).toEqual(["harden-use-1-1"]);
  }, 60_000);

  it("uses the report that the agent saved when the call stops at its token cap", async () => {
    const saved = JSON.stringify(report([QUANTITY_BUG])).replaceAll("'", "'\\''");
    const world = await useWorld(
      [
        {
          ...FOUND_QUANTITY,
          run: `printf '%s' '${saved}' > ../scratch/report.json; cat > ${QUANTITY_FILE} <<'END'\n${QUANTITY_TEST}END`,
          tokens: { input: 3_100_000, output: 10 },
          delayMs: 20_000,
        },
      ],
      [fixes("harden-use-fix-1-0-1", CART_QUANTITY)],
    );
    const state = await world.settle(SLUG);

    expect(state).toMatchObject(FINISHED);
    expect(useKeys(world).filter((key) => key === "harden-use-1-1")).toHaveLength(1);
    expect(useRecord(world).rounds[0]?.explored).toMatchObject({
      stopped: "tokens",
      reported: true,
    });
    expect(bugsOf(world)).toEqual([["BUG:1", "fixed"]]);
    expect(world.file(SLUG, "digests/release-ready.md")).toContain(
      "stopped at its input token cap",
    );
  }, 60_000);

  it("runs the exploring call again in a new clone after a restart", async () => {
    const world = await useWorld(
      [{ ...FOUND_QUANTITY, times: 1, delayMs: 15_000 }, FOUND_QUANTITY],
      [fixes("harden-use-fix-1-0-1", CART_QUANTITY)],
    );
    await startedCall(world, "Use of Add a total to the cart");
    const first = world.calls().find((c) => c.callKey === "harden-use-1-1")?.cwd ?? "";
    await world.restart();
    const state = await world.settle(SLUG);

    expect(state).toMatchObject(FINISHED);
    expect(state.escalations).toEqual([]);
    expect(existsSync(first)).toBe(false);
    const cwds = world
      .calls()
      .filter((c) => c.callKey === "harden-use-1-1")
      .map((c) => c.cwd);
    expect(new Set(cwds).size).toBe(2);
    expect(bugsOf(world)).toEqual([["BUG:1", "fixed"]]);
  }, 60_000);

  it("deletes the clone when the build is cancelled during the call", async () => {
    const world = await useWorld([{ ...FOUND_QUANTITY, delayMs: 30_000 }], []);
    await startedCall(world, "Use of Add a total to the cart");
    await world.manager.cancel(SLUG);
    const state = await world.settle(SLUG);
    expect(state.status).toBe("cancelled");
    await expect.poll(() => cloneFolders(world), { timeout: 10_000 }).toEqual([]);
  }, 60_000);
});

describe("the check of the bugs' tests", () => {
  const FLAKY = cartTest(
    "[{ price: 2, quantity: 3 }]",
    6,
    [
      'import { existsSync, rmSync, writeFileSync } from "node:fs";',
      'import { tmpdir } from "node:os";',
      "const flag = `${tmpdir()}/aio-flaky-FLAG`;",
      "if (existsSync(flag)) { rmSync(flag); process.exit(0); }",
      'writeFileSync(flag, "");',
    ].join("\n"),
  );

  const cases = [
    ["passes", cartTest("[{ price: 2 }]", 2), /its test passes/],
    [
      "fails on an error",
      "throw new TypeError('x is not a function');\n",
      /doesn't fail on an assertion/,
    ],
    ["gives two results", FLAKY.replace("FLAG", String(process.pid)), /two different results/],
  ] as const;

  it.each(cases)(
    "sends back a test that %s once, then drops it",
    async (_name, test, reason) => {
      const world = await useWorld(
        [
          uses([QUANTITY_BUG], { [QUANTITY_FILE]: test }),
          { key: "harden-use-tests-1", output: { summary: "No change.", tests: [] } },
        ],
        [],
      );
      const state = await world.settle(SLUG);

      expect(state).toMatchObject(FINISHED);
      expect(useKeys(world)).toEqual(["harden-use-1-1", "harden-use-tests-1"]);
      const back = world.calls().find((c) => c.callKey === "harden-use-tests-1");
      expect(back?.prompt).toMatch(reason);
      const bug = useRecord(world).rounds[0]?.bugs[0];
      expect(bug).toMatchObject({ id: "BUG:1", status: "unproven" });
      expect(bug?.note).toMatch(reason);
      expect(onBranch(world, QUANTITY_FILE)).toBe("");
      expect(lockedTests(world)).toEqual(["AC1"]);
      expect(world.file(SLUG, "digests/release-ready.md")).toMatch(/Unproven: BUG:1 \(medium\)/);
    },
    60_000,
  );

  it("keeps a test that the Test engineer corrects", async () => {
    const world = await useWorld(
      [
        uses([QUANTITY_BUG], { [QUANTITY_FILE]: cartTest("[{ price: 2 }]", 2) }),
        {
          key: "harden-use-tests-1",
          output: {
            summary: "Added the quantity.",
            tests: [{ bug: "BUG:1", withdrawn: false, reason: "", ...QUANTITY_BUG.test }],
          },
          writeFiles: { [QUANTITY_FILE]: QUANTITY_TEST, "src/cart.mjs": CART_FIXED },
        },
      ],
      [fixes("harden-use-fix-1-0-1", CART_QUANTITY)],
    );
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(bugsOf(world)).toEqual([["BUG:1", "fixed"]]);
    // The engine put back the Test engineer's change to the product.
    expect(show(world, "src/cart.mjs")).toBe(CART_QUANTITY.trim());
  }, 60_000);

  it("goes on from the correction after a restart during that call", async () => {
    const corrects: MockResponse = {
      key: "harden-use-tests-1",
      output: {
        summary: "Added the quantity.",
        tests: [{ bug: "BUG:1", withdrawn: false, reason: "", ...QUANTITY_BUG.test }],
      },
      writeFiles: { [QUANTITY_FILE]: QUANTITY_TEST },
    };
    const world = await useWorld(
      [
        uses([QUANTITY_BUG], { [QUANTITY_FILE]: cartTest("[{ price: 2 }]", 2) }),
        { ...corrects, times: 1, delayMs: 15_000 },
        corrects,
      ],
      [fixes("harden-use-fix-1-0-1", CART_QUANTITY)],
    );
    await startedCall(world, "Task bug-tests");
    await world.restart();
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(useKeys(world)).toEqual([
      "harden-use-1-1",
      "harden-use-tests-1",
      "harden-use-tests-1",
      "harden-use-fix-1-0-1",
    ]);
    expect(bugsOf(world)).toEqual([["BUG:1", "fixed"]]);
  }, 60_000);
});

describe("the fix of the bugs", () => {
  /** A build whose two fix calls change nothing, at its escalation. */
  async function atOpenBug(more: MockResponse[] = []): Promise<BuildWorld> {
    const world = await useWorld(
      [FOUND_QUANTITY],
      [
        ...more,
        {
          match: "Task use-fix",
          times: 2,
          output: { summary: "Found nothing to change.", criteria: [] },
        },
      ],
    );
    const waiting = await world.settle(SLUG);
    expect(waiting).toMatchObject(AT_HARDEN);
    expect(waiting.escalations).toEqual([
      expect.objectContaining({
        id: "E1",
        kind: "harden",
        level: "project_manager",
        bugs: ["BUG:1"],
      }),
    ]);
    return world;
  }

  it("escalates an open bug after two fix calls, refuses a park, and gives two more on a retry", async () => {
    const world = await atOpenBug([fixes("harden-use-fix-1-1-1", CART_QUANTITY)]);
    expect(useKeys(world)).toEqual([
      "harden-use-1-1",
      "harden-use-fix-1-0-1",
      "harden-use-fix-1-0-2",
    ]);
    await expect(
      world.manager.resolve(SLUG, {
        escalation: "E1",
        action: "park",
        criteria: ["AC1"],
        cause: "engine_defect",
        note: "The proof is wrong.",
      }),
    ).rejects.toThrow(/nobody can park it/);
    await expect(
      world.manager.resolve(SLUG, {
        escalation: "E1",
        action: "retry",
        by: "owner",
        changes: ["scope"],
        bugs: ["BUG:2"],
      }),
    ).rejects.toThrow(/names BUG:1 only/);

    await world.manager.resolve(SLUG, { escalation: "E1", action: "retry" });
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(useKeys(world).at(-1)).toBe("harden-use-fix-1-1-1");
    expect(bugsOf(world)).toEqual([["BUG:1", "fixed"]]);
  }, 60_000);

  it("takes out the test of a bug that the owner accepts, and lists the bug as known", async () => {
    const world = await atOpenBug();
    await world.manager.resolve(SLUG, {
      escalation: "E1",
      action: "retry",
      by: "owner",
      changes: ["scope"],
    });
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(bugsOf(world)).toEqual([["BUG:1", "known"]]);
    expect(lockedTests(world)).toEqual(["AC1"]);
    expect(onBranch(world, QUANTITY_FILE)).toBe("");
    for (const file of ["digests/release-ready.md", "release/pull-request.md"]) {
      expect(world.file(SLUG, file)).toMatch(
        /## Known bugs\n[\s\S]*- BUG:1 \(medium\): The total ignores/,
      );
    }
  }, 60_000);

  const DISPUTE: MockResponse = {
    key: "harden-use-fix-1-0-1",
    output: {
      summary: "The test is wrong.",
      criteria: [],
      dispute: { test: QUANTITY_FILE, reason: "Items have no quantity." },
    },
  };

  async function atDispute(codex: MockResponse[], claude: MockResponse[]): Promise<BuildWorld> {
    const world = await useWorld([FOUND_QUANTITY, ...codex], [DISPUTE, ...claude]);
    const waiting = await world.settle(SLUG);
    expect(waiting).toMatchObject(AT_HARDEN);
    expect(waiting.escalations).toEqual([
      expect.objectContaining({ id: "E1", kind: "harden", level: "owner", bugs: ["BUG:1"] }),
    ]);
    expect(json<{ details: string }>(world, "escalations/E1.json").details).toContain(
      "Items have no quantity.",
    );
    return world;
  }

  it("asks the owner about a disputed test, and a retry keeps it", async () => {
    const world = await atDispute([], [fixes("harden-use-fix-1-1-1", CART_QUANTITY)]);
    await world.manager.resolve(SLUG, { escalation: "E1", action: "retry", by: "owner" });
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(bugsOf(world)).toEqual([["BUG:1", "fixed"]]);
    const fix = world.calls().find((c) => c.callKey === "harden-use-fix-1-1-1");
    expect(fix?.prompt).toContain("The owner ruled that the test of BUG:1 stands as written");
  }, 60_000);

  it("gives the owner's reading to the Test engineer, who can withdraw the bug", async () => {
    const amend = (n: number, entry: Record<string, unknown>): MockResponse => ({
      match: "Task bug-test-ruling",
      times: n,
      output: { summary: "Applied the ruling.", tests: [{ bug: "BUG:1", reason: "", ...entry }] },
    });
    const world = await atDispute([amend(1, { withdrawn: true, ...QUANTITY_BUG.test })], []);
    await world.manager.resolve(SLUG, {
      escalation: "E1",
      action: "clarify",
      by: "owner",
      note: "Items have no quantity in this release.",
    });
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(bugsOf(world)).toEqual([["BUG:1", "withdrawn"]]);
    expect(onBranch(world, QUANTITY_FILE)).toBe("");
    expect(lockedTests(world)).toEqual(["AC1"]);
    const call = world.calls().find((c) => c.prompt.includes("Task bug-test-ruling"));
    expect(call?.prompt).toContain("Items have no quantity in this release.");
  }, 60_000);

  it("locks the test that the Test engineer changed to the owner's reading", async () => {
    const changed = cartTest("[{ price: 2, quantity: 3 }]", 2);
    const world = await atDispute(
      [
        {
          match: "Task bug-test-ruling",
          output: {
            summary: "Applied the ruling.",
            tests: [{ bug: "BUG:1", withdrawn: false, reason: "", ...QUANTITY_BUG.test }],
          },
          writeFiles: { [QUANTITY_FILE]: changed },
        },
      ],
      [],
    );
    await world.manager.resolve(SLUG, {
      escalation: "E1",
      action: "clarify",
      by: "owner",
      note: "The total counts an item once.",
    });
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(show(world, QUANTITY_FILE)).toBe(changed.trim());
    expect(bugsOf(world)).toEqual([["BUG:1", "fixed"]]);
  }, 60_000);

  it("goes on from the fix call after a restart, without another exploring call", async () => {
    const world = await useWorld(
      [FOUND_QUANTITY],
      [
        fixes("harden-use-fix-1-0-1", CART_QUANTITY, { times: 1, delayMs: 15_000 }),
        fixes("harden-use-fix-1-0-1", CART_QUANTITY),
      ],
    );
    await startedCall(world, "Task use-fix");
    await world.restart();
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(useKeys(world)).toEqual([
      "harden-use-1-1",
      "harden-use-fix-1-0-1",
      "harden-use-fix-1-0-1",
    ]);
    expect(bugsOf(world)).toEqual([["BUG:1", "fixed"]]);
  }, 60_000);
});

describe("the rounds", () => {
  async function rounds(size: "medium" | "large", bug: object): Promise<BuildWorld> {
    return useWorld(
      [
        uses([bug], { [QUANTITY_FILE]: QUANTITY_TEST }),
        uses([PRICE_BUG], { [PRICE_FILE]: PRICE_TEST }, 2),
      ],
      [fixes("harden-use-fix-1-0-1", CART_QUANTITY), fixes("harden-use-fix-2-0-1", CART_FIXED)],
      usePlan(await freePort(), { size }),
    );
  }

  it("gives a large build a second round after a medium bug, with what the first one left", async () => {
    const world = await rounds("large", QUANTITY_BUG);
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(bugsOf(world)).toEqual([
      ["BUG:1", "fixed"],
      ["BUG:2", "fixed"],
    ]);
    const second = world.calls().find((c) => c.callKey === "harden-use-2-1");
    expect(second?.prompt).toContain("BUG:1 (medium, fixed)");
    expect(second?.prompt).toContain("Not tried: The payment service, which is outside");
    expect(second?.prompt).toContain("fix: fix the bugs found in use");
    expect(world.file(SLUG, "digests/release-ready.md")).toContain("2 rounds");
  }, 90_000);

  it.each([
    ["a large build after a low bug", "large", { ...QUANTITY_BUG, severity: "low" }],
    ["a medium build", "medium", QUANTITY_BUG],
  ] as const)(
    "runs one round for %s",
    async (_name, size, bug) => {
      const world = await rounds(size, bug);
      expect(await world.settle(SLUG)).toMatchObject(FINISHED);
      expect(useRecord(world).rounds).toHaveLength(1);
    },
    60_000,
  );
});

describe("the builds that skip use of the product", () => {
  it.each([
    ["a small build", { size: "small" }, "A small build doesn't run it."],
    ["a plan without a start command", { commands: cartPlan().commands }, "no start command"],
  ] as const)(
    "says why for %s",
    async (_name, overrides, reason) => {
      const plan = { ...usePlan(await freePort()), ...overrides } as BuildPlanInput;
      const world = await useWorld([], [], plan);
      expect(await world.settle(SLUG)).toMatchObject(FINISHED);
      expect(useKeys(world)).toEqual([]);
      expect(useRecord(world)).toMatchObject({
        rounds: [],
        skipped: expect.stringContaining(reason),
      });
      expect(world.file(SLUG, "digests/release-ready.md")).toMatch(
        new RegExp(`Use of the product: none\\. [^\\n]*${reason}`),
      );
    },
    60_000,
  );
});

describe("release ready after use of the product", () => {
  const BREAKS = reviewThatWrites({ "src/cart.mjs": CART_DONE });

  async function broken(claude: MockResponse[]): Promise<BuildWorld> {
    const world = await buildWorld({ steps: STEPS, review: true, release: true });
    worlds.push(world);
    world.script({
      codex: [TESTS_FIRST, FOUND_QUANTITY, SCRIBE, ...BREAKS],
      claude: [
        COVERED,
        fixes("harden-use-fix-1-0-1", CART_QUANTITY),
        ...claude,
        DEVELOPER,
        ...BREAKS,
      ],
    });
    await world.start(SLUG, usePlan(await freePort()));
    return world;
  }

  it("fixes a bug that a review fix brought back", async () => {
    const world = await broken([
      {
        match: "Task final-gate",
        output: { summary: "Fixed.", criteria: [] },
        writeFiles: { "src/cart.mjs": CART_QUANTITY },
      },
    ]);
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(show(world, "src/cart.mjs")).toBe(CART_QUANTITY.trim());
    expect(world.calls().some((c) => c.prompt.includes("Task final-gate"))).toBe(true);
  }, 90_000);

  it("names the bug when it stays, and the owner can accept it as known", async () => {
    const world = await broken([
      { match: "Task final-gate", output: { summary: "Nothing.", criteria: [] } },
    ]);
    const waiting = await world.settle(SLUG);
    expect(waiting).toMatchObject({ step: "release_ready", status: "waiting_escalation" });
    expect(waiting.escalations).toEqual([
      expect.objectContaining({ id: "E1", kind: "release_ready", bugs: ["BUG:1"] }),
    ]);
    await world.manager.resolve(SLUG, {
      escalation: "E1",
      action: "retry",
      by: "owner",
      changes: ["scope"],
      bugs: ["BUG:1"],
    });
    expect(await world.settle(SLUG)).toMatchObject(FINISHED);
    expect(bugsOf(world)).toEqual([["BUG:1", "known"]]);
    expect(onBranch(world, QUANTITY_FILE)).toBe("");
    expect(world.file(SLUG, "release/pull-request.md")).toContain("## Known bugs");
  }, 90_000);
});
