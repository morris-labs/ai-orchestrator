// The Contracts step through the engine build API: in a medium or large
// build, a Developer writes the plan's contract files with stubs before tests
// first, and the task gate holds the stubs to the plan's checks.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BuildPlanInput, BuildStep } from "@aio/contracts";
import { CART_STUB, buildWorld, cartPlan, type BuildWorld, type MockResponse } from "./harness.js";

const STEPS: readonly BuildStep[] = ["preflight", "contracts"];

/** The contract file of the discount task. */
const DISCOUNT = "src/discount.mjs";
/** The discount contract: the real signature, with a stub body. */
const DISCOUNT_STUB = "export function discount(total, code) {\n  return total;\n}\n";

/** A medium plan whose second task implements the discount contract. */
function discountPlan(overrides: Partial<BuildPlanInput> = {}): BuildPlanInput {
  const base = cartPlan();
  return {
    ...base,
    title: "Add discount codes to the cart",
    size: "medium",
    criteria: [
      ...base.criteria,
      { id: "AC2", text: "A discount code takes 10 percent off the total." },
    ],
    tasks: [
      ...(base.tasks ?? []),
      {
        id: "T2",
        title: "Discount codes",
        description: "Make discount() take 10 percent off for the code SAVE10.",
        ownedFiles: [DISCOUNT, "test/discount.test.mjs"],
        contracts: [DISCOUNT],
        criteria: ["AC2"],
        tests: ["test/discount.test.mjs"],
        dependsOn: ["T1"],
      },
    ],
    ...overrides,
  };
}

const CONTRACTS_REPORT = { summary: "Added the discount contract with a stub.", criteria: [] };

/** A Developer answer for attempt `n` of the Contracts step. */
function contractsAttempt(n: number, files: Record<string, string>): MockResponse {
  return {
    match: `attempt ${n} of 4 of the Contracts step`,
    output: CONTRACTS_REPORT,
    writeFiles: files,
  };
}

