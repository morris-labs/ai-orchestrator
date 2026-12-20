import { describe, expect, it } from "vitest";
import {
  BuildCreateSchema,
  BuildPlanSchema,
  BuildStateSchema,
  BUILDS_DIR,
  BugIdSchema,
  EscalationResolveSchema,
  PlanIdSchema,
  normalizePlanId,
} from "../src/index.js";
import { roundTrip } from "./helpers.js";

const plan = {
  title: "Add a total to the cart",
  criteria: [{ id: "AC1", text: "The cart reports the sum of its item prices." }],
  tasks: [
    {
      id: "T1",
      title: "Cart total",
      description: "Add a total() function to the cart module.",
      ownedFiles: ["src/cart.mjs"],
      criteria: ["AC1"],
      tests: ["test/cart.test.mjs"],
    },
  ],
  commands: {
    test: [{ command: "node --test" }],
    lint: [{ command: "node lint.mjs" }],
  },
};

describe("BuildPlanSchema", () => {
  it("accepts a one-task plan and fills the defaults", () => {
    const parsed = roundTrip(BuildPlanSchema, plan);
    expect(parsed.version).toBe(1);
    expect(parsed.criteria[0]).toMatchObject({ verification: "test", alreadyHolds: false });
    expect(parsed.tasks[0]).toMatchObject({ role: "developer", contracts: [], specialties: [] });
    expect(parsed.commands.typecheck).toEqual([]);
    expect(parsed.commands.setup).toEqual([]);
    expect(parsed).toMatchObject({ singleVendor: null, placements: {}, size: "medium" });
  });

  it("takes setup commands", () => {
    const setup = [{ command: "PATH=/usr/bin:$PATH corepack pnpm install --frozen-lockfile" }];
    const parsed = BuildPlanSchema.parse({ ...plan, commands: { ...plan.commands, setup } });
    expect(parsed.commands.setup).toEqual(setup);
  });

  it("takes a small, medium, or large build size", () => {
    expect(BuildPlanSchema.parse({ ...plan, size: "small" }).size).toBe("small");
    expect(() => BuildPlanSchema.parse({ ...plan, size: "huge" })).toThrow(/size/);
  });

  it("refuses a task that names a criterion the plan doesn't have", () => {
    const bad = { ...plan, tasks: [{ ...plan.tasks[0], criteria: ["AC9"] }] };
    expect(() => BuildPlanSchema.parse(bad)).toThrow(/AC9/);
  });

  it("refuses two criteria with one ID", () => {
    const bad = { ...plan, criteria: [plan.criteria[0], plan.criteria[0]] };
    expect(() => BuildPlanSchema.parse(bad)).toThrow(/AC1/);
  });

  it("accepts several tasks with dependencies, and no dependencies by default", () => {
    const parsed = BuildPlanSchema.parse({
      ...plan,
      tasks: [plan.tasks[0], { ...plan.tasks[0], id: "T2", dependsOn: ["T1"] }],
    });
    expect(parsed.tasks.map((t) => t.dependsOn)).toEqual([[], ["T1"]]);
  });

  it("refuses a dependency on a task the plan doesn't have", () => {
    const bad = { ...plan, tasks: [{ ...plan.tasks[0], dependsOn: ["T9"] }] };
    expect(() => BuildPlanSchema.parse(bad)).toThrow(/T1 depends on T9/);
  });

  it("refuses a dependency cycle and names the tasks in it", () => {
    const bad = {
      ...plan,
      tasks: [
        { ...plan.tasks[0], id: "T1", dependsOn: ["T3"] },
        { ...plan.tasks[0], id: "T2", dependsOn: ["T1"] },
        { ...plan.tasks[0], id: "T3", dependsOn: ["T2"] },
        { ...plan.tasks[0], id: "T4", dependsOn: ["T1"] },
      ],
    };
    expect(() => BuildPlanSchema.parse(bad)).toThrow(/dependency cycle: T1 -> T3 -> T2 -> T1/);
  });

  it("refuses a task that depends on itself", () => {
    const bad = { ...plan, tasks: [{ ...plan.tasks[0], dependsOn: ["T1"] }] };
    expect(() => BuildPlanSchema.parse(bad)).toThrow(/dependency cycle: T1 -> T1/);
  });

  it("refuses an unknown field", () => {
    expect(() => BuildPlanSchema.parse({ ...plan, speed: "fast" })).toThrow(/speed/);
  });

  it("refuses a plan with no test command", () => {
    const bad = { ...plan, commands: { test: [] } };
    expect(() => BuildPlanSchema.parse(bad)).toThrow(/test/);
  });

  it("adds no build, start, or proof field to a plan without them, so its JSON stays the same", () => {
    const parsed = BuildPlanSchema.parse(plan);
    expect(Object.keys(parsed.commands).sort()).toEqual(["lint", "setup", "test", "typecheck"]);
    expect(JSON.stringify(parsed.criteria[0])).not.toContain("proof");
  });

  it("takes build and start commands with a ready probe", () => {
    const commands = {
      ...plan.commands,
      build: [{ command: "pnpm build" }],
      start: [
        { command: "pnpm start", ready: { port: 3000, timeoutSeconds: 90 } },
        { command: "pnpm preview", cwd: "web", ready: { url: "http://127.0.0.1:4173/" } },
      ],
    };
    const parsed = roundTrip(BuildPlanSchema, { ...plan, commands });
    expect(parsed.commands.build).toEqual(commands.build);
    expect(parsed.commands.start).toEqual(commands.start);
  });

  it("refuses a ready probe with neither or both of a URL and a port", () => {
    for (const ready of [{}, { url: "http://127.0.0.1:3000/", port: 3000 }]) {
      const commands = { ...plan.commands, start: [{ command: "pnpm start", ready }] };
      expect(() => BuildPlanSchema.parse({ ...plan, commands })).toThrow(/url or a port/);
    }
  });

  it("takes a command criterion with its proof, and drops a null proof", () => {
    const criteria = [
      { ...plan.criteria[0], proof: null },
      {
        id: "AC2",
        text: "`pnpm start` serves the app on port 3000.",
        verification: "command",
        proof: { command: "pnpm start", expect: { ready: { port: 3000 } } },
      },
      {
        id: "AC3",
        text: "`pnpm install --frozen-lockfile` exits 0.",
        verification: "command",
        proof: { command: "pnpm install --frozen-lockfile" },
      },
    ];
    const tasks = [{ ...plan.tasks[0], criteria: ["AC1", "AC2", "AC3"] }];
    const parsed = roundTrip(BuildPlanSchema, { ...plan, criteria, tasks });
    expect(parsed.criteria[0]?.proof).toBeUndefined();
    expect(JSON.stringify(parsed.criteria[0])).not.toContain("proof");
    expect(parsed.criteria[1]).toMatchObject({
      verification: "command",
      proof: { command: "pnpm start", expect: { ready: { port: 3000 } } },
    });
    expect(parsed.criteria[2]?.proof).toEqual({
      command: "pnpm install --frozen-lockfile",
      expect: {},
    });
  });
});

