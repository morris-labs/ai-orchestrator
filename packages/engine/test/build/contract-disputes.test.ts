// Contract disputes through the engine build API: a task's Developer that
// believes a contract file is wrong puts a contract dispute in its report.
// The Contracts step's seat amends the contract or refuses it with a reason,
// and the attempt runs again without counting.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BuildPlanInput } from "@aio/contracts";
import {
  CART_DONE,
  REPORT,
  buildWorld,
  cartPlan,
  startedCall,
  type MockResponse,
} from "./harness.js";

/** The contract file of the discount task. */
const DISCOUNT = "src/discount.mjs";
/** The discount contract that the Contracts step writes: two parameters. */
const DISCOUNT_STUB = "export function discount(total, code) {\n  return total;\n}\n";
/** The amended contract: a third parameter for the rate. */
const DISCOUNT_AMENDED =
  "export function discount(total, code, rate = 0.1) {\n  return total;\n}\n";
/** The discount code once task T2 implements the amended contract. */
const DISCOUNT_DONE =
  "export function discount(total, code, rate = 0.1) {\n  return code === 'SAVE10' ? total * (1 - rate) : total;\n}\n";

/** A medium plan whose second task implements the discount contract. */
function discountPlan(): BuildPlanInput {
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
        ownedFiles: [DISCOUNT],
        contracts: [DISCOUNT],
        criteria: ["AC2"],
        tests: ["test/discount.test.mjs"],
        dependsOn: ["T1"],
      },
    ],
    commands: {
      ...base.commands,
      typecheck: [...(base.commands.typecheck ?? []), { command: `node --check ${DISCOUNT}` }],
    },
  };
}

const CONTRACTS: MockResponse = {
  match: "attempt 1 of 4 of the Contracts step",
  output: { summary: "Added the discount contract with a stub.", criteria: [] },
  writeFiles: { [DISCOUNT]: DISCOUNT_STUB },
};

const T1: MockResponse = {
  match: "Task T1:",
  output: REPORT,
  writeFiles: { "src/cart.mjs": CART_DONE },
};

const REASON = "AC2 needs the rate as a parameter, and the contract has no place for it.";

/** Task T2's first attempt: it disputes the discount contract. */
const DISPUTING: MockResponse = {
  match: "Task T2:",
  times: 1,
  output: {
    summary: "The discount contract can't carry the rate.",
    criteria: [{ id: "AC2", met: false, note: "Disputed the contract." }],
    contractDispute: { file: DISCOUNT, reason: REASON },
  },
};

/** Task T2's attempt after the dispute: it implements the contract as it stands. */
function finishing(match: string): MockResponse {
  return {
    match,
    output: { summary: "Implemented the discount.", criteria: [{ id: "AC2", met: true }] },
    writeFiles: { [DISCOUNT]: DISCOUNT_DONE },
  };
}