describe("the Contracts step", () => {
  it("has a Developer write the contract files with stubs, and commits them before tests first", async () => {
    const world = await buildWorld({ steps: STEPS });
    world.script({ claude: [contractsAttempt(1, { [DISCOUNT]: DISCOUNT_STUB })] });

    await world.start("discount", discountPlan());
    const state = await world.settle("discount");

    expect(state.status).toBe("finished");
    expect(world.events.ofType("agent.started")).toEqual([
      expect.objectContaining({ seat: "developer", step: "contracts" }),
    ]);
    const [call] = world.calls();
    expect(call?.prompt).toContain(`- ${DISCOUNT}`);
    expect(call?.prompt).toMatch(/stub/i);
    expect(world.git(state.worktree, "log", "-1", "--format=%s")).toBe(
      "feat(build): add the contracts for Add discount codes to the cart",
    );
    expect(world.git(state.worktree, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(state.worktree, DISCOUNT), "utf8")).toBe(DISCOUNT_STUB);
    expect(state.contracts).toEqual({
      status: "done",
      attempts: 1,
      commit: world.git(state.worktree, "rev-parse", "HEAD"),
    });
    expect(world.file("discount", "STATUS.md")).toContain("- Contracts: done after 1 attempt");
  });

  it("keeps a commit that lands on the branch before the Developer's turn starts", async () => {
    const world = await buildWorld({ steps: STEPS });
    world.script({
      claude: [
        { match: "attempt 1 of 4 of the Contracts step", times: 2, error: "crash" },
        contractsAttempt(1, { [DISCOUNT]: DISCOUNT_STUB }),
      ],
    });

    await world.start("discount", discountPlan());
    const waiting = await world.settle("discount");
    expect(waiting).toMatchObject({ step: "contracts", status: "waiting_escalation" });
    const escalation = waiting.escalations.find((e) => e.status === "open");
    expect(escalation).toMatchObject({ kind: "agent_call" });

    // Another seat's message turn commits while the attempt waits for the seat.
    writeFileSync(join(waiting.worktree, "docs-answer.md"), "An answer from another seat.\n");
    world.git(waiting.worktree, "add", "docs-answer.md");
    world.git(waiting.worktree, "commit", "-q", "-m", "docs: answer another seat");

    // An agent call escalation names no files to give.
    await expect(
      world.manager.resolve("discount", {
        escalation: escalation!.id,
        action: "retry",
        own: ["docs-answer.md"],
      }),
    ).rejects.toThrow(
      /contracts, tests first, brief tests, harden, review, or release ready escalation/,
    );
    await world.manager.resolve("discount", { escalation: escalation!.id, action: "retry" });
    const state = await world.waitFor("discount", (s) => s.status === "finished");

    expect(state.contracts).toMatchObject({ status: "done", attempts: 1 });
    expect(world.git(state.worktree, "show", "HEAD:docs-answer.md")).toBe(
      "An answer from another seat.",
    );
    expect(readFileSync(join(state.worktree, DISCOUNT), "utf8")).toBe(DISCOUNT_STUB);
  });

  it("skips a small build and a plan without contract files", async () => {
    const world = await buildWorld({ steps: STEPS });

    // A small build has one task, so its one task lists the contract file.
    await world.start(
      "small",
      cartPlan({ tasks: [{ ...cartPlan().tasks[0]!, contracts: [DISCOUNT] }] }),
    );
    await world.start("none", cartPlan({ size: "medium" }));
    const small = await world.settle("small");
    const none = await world.settle("none");

    expect(world.calls()).toEqual([]);
    expect(small).toMatchObject({ status: "finished", contracts: { status: "skipped" } });
    expect(none).toMatchObject({ status: "finished", contracts: { status: "skipped" } });
    expect(world.file("small", "STATUS.md")).toContain("- Contracts: skipped");
  });

  it("sends a failed gate back to the Developer with its report", async () => {
    const world = await buildWorld({ steps: STEPS });
    world.script({
      claude: [
        contractsAttempt(1, {
          [DISCOUNT]: DISCOUNT_STUB,
          "src/cart.mjs": "export function total(items) {\n",
        }),
        contractsAttempt(2, { [DISCOUNT]: DISCOUNT_STUB, "src/cart.mjs": CART_STUB }),
      ],
    });

    await world.start("discount", discountPlan());
    const state = await world.settle("discount");

    expect(state).toMatchObject({ status: "finished", contracts: { status: "done", attempts: 2 } });
    const second = world.calls()[1]?.prompt ?? "";
    expect(second).toContain("The gate failed the last attempt");
    expect(second).toContain("node --check src/cart.mjs");
  });

  it("refuses a change to a test path and puts it back", async () => {
    const world = await buildWorld({ steps: STEPS });
    world.script({
      claude: [
        contractsAttempt(1, { [DISCOUNT]: DISCOUNT_STUB, "test/discount.test.mjs": "// AC2\n" }),
        contractsAttempt(2, { [DISCOUNT]: DISCOUNT_STUB }),
      ],
    });

    await world.start("discount", discountPlan());
    const state = await world.settle("discount");

    expect(state).toMatchObject({ status: "finished", contracts: { status: "done", attempts: 2 } });
    expect(world.calls()[1]?.prompt).toContain("test/discount.test.mjs");
    expect(world.git(state.worktree, "ls-files", "test/discount.test.mjs")).toBe("");
  });

  it("escalates to the Project manager after the last attempt, and a retry gets more attempts", async () => {
    const world = await buildWorld({ steps: STEPS });
    const broken = { [DISCOUNT]: "export function discount(total, code) {\n" };
    // The plan's type check reads the discount stub, which every attempt breaks.
    const plan = discountPlan({
      commands: {
        test: [{ command: "node test/cart.test.mjs" }],
        typecheck: [{ command: `node --check ${DISCOUNT}` }],
        lint: [],
      },
    });
    world.script({
      claude: [1, 2, 3, 4].map((n) => contractsAttempt(n, broken)),
    });

    await world.start("discount", plan);
    const state = await world.settle("discount");

    expect(state).toMatchObject({
      status: "waiting_escalation",
      step: "contracts",
      contracts: { status: "failed", attempts: 4 },
    });
    expect(state.escalations).toEqual([
      expect.objectContaining({ kind: "contracts", level: "project_manager", taskId: null }),
    ]);

    world.script({
      claude: [{ ...contractsAttempt(5, { [DISCOUNT]: DISCOUNT_STUB }), match: "attempt 5 of 8" }],
    });
    await world.manager.resolve("discount", { escalation: "E1", action: "retry" });
    const after = await world.settle("discount");
    expect(after).toMatchObject({
      status: "finished",
      contracts: { status: "done", attempts: 5 },
    });
  });
});

