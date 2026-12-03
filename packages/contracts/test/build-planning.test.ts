import { describe, expect, it } from "vitest";
import {
  BUILD_SOCKET_ROUTES,
  BuildDesignSchema,
  BuildIssueSchema,
  BuildPlanSchema,
  BuildPlanningSchema,
  BuildSocketFreezeSchema,
  BuildSocketPlanSchema,
  BuildSocketStartSchema,
  BuildSpecSchema,
  SavedBuildSpecSchema,
  draftBuildPlan,
} from "../src/index.js";
import { roundTrip } from "./helpers.js";

/** What an Analyst answers: the spec. */
export const analystAnswer = {
  title: "Add a total to the cart",
  summary: "Shoppers see what their cart costs before they check out.",
  stories: ["As a shopper, I want the cart's total, so that I know what I pay."],
  edgeCases: ["An empty cart totals zero."],
  criteria: [
    { id: "AC1", text: "The cart reports the sum of its item prices.", verification: "test" },
    { id: "AC2", text: "The cart page shows the total.", verification: "owner" },
  ],
  size: "small",
  usageEstimate: { low: 200_000, high: 600_000 },
  secrets: [{ name: "SHOP_API_TOKEN", purpose: "Reads prices from the shop's API." }],
  services: [{ name: "Shop API", purpose: "The source of item prices." }],
  recommendation: {
    flow: "single_session",
    highRisk: false,
    reason: "The change stays in the cart module and touches no stored data.",
  },
};

/** What an Architect answers: the architecture, milestones, and task graph. */
export const architectAnswer = {
  architecture: "The cart module gains a `total()` function that sums item prices.",
  sharedFiles: ["src/types.mjs"],
  milestones: [
    { id: "M1", title: "Cart total", goal: "The cart reports its total.", tasks: ["T1"] },
  ],
  tasks: [
    {
      id: "T1",
      title: "Cart total",
      description: "Make total() return the sum of the item prices.",
      ownedFiles: ["src/cart.mjs"],
      criteria: ["AC1", "AC2"],
      tests: ["test/cart.test.mjs"],
      specialties: ["node-dev"],
    },
  ],
};

const commands = { test: [{ command: "node test/cart.test.mjs" }] };

describe("the planning seats' answers", () => {
  it("accepts an Analyst's spec", () => {
    const spec = roundTrip(BuildSpecSchema, analystAnswer);
    expect(spec.criteria.map((c) => c.verification)).toEqual(["test", "owner"]);
    expect(spec.size).toBe("small");
  });

  it("refuses a spec criterion without a verification method", () => {
    const bad = { ...analystAnswer, criteria: [{ id: "AC1", text: "The cart totals." }] };
    expect(() => BuildSpecSchema.parse(bad)).toThrow(/verification/);
  });

  it("refuses a spec without a recommended flow", () => {
    const { recommendation: _recommendation, ...bad } = analystAnswer;
    expect(() => BuildSpecSchema.parse(bad)).toThrow(/recommendation/);
  });

  it.each([
    ["small", false, "pipeline"],
    ["medium", false, "pipeline"],
    ["medium", true, "single_session"],
    ["large", false, "single_session"],
  ])("refuses a %s spec, high risk %s, that recommends %s", (size, highRisk, flow) => {
    const bad = {
      ...analystAnswer,
      size,
      recommendation: { flow, highRisk, reason: "A reason." },
    };
    expect(() => BuildSpecSchema.parse(bad)).toThrow(/recommendation/);
  });

  it("accepts a high-risk medium spec that recommends the pipeline", () => {
    const spec = BuildSpecSchema.parse({
      ...analystAnswer,
      size: "medium",
      recommendation: { flow: "pipeline", highRisk: true, reason: "It runs a migration." },
    });
    expect(spec.recommendation.flow).toBe("pipeline");
  });

  it("reads a saved spec from before the recommendation with a null one", () => {
    const { recommendation: _recommendation, ...old } = analystAnswer;
    expect(SavedBuildSpecSchema.parse(old).recommendation).toBeNull();
  });

  it("refuses a saved spec whose recommendation breaks the size threshold", () => {
    const bad = {
      ...analystAnswer,
      recommendation: { flow: "pipeline", highRisk: false, reason: "A reason." },
    };
    expect(() => SavedBuildSpecSchema.parse(bad)).toThrow(/recommendation/);
  });

  it("refuses a usage estimate whose low end is over its high end", () => {
    const bad = { ...analystAnswer, usageEstimate: { low: 9, high: 1 } };
    expect(() => BuildSpecSchema.parse(bad)).toThrow(/low/);
  });

  it("accepts an Architect's design with specialties on its tasks", () => {
    const design = roundTrip(BuildDesignSchema, architectAnswer);
    expect(design.tasks[0]?.specialties).toEqual(["node-dev"]);
  });

  it("refuses a milestone that names a task the design doesn't have", () => {
    const bad = {
      ...architectAnswer,
      milestones: [{ id: "M1", title: "Cart", goal: "Totals.", tasks: ["T9"] }],
    };
    expect(() => BuildDesignSchema.parse(bad)).toThrow(/T9/);
  });

  it("refuses a design whose tasks form a dependency cycle", () => {
    const [task] = architectAnswer.tasks;
    const bad = {
      ...architectAnswer,
      milestones: [{ id: "M1", title: "Cart", goal: "Totals.", tasks: ["T1", "T2"] }],
      tasks: [
        { ...task, dependsOn: ["T2"] },
        { ...task, id: "T2", dependsOn: ["T1"] },
      ],
    };
    expect(() => BuildDesignSchema.parse(bad)).toThrow(/dependency cycle: T1 -> T2 -> T1/);
  });
});

