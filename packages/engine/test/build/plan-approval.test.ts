// The plan-approval check (W3): a freeze or a start refuses a plan that
// can't finish, with every problem in one message, instead of the build
// finding out at release ready, hours later. The check reads what each step
// proves from the step files, so a regression table can replay a recorded
// defect against the capabilities of the engine version that had it.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BuildPlanSchema, type BuildPlan, type BuildPlanInput } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { provableProblems, refuseUnfinishablePlan } from "../../src/build/plan-check.js";
import { BUILD_PIPELINE, ENGINE_STEPS, STEP_CAPABILITIES } from "../../src/build/steps/index.js";
import type { EngineSteps } from "../../src/build/steps/types.js";
import { tempDir } from "../tmp.js";
import { buildWorld, cartPlan } from "./harness.js";

/** A pipeline plan with one task per criterion group, over synthetic paths. */
function plan(input: Partial<BuildPlanInput> = {}): BuildPlan {
  return BuildPlanSchema.parse({
    title: "Add a stock page",
    size: "medium",
    flow: "pipeline",
    criteria: [{ id: "AC1", text: "The stock total sums the item counts." }],
    tasks: [
      {
        id: "T1",
        title: "Stock total",
        description: "Sum the item counts.",
        ownedFiles: ["src/stock.ts"],
        criteria: ["AC1"],
        tests: ["test/stock.test.ts"],
      },
    ],
    commands: { setup: [{ command: "npm ci" }], test: [{ command: "npm test" }] },
    ...input,
  });
}

/** A plan with a UI check criterion on a page task with `tests`, and a test command. */
function uiPlan(
  tests: string[],
  test = "npm test",
  flow: "pipeline" | "single_session" = "pipeline",
) {
  return plan({
    flow,
    criteria: [
      { id: "AC1", text: "The stock total sums the item counts." },
      { id: "AC2", text: "The stock page shows the total at 360 px.", verification: "ui" },
    ],
    tasks: [
      {
        id: "T1",
        title: "Stock page",
        description: "Show the stock total.",
        ownedFiles: ["src/stock.ts", "src/StockPage.tsx"],
        criteria: ["AC1", "AC2"],
        tests: ["test/stock.test.ts", ...tests],
      },
    ],
    commands: { setup: [{ command: "npm ci" }], test: [{ command: test }] },
  });
}