/** A route list that the base commit has, which the discount task adds a route to. */
const ROUTES = "src/routes.mjs";
/** The existing test that enumerates the route list: it needs a case for every route. */
const ROUTES_TEST = "test/routes.test.mjs";
const ROUTES_BEFORE = 'export const routes = { cart: "/cart" };\n';
const ROUTES_AFTER = 'export const routes = { cart: "/cart", discount: "/discount" };\n';

function routesTest(keys: readonly string[]): string {
  return [
    'import assert from "node:assert/strict";',
    'import { routes } from "../src/routes.mjs";',
    `assert.deepEqual(Object.keys(routes).sort(), ${JSON.stringify(keys)});`,
    'console.log("ok");',
    "",
  ].join("\n");
}

/** Commits the route list and its catalog test to the world's repository, before a build starts. */
function addRoutes(world: BuildWorld): void {
  const files = { [ROUTES]: ROUTES_BEFORE, [ROUTES_TEST]: routesTest(["cart"]) };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(world.root, path)), { recursive: true });
    writeFileSync(join(world.root, path), content);
  }
  world.git(world.root, "add", "-A");
  world.git(world.root, "commit", "-q", "-m", "feat: add the route list");
}

/** The discount plan, with the route list as a contract and its catalog test as a test of T2. */
function routesPlan(contracts: readonly string[] = [DISCOUNT, ROUTES]): BuildPlanInput {
  const base = discountPlan();
  return {
    ...base,
    tasks: (base.tasks ?? []).map((task) =>
      task.id === "T2"
        ? {
            ...task,
            ownedFiles: [DISCOUNT, ROUTES, "test/discount.test.mjs", ROUTES_TEST],
            contracts: [...contracts],
            tests: ["test/discount.test.mjs", ROUTES_TEST],
          }
        : task,
    ),
    commands: {
      test: [{ command: "node test/cart.test.mjs" }, { command: `node ${ROUTES_TEST}` }],
      typecheck: [{ command: "node --check src/cart.mjs" }],
      lint: [{ command: "node lint.mjs" }],
    },
  };
}