describe("a contract dispute", () => {
  it("goes to the Contracts step, which amends the contract, and the attempt runs again without counting", async () => {
    const world = await buildWorld();
    world.script({
      claude: [
        CONTRACTS,
        {
          match: "Contract dispute 1 of task T2",
          output: { verdict: "amend", reason: "The rate belongs in the signature." },
          writeFiles: { [DISCOUNT]: DISCOUNT_AMENDED, "README.md": "# Changed\n" },
        },
        finishing("contract dispute 1 about src/discount.mjs is amended"),
        T1,
        DISPUTING,
      ],
    });

    await world.start("discount", discountPlan());
    const state = await world.settle("discount");

    expect(state.escalations).toEqual([]);
    expect(state.tasks.find((t) => t.id === "T2")).toMatchObject({ status: "done", attempts: 1 });
    const record = JSON.parse(world.file("discount", "tasks/T2/dispute-1.json")) as Record<
      string,
      unknown
    >;
    expect(record).toMatchObject({
      kind: "contract",
      test: DISCOUNT,
      reason: REASON,
      outcome: "amended",
      note: "The Contracts step amended the contract: The rate belongs in the signature.",
    });
    // The dispute call is the Contracts step's: it gets the reason and the contract files.
    const call = world.calls().find((c) => c.prompt.includes("Contract dispute 1 of task T2"));
    expect(call?.prompt).toContain(REASON);
    expect(call?.prompt).toMatch(/Change only these files: [^\n]*src\/discount\.mjs/);
    // The amendment is a commit of the contract only; the other change went back.
    const log = world.git(state.worktree, "log", "--format=%s");
    expect(log).toContain(
      "feat(build): amend src/discount.mjs after contract dispute 1 of task T2",
    );
    expect(world.git(state.worktree, "show", "HEAD:README.md")).toBe("# Shop");
    expect(world.git(state.worktree, "show", `HEAD:${DISCOUNT}`)).toBe(DISCOUNT_DONE.trim());
  });

  it("ends refused with the Contracts step's reason, and the Developer reads it", async () => {
    const world = await buildWorld();
    world.script({
      claude: [
        CONTRACTS,
        {
          match: "Contract dispute 1 of task T2",
          output: { verdict: "reject", reason: "The rate is fixed at 10 percent by AC2." },
        },
        finishing("contract dispute 1 about src/discount.mjs is rejected"),
        T1,
        DISPUTING,
      ],
    });

    await world.start("discount", discountPlan());
    const state = await world.settle("discount");

    expect(state.tasks.find((t) => t.id === "T2")).toMatchObject({ status: "done", attempts: 1 });
    const record = JSON.parse(world.file("discount", "tasks/T2/dispute-1.json")) as Record<
      string,
      unknown
    >;
    expect(record).toMatchObject({
      kind: "contract",
      outcome: "rejected",
      note: "The Contracts step kept the contract: The rate is fixed at 10 percent by AC2.",
    });
    const again = world
      .calls()
      .find((c) => c.prompt.includes("contract dispute 1 about src/discount.mjs is rejected"));
    expect(again?.prompt).toContain("The rate is fixed at 10 percent by AC2.");
    expect(again?.prompt).toContain("The contract stands as it is; implement it.");
  });

  it("refuses a dispute about a file that isn't a contract file, without a call", async () => {
    const world = await buildWorld();
    world.script({
      claude: [
        CONTRACTS,
        finishing("contract dispute 1 about src/cart.mjs is rejected"),
        T1,
        {
          ...DISPUTING,
          output: {
            summary: "The cart is wrong.",
            criteria: [],
            contractDispute: { file: "src/cart.mjs", reason: "It should be a contract." },
          },
        },
      ],
    });

    await world.start("discount", discountPlan());
    const state = await world.settle("discount");

    expect(state.tasks.find((t) => t.id === "T2")).toMatchObject({ status: "done", attempts: 1 });
    const record = JSON.parse(world.file("discount", "tasks/T2/dispute-1.json")) as Record<
      string,
      unknown
    >;
    expect(record).toMatchObject({
      kind: "contract",
      outcome: "rejected",
      note: `src/cart.mjs isn't a contract file. The contract files are: ${DISCOUNT}.`,
    });
    expect(world.calls().some((c) => c.prompt.includes("Contract dispute"))).toBe(false);
  });

  it("sends a second dispute about one contract to the Project manager, whose ruling the Contracts step applies", async () => {
    const world = await buildWorld();
    world.script({
      claude: [
        CONTRACTS,
        {
          match: "Contract dispute 1 of task T2",
          output: { verdict: "reject", reason: "The rate is fixed at 10 percent by AC2." },
        },
        {
          match: "Contract dispute 2 of task T2",
          output: { verdict: "amend", reason: "Applied the ruling." },
          writeFiles: { [DISCOUNT]: DISCOUNT_AMENDED },
        },
        finishing("contract dispute 2 about src/discount.mjs is amended"),
        { ...DISPUTING, match: "contract dispute 1 about src/discount.mjs is rejected" },
        T1,
        DISPUTING,
      ],
    });

    await world.start("discount", discountPlan());
    const waiting = await world.settle("discount");

    expect(waiting.escalations).toEqual([
      expect.objectContaining({
        id: "E1",
        kind: "contract_dispute",
        level: "project_manager",
        taskId: "T2",
        status: "open",
      }),
    ]);
    expect(waiting.escalations[0]?.summary).toContain(`${DISCOUNT} was disputed before`);
    expect(world.calls().some((c) => c.prompt.includes("Contract dispute 2 of task T2"))).toBe(
      false,
    );

    await world.manager.resolve("discount", {
      escalation: "E1",
      action: "clarify",
      note: "Add the rate as a third parameter with a default of 0.1.",
    });
    const state = await world.settle("discount");

    expect(state.tasks.find((t) => t.id === "T2")).toMatchObject({ status: "done", attempts: 1 });
    const call = world.calls().find((c) => c.prompt.includes("Contract dispute 2 of task T2"));
    expect(call?.prompt).toContain("Add the rate as a third parameter with a default of 0.1.");
    const record = JSON.parse(world.file("discount", "tasks/T2/dispute-2.json")) as Record<
      string,
      unknown
    >;
    expect(record).toMatchObject({
      kind: "contract",
      outcome: "amended",
      ruling: "Add the rate as a third parameter with a default of 0.1.",
    });
  });

  it("refuses an amendment that fails the plan's type check, and keeps the contract", async () => {
    const world = await buildWorld();
    world.script({
      claude: [
        CONTRACTS,
        {
          match: "Contract dispute 1 of task T2",
          output: { verdict: "amend", reason: "The rate belongs in the signature." },
          writeFiles: { [DISCOUNT]: "export function discount(total, code, rate = {\n" },
        },
        { ...finishing("contract dispute 1 about src/discount.mjs is rejected"), delayMs: 1000 },
        T1,
        DISPUTING,
      ],
    });

    await world.start("discount", discountPlan());
    // The attempt after the dispute starts from the contract as it was.
    const again = await startedCall(world, "contract dispute 1 about src/discount.mjs is rejected");
    expect(readFileSync(join(again.cwd, DISCOUNT), "utf8")).toBe(DISCOUNT_STUB);
    const state = await world.settle("discount");

    const record = JSON.parse(world.file("discount", "tasks/T2/dispute-1.json")) as {
      outcome: string;
      note: string;
    };
    expect(record.outcome).toBe("rejected");
    expect(record.note).toMatch(
      /^The amended contract fails the plan's checks, so the contract stands as it is:/,
    );
    expect(record.note).toContain(`node --check ${DISCOUNT}`);
    expect(world.git(state.worktree, "log", "--format=%s")).not.toContain("contract dispute");
    expect(state.tasks.find((t) => t.id === "T2")).toMatchObject({ status: "done", attempts: 1 });
  });

  it("keeps an amended contract that the disputing task doesn't own through its gate", async () => {
    // The rate contract is task T2's, but the plan gives T2 only the
    // discount file to write: the amendment is the engine's, not T2's.
    const RATE = "src/rate.mjs";
    const RATE_AMENDED = "export const RATE = 0.1;\n";
    const plan = discountPlan();
    const t2 = plan.tasks?.find((t) => t.id === "T2");
    if (t2) t2.contracts = [DISCOUNT, RATE];
    const world = await buildWorld();
    world.script({
      claude: [
        {
          ...CONTRACTS,
          writeFiles: { [DISCOUNT]: DISCOUNT_STUB, [RATE]: "export const RATE = 0;\n" },
        },
        {
          match: "Contract dispute 1 of task T2",
          output: { verdict: "amend", reason: "The rate is 10 percent." },
          writeFiles: { [RATE]: RATE_AMENDED },
        },
        finishing("contract dispute 1 about src/rate.mjs is amended"),
        T1,
        {
          ...DISPUTING,
          output: {
            ...(DISPUTING.output as Record<string, unknown>),
            contractDispute: { file: RATE, reason: REASON },
          },
        },
      ],
    });

    await world.start("discount", plan);
    const state = await world.settle("discount");

    expect(state.escalations).toEqual([]);
    expect(state.tasks.find((t) => t.id === "T2")).toMatchObject({ status: "done", attempts: 1 });
    expect(world.git(state.worktree, "show", `HEAD:${RATE}`)).toBe(RATE_AMENDED.trim());
    const record = JSON.parse(world.file("discount", "tasks/T2/dispute-1.json")) as {
      amended?: { paths: string[] };
    };
    expect(record.amended?.paths).toEqual([RATE]);
  });

  it("keeps an amended contract when the disputing task is set aside", async () => {
    const LABEL = "src/label.mjs";
    const LABEL_DONE = "export function label(name) {\n  return `Item: ${name}`;\n}\n";
    const base = discountPlan();
    const plan: BuildPlanInput = {
      ...base,
      criteria: [...base.criteria, { id: "AC3", text: "An item's label starts with Item:." }],
      tasks: [
        ...(base.tasks ?? []),
        {
          id: "T3",
          title: "Labels",
          description: "Add label(), which prefixes the name with Item:.",
          ownedFiles: [LABEL],
          criteria: ["AC3"],
          tests: ["test/label.test.mjs"],
        },
      ],
    };
    const world = await buildWorld();
    world.script({
      claude: [
        CONTRACTS,
        {
          match: "Contract dispute 1 of task T2",
          output: { verdict: "amend", reason: "The rate belongs in the signature." },
          writeFiles: { [DISCOUNT]: DISCOUNT_AMENDED },
        },
        // After the amendment, T2 stops on a missing service, so it waits and T3 runs.
        {
          match: "contract dispute 1 about src/discount.mjs is amended",
          output: {
            summary: "Stopped: the rate service is down.",
            criteria: [{ id: "AC2", met: false }],
            blocked: { kind: "service", name: "rate-api", reason: "Connection refused." },
          },
        },
        {
          match: "Task T3:",
          output: { summary: "Added the label.", criteria: [{ id: "AC3", met: true }] },
          writeFiles: { [LABEL]: LABEL_DONE },
        },
        T1,
        DISPUTING,
      ],
    });

    await world.start("discount", plan);
    const state = await world.settle("discount");

    expect(state.tasks.map((t) => [t.id, t.status])).toEqual([
      ["T1", "done"],
      ["T2", "failed"],
      ["T3", "done"],
    ]);
    expect(world.git(state.worktree, "show", `HEAD:${DISCOUNT}`)).toBe(DISCOUNT_AMENDED.trim());
  });
});
