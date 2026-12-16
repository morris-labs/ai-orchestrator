// The `park` resolution through the engine build API: an engine defect in a
// proof step parks criteria, the build goes on without a pause, the release
// ready step lists the parked criteria as unproven, and the push waits until
// the owner accepts each one.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BuildPlanInput, EscalationResolveInput } from "@aio/contracts";
import { BUILD_PIPELINE } from "../../src/build/index.js";
import type {
  CheckRun,
  CreatePrInput,
  GitHubClient,
  PrInfo,
  ReviewRequestResult,
} from "../../src/postpush/github.js";
import { tempDir } from "../tmp.js";
import {
  CART_DONE,
  REPORT,
  STEPS_BEFORE_HARDEN,
  buildWorld,
  cartPlan,
  type BuildWorld,
  type MockResponse,
} from "./harness.js";

const DEFECT = "The UI check refuses a round for a stray entry that names no test.";

/** Review answers that find nothing. */
const CLEAN_REVIEW: MockResponse = { output: { findings: [] } };

/** A test for AC1 that fails on an assertion against the cart stub. */
const RED_TEST = [
  "// AC1: the cart reports the sum of its item prices.",
  'import assert from "node:assert/strict";',
  'import { total } from "../src/cart.mjs";',
  "assert.equal(total([{ price: 2 }, { price: 3 }]), 5);",
  "",
].join("\n");

/** The Test engineer's entry for the red test of AC1. */
const AC1_TEST = {
  file: "test/cart.test.mjs",
  name: "AC1: the cart reports the sum of its item prices",
  criterion: "AC1",
  command: "node test/cart.test.mjs",
};

/** The Test engineer's first tests first round: the red test for AC1. */
const TEST_ENGINEER: MockResponse = {
  match: "round 1 of",
  output: { summary: "Wrote the tests first.", tests: [AC1_TEST] },
  writeFiles: { "test/cart.test.mjs": RED_TEST },
};

/** The Scribe: a changelog entry and the pull request's text. */
const SCRIBE: MockResponse = {
  match: "Task release",
  output: {
    summary: "Recorded the cart total.",
    pullRequest: {
      title: "feat(cart): add the cart total",
      body: "Adds `total()` to the cart, so the checkout can show the sum.",
    },
    records: [{ path: "CHANGELOG.md", kind: "changelog" }],
  },
  writeFiles: { "CHANGELOG.md": "# Changelog\n\n- Add the cart total.\n" },
};

/** A browser-style check for AC3 that passes once the cart total exists. */
const UI_TEST = [
  "// AC3: the checkout page shows the cart total.",
  'import assert from "node:assert/strict";',
  'import { total } from "../src/cart.mjs";',
  'assert.equal(`Total: ${total([{ price: 2 }, { price: 3 }])}`, "Total: 5");',
  'console.log("ok - AC3 the checkout page shows the cart total");',
  "",
].join("\n");

/** The Developer of `uiPlan()`: it meets both criteria and writes the browser test. */
const UI_DEVELOPER: MockResponse = {
  match: "Task T1",
  output: { ...REPORT, criteria: [...REPORT.criteria, { id: "AC3", met: true }] },
  writeFiles: { "src/cart.mjs": CART_DONE, "e2e/checkout.spec.mjs": UI_TEST },
};

/**
 * The Test engineer's UI check answer in every round: the passing browser
 * test for AC3, and a stray entry without a command, which fails the round
 * though the test passes. It stands in for an engine defect that keeps a
 * proof that passes out of the lock.
 */
const UI_CHECK: MockResponse = {
  match: "Task ui-check",
  output: {
    summary: "Listed the UI check.",
    tests: [
      {
        file: "e2e/checkout.spec.mjs",
        name: "AC3 the checkout page shows the cart total",
        criterion: "AC3",
        command: "node e2e/checkout.spec.mjs",
      },
      { file: "e2e/checkout.spec.mjs", name: "AC3 again", criterion: "AC3" },
    ],
  },
};