describe("the full build plan", () => {
  it("validates a plan drafted from the Analyst's and the Architect's answers", () => {
    const draft = draftBuildPlan(
      BuildSpecSchema.parse(analystAnswer),
      BuildDesignSchema.parse(architectAnswer),
      { commands },
    );
    const plan = roundTrip(BuildPlanSchema, draft);
    expect(plan).toMatchObject({
      title: "Add a total to the cart",
      spec: {
        summary: analystAnswer.summary,
        stories: analystAnswer.stories,
        edgeCases: analystAnswer.edgeCases,
      },
      size: "small",
      usageEstimate: { low: 200_000, high: 600_000 },
      secrets: analystAnswer.secrets,
      services: analystAnswer.services,
      architecture: architectAnswer.architecture,
      sharedFiles: ["src/types.mjs"],
      milestones: architectAnswer.milestones,
      push: null,
      issue: null,
      recommendation: analystAnswer.recommendation,
      flow: null,
    });
    expect(plan.criteria.map((c) => c.id)).toEqual(["AC1", "AC2"]);
    expect(plan.tasks[0]?.specialties).toEqual(["node-dev"]);
  });

  it("takes the Architect's gate commands for each list the policy leaves empty", () => {
    const design = BuildDesignSchema.parse({
      ...architectAnswer,
      commands: {
        setup: ["corepack enable", "pnpm install --frozen-lockfile"],
        test: ["pnpm test"],
        typecheck: [{ command: "pnpm typecheck", cwd: "app" }],
        lint: ["pnpm lint", "pnpm format:check"],
      },
    });
    const spec = BuildSpecSchema.parse(analystAnswer);

    const fromArchitect = BuildPlanSchema.parse(draftBuildPlan(spec, design, { commands: {} }));
    expect(fromArchitect.commands).toEqual({
      setup: [{ command: "corepack enable" }, { command: "pnpm install --frozen-lockfile" }],
      test: [{ command: "pnpm test" }],
      typecheck: [{ command: "pnpm typecheck", cwd: "app" }],
      lint: [{ command: "pnpm lint" }, { command: "pnpm format:check" }],
    });

    // A list that the policy fills wins over the Architect's.
    const mixed = BuildPlanSchema.parse(draftBuildPlan(spec, design, { commands }));
    expect(mixed.commands.test).toEqual(commands.test);
    expect(mixed.commands.lint).toEqual([
      { command: "pnpm lint" },
      { command: "pnpm format:check" },
    ]);
  });

  it("takes the Architect's build and start commands, and leaves them out when the design has none", () => {
    const spec = BuildSpecSchema.parse(analystAnswer);
    const design = BuildDesignSchema.parse({
      ...architectAnswer,
      commands: {
        setup: ["pnpm install --frozen-lockfile"],
        test: ["pnpm test"],
        typecheck: [],
        lint: [],
        build: ["pnpm build"],
        start: [{ command: "pnpm start", ready: { port: 3000, url: null, timeoutSeconds: null } }],
      },
    });
    const plan = BuildPlanSchema.parse(draftBuildPlan(spec, design, { commands: {} }));
    expect(plan.commands.build).toEqual([{ command: "pnpm build" }]);
    expect(plan.commands.start).toEqual([
      { command: "pnpm start", ready: { port: 3000, url: null, timeoutSeconds: null } },
    ]);

    const empty = BuildDesignSchema.parse({
      ...architectAnswer,
      commands: { setup: [], test: ["pnpm test"], typecheck: [], lint: [], build: [], start: [] },
    });
    const without = BuildPlanSchema.parse(draftBuildPlan(spec, empty, { commands: {} }));
    expect(Object.keys(without.commands).sort()).toEqual(["lint", "setup", "test", "typecheck"]);
  });

  it("carries a command criterion's proof from the Analyst's spec into the plan", () => {
    const answer = {
      ...analystAnswer,
      criteria: [
        ...analystAnswer.criteria,
        {
          id: "AC9",
          text: "`pnpm start` serves the app on port 3000.",
          verification: "command",
          alreadyHolds: false,
          proof: {
            command: "pnpm start",
            cwd: null,
            expect: { exitCode: null, output: null, ready: { port: 3000 } },
          },
        },
      ],
    };
    const draft = draftBuildPlan(
      BuildSpecSchema.parse(answer),
      BuildDesignSchema.parse(architectAnswer),
      {
        commands,
      },
    );
    expect(draft.criteria.at(-1)).toMatchObject({
      id: "AC9",
      verification: "command",
      proof: { command: "pnpm start", expect: { ready: { port: 3000 } } },
    });
  });

  it("reads a saved design from before the Architect stated gate commands", () => {
    const design = BuildDesignSchema.parse(architectAnswer);
    expect(design.commands).toBeUndefined();
    const plan = BuildPlanSchema.parse(
      draftBuildPlan(BuildSpecSchema.parse(analystAnswer), design, { commands }),
    );
    expect(plan.commands).toEqual({ setup: [], test: commands.test, typecheck: [], lint: [] });
  });

  it("drafts a multi-task plan that keeps the Architect's dependencies", () => {
    const [task] = architectAnswer.tasks;
    const design = {
      ...architectAnswer,
      milestones: [{ id: "M1", title: "Cart", goal: "Totals.", tasks: ["T1", "T2"] }],
      tasks: [task, { ...task, id: "T2", ownedFiles: ["src/view.mjs"], dependsOn: ["T1"] }],
    };
    const draft = draftBuildPlan(
      BuildSpecSchema.parse(analystAnswer),
      BuildDesignSchema.parse(design),
      { commands },
    );
    const plan = BuildPlanSchema.parse(draft);
    expect(plan.tasks.map((t) => [t.id, t.dependsOn])).toEqual([
      ["T1", []],
      ["T2", ["T1"]],
    ]);
  });

  it("records the issue a plan starts from, with a link back to it", () => {
    const draft = draftBuildPlan(
      BuildSpecSchema.parse(analystAnswer),
      BuildDesignSchema.parse(architectAnswer),
      { commands, issue: { repository: "example/shop", number: 42 }, push: true },
    );
    const plan = BuildPlanSchema.parse(draft);
    expect(plan.issue).toEqual({
      repository: "example/shop",
      number: 42,
      url: "https://github.com/example/shop/issues/42",
    });
    expect(plan.push).toBe(true);
  });

  it("keeps an issue link that the request gives", () => {
    const issue = BuildIssueSchema.parse({
      repository: "example/shop",
      number: 7,
      url: "https://git.example.com/example/shop/issues/7",
    });
    expect(issue.url).toBe("https://git.example.com/example/shop/issues/7");
  });

  it("refuses an issue outside the owner/name form", () => {
    expect(() => BuildIssueSchema.parse({ repository: "shop", number: 1 })).toThrow(/owner/);
  });

  it("refuses a milestone that names a task the plan doesn't have", () => {
    const draft = draftBuildPlan(
      BuildSpecSchema.parse(analystAnswer),
      BuildDesignSchema.parse(architectAnswer),
      { commands },
    );
    const bad = { ...draft, milestones: [{ id: "M1", title: "x", goal: "y", tasks: ["T4"] }] };
    expect(() => BuildPlanSchema.parse(bad)).toThrow(/T4/);
  });
});