describe("a Contracts step that breaks an existing test it can't change", () => {
  it("escalates after the first such attempt, and a retry with --own lets it change the test", async () => {
    const world = await buildWorld({ steps: STEPS });
    addRoutes(world);
    world.script({
      claude: [contractsAttempt(1, { [DISCOUNT]: DISCOUNT_STUB, [ROUTES]: ROUTES_AFTER })],
    });

    await world.start("discount", routesPlan());
    const waiting = await world.settle("discount");

    expect(world.calls()).toHaveLength(1);
    expect(waiting).toMatchObject({
      status: "waiting_escalation",
      step: "contracts",
      contracts: { status: "failed", attempts: 1 },
    });
    expect(waiting.escalations).toEqual([
      expect.objectContaining({
        kind: "contracts",
        taskId: null,
        summary: expect.stringContaining(ROUTES_TEST),
      }),
    ]);
    expect(world.file("discount", "escalations/E1.json")).toContain(`--own ${ROUTES_TEST}`);

    // Tests first writes a new test, so the step can't get one.
    await expect(
      world.manager.resolve("discount", {
        escalation: "E1",
        action: "retry",
        own: ["test/discount.test.mjs"],
      }),
    ).rejects.toThrow(/test\/discount\.test\.mjs.*doesn't exist/);
    // Nor a glob that can cover a new test.
    await expect(
      world.manager.resolve("discount", { escalation: "E1", action: "retry", own: ["test/**"] }),
    ).rejects.toThrow(/test\/\*\* is a glob that can cover test paths/);

    world.script({
      claude: [
        {
          ...contractsAttempt(2, { [ROUTES_TEST]: routesTest(["cart", "discount"]) }),
          match: "attempt 2 of 5 of the Contracts step",
        },
      ],
    });
    await world.manager.resolve("discount", {
      escalation: "E1",
      action: "retry",
      own: [ROUTES_TEST],
    });
    const state = await world.settle("discount");

    expect(state).toMatchObject({ status: "finished", contracts: { status: "done", attempts: 2 } });
    expect(state.escalations[0]?.resolution?.own).toEqual([ROUTES_TEST]);
    expect(world.calls()[1]?.prompt).toMatch(
      /Change only these files: [^\n]*test\/routes\.test\.mjs/,
    );
    expect(world.git(state.worktree, "show", `HEAD:${ROUTES_TEST}`)).toBe(
      routesTest(["cart", "discount"]).trim(),
    );
  });

  it("escalates after the first attempt that passes but changes an existing test it can't change", async () => {
    const world = await buildWorld({ steps: STEPS });
    addRoutes(world);
    world.script({
      claude: [
        contractsAttempt(1, {
          [DISCOUNT]: DISCOUNT_STUB,
          [ROUTES]: ROUTES_AFTER,
          [ROUTES_TEST]: routesTest(["cart", "discount"]),
        }),
      ],
    });

    await world.start("discount", routesPlan());
    const waiting = await world.settle("discount");

    expect(world.calls()).toHaveLength(1);
    expect(waiting).toMatchObject({
      status: "waiting_escalation",
      contracts: { status: "failed", attempts: 1 },
    });
    expect(waiting.escalations).toEqual([
      expect.objectContaining({ kind: "contracts", summary: expect.stringContaining(ROUTES_TEST) }),
    ]);
    // The engine put the test back.
    expect(readFileSync(join(waiting.worktree, ROUTES_TEST), "utf8")).toBe(routesTest(["cart"]));
  });

  it("lets the step change an existing test that the plan lists in a task's contracts", async () => {
    const world = await buildWorld({ steps: STEPS });
    addRoutes(world);
    world.script({
      claude: [
        contractsAttempt(1, {
          [DISCOUNT]: DISCOUNT_STUB,
          [ROUTES]: ROUTES_AFTER,
          [ROUTES_TEST]: routesTest(["cart", "discount"]),
        }),
      ],
    });

    await world.start("discount", routesPlan([DISCOUNT, ROUTES, ROUTES_TEST]));
    const state = await world.settle("discount");

    expect(state).toMatchObject({ status: "finished", contracts: { status: "done", attempts: 1 } });
    expect(world.git(state.worktree, "show", `HEAD:${ROUTES_TEST}`)).toBe(
      routesTest(["cart", "discount"]).trim(),
    );
  });

  it("goes on with the next attempt after a resolution, without escalating the same attempt again", async () => {
    const world = await buildWorld({ steps: STEPS });
    addRoutes(world);
    world.script({
      claude: [contractsAttempt(1, { [DISCOUNT]: DISCOUNT_STUB, [ROUTES]: ROUTES_AFTER })],
    });
    await world.start("discount", routesPlan());
    await world.settle("discount");

    // A clarification without the test: the next attempt drops the new route.
    world.script({
      claude: [
        {
          ...contractsAttempt(2, { [ROUTES]: ROUTES_BEFORE }),
          match: "attempt 2 of 5 of the Contracts step",
        },
      ],
    });
    await world.manager.resolve("discount", {
      escalation: "E1",
      action: "clarify",
      note: "Leave the route list as it is; task T2 adds the route.",
    });
    const state = await world.settle("discount");

    expect(state).toMatchObject({ status: "finished", contracts: { status: "done", attempts: 2 } });
    expect(state.escalations).toHaveLength(1);
  });

  it("refuses a second resolve of one escalation while the first runs", async () => {
    const world = await buildWorld({ steps: STEPS });
    addRoutes(world);
    world.script({
      claude: [contractsAttempt(1, { [DISCOUNT]: DISCOUNT_STUB, [ROUTES]: ROUTES_AFTER })],
    });
    await world.start("discount", routesPlan());
    await world.settle("discount");
    world.script({
      claude: [
        {
          ...contractsAttempt(2, { [ROUTES]: ROUTES_BEFORE }),
          match: "attempt 2 of 5 of the Contracts step",
        },
      ],
    });

    const request = { escalation: "E1", action: "clarify" as const, note: "Keep the routes." };
    const results = await Promise.allSettled([
      world.manager.resolve("discount", request),
      world.manager.resolve("discount", request),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(refused.reason)).toMatch(/resolved already/);
    const state = await world.settle("discount");
    expect(state).toMatchObject({ status: "finished", contracts: { attempts: 2 } });
  });

  it("raises the escalation that an engine stop after the failed attempt left unraised", async () => {
    const world = await buildWorld({ steps: STEPS });
    addRoutes(world);
    world.script({
      claude: [contractsAttempt(1, { [DISCOUNT]: DISCOUNT_STUB, [ROUTES]: ROUTES_AFTER })],
    });
    await world.start("discount", routesPlan());
    await world.settle("discount");
    // The state as the engine saved it right before it raised the escalation.
    await world.manager.close();
    const file = join(world.dir("discount"), "state.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...saved, status: "running", escalations: [] }, null, 2));
    await world.restart();

    const waiting = await world.waitFor("discount", (s) => s.status === "waiting_escalation");
    expect(world.calls()).toHaveLength(1);
    expect(waiting).toMatchObject({ step: "contracts", contracts: { status: "failed" } });
    expect(waiting.escalations).toEqual([
      expect.objectContaining({ id: "E1", kind: "contracts", status: "open" }),
    ]);
  });

  it("escalates again without a new attempt when a build that an older engine paused resumes", async () => {
    const world = await buildWorld({ steps: STEPS });
    addRoutes(world);
    world.script({
      claude: [contractsAttempt(1, { [DISCOUNT]: DISCOUNT_STUB, [ROUTES]: ROUTES_AFTER })],
    });
    await world.start("discount", routesPlan());
    await world.settle("discount");
    await world.manager.resolve("discount", {
      escalation: "E1",
      action: "retry",
      cause: "engine_defect",
      note: "The Contracts step can't get the catalog test.",
    });
    // An older engine reopened the step without the attempt to resume at.
    await world.restart();
    const file = join(world.dir("discount"), "state.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as {
      contracts: { resumeAt?: number };
    };
    delete saved.contracts.resumeAt;
    writeFileSync(file, JSON.stringify(saved, null, 2));
    await world.restart();

    await world.manager.resume("discount");
    const waiting = await world.waitFor("discount", (s) =>
      s.escalations.some((e) => e.id === "E2"),
    );

    expect(world.calls()).toHaveLength(1);
    expect(waiting.escalations[1]).toMatchObject({
      kind: "contracts",
      status: "open",
      summary: expect.stringContaining(ROUTES_TEST),
    });
    world.script({
      claude: [
        {
          ...contractsAttempt(2, { [ROUTES_TEST]: routesTest(["cart", "discount"]) }),
          match: "attempt 2 of 5 of the Contracts step",
        },
      ],
    });
    await world.manager.resolve("discount", {
      escalation: "E2",
      action: "retry",
      own: [ROUTES_TEST],
    });
    const state = await world.settle("discount");

    expect(state).toMatchObject({ status: "finished", contracts: { status: "done", attempts: 2 } });
  });
});