describe("provableProblems", () => {
  it("accepts a plan whose every criterion a step of its flow proves", () => {
    expect(provableProblems(plan(), ENGINE_STEPS)).toEqual([]);
    expect(provableProblems(uiPlan(["tests/e2e/stock.spec.ts"]), ENGINE_STEPS)).toEqual([]);
    expect(
      provableProblems(
        plan({ criteria: [{ id: "AC1", text: "The page reads well.", verification: "owner" }] }),
        ENGINE_STEPS,
      ),
    ).toEqual([]);
  });

  it("refuses a criterion whose method no step of the flow proves, and names the rule", () => {
    // The engine before the UI check: no step proved the UI check criteria.
    const before: EngineSteps = {
      steps: BUILD_PIPELINE,
      capabilities: {
        ...STEP_CAPABILITIES,
        harden: {},
      },
    };

    expect(provableProblems(uiPlan(["tests/e2e/stock.spec.ts"]), before)).toEqual([
      expect.stringMatching(
        /^unproven-method: Criterion AC2 takes the ui verification method, which no step of the pipeline flow proves in this engine version\./,
      ),
    ]);
  });

  it("refuses a test criterion that no task serves", () => {
    const orphan = plan({
      criteria: [
        { id: "AC1", text: "The stock total sums the item counts." },
        { id: "AC2", text: "The stock total ignores archived items." },
      ],
    });

    expect(provableProblems(orphan, ENGINE_STEPS)).toEqual([
      expect.stringMatching(/^test-without-task: Criterion AC2 takes the test method/),
    ]);
  });

  it("refuses a test criterion whose tasks list no test path, in the pipeline flow only", () => {
    const input: Partial<BuildPlanInput> = {
      criteria: [
        { id: "AC1", text: "The stock total sums the item counts." },
        { id: "AC2", text: "The stock list sorts by name." },
      ],
      tasks: [
        {
          id: "T1",
          title: "Stock total",
          description: "Sum the item counts.",
          ownedFiles: ["src/stock.ts"],
          criteria: ["AC1"],
          tests: ["test/stock.test.ts"],
        },
        {
          id: "T2",
          title: "Stock list",
          description: "Sort the list.",
          ownedFiles: ["src/list.ts"],
          criteria: ["AC2"],
        },
      ],
    };

    expect(provableProblems(plan(input), ENGINE_STEPS)).toEqual([
      expect.stringMatching(
        /^test-without-test-path: Criterion AC2 takes the test method, but its task T2 lists no test path/,
      ),
    ]);
    expect(provableProblems(plan({ ...input, flow: "single_session" }), ENGINE_STEPS)).toEqual([]);
  });

  it("refuses a step that writes with an empty writable set", () => {
    const untested = plan({
      tasks: [
        {
          id: "T1",
          title: "Stock total",
          description: "Sum the item counts.",
          ownedFiles: ["src/stock.ts"],
          criteria: ["AC1"],
        },
      ],
    });

    expect(provableProblems(untested, ENGINE_STEPS)).toEqual([
      expect.stringMatching(
        /^empty-writable-set: The tests_first step writes the tests of the test criteria, but the plan gives it no file/,
      ),
    ]);
  });

  it("refuses a UI check criterion that no test command or test path can hold a browser test for", () => {
    expect(provableProblems(uiPlan([]), ENGINE_STEPS)).toEqual([
      expect.stringMatching(/^ui-without-browser-test: Criterion AC2 takes the ui method/),
    ]);
    expect(provableProblems(uiPlan([], "npm test", "single_session"), ENGINE_STEPS)).toEqual([
      expect.stringMatching(/^ui-without-browser-test: Criterion AC2/),
    ]);
    // A browser test runner in a test command, or a component test path, can hold one.
    expect(provableProblems(uiPlan([], "npx playwright test"), ENGINE_STEPS)).toEqual([]);
    expect(provableProblems(uiPlan(["test/StockPage.test.tsx"]), ENGINE_STEPS)).toEqual([]);
  });

  it("names harden once when a UI check criterion has no test path to write in", () => {
    const untested = plan({
      criteria: [{ id: "AC1", text: "The stock page shows the total.", verification: "ui" }],
      tasks: [
        {
          id: "T1",
          title: "Stock page",
          description: "Show the total.",
          ownedFiles: ["src/StockPage.tsx"],
          criteria: ["AC1"],
        },
      ],
      commands: { setup: [{ command: "npm ci" }], test: [{ command: "npx playwright test" }] },
    });

    expect(provableProblems(untested, ENGINE_STEPS)).toEqual([
      expect.stringMatching(
        /^empty-writable-set: The harden step writes the tests of the UI check criteria, in the UI check, but the plan gives it no file/,
      ),
    ]);
  });

  it("takes a browser test that a task owns, which the UI check can list", () => {
    const owned = (flow: "pipeline" | "single_session") => {
      const base = uiPlan([], "npm test", flow);
      const [task] = base.tasks;
      return {
        ...base,
        tasks: [{ ...task!, ownedFiles: [...task!.ownedFiles, "e2e/stock.spec.mjs"] }],
      };
    };

    expect(provableProblems(owned("pipeline"), ENGINE_STEPS)).toEqual([]);
    expect(provableProblems(owned("single_session"), ENGINE_STEPS)).toEqual([]);
  });

  it("refuses a command criterion without a proof, or in a plan without setup commands", () => {
    const withCommand = (
      proof: BuildPlan["criteria"][number]["proof"],
      setup: { command: string }[],
    ): BuildPlan => {
      const base = plan({ commands: { setup, test: [{ command: "npm test" }] } });
      const criteria: BuildPlan["criteria"] = [
        ...base.criteria,
        {
          id: "AC2",
          text: "`npm start` serves the app.",
          verification: "command",
          alreadyHolds: false,
          ...(proof ? { proof } : {}),
        },
      ];
      return { ...base, criteria };
    };
    // Release ready proves `command` criteria in the fresh-clone check.
    const proof = { command: "npm start", expect: { exitCode: 0 } };

    expect(provableProblems(withCommand(proof, [{ command: "npm ci" }]), ENGINE_STEPS)).toEqual([]);
    expect(provableProblems(withCommand(undefined, [{ command: "npm ci" }]), ENGINE_STEPS)).toEqual(
      [expect.stringMatching(/^command-without-proof: Criterion AC2 takes the command method/)],
    );
    expect(provableProblems(withCommand(proof, []), ENGINE_STEPS)).toEqual([
      expect.stringMatching(/^command-without-setup: Criterion AC2 takes the command method/),
    ]);
  });

  it("refuses a plan that uses a feature a step doesn't support yet", () => {
    const engine: EngineSteps = {
      steps: BUILD_PIPELINE,
      capabilities: {
        ...STEP_CAPABILITIES,
        tasks: {
          ...STEP_CAPABILITIES.tasks,
          unsupported: [
            {
              uses: (p) => p.services.length > 0,
              problem: "The plan lists services, which no step starts yet. Remove them.",
            },
          ],
        },
      },
    };
    const withServices = plan({ services: [{ name: "db", purpose: "The stock store." }] });

    expect(provableProblems(withServices, engine)).toEqual([
      "unsupported-feature: The tasks step: The plan lists services, which no step starts yet. Remove them.",
    ]);
    expect(provableProblems(plan(), engine)).toEqual([]);
  });

  it("refuses brief tests whose author a plan places on a vendor that can't keep it from the code", () => {
    const owner = { ownerCriteria: [{ id: "1", text: "The cart shows its total." }] };
    const problem = expect.stringMatching(
      /^unsupported-feature: The brief_tests step: brief-tester-unconfined:/,
    );
    expect(provableProblems(plan({ ...owner, singleVendor: "codex" }), ENGINE_STEPS)).toEqual([
      problem,
    ]);
    expect(
      provableProblems(
        plan({ ...owner, placements: { "brief-tester": { vendor: "copilot" } } }),
        ENGINE_STEPS,
      ),
    ).toEqual([problem]);
    expect(provableProblems(plan(owner), ENGINE_STEPS)).toEqual([]);
    // A plan that turns the brief tests off, or has no owner's criteria, runs no brief tests.
    expect(
      provableProblems(plan({ ...owner, singleVendor: "codex", briefTests: false }), ENGINE_STEPS),
    ).toEqual([]);
    expect(provableProblems(plan({ singleVendor: "codex" }), ENGINE_STEPS)).toEqual([]);
  });

  it("lists every problem at once", () => {
    const many = plan({
      criteria: [
        { id: "AC1", text: "The stock total sums the item counts." },
        { id: "AC2", text: "The stock page shows the total.", verification: "ui" },
        { id: "AC3", text: "The stock list sorts by name." },
      ],
      tasks: [
        {
          id: "T1",
          title: "Stock total",
          description: "Sum the item counts.",
          ownedFiles: ["src/stock.ts"],
          criteria: ["AC1", "AC2"],
          tests: ["test/stock.test.ts"],
        },
      ],
    });

    expect(provableProblems(many, ENGINE_STEPS).map((p) => p.split(":")[0])).toEqual([
      "test-without-task",
      "ui-without-browser-test",
    ]);
  });
});

