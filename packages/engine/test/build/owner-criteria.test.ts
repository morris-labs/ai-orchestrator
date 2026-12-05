// The owner's criteria stay authoritative through a build: the Analyst
// quotes them word for word, never recommends an answer that departs from
// one, and asks the owner instead; every seat hears them with their
// precedence over the derived acceptance criteria; and the build review's
// fixer can fix a finding that a derived criterion's locked test blocks.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BuildPlanSchema, type BuildPlanInput, type BuildSeatRequestInput } from "@aio/contracts";
import { BUILD_PIPELINE } from "../../src/build/index.js";
import { BuildStore } from "../../src/build/store.js";
import { lockFiles, readTestLock, writeTestLock } from "../../src/build/test-lock.js";
import {
  CART_DONE,
  PROJECT_ID,
  REPORT,
  buildWorld,
  cartPlan,
  type BuildWorld,
  type MockResponse,
} from "./harness.js";

const SLUG = "cart-total";

/** The owner's criterion, as the owner wrote it. */
const OWNER_TEXT = "The cart reports the sum of its item prices, in the prices' own currency.";
const OWNER = [{ id: "1", text: OWNER_TEXT }];

/** The brief, which carries the owner's criterion word for word, wrapped as a person wraps it. */
const BRIEF = [
  "Add a total to the cart. Keep the criteria as written.",
  "",
  "1. The cart reports the sum of its item prices, in the",
  "   prices' own currency.",
].join("\n");

/** The precedence statement every seat hears with the owner's criteria. */
const PRECEDENCE = /rank above the acceptance criteria/;

/** The honest answer departs from criterion 1, so the question carries no default. */
const CONFLICT = {
  question: "Should the total convert every price to the store's currency?",
  recommendedAnswer: null,
  changesCriterion: true,
  conflictsWith: "1",
};

/** A question that changes no criterion, which the engine defaults. */
const ORDINARY = {
  question: "Does an empty cart total zero?",
  recommendedAnswer: "Yes.",
  changesCriterion: false,
};

const SPEC = {
  title: "Add a total to the cart",
  summary: "Shoppers see what their cart costs.",
  stories: ["As a shopper, I want the cart's total, so that I know what I pay."],
  edgeCases: ["An empty cart totals zero."],
  ownerCriteria: OWNER,
  criteria: [
    { id: "AC1", text: "The cart reports the sum of its item prices.", verification: "test" },
  ],
  size: "medium",
  usageEstimate: { low: 100_000, high: 400_000 },
  secrets: [],
  services: [],
  recommendation: {
    flow: "single_session",
    highRisk: false,
    reason: "The change stays in the cart module and touches no stored data.",
  },
  questions: [CONFLICT, ORDINARY],
};

const DESIGN = {
  architecture: "The cart module's `total()` sums the item prices.",
  sharedFiles: [],
  milestones: [{ id: "M1", title: "Cart total", goal: "The cart totals.", tasks: ["T1"] }],
  tasks: [
    {
      id: "T1",
      title: "Cart total",
      description: "Make total() return the sum of the item prices.",
      ownedFiles: ["src/cart.mjs"],
      criteria: ["AC1"],
      tests: ["test/cart.test.mjs"],
      specialties: [],
    },
  ],
};

const CRITIC_AGREES = { position: "no_objection", summary: "The design holds.", points: [] };

function seat(name: string, extra: Partial<BuildSeatRequestInput> = {}) {
  return { projectId: PROJECT_ID, boxId: "box-1", slug: SLUG, seat: name, brief: BRIEF, ...extra };
}

async function planningWorld(spec: Record<string, unknown> = SPEC): Promise<BuildWorld> {
  const world = await buildWorld();
  mkdirSync(join(world.root, ".aio"), { recursive: true });
  writeFileSync(
    join(world.root, ".aio/policy.yaml"),
    "version: 1\ntests:\n  - command: node test/cart.test.mjs\nlint:\n  - command: node lint.mjs\n",
  );
  world.script({
    claude: [
      { match: "You are the Analyst", output: spec },
      { match: "You are the Architect", output: DESIGN },
    ],
    codex: [{ match: "You are the Critic", output: CRITIC_AGREES }],
  });
  return world;
}