describe("the planning record", () => {
  it("round-trips a record with a seat call and a frozen version", () => {
    roundTrip(BuildPlanningSchema, {
      version: 1,
      id: "01JB0000000000000000000000",
      slug: "cart-total",
      projectId: "proj-1",
      boxId: "box-1",
      container: "aio-agent-proj-1",
      repoPath: "/work/shop",
      issue: null,
      calls: [
        {
          key: "plan-analyst-1",
          seat: "analyst",
          n: 1,
          status: "done",
          file: "planning/analyst-1.json",
          startedAt: "2026-11-23T09:00:00.000Z",
          finishedAt: "2026-11-23T09:05:00.000Z",
        },
      ],
      frozen: [
        {
          version: 1,
          file: "plans/v1.json",
          hash: "a".repeat(64),
          push: true,
          flow: "single_session",
          frozenAt: "2026-11-23T09:10:00.000Z",
        },
      ],
      recommendation: analystAnswer.recommendation,
      createdAt: "2026-11-23T09:00:00.000Z",
      updatedAt: "2026-11-23T09:10:00.000Z",
    });
  });
});

describe("the flow of an older record", () => {
  it("reads a frozen version from before the flow choice as a pipeline build", () => {
    const record = BuildPlanningSchema.parse({
      version: 1,
      id: "01JB0000000000000000000000",
      slug: "cart-total",
      projectId: "proj-1",
      boxId: null,
      container: "aio-agent-proj-1",
      repoPath: "/work/shop",
      issue: null,
      calls: [],
      frozen: [
        {
          version: 1,
          file: "plans/v1.json",
          hash: "a".repeat(64),
          push: false,
          frozenAt: "2026-11-23T09:10:00.000Z",
        },
      ],
      createdAt: "2026-11-23T09:00:00.000Z",
      updatedAt: "2026-11-23T09:10:00.000Z",
    });
    expect(record.frozen[0]?.flow).toBe("pipeline");
    expect(record.recommendation).toBeNull();
  });
});