/** A repository with `files` in it, as the planning seats read it. */
function repo(files: Record<string, string>): string {
  const root = tempDir("aio-plan-approval-");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const API = "packages/contracts/src/api.ts";
const CATALOG = "packages/server/test/api/routes.test.ts";

/**
 * Each engine defect from the recorded builds that a static check can
 * catch, as a plan of the same shape with synthetic names, the capabilities
 * of the engine version that had the defect's cause, and the problem the
 * freeze must name.
 */
const REGRESSIONS: {
  build: string;
  defect: string;
  plan: () => BuildPlan;
  repo: () => string;
  engine: EngineSteps;
  refusal: RegExp;
}[] = [
  {
    // T3, escalation E1: the Contracts step adds a route, and an existing
    // route catalog test that enumerates the contract's routes fails. The
    // test was a task's test path, so the step could never change it.
    build: "T3",
    defect: "a catalog test that the Contracts step can't change",
    plan: () =>
      plan({
        criteria: [{ id: "AC1", text: "The usage history route returns the daily totals." }],
        tasks: [
          {
            id: "T1",
            title: "History route",
            description: "Add the route.",
            ownedFiles: [API, CATALOG, "packages/server/src/api/handlers.ts"],
            contracts: [API],
            criteria: ["AC1"],
            tests: [CATALOG, "packages/server/test/api/history.test.ts"],
          },
        ],
      }),
    repo: () =>
      repo({
        "packages/contracts/package.json": JSON.stringify({ name: "@example/contracts" }),
        [API]: 'export const serverRoutes = { "usage.get": { kind: "http" } };\n',
        [CATALOG]: [
          'import { serverRoutes } from "@example/contracts";',
          'const cases = [{ key: "usage.get" }];',
          'it("has a case for every HTTP route", () => {',
          "  expect(cases.map((c) => c.key)).toEqual(Object.keys(serverRoutes));",
          "});",
          "",
        ].join("\n"),
      }),
    engine: ENGINE_STEPS,
    refusal:
      /The existing test packages\/server\/test\/api\/routes\.test\.ts enumerates serverRoutes/,
  },
  {
    // T4, escalation E2: the plan had UI check criteria, and on 3.8.1 no
    // step proved one: tests first locked tests for test criteria only, and
    // the criteria trace needed a locked test for each.
    build: "T4",
    defect: "UI check criteria with no step that proves them",
    plan: () => uiPlan(["tests/e2e/stock.spec.ts"], "pnpm test:e2e"),
    repo: () => repo({}),
    engine: {
      steps: BUILD_PIPELINE,
      capabilities: {
        ...STEP_CAPABILITIES,
        harden: {},
      },
    },
    refusal: /unproven-method: Criterion AC2 takes the ui verification method/,
  },
];

describe("the regression table", () => {
  it.each(REGRESSIONS)("refuses $build's $defect at the freeze", async (row) => {
    await expect(refuseUnfinishablePlan(row.plan(), row.repo(), row.engine)).rejects.toMatchObject({
      code: "validation",
      message: expect.stringMatching(row.refusal),
    });
  });

  it("accepts T4's plan shape on this engine, whose harden step runs the UI check", async () => {
    await expect(
      refuseUnfinishablePlan(uiPlan(["tests/e2e/stock.spec.ts"]), repo({}), ENGINE_STEPS),
    ).resolves.toBeUndefined();
  });
});

describe("the plan-approval check at the freeze and the start", () => {
  it("names the gaps and the unprovable criteria in one message", async () => {
    const both = plan({
      sharedFiles: ["src/routes.ts"],
      criteria: [
        { id: "AC1", text: "The stock total sums the item counts." },
        { id: "AC2", text: "The stock list sorts by name." },
      ],
    });

    await expect(refuseUnfinishablePlan(both, repo({}), ENGINE_STEPS)).rejects.toMatchObject({
      message: expect.stringMatching(
        /gaps that would fail its tasks' gates:\n- No task owns the shared file src\/routes\.ts[\s\S]*can't prove or run:\n- test-without-task: Criterion AC2/,
      ),
    });
  });

  it("names a missing proof once, with the other problems, in the freeze's one message", async () => {
    const unproofed = plan({
      sharedFiles: ["src/routes.ts"],
      criteria: [
        { id: "AC1", text: "The stock total sums the item counts." },
        { id: "AC2", text: "`npm start` serves the stock page.", verification: "command" },
      ],
    });

    const refusal = refuseUnfinishablePlan(unproofed, repo({}), ENGINE_STEPS);
    await expect(refusal).rejects.toMatchObject({
      code: "validation",
      message: expect.stringMatching(
        /- No task owns the shared file src\/routes\.ts[\s\S]*can't prove or run:\n- command-without-proof: Criterion AC2 takes the command method but has no proof/,
      ),
    });
    const message = await refusal.then(
      () => "",
      (error: Error) => error.message,
    );
    expect(message.match(/no proof/g)).toHaveLength(1);
  });

  it("refuses to start a build whose plan can't finish, before it makes a worktree", async () => {
    const world = await buildWorld();
    const orphan = cartPlan({
      criteria: [
        { id: "AC1", text: "The cart reports the sum of its item prices." },
        { id: "AC2", text: "The cart rounds the total to cents." },
      ],
    });

    await expect(world.start("cart-total", orphan)).rejects.toMatchObject({
      code: "validation",
      message: expect.stringMatching(/test-without-task: Criterion AC2/),
    });
    expect(world.git(world.root, "branch", "--list", "build/cart-total")).toBe("");
  });
});