function prompt(world: BuildWorld, marker: string | RegExp): string {
  const found = world
    .calls()
    .filter((c) =>
      typeof marker === "string" ? c.prompt.includes(marker) : marker.test(c.prompt),
    );
  const last = found.at(-1);
  if (!last) throw new Error(`no call matched ${String(marker)}`);
  return last.prompt;
}

describe("the Analyst and the owner's criteria", () => {
  it("asks a question that departs from an owner's criterion without a default", async () => {
    const world = await planningWorld();
    await world.manager.plan(seat("analyst"));
    await world.manager.plan(seat("architect"));

    const draft = BuildPlanSchema.parse(JSON.parse(world.file(SLUG, "planning/draft.json")));
    expect(draft.ownerCriteria).toEqual(OWNER);
    // Only the ordinary question takes its recommended answer.
    expect(draft.defaultedAnswers).toEqual([{ question: ORDINARY.question, answer: "Yes." }]);
    const status = world.file(SLUG, "STATUS.md");
    expect(status).toContain(
      `- This departs from owner criterion 1: ${CONFLICT.question} Keep the criterion or change it?`,
    );
    expect(status).not.toMatch(/Defaulted to: .*convert every price/);
    // The Analyst hears the rule and the field that records a departure.
    const analyst = prompt(world, "You are the Analyst");
    expect(analyst).toContain("conflictsWith");
    expect(analyst).toContain("ownerCriteria");
  });

  it("fails a departing question that carries a recommended answer", async () => {
    const world = await planningWorld({
      ...SPEC,
      questions: [{ ...CONFLICT, recommendedAnswer: "Convert at add time." }],
    });
    await expect(world.manager.plan(seat("analyst"))).rejects.toMatchObject({
      code: "validation",
      message: expect.stringMatching(/questions\.0\.recommendedAnswer/),
    });
  });

  it("fails a departing question that names no owner's criterion", async () => {
    const world = await planningWorld({
      ...SPEC,
      questions: [{ ...CONFLICT, conflictsWith: "7" }],
    });
    await expect(world.manager.plan(seat("analyst"))).rejects.toMatchObject({
      code: "validation",
      message: expect.stringMatching(/questions\.0\.conflictsWith/),
    });
  });

  it("fails owner's criteria that aren't the owner's words", async () => {
    const world = await planningWorld({
      ...SPEC,
      ownerCriteria: [{ id: "1", text: "The cart reports a total in the store's currency." }],
    });
    await expect(world.manager.plan(seat("analyst"))).rejects.toMatchObject({
      code: "validation",
      message: expect.stringMatching(/ownerCriteria\.0\.text/),
    });
  });

  it("refuses to freeze a plan that defaults a departing question", async () => {
    const world = await planningWorld();
    await world.manager.plan(seat("analyst"));
    await world.manager.plan(seat("architect"));
    const draft = JSON.parse(world.file(SLUG, "planning/draft.json")) as BuildPlanInput;
    const plan = {
      ...draft,
      defaultedAnswers: [
        ...(draft.defaultedAnswers ?? []),
        { question: CONFLICT.question, answer: "Convert at add time." },
      ],
    };
    await expect(
      world.manager.freeze({
        projectId: PROJECT_ID,
        boxId: "box-1",
        slug: SLUG,
        flow: "pipeline",
        push: false,
        plan,
      }),
    ).rejects.toMatchObject({
      code: "validation",
      message: expect.stringMatching(/departs from owner criterion 1/),
    });
  });
});

describe("the planning seats and the owner's criteria", () => {
  it("gives the Architect and the Critic the owner's criteria, their precedence, and the defaulted answers", async () => {
    const world = await planningWorld();
    await world.manager.plan(seat("analyst"));
    await world.manager.plan(seat("architect"));
    await world.manager.meet({
      projectId: PROJECT_ID,
      boxId: "box-1",
      slug: SLUG,
      brief: "Attack the design.",
    });

    for (const marker of ["You are the Architect", "You are the Critic"]) {
      const text = prompt(world, marker);
      expect(text).toContain(`1: ${OWNER_TEXT}`);
      expect(text).toMatch(PRECEDENCE);
      expect(text).toContain(`${ORDINARY.question} Defaulted to: Yes.`);
    }
    // The Critic checks each derived criterion and defaulted answer against them.
    expect(prompt(world, "You are the Critic")).toMatch(
      /each acceptance criterion and each defaulted answer against the owner's criteria/,
    );
  });
});