/** The cart plan with AC3, a UI check criterion of the one task. */
function uiPlan(push: boolean | null): BuildPlanInput {
  const plan = cartPlan({ push });
  plan.criteria = [
    ...plan.criteria,
    { id: "AC3", text: "The checkout page shows the cart total.", verification: "ui" },
  ];
  plan.tasks = plan.tasks.map((t) => ({
    ...t,
    criteria: ["AC1", "AC3"],
    ownedFiles: [...t.ownedFiles, "e2e/checkout.spec.mjs"],
  }));
  return plan;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

/** A pull request on a local bare origin whose one check passes on every head. */
class PassingGitHub implements GitHubClient {
  pr: PrInfo | null = null;
  created: CreatePrInput[] = [];

  constructor(private readonly origin: string) {}

  private head(branch: string): string {
    return git(this.origin, "rev-parse", `refs/heads/${branch}`);
  }

  async viewPr(): Promise<PrInfo | null> {
    return this.pr ? { ...this.pr, headSha: this.head(this.pr.headRefName) } : null;
  }
  async findOpenPr(): Promise<PrInfo | null> {
    return this.viewPr();
  }
  async createPr(_repo: string, input: CreatePrInput): Promise<PrInfo> {
    this.created.push(input);
    this.pr = {
      number: 7,
      url: "https://github.example.com/example/shop/pull/7",
      headRefName: input.head,
      baseRefName: input.base,
      headSha: this.head(input.head),
      state: "OPEN",
    };
    return this.pr;
  }
  async defaultBranch(): Promise<string> {
    return "main";
  }
  async requestCopilotReview(): Promise<ReviewRequestResult> {
    return { requestedReviewers: ["Copilot"] };
  }
  async listReviews(): Promise<[]> {
    return [];
  }
  async listReviewThreads(): Promise<[]> {
    return [];
  }
  async listChecks(): Promise<CheckRun[]> {
    return [
      {
        name: "unit",
        bucket: "pass",
        link: "https://github.example.com/example/shop/actions/runs/1/job/2",
        workflow: "ci",
      },
    ];
  }
  async failedCheckLog(): Promise<string> {
    return "";
  }
  async replyToThread(): Promise<void> {}
  async resolveThread(): Promise<void> {}
  async listCollaborators(): Promise<string[]> {
    return [];
  }
}

interface UiWorld {
  world: BuildWorld;
  gh: PassingGitHub;
  origin: string;
}

/**
 * Starts `uiPlan(push)` in a world whose UI check fails every round, with a
 * local bare origin and a GitHub fake, and returns once the build waits at
 * release ready's UI check escalation. For a park at harden, see
 * `harden.test.ts`.
 */
async function atUiEscalation(push: boolean): Promise<UiWorld> {
  const origin = join(tempDir("aio-origin-"), "origin.git");
  const gh = new PassingGitHub(origin);
  const world = await buildWorld({
    steps: STEPS_BEFORE_HARDEN,
    review: true,
    release: true,
    github: gh,
  });
  git(world.root, "init", "-q", "--bare", origin);
  git(world.root, "remote", "add", "origin", origin);
  git(world.root, "push", "-q", "origin", "main");
  world.script({
    codex: [TEST_ENGINEER, UI_CHECK, SCRIBE, CLEAN_REVIEW],
    claude: [UI_DEVELOPER, CLEAN_REVIEW],
  });
  await world.start("cart-total", uiPlan(push));
  const waiting = await world.settle("cart-total");
  expect(waiting).toMatchObject({ step: "release_ready", status: "waiting_escalation" });
  expect(waiting.escalations).toEqual([
    expect.objectContaining({ id: "E1", kind: "release_ready", criteria: ["AC3"] }),
  ]);
  return { world, gh, origin };
}

/** The park of AC3 at the UI check's escalation E1. */
const PARK_AC3: EscalationResolveInput = {
  escalation: "E1",
  action: "park",
  criteria: ["AC3"],
  cause: "engine_defect",
  note: DEFECT,
};

describe("a park at release ready", () => {
  it("parks a criterion whose passing test the engine can't lock, and finishes with it listed as unproven", async () => {
    const { world } = await atUiEscalation(false);

    const resolved = await world.manager.resolve("cart-total", PARK_AC3);

    // The build goes on: no engine defect pause.
    expect(resolved.status).not.toBe("paused");
    expect(resolved.pausedBy).toBeUndefined();
    const state = await world.settle("cart-total");
    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(state.escalations).toEqual([
      expect.objectContaining({
        id: "E1",
        status: "resolved",
        defectNote: "engine-defects/E1.md",
        resolution: expect.objectContaining({ action: "park", criteria: ["AC3"] }),
      }),
    ]);
    expect(world.file("cart-total", "engine-defects/E1.md")).toContain(DEFECT);
    expect(world.file("cart-total", "engine-defects/E1.md")).toMatch(/goes on\s+without a pause/);
    // The UI check doesn't run again for the parked criterion.
    expect(world.calls().filter((c) => c.prompt.includes("Task ui-check"))).toHaveLength(2);

    const trace = JSON.parse(world.file("cart-total", "release/trace.json")) as unknown;
    expect(trace).toEqual({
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

    const body = world.file("cart-total", "release/pull-request.md");
    expect(body.startsWith("## Unproven criteria\n")).toBe(true);
    expect(body).toMatch(
      /- \[ \] AC3: The checkout page shows the cart total\. Parked at E1 by the Project manager for an engine defect\. A test that mentions it passes: `e2e\/checkout\.spec\.mjs` "AC3 the checkout page shows the cart total"\. It waits for the owner's acceptance\./,
    );
    expect(body).toMatch(/## Acceptance criteria\n\n- AC1: [^\n]*\n\n## Owner checks/);

    const digest = world.file("cart-total", "digests/release-ready.md");
    expect(digest.indexOf("## Unproven criteria")).toBeGreaterThan(0);
    expect(digest.indexOf("## Unproven criteria")).toBeLessThan(digest.indexOf("stays local"));
    expect(digest).toContain("The engine defect note: `engine-defects/E1.md`.");
    expect(digest).toContain("- Criteria traced to passing tests: AC1.");
    expect(digest).toContain("- Parked criteria, which nothing proves: AC3.");
  });
});

describe("the push after a park", () => {
  it("waits for the owner while a criterion is parked, and the Project manager can't accept it", async () => {
    const { world, gh, origin } = await atUiEscalation(true);
    await world.manager.resolve("cart-total", PARK_AC3);

    const state = await world.settle("cart-total");

    expect(state).toMatchObject({ step: "release_ready", status: "waiting_escalation" });
    expect(state.escalations.at(-1)).toMatchObject({
      id: "E2",
      kind: "release_ready",
      level: "owner",
      status: "open",
      parkedCriteria: ["AC3"],
    });
    expect(state.escalations.at(-1)?.summary).toMatch(/push waits for the owner: AC3 is parked/);
    expect(gh.created).toEqual([]);
    expect(git(origin, "branch", "--list", "build/*")).toBe("");

    // Only the owner accepts a parked criterion, with a decision that changes the scope.
    await expect(
      world.manager.resolve("cart-total", { escalation: "E2", action: "retry" }),
    ).rejects.toThrow(/waits for the owner/);
    await expect(
      world.manager.resolve("cart-total", {
        escalation: "E2",
        action: "retry",
        by: "owner",
        criteria: ["AC3"],
      }),
    ).rejects.toThrow(/changes the scope/);
    await expect(
      world.manager.resolve("cart-total", {
        escalation: "E2",
        action: "retry",
        by: "owner",
        changes: ["scope"],
        criteria: ["AC1"],
      }),
    ).rejects.toThrow(/doesn't hold AC1/);
    expect((await world.manager.get("cart-total"))?.escalations.at(-1)).toMatchObject({
      status: "open",
    });
  });

  it("pushes once the owner accepts each parked criterion, and the pull request says so", async () => {
    const { world, gh, origin } = await atUiEscalation(true);
    await world.manager.resolve("cart-total", PARK_AC3);
    await world.settle("cart-total");

    await world.manager.resolve("cart-total", {
      escalation: "E2",
      action: "retry",
      by: "owner",
      changes: ["scope"],
      criteria: ["AC3"],
      note: "Ship it; I checked the checkout page by hand.",
    });
    const state = await world.settle("cart-total");

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(gh.created).toHaveLength(1);
    expect(git(origin, "branch", "--list", "build/*")).toContain("build/cart-total");
    const body = gh.created[0]?.body ?? "";
    expect(body.startsWith("## Unproven criteria\n")).toBe(true);
    expect(body).toMatch(/- \[ \] AC3: [^\n]*The owner accepted it\./);
    expect(world.file("cart-total", "digests/release-ready.md")).toContain(
      "- Parked criteria, which nothing proves: AC3.",
    );
  });
});

describe("the owner's rerun after an engine fix", () => {
  it("runs the UI check and the trace again, and the earlier park no longer counts", async () => {
    const { world, gh } = await atUiEscalation(true);
    await world.manager.resolve("cart-total", PARK_AC3);
    await world.settle("cart-total");

    await world.manager.resolve("cart-total", { escalation: "E2", action: "retry", by: "owner" });
    const state = await world.settle("cart-total");

    // The UI check runs two more rounds for AC3, which still fail the same way.
    expect(world.calls().filter((c) => c.prompt.includes("Task ui-check"))).toHaveLength(4);
    expect(state).toMatchObject({ step: "release_ready", status: "waiting_escalation" });
    expect(state.escalations.at(-1)).toMatchObject({
      id: "E3",
      kind: "release_ready",
      level: "project_manager",
      criteria: ["AC3"],
    });
    expect(gh.created).toEqual([]);
  });
});

describe("a park's evidence", () => {
  it("refuses a park without a passing test that mentions the criterion, and takes the owner's", async () => {
    const world = await buildWorld({ review: true, release: true });
    world.script({
      claude: [
        { match: "Task T1", output: REPORT, writeFiles: { "src/cart.mjs": CART_DONE } },
        CLEAN_REVIEW,
      ],
      codex: [SCRIBE, CLEAN_REVIEW],
    });
    await world.start("cart-total", cartPlan({ push: false }));
    const waiting = await world.settle("cart-total");
    // No test names AC1, so the trace escalates.
    expect(waiting.escalations).toEqual([
      expect.objectContaining({ id: "E1", kind: "release_ready", criteria: ["AC1"] }),
    ]);
    const park: EscalationResolveInput = {
      escalation: "E1",
      action: "park",
      criteria: ["AC1"],
      cause: "engine_defect",
      note: DEFECT,
    };

    await expect(world.manager.resolve("cart-total", park)).rejects.toThrow(
      /No passing test that mentions AC1 shows that it holds/,
    );
    await expect(
      world.manager.resolve("cart-total", { ...park, criteria: ["AC9"] }),
    ).rejects.toThrow(/doesn't name AC9/);
    await expect(
      world.manager.resolve("cart-total", { escalation: "E1", action: "park", criteria: ["AC1"] }),
    ).rejects.toThrow(/engine_defect/);
    expect((await world.manager.get("cart-total"))?.escalations[0]).toMatchObject({
      status: "open",
    });

    // The owner can park a criterion without the evidence.
    await world.manager.resolve("cart-total", { ...park, by: "owner" });
    const state = await world.settle("cart-total");

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    const trace = JSON.parse(world.file("cart-total", "release/trace.json")) as unknown;
    expect(trace).toEqual({
      passed: true,
      criteria: [
        expect.objectContaining({
          id: "AC1",
          passed: false,
          parked: expect.objectContaining({ escalation: "E1", by: "owner" }),
        }),
      ],
    });
    expect(world.file("cart-total", "release/pull-request.md")).toMatch(
      /^## Unproven criteria\n[\s\S]*- \[ \] AC1: [^\n]*Parked at E1 by the owner for an engine defect\. The engine has no record of a passing test that mentions it\./,
    );
  });
});

describe("a park of a writing step", () => {
  it("is refused with the reason, and an engine defect there still pauses the build", async () => {
    const world = await buildWorld();
    world.script({ claude: [{ match: "Task T1", times: 2, error: "crash" }] });
    await world.start("cart-total");
    const waiting = await world.settle("cart-total");
    expect(waiting.escalations).toEqual([
      expect.objectContaining({ id: "E1", kind: "agent_call", taskId: "T1" }),
    ]);

    await expect(
      world.manager.resolve("cart-total", {
        escalation: "E1",
        action: "park",
        criteria: ["AC1"],
        cause: "engine_defect",
        note: DEFECT,
      }),
    ).rejects.toThrow(
      /park is for proof only[\s\S]*agent_call escalation, from a step that writes the work/,
    );
    expect((await world.manager.get("cart-total"))?.escalations[0]).toMatchObject({
      status: "open",
    });

    const paused = await world.manager.resolve("cart-total", {
      escalation: "E1",
      action: "retry",
      cause: "engine_defect",
      note: DEFECT,
    });
    expect(paused).toMatchObject({ status: "paused", pausedBy: "engine_defect" });
  });
});

describe("a park in tests first", () => {
  /** A test for AC2 that passes against the stub: an empty cart totals zero. */
  const EMPTY_TEST = [
    "// AC2: an empty cart totals zero.",
    'import assert from "node:assert/strict";',
    'import { total } from "../src/cart.mjs";',
    "assert.equal(total([]), 0);",
    "",
  ].join("\n");

  /** AC1 and AC2, both tested; AC2 holds before the change, but the plan doesn't say so. */
  function twoCriteria(): BuildPlanInput {
    const plan = cartPlan();
    plan.criteria = [...plan.criteria, { id: "AC2", text: "An empty cart totals zero." }];
    plan.tasks = plan.tasks.map((t) => ({
      ...t,
      criteria: ["AC1", "AC2"],
      tests: ["test/cart.test.mjs", "test/empty.test.mjs"],
    }));
    plan.commands = {
      ...plan.commands,
      test: [...plan.commands.test, { command: "node test/empty.test.mjs" }],
    };
    return plan;
  }

  /** Every round: AC1's red test, and AC2's test, which passes before the code exists. */
  const ROUND: MockResponse = {
    match: "round",
    output: {
      summary: "Wrote the tests first.",
      tests: [
        AC1_TEST,
        {
          file: "test/empty.test.mjs",
          name: "AC2: an empty cart totals zero",
          criterion: "AC2",
          command: "node test/empty.test.mjs",
        },
      ],
    },
    writeFiles: { "test/cart.test.mjs": RED_TEST, "test/empty.test.mjs": EMPTY_TEST },
  };

  it("locks the last round and goes on to the tasks without a pause", async () => {
    const world = await buildWorld({ steps: BUILD_PIPELINE });
    world.script({
      codex: [ROUND],
      claude: [{ ...UI_DEVELOPER, writeFiles: { "src/cart.mjs": CART_DONE } }],
    });
    await world.start("cart-total", twoCriteria());
    const waiting = await world.settle("cart-total");
    expect(waiting).toMatchObject({ step: "tests_first", status: "waiting_escalation" });
    expect(waiting.escalations).toEqual([
      expect.objectContaining({ id: "E1", kind: "tests_first", criteria: ["AC1", "AC2"] }),
    ]);
    const rounds = world.calls().length;
    const park: EscalationResolveInput = {
      escalation: "E1",
      action: "park",
      cause: "engine_defect",
      note: "The red check doesn't know that AC2 already holds.",
    };

    // AC1's test passed the red check, so it needs no park; AC2's didn't, so it does.
    await expect(
      world.manager.resolve("cart-total", { ...park, criteria: ["AC1"] }),
    ).rejects.toThrow(/no test in it passed the red check for AC2/);
    const resolved = await world.manager.resolve("cart-total", { ...park, criteria: ["AC2"] });
    expect(resolved.pausedBy).toBeUndefined();
    const state = await world.waitFor("cart-total", (s) => s.step === "review");

    expect(state.tasks[0]).toMatchObject({ status: "done" });
    // No new tests first round ran.
    expect(
      world
        .calls()
        .slice(rounds)
        .map((c) => c.cli),
    ).toEqual(["claude"]);
    const lock = JSON.parse(world.file("cart-total", "test-lock.json")) as {
      tests: { criterion: string; file: string }[];
    };
    expect(lock.tests.map((t) => [t.criterion, t.file])).toEqual([
      ["AC1", "test/cart.test.mjs"],
      ["AC2", "test/empty.test.mjs"],
    ]);
    expect(world.file("cart-total", "engine-defects/E1.md")).toContain("AC2");
  });
});
