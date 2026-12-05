// The verify stage with the cluster step: one disprover call per cluster, in
// rank order, the cluster call, the floor, and resume.
import { FindingInputSchema, type Finding, type Severity, type Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import type { EngineDeps, VendorAdapter } from "../../src/core.js";
import { verifyPending } from "../../src/state/steps.js";
import { CLUSTER_CALL_MIN_FINDINGS } from "../../src/verify/cluster.js";
import { makeRun } from "./harness.js";

type Handler = (request: { prompt: string }) => unknown;

function adapter(vendor: Vendor, handlers: Record<string, Handler>): VendorAdapter {
  const call = (method: string) => async (request: never) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected ${method} call on ${vendor}.`);
    return {
      output: await handler(request),
      model: vendor,
      sessionId: "session",
      tokens: { in: 1, out: 1 },
      usage: [],
      premiumRequests: 0,
      costEstimate: 0,
    };
  };
  return {
    vendor,
    review: call("review"),
    continueReview: call("continueReview"),
    verify: call("verify"),
    verifyBatch: call("verifyBatch"),
    fix: call("fix"),
    confirm: call("confirm"),
    sweep: call("sweep"),
    cluster: call("cluster"),
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

const confirmed = {
  verdict: "confirmed",
  verification: "code-reading",
  evidence: "The code path shows the failure for this input.",
  presentAtBase: false,
  script: null,
};

/** The id of the finding a single disprover prompt checks. */
const checked = (prompt: string) => /^Finding: (F-\d+)/m.exec(prompt)?.[1] ?? prompt.slice(0, 80);

interface Spec {
  title: string;
  failure?: string;
  file?: string;
  lines?: [number, number];
  severity?: Severity;
}

function finding(n: number, runId: string, spec: Spec): Finding {
  const id = `F-${String(n).padStart(4, "0")}`;
  return FindingInputSchema.parse({
    id,
    fingerprint: id,
    severity: spec.severity ?? "P3",
    title: spec.title,
    file: spec.file ?? `shop/file${n}.py`,
    lines: spec.lines ?? [10, 12],
    linesAt: "d".repeat(40),
    failureCase: spec.failure ?? `Input ${n} gives a wrong answer.`,
    category: "correctness",
    introduced: true,
    reportedBy: "codex-gpt",
    verdict: "pending",
    evidence: "",
    runId,
    round: 1,
    groupId: "G01",
    origin: "reviewer",
  });
}

/** Three reports of one bug in one function. */
const emptyCart = (runId: string, first: number): Finding[] => [
  finding(first, runId, {
    title: "average_price divides by zero for an empty cart",
    failure:
      "An empty cart reaches `average_price`, which divides the total by `len(items)` and raises ZeroDivisionError.",
    file: "shop/pricing.py",
    lines: [10, 14],
  }),
  finding(first + 1, runId, {
    title: "An empty cart makes average_price raise ZeroDivisionError",
    failure:
      "`average_price([])` divides by `len(items)`, which is zero, so checkout of an empty cart raises ZeroDivisionError.",
    file: "shop/pricing.py",
    lines: [11, 13],
  }),
  finding(first + 2, runId, {
    title: "Checkout crashes with ZeroDivisionError when average_price gets an empty cart",
    failure:
      "average_price divides by len(items); with an empty cart the division by zero raises ZeroDivisionError.",
    file: "shop/pricing.py",
    lines: [10, 13],
  }),
];

const others = (runId: string, from: number, count: number): Finding[] =>
  Array.from({ length: count }, (_, i) =>
    finding(from + i, runId, {
      title: `Unrelated problem with word${from + i} in module ${from + i}`,
      failure: `Value${from + i} gives result${from + i}.`,
    }),
  );

async function verifyRun(
  adapters: EngineDeps["adapters"],
  findings: (runId: string) => Finding[],
  request: Record<string, unknown> = {},
) {
  const made = await makeRun({
    adapters,
    request: { depth: "thorough", concurrency: 1, ...request },
  });
  const { ctx } = made;
  ctx.state.round = 1;
  ctx.findings = findings(ctx.state.id);
  await ctx.store.saveGroups([], 1);
  return made;
}

describe("one disprover call per cluster", () => {
  it("checks the representative and gives each member its verdict, naming the representative", async () => {
    const prompts: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verify: ({ prompt }) => {
            prompts.push(prompt);
            return confirmed;
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => [...emptyCart(id, 1), ...others(id, 4, 1)],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(prompts).toHaveLength(2);
    const rep = ctx.findings.find(
      (f) => f.duplicateOf === undefined && f.file === "shop/pricing.py",
    );
    expect(rep).toBeDefined();
    const members = ctx.findings.filter((f) => f.duplicateOf === rep?.id);
    expect(members).toHaveLength(2);
    for (const m of members) {
      expect(m.verdict).toBe("confirmed");
      expect(m.evidence).toContain(rep?.id);
    }
    // The representative's disprover sees the members as other reports of its flaw.
    const repPrompt = prompts.find((p) => p.includes("shop/pricing.py")) as string;
    for (const m of members) expect(repPrompt).toContain(m.id);
  });

  it("verifies clusters in rank order, so a budget cuts the least important first", async () => {
    const order: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verify: ({ prompt }) => {
            order.push(
              ["F-0001", "F-0002", "F-0003"].find((id) =>
                prompt.includes(`shop/file${Number(id.slice(2))}.py`),
              ) ?? "?",
            );
            return confirmed;
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => [
        finding(1, id, { title: "A nit about naming", severity: "nit" }),
        finding(2, id, { title: "A rare edge case", severity: "P3" }),
        finding(3, id, { title: "Data loss on save", severity: "P1" }),
      ],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(order).toEqual(["F-0003", "F-0002", "F-0001"]);
  });
});

describe("the cluster call", () => {
  const count = CLUSTER_CALL_MIN_FINDINGS + 1;

  it("folds reports the keys miss, such as one flaw seen from two files, and keeps its plan on resume", async () => {
    let clusterCalls = 0;
    let verifyCalls = 0;
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verify: () => {
            verifyCalls += 1;
            return confirmed;
          },
        }),
        codex: adapter("codex", {
          cluster: ({ prompt }) => {
            clusterCalls += 1;
            expect(prompt).toMatch(/same flaw/);
            return {
              causes: [
                {
                  title: "One shared flaw",
                  summary: "",
                  findingIds: ["F-0001", "F-0002"],
                  fixOrder: 1,
                },
              ],
              rationale: "",
            };
          },
        }),
      },
      (id) => others(id, 1, count),
    );
    const file = ctx.store.roundFile(1, "verify");
    await verifyPending(ctx, file);
    expect(clusterCalls).toBe(1);
    expect(verifyCalls).toBe(count - 1);
    expect(ctx.findings.find((f) => f.id === "F-0002")?.duplicateOf).toBe("F-0001");

    const again = ctx.findings.find((f) => f.id === "F-0003") as Finding;
    again.verdict = "pending";
    await verifyPending(ctx, file);
    expect(clusterCalls).toBe(1);
  });

  it("goes on with the keys alone when the cluster call fails", async () => {
    let verifyCalls = 0;
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verify: () => {
            verifyCalls += 1;
            return confirmed;
          },
        }),
        codex: adapter("codex", {
          cluster: () => {
            throw new Error("The cluster call broke.");
          },
        }),
      },
      (id) => [...emptyCart(id, 1), ...others(id, 4, count)],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(verifyCalls).toBe(count + 1);
    expect(ctx.state.notices?.join(" ")).toMatch(/cluster call failed/);
  });

  it("isn't made for fewer findings than the minimum", async () => {
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", { verify: () => confirmed }),
        codex: adapter("codex", {}),
      },
      (id) => others(id, 1, CLUSTER_CALL_MIN_FINDINGS - 1),
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(ctx.findings.every((f) => f.verdict === "confirmed")).toBe(true);
    expect((ctx.state.notices ?? []).join(" ")).not.toMatch(/cluster call/);
  });
});

describe("the cluster step and the verification floor", () => {
  it("gives a nit its cluster's verdict and lists a lone nit without a disprover", async () => {
    let verifyCalls = 0;
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verify: () => {
            verifyCalls += 1;
            return confirmed;
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => {
        const [a, b] = emptyCart(id, 1) as [Finding, Finding];
        return [
          a,
          { ...b, severity: "nit" },
          finding(5, id, { title: "Naming nit", severity: "nit" }),
        ];
      },
      { verifyFloor: "P3" },
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(verifyCalls).toBe(1);
    expect(ctx.findings.map((f) => f.verdict)).toEqual(["confirmed", "confirmed", "pending"]);
    expect(ctx.findings[2]?.unverifiedReason).toBe("below_verify_floor");
    expect(ctx.findings[1]?.unverifiedReason).toBeUndefined();
  });
});

describe("a saved plan from before the cluster step", () => {
  it("resumes with its duplicates and makes no cluster call", async () => {
    const prompts: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verify: ({ prompt }) => {
            prompts.push(checked(prompt));
            return confirmed;
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => others(id, 1, CLUSTER_CALL_MIN_FINDINGS + 1),
    );
    const file = ctx.store.roundFile(1, "verify");
    const ids = ctx.findings.map((f) => f.id);
    await ctx.store.writeJson(file.replace(/\.json$/, "-batches.json"), {
      batches: [],
      duplicates: {
        "F-0002": "F-0001",
        ...Object.fromEntries(ids.slice(2).map((i) => [i, "F-0001"])),
      },
    });
    await verifyPending(ctx, file);
    expect(prompts).toHaveLength(1);
    expect(ctx.findings.every((f) => f.verdict === "confirmed")).toBe(true);
  });
});