describe("the build seats and the owner's criteria", () => {
  /** The cart plan with the owner's criterion. */
  const plan = (): BuildPlanInput => cartPlan({ ownerCriteria: OWNER });

  it("gives the Developer the owner's criteria with their precedence", async () => {
    const world = await buildWorld();
    world.script({
      claude: [{ match: "Task T1", output: REPORT, writeFiles: { "src/cart.mjs": CART_DONE } }],
    });
    await world.start(SLUG, plan());
    await world.waitFor(SLUG, (s) => s.step === "review");

    const developer = prompt(world, "Task T1");
    expect(developer).toMatch(/## Owner's criteria\n/);
    expect(developer).toContain(`- 1: ${OWNER_TEXT}`);
    expect(developer).toMatch(PRECEDENCE);
  });

  /** The cart total with the planted flaw fixed: it counts each item's quantity. */
  const CART_FIXED =
    "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price * (item.quantity ?? 1), 0);\n}\n";
  /** The locked test, updated by the fixer to match the owner's criterion. */
  const TEST_FIXED = [
    'import assert from "node:assert/strict";',
    'import { total } from "../src/cart.mjs";',
    "assert.equal(total([{ price: 2 }, { price: 3 }]), 5);",
    "assert.equal(total([{ price: 2, quantity: 3 }]), 6);",
    'console.log("ok");',
    "",
  ].join("\n");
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

  function reviewers(): MockResponse[] {
    return [
      {
        match: "Fix (these|the) confirmed findings",
        output: { fixed: ["F-0001"], notFixed: [], summary: "Counted the quantity." },
        writeFiles: { "src/cart.mjs": CART_FIXED, "test/cart.test.mjs": TEST_FIXED },
        commit: "fix(cart): count item quantity (F-1), as owner criterion 1 asks",
      },
      { match: "Task T1", output: REPORT, writeFiles: { "src/cart.mjs": CART_DONE } },
      { match: "Another agent fixed", output: { incomplete: [], findings: [] } },
      { match: "[Dd]isprove", output: { verdicts: [VERDICT], ...VERDICT } },
      { match: "quantity", output: { findings: [] } },
      { times: 1, output: { findings: [FLAW] } },
      { output: { findings: [] } },
    ];
  }

  it("lets the review fixer fix a finding that a derived criterion's locked test blocks, and relocks the test", async () => {
    const world = await buildWorld({
      review: true,
      steps: BUILD_PIPELINE.filter((s) => s !== "release_ready" && s !== "brief_tests"),
      // Tests first locks the existing cart test, as a Test engineer would.
      handlers: {
        tests_first: async (ctx) => {
          await writeTestLock(ctx.store, {
            commit: await ctx.worktree.head(),
            redCheck: "tests-first/red-check-1.json",
            files: await lockFiles(ctx.worktree, ["test/cart.test.mjs"]),
            tests: [
              {
                file: "test/cart.test.mjs",
                name: "cart total",
                criterion: "AC1",
                command: "node test/cart.test.mjs",
              },
            ],
            lockedAt: new Date().toISOString(),
          });
          return "next";
        },
      },
    });
    world.script({ claude: reviewers(), codex: reviewers() });

    await world.start(SLUG, plan());
    const state = await world.settle(SLUG);
    expect(state.escalations).toEqual([]);

    // The fixer hears the owner's criteria, their precedence, and the route for a locked test.
    const fixer = prompt(world, /Fix (these|the) confirmed findings/);
    expect(fixer).toContain(`1: ${OWNER_TEXT}`);
    expect(fixer).toMatch(PRECEDENCE);
    expect(fixer).toContain("test/cart.test.mjs");
    expect(fixer).toMatch(/update the locked test/);
    expect(fixer).toMatch(/name that owner's criterion/);

    // The engine locks the fixer's change to the test and records it as an amendment.
    const lock = await readTestLock(new BuildStore(world.root, SLUG));
    expect(lock?.amendments).toEqual([
      expect.objectContaining({
        test: "test/cart.test.mjs",
        taskId: "T1",
        dispute: expect.stringMatching(/^review\//),
        reason: expect.stringMatching(/review run/),
      }),
    ]);
    expect(lock?.commit).toBe(world.git(state.worktree, "rev-parse", "HEAD"));
    expect(lock?.files).toEqual(
      await lockFiles({ path: state.worktree } as never, ["test/cart.test.mjs"]),
    );
  });
});
