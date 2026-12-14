// The brief tests step through the engine build API: the Brief tester writes
// a suite from the owner's criteria in a folder outside the repository, the
// engine checks its trace and its red run, the Test engineer fills the
// adapter, and the build passes the suite before its review.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BuildPlanInput, BuildStep } from "@aio/contracts";
import {
  CART_DONE,
  REPORT,
  buildWorld,
  cartPlan,
  startedCall,
  type BuildWorld,
  type MockCall,
  type MockResponse,
} from "./harness.js";

/** The steps these scenarios run: the build waits at the review, which is off. */
const STEPS: readonly BuildStep[] = ["preflight", "tasks", "brief_tests", "review"];

/** The owner's criterion that the brief tests check. */
const OWNER_TEXT = "The cart total is the sum of each item's price times its quantity.";

/** A cart total that counts each item's quantity. */
const CART_QTY =
  "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price * (item.qty ?? 1), 0);\n}\n";

function plan(overrides: Partial<BuildPlanInput> = {}): BuildPlanInput {
  return cartPlan({ ownerCriteria: [{ id: "1", text: OWNER_TEXT }], ...overrides });
}

/** The Developer's task, which writes `code`. */
function developer(code: string): MockResponse {
  return { match: "Task T1", output: REPORT, writeFiles: { "src/cart.mjs": code } };
}

/** The adapter as the Brief tester leaves it: every function throws. */
const STUB_ADAPTER =
  'export async function cartTotal(items) {\n  throw new Error("BRIEF_ADAPTER_UNFILLED cartTotal");\n}\n';

/** The adapter as the Test engineer fills it: it calls the app in APP_DIR. */
const FILLED_ADAPTER = [
  'import { join } from "node:path";',
  'import { pathToFileURL } from "node:url";',
  "export async function cartTotal(items) {",
  '  const app = pathToFileURL(join(process.env.APP_DIR, "src/cart.mjs")).href;',
  "  const { total } = await import(app);",
  "  return total(items);",
  "}",
  "",
].join("\n");

/** A brief test of owner criterion 1, on line 5 of the brief. */
const BT01 = [
  "// BT-01 [brief L5] the total multiplies each price by its quantity",
  'import assert from "node:assert/strict";',
  'import { cartTotal } from "./adapter.mjs";',
  "assert.equal(await cartTotal([{ price: 2, qty: 3 }, { price: 1 }]), 7);",
  'console.log("ok");',
  "",
].join("\n");

const BT01_ENTRY = {
  id: "BT-01",
  name: "BT-01 [brief L5] the total multiplies each price by its quantity",
  file: "bt-01.test.mjs",
  criteria: ["1"],
  briefLines: "L5",
  command: "node bt-01.test.mjs",
};

/** The Brief tester's round: one test of criterion 1 and the stub adapter. */
function author(overrides: Partial<MockResponse> = {}): MockResponse {
  return {
    match: "Brief tester",
    output: {
      summary: "One test of the quantity rule.",
      setup: [],
      adapter: ["adapter.mjs"],
      tests: [BT01_ENTRY],
    },
    writeFiles: { "adapter.mjs": STUB_ADAPTER, "bt-01.test.mjs": BT01 },
    ...overrides,
  };
}

/** The Developer's fix call for failing brief tests, which writes `code`. */
function fix(code: string): MockResponse {
  return { match: "Task brief-fix", output: REPORT, writeFiles: { "src/cart.mjs": code } };
}

/** The Test engineer's adapter call for build `slug`. */
function adapter(world: BuildWorld, slug: string): MockResponse {
  return {
    match: "Task brief-adapter",
    output: { summary: "Filled cartTotal.", tests: [] },
    writeFiles: { [join(suite(world, slug), "adapter.mjs")]: FILLED_ADAPTER },
  };
}

function suite(world: BuildWorld, slug: string): string {
  return join(world.dir(slug), "brief-tests", "suite");
}

function calls(world: BuildWorld, match: string): MockCall[] {
  return world.calls().filter((c) => c.prompt.includes(match));
}

function arg(call: MockCall, flag: string): string {
  return call.argv[call.argv.indexOf(flag) + 1] ?? "";
}