describe("BuildCreateSchema", () => {
  it("takes a kebab-case slug and a plan", () => {
    const parsed = BuildCreateSchema.parse({ projectId: "p-1", slug: "cart-total", plan });
    expect(parsed.slug).toBe("cart-total");
    expect(() => BuildCreateSchema.parse({ projectId: "p-1", slug: "Cart Total", plan })).toThrow(
      /regex|Invalid/,
    );
  });
});

describe("BuildStateSchema", () => {
  it("round-trips a running build", () => {
    roundTrip(BuildStateSchema, {
      version: 1,
      id: "01JD0000000000000000000000",
      slug: "cart-total",
      projectId: "p-1",
      boxId: null,
      container: "aio-agent-proj-shop",
      title: "Add a total to the cart",
      repoPath: "/workspace/shop",
      base: "0123456789abcdef0123456789abcdef01234567",
      branch: "build/cart-total",
      worktree: "/workspace/shop/.worktrees/build-cart-total",
      status: "running",
      step: "tasks",
      tasks: [{ id: "T1", status: "running", attempts: 1, commit: null }],
      escalations: [],
      placements: { singleVendor: null, plan: {}, live: [] },
      createdAt: "2026-11-23T09:00:00.000Z",
      updatedAt: "2026-11-23T09:00:00.000Z",
    });
  });

  it("keeps build files beside the run files", () => {
    expect(BUILDS_DIR).toBe(".aio/builds");
  });
});

describe("the bugs of a resolution", () => {
  const accept = { escalation: "E1", action: "retry", by: "owner", changes: ["scope"] };

  it("go with a retry only", () => {
    expect(EscalationResolveSchema.safeParse({ ...accept, bugs: ["BUG:1"] }).success).toBe(true);
    const clarify = { ...accept, action: "clarify", note: "A reading.", bugs: ["BUG:1"] };
    expect(EscalationResolveSchema.safeParse(clarify).success).toBe(false);
  });

  it("have IDs that no plan can use", () => {
    expect(BugIdSchema.safeParse("BUG:1").success).toBe(true);
    expect(PlanIdSchema.safeParse("BUG:1").success).toBe(false);
    expect(EscalationResolveSchema.safeParse({ ...accept, bugs: ["AC1"] }).success).toBe(false);
  });
});

describe("normalizePlanId", () => {
  it("keeps an ID that the schema accepts", () => {
    for (const id of ["AC2", "T1", "3", "US-101", "a_b.c-d"]) expect(normalizePlanId(id)).toBe(id);
  });

  it("turns other characters into a hyphen and drops leading and trailing separators", () => {
    expect(normalizePlanId("#3-AC1")).toBe("3-AC1");
    expect(normalizePlanId("#2-1")).toBe("2-1");
    expect(normalizePlanId("Issue #3 AC1")).toBe("Issue-3-AC1");
    expect(normalizePlanId("AC1 (UI)")).toBe("AC1-UI");
    expect(normalizePlanId(`#${"x".repeat(40)}`)).toBe("x".repeat(32));
  });

  it("gives an ID the schema accepts, or the raw text when nothing is left", () => {
    for (const raw of ["#3-AC1", "Issue #3 AC1", "-AC1", "é1", `AC${"-".repeat(40)}1`]) {
      expect(PlanIdSchema.safeParse(normalizePlanId(raw)).success).toBe(true);
    }
    expect(normalizePlanId("##")).toBe("##");
    expect(normalizePlanId("")).toBe("");
  });
});