describe("the planning requests on the build socket", () => {
  it("routes a seat call and a freeze", () => {
    expect(BUILD_SOCKET_ROUTES).toMatchObject({
      plan: "/v1/builds/plan",
      freeze: "/v1/builds/freeze",
    });
  });

  it("takes a seat, a brief, and an optional issue", () => {
    const request = BuildSocketPlanSchema.parse({
      projectId: "proj-1",
      boxId: null,
      slug: "cart-total",
      seat: "analyst",
      brief: "Add a total to the cart.",
      issue: { repository: "example/shop", number: 42 },
    });
    expect(request.issue?.url).toBe("https://github.com/example/shop/issues/42");
  });

  it("takes a freeze with or without a plan and a push answer", () => {
    expect(
      BuildSocketFreezeSchema.parse({ projectId: "p", boxId: null, slug: "cart-total" }),
    ).toEqual({ projectId: "p", boxId: null, slug: "cart-total" });
    expect(
      BuildSocketFreezeSchema.parse({ projectId: "p", boxId: null, slug: "s", push: false }).push,
    ).toBe(false);
  });

  it("takes the owner's flow choice with a freeze, and refuses an unknown flow", () => {
    const scope = { projectId: "p", boxId: null, slug: "s" };
    expect(BuildSocketFreezeSchema.parse({ ...scope, flow: "single_session" }).flow).toBe(
      "single_session",
    );
    expect(() => BuildSocketFreezeSchema.parse({ ...scope, flow: "solo" })).toThrow();
  });

  it("starts a build without a plan, from its frozen plan", () => {
    expect(
      BuildSocketStartSchema.parse({ projectId: "p", boxId: null, slug: "cart-total" }),
    ).not.toHaveProperty("plan");
  });
});