describe("the brief tests step", () => {
  it("has a confined agent write the suite from the brief, and passes the build to its review", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-pass";
    world.script({
      claude: [developer(CART_QTY), author()],
      codex: [adapter(world, slug)],
    });
    await world.start(slug, plan());
    const state = await world.waitFor(slug, (s) => s.step === "review");
    expect(state.status).not.toBe("waiting_escalation");

    const result = JSON.parse(world.file(slug, "brief-tests/result.json"));
    expect(result).toMatchObject({
      passed: true,
      criteria: [{ id: "1", tests: ["BT-01"] }],
      tests: [{ id: "BT-01", criteria: ["1"], briefLines: "L5", passed: true }],
    });
    expect(world.file(slug, "brief-tests/brief.md").split("\n")[4]).toBe(`- 1: ${OWNER_TEXT}`);

    // The author worked outside the repository, with no shell, and couldn't read the code.
    const [call] = calls(world, "You are the Brief tester");
    expect(call).toBeDefined();
    expect(call!.cwd.startsWith(world.root)).toBe(false);
    expect(arg(call!, "--tools")).toBe("Read,Grep,Glob,Write,Edit");
    expect(arg(call!, "--permission-mode")).toBe("dontAsk");
    expect(arg(call!, "--disallowedTools")).toContain(`Read(/${world.root}/**)`);
    expect(call!.prompt).toContain(OWNER_TEXT);
    expect(call!.prompt).not.toContain(world.root);
    expect(call!.prompt).not.toContain("src/cart.mjs");

    // The suite stays in the build's directory, as the author wrote it.
    expect(readFileSync(join(suite(world, slug), "bt-01.test.mjs"), "utf8")).toBe(BT01);
    expect(existsSync(join(world.dir(slug), "brief-tests", "authored", "bt-01.test.mjs"))).toBe(
      true,
    );
  });

  it("runs the suite again on the final branch at release ready", async () => {
    const world = await buildWorld({
      steps: ["preflight", "tasks", "brief_tests", "release_ready"],
      release: true,
    });
    const slug = "brief-release";
    world.script({
      claude: [developer(CART_QTY), author()],
      codex: [adapter(world, slug)],
    });
    await world.start(slug, plan({ flow: "single_session" }));
    // The plan has no push answer, so the build stops for the owner after the gates.
    const state = await world.waitFor(slug, (s) => s.status === "waiting_escalation");
    expect(state.step).toBe("release_ready");
    expect(state.escalations.at(-1)?.summary).toMatch(/push answer/);
    // The pass names the head it tested; a later fix runs the suite again.
    expect(JSON.parse(world.file(slug, "release/brief-tests.json"))).toEqual({
      passed: true,
      run: "brief-tests/runs/run-2.json",
      head: world.git(state.worktree, "rev-parse", "HEAD"),
    });

    // A change after the pass, such as a review fix, runs the suite again.
    writeFileSync(join(state.worktree, "NOTES.md"), "A later change.\n");
    world.git(state.worktree, "add", "NOTES.md");
    world.git(state.worktree, "commit", "-qm", "docs: a later change");
    const escalation = state.escalations.at(-1)!.id;
    await world.manager.resolve(slug, { escalation, action: "retry", by: "owner", push: false });
    const after = await world.settle(slug);
    expect(after.status).toBe("finished");
    expect(JSON.parse(world.file(slug, "release/brief-tests.json"))).toEqual({
      passed: true,
      run: "brief-tests/runs/run-3.json",
      head: world.git(after.worktree, "rev-parse", "HEAD"),
    });
  });

  it("checks red first, then sends a failing brief test to the Developer, whose fix makes it pass", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-fix";
    world.script({
      // The task's own test passes without quantities; the brief test doesn't.
      claude: [developer(CART_DONE), author(), fix(CART_QTY)],
      codex: [adapter(world, slug)],
    });
    await world.start(slug, plan());
    const state = await world.waitFor(slug, (s) => s.step === "review");
    expect(state.escalations).toEqual([]);

    const round = JSON.parse(world.file(slug, "brief-tests/author/round-1.json"));
    expect(round.check.runs).toEqual([
      expect.objectContaining({ id: "BT-01", passed: true, unfilled: true }),
    ]);
    expect(JSON.parse(world.file(slug, "brief-tests/runs/run-1.json")).passed).toBe(false);
    expect(JSON.parse(world.file(slug, "brief-tests/runs/run-2.json")).passed).toBe(true);
    const [fixCall] = calls(world, "Task brief-fix");
    expect(fixCall?.prompt).toContain(`> - 1: ${OWNER_TEXT}`);
    expect(fixCall?.prompt).toContain(BT01_ENTRY.name);
    const worktree = state.worktree;
    expect(readFileSync(join(worktree, "src/cart.mjs"), "utf8")).toBe(CART_QTY);
    expect(world.git(worktree, "log", "-1", "--format=%s")).toBe("fix: pass the brief tests");
  });

  it("sends the author's suite back when a test passes while the adapter throws", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-red";
    const vacuous = "// BT-01 [brief L5] passes whatever the app does\nconsole.log('ok');\n";
    world.script({
      claude: [
        developer(CART_QTY),
        author({
          match: "round 1 of",
          writeFiles: { "adapter.mjs": STUB_ADAPTER, "bt-01.test.mjs": vacuous },
        }),
        author({ match: "round 2 of" }),
      ],
      codex: [adapter(world, slug)],
    });
    await world.start(slug, plan());
    await world.waitFor(slug, (s) => s.step === "review");
    const first = JSON.parse(world.file(slug, "brief-tests/author/round-1.json"));
    expect(first.check.passed).toBe(false);
    expect(first.check.problems.join("\n")).toMatch(
      /BT-01 in bt-01\.test\.mjs: the test passes while the adapter throws/,
    );
    const second = calls(world, "round 2 of")[0];
    expect(second?.prompt).toContain("passes while the adapter throws");
  });

  it("refuses a suite that leaves an owner's criterion without a test, or cites the wrong brief lines", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-trace";
    const owner = [
      { id: "1", text: OWNER_TEXT },
      { id: "2", text: "An empty cart totals 0." },
    ];
    world.script({
      claude: [
        developer(CART_QTY),
        author({
          output: {
            summary: "One test.",
            setup: [],
            adapter: ["adapter.mjs"],
            tests: [{ ...BT01_ENTRY, briefLines: "L6" }],
          },
        }),
      ],
    });
    await world.start(slug, plan({ ownerCriteria: owner }));
    const state = await world.waitFor(slug, (s) => s.status === "waiting_escalation");
    const escalation = state.escalations.at(-1);
    expect(escalation).toMatchObject({ kind: "brief_tests", level: "project_manager" });
    const round = JSON.parse(world.file(slug, "brief-tests/author/round-3.json"));
    expect(round.check.problems).toEqual(
      expect.arrayContaining([
        "Test BT-01 names brief lines L6, which don't include criterion 1 (L5).",
        "Owner's criterion 2 has no test.",
      ]),
    );
  });

  it("gives the Brief tester's next round the note of a clarify resolution", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-clarify";
    const wrongLines = {
      output: {
        summary: "One test.",
        setup: [],
        adapter: ["adapter.mjs"],
        tests: [{ ...BT01_ENTRY, briefLines: "L6" }],
      },
    };
    world.script({ claude: [developer(CART_QTY), author(wrongLines)] });
    await world.start(slug, plan());
    const waiting = await world.waitFor(slug, (s) => s.status === "waiting_escalation");
    const escalation = waiting.escalations.at(-1);
    expect(escalation).toMatchObject({ kind: "brief_tests", step: "brief_tests" });

    const note = "Criterion 1 is on line 5 of the brief, not line 6.";
    world.script({ claude: [author()], codex: [adapter(world, slug)] });
    await world.manager.resolve(slug, { escalation: escalation!.id, action: "clarify", note });
    await world.waitFor(slug, (s) => s.step === "review");

    const rounds = calls(world, "Brief tester");
    expect(rounds.at(-1)?.prompt).toContain(note);
    expect(rounds.slice(0, 3).every((c) => !c.prompt.includes(note))).toBe(true);
    // The other seats of the step hear it too.
    expect(calls(world, "Task brief-adapter").at(-1)?.prompt).toContain(note);
  });

  it("asks the owner about a test the Developer disputes, keeps the test, and goes on when the owner keeps it", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-dispute";
    const reason = "The brief doesn't say what a missing quantity means.";
    world.script({
      claude: [
        developer(CART_DONE),
        author(),
        {
          match: "Task brief-fix",
          times: 1,
          output: { ...REPORT, dispute: { test: "bt-01.test.mjs", reason } },
        },
        fix(CART_QTY),
      ],
      codex: [adapter(world, slug)],
    });
    await world.start(slug, plan());
    const waiting = await world.waitFor(slug, (s) => s.status === "waiting_escalation");
    const escalation = waiting.escalations.at(-1)!;
    expect(escalation).toMatchObject({ kind: "brief_tests", level: "owner" });
    expect(escalation.summary).toMatch(/disputes brief test BT-01/);
    expect(world.file(slug, escalation.file)).toContain(reason);
    // The test stays in the suite while the owner decides.
    expect(readFileSync(join(suite(world, slug), "bt-01.test.mjs"), "utf8")).toBe(BT01);

    await world.manager.resolve(slug, { escalation: escalation.id, action: "retry", by: "owner" });
    const state = await world.waitFor(slug, (s) => s.step === "review");
    expect(readFileSync(join(state.worktree, "src/cart.mjs"), "utf8")).toBe(CART_QTY);
    const fixes = calls(world, "Task brief-fix");
    expect(fixes).toHaveLength(2);
    expect(fixes[1]?.prompt).toContain("The owner ruled that BT-01 stands as written.");
  });

  it("sends the owner's reading of a disputed test to the Brief tester, who amends the suite", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-amend";
    const amended = BT01.replace("{ price: 1 }", "{ price: 1, qty: 1 }");
    world.script({
      claude: [
        developer(CART_DONE),
        author({ match: "round 1 of", times: 1 }),
        {
          match: "Task brief-fix",
          times: 1,
          output: { ...REPORT, dispute: { test: "bt-01.test.mjs", reason: "No quantity given." } },
        },
        author({
          match: "round 2 of",
          delayMs: 1500,
          writeFiles: { "adapter.mjs": STUB_ADAPTER, "bt-01.test.mjs": amended },
        }),
        fix(CART_QTY),
      ],
      codex: [adapter(world, slug)],
    });
    await world.start(slug, plan());
    const waiting = await world.waitFor(slug, (s) => s.status === "waiting_escalation");
    await world.manager.resolve(slug, {
      escalation: waiting.escalations.at(-1)!.id,
      action: "clarify",
      by: "owner",
      note: "Every item in a cart has a quantity; test with one.",
    });
    const amend = await startedCall(world, "round 2 of");
    // The author sees its own stub adapter again, never the filled one.
    expect(readFileSync(join(amend.cwd, "adapter.mjs"), "utf8")).toBe(STUB_ADAPTER);
    expect(readFileSync(join(amend.cwd, "bt-01.test.mjs"), "utf8")).toBe(BT01);
    await world.waitFor(slug, (s) => s.step === "review");
    expect(amend.prompt).toContain("Every item in a cart has a quantity; test with one.");
    expect(amend.cwd.startsWith(world.root)).toBe(false);
    expect(readFileSync(join(suite(world, slug), "bt-01.test.mjs"), "utf8")).toBe(amended);
    expect(calls(world, "Task brief-adapter")).toHaveLength(2);
  });

  it("records why it skipped a plan without owner's criteria, or one that turns the step off", async () => {
    const world = await buildWorld({ steps: STEPS });
    world.script({ claude: [developer(CART_QTY)] });
    await world.start("brief-none", cartPlan());
    await world.waitFor("brief-none", (s) => s.step === "review");
    expect(JSON.parse(world.file("brief-none", "brief-tests/result.json"))).toMatchObject({
      passed: true,
      skipped: "The build plan has no owner's criteria to test.",
    });
    await world.start("brief-off", plan({ briefTests: false }));
    await world.waitFor("brief-off", (s) => s.step === "review");
    expect(JSON.parse(world.file("brief-off", "brief-tests/result.json")).skipped).toBe(
      "The build plan turns the brief tests off.",
    );
    expect(calls(world, "You are the Brief tester")).toEqual([]);
  });

  it("continues after a restart from the last finished part, without calling the author again", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-restart";
    // The adapter call fails, so the build stops after the author's round.
    world.script({
      claude: [developer(CART_QTY), author()],
      codex: [{ match: "Task brief-adapter", error: "auth" }],
    });
    await world.start(slug, plan());
    await world.waitFor(slug, (s) => s.status === "waiting_escalation");
    const escalation = (await world.manager.get(slug))!.escalations.at(-1)!;
    await world.restart();
    world.script({ codex: [adapter(world, slug)] });
    await world.manager.resolve(slug, { escalation: escalation.id, action: "retry" });
    await world.waitFor(slug, (s) => s.step === "review");
    expect(calls(world, "You are the Brief tester")).toHaveLength(1);
    expect(JSON.parse(world.file(slug, "brief-tests/result.json")).passed).toBe(true);
  });

  it("makes a fix call that stopped part way again without counting another attempt", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-fix-again";
    world.script({
      claude: [developer(CART_DONE), author(), { match: "Task brief-fix", error: "auth" }],
      codex: [adapter(world, slug)],
    });
    await world.start(slug, plan());
    await world.waitFor(slug, (s) => s.status === "waiting_escalation");
    const escalation = (await world.manager.get(slug))!.escalations.at(-1)!;
    await world.restart();

    world.script({ claude: [fix(CART_QTY)] });
    await world.manager.resolve(slug, { escalation: escalation.id, action: "retry" });
    await world.waitFor(slug, (s) => s.step === "review");

    expect(JSON.parse(world.file(slug, "brief-tests/fixes.json"))).toMatchObject({
      attempts: 1,
      calls: 1,
    });
  });

  it("sends the adapter back to the Test engineer when the Developer disputes it, then fixes the build", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-adapter-dispute";
    world.script({
      claude: [
        developer(CART_DONE),
        author(),
        {
          match: "Task brief-fix",
          times: 1,
          output: {
            ...REPORT,
            dispute: { test: "adapter.mjs", reason: "cartTotal reads the wrong module." },
          },
        },
        fix(CART_QTY),
      ],
      codex: [adapter(world, slug)],
    });
    await world.start(slug, plan());
    const state = await world.waitFor(
      slug,
      (s) => s.step === "review" || s.status !== "running",
      20_000,
    );
    expect(state.step).toBe("review");
    const adapters = calls(world, "Task brief-adapter");
    expect(adapters).toHaveLength(2);
    expect(adapters[1]?.prompt).toContain("cartTotal reads the wrong module.");
    expect(calls(world, "Task brief-fix")).toHaveLength(2);
  });

  it("gives the Brief tester the owner's brief word for word, and takes tests traced to its lines", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-text";
    const ownerBrief = "# Cart\n\nShoppers see one total.\nAn empty cart shows 0.\n";
    // Lines 1 to 5 hold the criteria, then a blank line, a heading, and a blank line.
    const empty = [
      "// BT-02 [brief L12] an empty cart totals 0",
      'import assert from "node:assert/strict";',
      'import { cartTotal } from "./adapter.mjs";',
      "assert.equal(await cartTotal([]), 0);",
      'console.log("ok");',
      "",
    ].join("\n");
    world.script({
      claude: [
        developer(CART_QTY),
        author({
          output: {
            summary: "Two tests.",
            setup: [],
            adapter: ["adapter.mjs"],
            tests: [
              { ...BT01_ENTRY, briefLines: "L5, L11" },
              {
                id: "BT-02",
                name: "BT-02 [brief L12] an empty cart totals 0",
                file: "bt-02.test.mjs",
                criteria: [],
                briefLines: "L12",
                command: "node bt-02.test.mjs",
              },
            ],
          },
          writeFiles: {
            "adapter.mjs": STUB_ADAPTER,
            "bt-01.test.mjs": BT01,
            "bt-02.test.mjs": empty,
          },
          delayMs: 1500,
        }),
      ],
      codex: [adapter(world, slug)],
    });
    await world.start(slug, plan({ ownerBrief }));
    // The Brief tester's folder holds the brief while the call runs.
    const call = await startedCall(world, "You are the Brief tester");
    const given = readFileSync(join(call.cwd, "BRIEF.md"), "utf8");
    const state = await world.waitFor(slug, (s) => s.step === "review" || s.status !== "running");
    expect(state.step).toBe("review");
    const brief = world.file(slug, "brief-tests/brief.md").split("\n");
    expect(brief.slice(5, 12)).toEqual([
      "",
      "## The owner's brief, word for word",
      "",
      "# Cart",
      "",
      "Shoppers see one total.",
      "An empty cart shows 0.",
    ]);
    expect(given).toBe(world.file(slug, "brief-tests/brief.md"));
    expect(call.prompt).toContain("brief lines");
    expect(JSON.parse(world.file(slug, "brief-tests/result.json")).tests).toEqual([
      expect.objectContaining({ id: "BT-01", briefLines: "L5, L11", passed: true }),
      expect.objectContaining({ id: "BT-02", criteria: [], briefLines: "L12", passed: true }),
    ]);
  });

  it("refuses a test that names no criterion and cites no line of the owner's brief", async () => {
    const world = await buildWorld({ steps: STEPS });
    const slug = "brief-untraced";
    world.script({
      claude: [
        developer(CART_QTY),
        author({
          output: {
            summary: "One untraced test.",
            setup: [],
            adapter: ["adapter.mjs"],
            tests: [BT01_ENTRY, { ...BT01_ENTRY, id: "BT-02", criteria: [], briefLines: "L3" }],
          },
          writeFiles: {
            "adapter.mjs": STUB_ADAPTER,
            "bt-01.test.mjs": `${BT01}// BT-02\n`,
          },
        }),
      ],
    });
    await world.start(slug, plan({ ownerBrief: "Shoppers see one total.\n" }));
    await world.waitFor(slug, (s) => s.status === "waiting_escalation");
    const round = JSON.parse(world.file(slug, "brief-tests/author/round-1.json"));
    expect(round.check.problems).toContain(
      "Test BT-02 names no owner's criterion, and its brief lines L3 hold no line of the owner's brief (L9 to L9).",
    );
  });
});
