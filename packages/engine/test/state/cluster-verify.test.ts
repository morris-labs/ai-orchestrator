// The verify stage with the cluster step: one disprover call per cluster, in
// rank order, the cluster call, the floor, and resume.
import { rmSync } from "node:fs";
import {
  FindingInputSchema,
  waitsForPerson,
  type Finding,
  type Severity,
  type Vendor,
} from "@aio/contracts";
import { describe, expect, it } from "vitest";
import type { EngineDeps, VendorAdapter } from "../../src/core.js";
import { triageBelowFloor, verifyPending } from "../../src/state/steps.js";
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
    // Most tests here check one disprover call per cluster, so batched
    // verification is off unless a test turns it on.
    request: { depth: "thorough", concurrency: 1, yieldRules: { batchVerify: false }, ...request },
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

    // Every finding is pending again, enough for a cluster call, and the
    // cluster call's saved answer is gone: only the saved plan keeps the
    // resumed stage from asking again.
    for (const f of ctx.findings) f.verdict = "pending";
    rmSync(ctx.store.path(ctx.store.roundFile(1, "calls/cluster-verify-1")));
    await verifyPending(ctx, file);
    expect(clusterCalls).toBe(1);
    expect(ctx.findings.find((f) => f.id === "F-0002")?.duplicateOf).toBe("F-0001");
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

/** A disprover that confirms what it checks and answers the cluster's members as `answers` says. */
function memberAnswers(answers: Record<string, string>, seen: string[] = []): Handler {
  return ({ prompt }) => {
    seen.push(prompt);
    const members = Object.entries(answers)
      .filter(([id]) => new RegExp(`^- ${id} `, "m").test(prompt))
      .map(([id, verdict]) => ({
        id,
        verdict,
        evidence: `The code at the reported lines shows the outcome for ${id}.`,
      }));
    return { ...confirmed, members };
  };
}

describe("verdicts for each cluster member", () => {
  it("applies the representative's call's verdict to each member and records the call", async () => {
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", { verify: memberAnswers({ "F-0002": "disproved" }) }),
        codex: adapter("codex", {}),
      },
      (id) => emptyCart(id, 1),
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    const [rep, disproved, omitted] = ctx.findings as [Finding, Finding, Finding];
    expect(rep.verdict).toBe("confirmed");
    expect(disproved.verdict).toBe("disproved");
    expect(disproved.evidence).toContain("verify-F-0001");
    // The answer left F-0003 out, so it takes the representative's verdict.
    expect(omitted.verdict).toBe("confirmed");
    expect(omitted.evidence).toMatch(/no verdict for this finding/);
  });

  it("splits a member the disprover says differs and verifies it on its own", async () => {
    const seen: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verify: memberAnswers({ "F-0002": "differs", "F-0003": "confirmed" }, seen),
        }),
        codex: adapter("codex", {}),
      },
      (id) => emptyCart(id, 1),
    );
    const file = ctx.store.roundFile(1, "verify");
    await verifyPending(ctx, file);
    expect(seen).toHaveLength(2);
    const split = ctx.findings[1] as Finding;
    expect(split.duplicateOf).toBeUndefined();
    expect(split.verdict).toBe("confirmed");
    expect(split.history.at(-1)?.actor).toMatchObject({ role: "disprover" });
    expect(split.evidence).not.toContain("F-0001");
    const plan = (await ctx.store.readJson<{ duplicates: Record<string, string> }>(
      file.replace(/\.json$/, "-batches.json"),
    )) as { duplicates: Record<string, string> };
    expect(plan.duplicates["F-0002"]).toBeUndefined();
  });

  it("takes each member's verdict from a batch call at the standard depth", async () => {
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => {
            const id = /^### (F-\d+)$/m.exec(prompt)?.[1] as string;
            return {
              verdicts: [
                {
                  id,
                  ...confirmed,
                  members: [
                    {
                      id: "F-0002",
                      verdict: "disproved",
                      evidence: "The guard at line 9 returns early.",
                    },
                  ],
                },
              ],
            };
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => emptyCart(id, 1).map((f) => ({ ...f, severity: "P2" as const })),
      { depth: "standard" },
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(ctx.findings.map((f) => f.verdict)).toEqual(["confirmed", "disproved", "confirmed"]);
  });

  it("applies a saved call's member verdicts after a restart, not the fallback", async () => {
    let calls = 0;
    const handler = memberAnswers({ "F-0002": "disproved" });
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verify: (request) => {
            calls += 1;
            return handler(request);
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => emptyCart(id, 1),
    );
    const file = ctx.store.roundFile(1, "verify");
    await verifyPending(ctx, file);
    const member = ctx.findings[1] as Finding;
    member.verdict = "pending";
    member.history = member.history.filter((h) => h.verdict !== "disproved");
    await verifyPending(ctx, file);
    expect(calls).toBe(1);
    expect(member.verdict).toBe("disproved");
  });
});

describe("triage of a cluster below the floor", () => {
  it("gives the members the verdict triage gives their representative", async () => {
    const triagePrompts: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {}),
        codex: adapter("codex", {
          verifyBatch: ({ prompt }) => {
            triagePrompts.push(prompt);
            return { verdicts: [{ id: "F-0001", ...confirmed }] };
          },
        }),
        claude: adapter("claude", {}),
      },
      (id) => emptyCart(id, 1),
      { depth: "standard", readOnly: false },
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    await triageBelowFloor(ctx);
    expect(triagePrompts).toHaveLength(1);
    expect(triagePrompts[0]).not.toContain("F-0002");
    expect(ctx.findings.map((f) => f.verdict)).toEqual(["confirmed", "confirmed", "confirmed"]);
    expect(ctx.findings[1]?.evidence).toContain("F-0001");
    expect(ctx.findings[1]?.floorBypassReason).toBeDefined();
  });
});

describe("the call that answered a representative", () => {
  it("is recorded in the plan, and a resumed stage reads member verdicts from it", async () => {
    const refused = () => {
      throw new Error("This content was flagged for possible cybersecurity risk.");
    };
    let answers = 0;
    const handler = memberAnswers({ "F-0002": "disproved" });
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", { verify: refused }),
        codex: adapter("codex", {}),
        claude: adapter("claude", {
          verify: (request) => {
            answers += 1;
            return handler(request);
          },
        }),
      },
      (id) => emptyCart(id, 1),
    );
    const file = ctx.store.roundFile(1, "verify");
    await verifyPending(ctx, file);
    const plan = await ctx.store.readJson<{ answeredBy?: Record<string, string> }>(
      file.replace(/\.json$/, "-batches.json"),
    );
    expect(plan?.answeredBy?.["F-0001"]).toBe("verify-F-0001-claude");
    const member = ctx.findings[1] as Finding;
    expect(member.evidence).toContain("verify-F-0001-claude");
    member.verdict = "pending";
    member.history = member.history.filter((h) => h.verdict !== "disproved");
    await verifyPending(ctx, file);
    expect(answers).toBe(1);
    expect(member.verdict).toBe("disproved");
  });

  it("is read on resume when a batch's follow-up call answered", async () => {
    let calls = 0;
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => {
            calls += 1;
            // Asked again in its session, the disprover answers for the representative it left out.
            if (/no `verdicts` entry for F-0001/.test(prompt)) {
              return {
                verdicts: [
                  {
                    id: "F-0001",
                    ...confirmed,
                    members: [
                      { id: "F-0002", verdict: "disproved", evidence: "Line 9 returns early." },
                    ],
                  },
                ],
              };
            }
            const ids = [...prompt.matchAll(/^### (F-\d+)$/gm)].map((m) => m[1] as string);
            return {
              verdicts: ids.filter((id) => id !== "F-0001").map((id) => ({ id, ...confirmed })),
            };
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => [...emptyCart(id, 1), ...others(id, 4, 1)],
      { yieldRules: {} },
    );
    const file = ctx.store.roundFile(1, "verify");
    await verifyPending(ctx, file);
    const plan = await ctx.store.readJson<{ answeredBy?: Record<string, string> }>(
      file.replace(/\.json$/, "-batches.json"),
    );
    // No key a representative's own call could have names the follow-up.
    expect(plan?.answeredBy?.["F-0001"]).toMatch(/^verify-batch-.*-missing$/);
    const member = ctx.findings[1] as Finding;
    expect(member.verdict).toBe("disproved");
    member.verdict = "pending";
    member.history = member.history.filter((h) => h.verdict !== "disproved");
    await verifyPending(ctx, file);
    expect(calls).toBe(2);
    expect(member.verdict).toBe("disproved");
    expect(member.evidence).toContain(plan?.answeredBy?.["F-0001"]);
  });
});

describe("member verdicts and the intent and severity rules", () => {
  const question =
    "The README says an empty cart averages to 0; the change's test expects an error.";

  it("keeps a member that gets an intent question pending with its question", async () => {
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verify: () => ({
            ...confirmed,
            members: [
              {
                id: "F-0002",
                verdict: "intent_question",
                question,
                evidence: "The change's own test expects the error; the README says 0.",
              },
            ],
          }),
        }),
        codex: adapter("codex", {}),
      },
      (id) => emptyCart(id, 1),
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    const [rep, asked, omitted] = ctx.findings as [Finding, Finding, Finding];
    expect(rep.verdict).toBe("confirmed");
    expect(asked.verdict).toBe("pending");
    expect(asked.intentQuestion).toBe(question);
    expect(waitsForPerson(asked)).toBe(true);
    expect(omitted.verdict).toBe("confirmed");
    // A second pass doesn't give the member its representative's verdict.
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(asked.verdict).toBe("pending");
    expect(asked.intentQuestion).toBe(question);
  });

  it("applies a member's severity change only with a reason, and records it", async () => {
    const fields = { impact: "wrong_result", reach: "ordinary_sequence", kind: "product_bug" };
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verify: () => ({
            ...confirmed,
            members: [
              {
                id: "F-0002",
                verdict: "confirmed",
                evidence: "The division raises for an empty cart.",
                severityChanges: [
                  {
                    field: "impact",
                    value: "request_fails",
                    reason: "Checkout raises ZeroDivisionError and the request fails.",
                  },
                ],
              },
              {
                id: "F-0003",
                verdict: "confirmed",
                evidence: "The division raises for an empty cart.",
                severityChanges: [{ field: "reach", value: "unusual_input_or_timing", reason: "" }],
              },
            ],
          }),
        }),
        codex: adapter("codex", {}),
      },
      (id) =>
        emptyCart(id, 1).map((f) => ({
          ...f,
          severity: "P2" as const,
          severityFields: fields as Finding["severityFields"],
        })),
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    const [, changed, refused] = ctx.findings as [Finding, Finding, Finding];
    expect(changed.verdict).toBe("confirmed");
    expect(changed.severityFields?.impact).toBe("request_fails");
    expect(changed.history.at(-1)?.severityChange?.fields[0]).toMatchObject({
      field: "impact",
      to: "request_fails",
    });
    expect(refused.verdict).toBe("confirmed");
    expect(refused.severityFields?.reach).toBe("ordinary_sequence");
    expect(refused.history.at(-1)?.severityChange).toBeUndefined();
  });

  it("gives the members section the intent statement and the same rules", async () => {
    const prompts: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", { verify: memberAnswers({}, prompts) }),
        codex: adapter("codex", {}),
      },
      (id) => emptyCart(id, 1),
      { intent: { source: "owner", text: "An empty cart averages to 0." } },
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    const start = prompts[0]!.indexOf("## Other reports of the same flaw");
    const end = prompts[0]!.indexOf("\n## ", start + 1);
    const members = prompts[0]!.slice(start, end);
    expect(prompts[0]).toContain("An empty cart averages to 0.");
    expect(members).toContain("intent_question");
    expect(members).toContain("severityChanges");
    expect(members).toMatch(/tests, docstrings, or comments in the change/);
  });
});

describe("batched verification at the thorough depth (yield rules)", () => {
  const four = (id: string) => [
    finding(1, id, { title: "A nit about naming", severity: "nit" }),
    finding(2, id, { title: "A rare edge case", severity: "P3" }),
    finding(3, id, { title: "Data loss on save", severity: "P1" }),
    finding(4, id, { title: "A wrong count after undo", severity: "P3" }),
  ];
  const recorder = (calls: string[]) =>
    adapter("copilot", {
      verify: ({ prompt }) => {
        const n = /shop\/file(\d+)\.py/.exec(prompt)?.[1] ?? "?";
        calls.push(`one F-${n.padStart(4, "0")}`);
        return confirmed;
      },
      verifyBatch: ({ prompt }) => {
        const ids = [...prompt.matchAll(/^### (F-\d+)$/gm)].map((m) => m[1] as string);
        calls.push(`batch ${ids.join(",")}`);
        return { verdicts: ids.map((id) => ({ id, ...confirmed })) };
      },
    });

  it("checks a group's P3 and nit clusters in one call and a P1 alone, most important first", async () => {
    const calls: string[] = [];
    const { ctx } = await verifyRun(
      { copilot: recorder(calls), codex: adapter("codex", {}) },
      four,
      { yieldRules: {} },
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(calls).toEqual(["one F-0003", "batch F-0002,F-0004,F-0001"]);
    expect(ctx.findings.every((f) => f.verdict === "confirmed")).toBe(true);
  });

  it("checks a lone P3 in a call of its own, since a batch of one saves nothing", async () => {
    const calls: string[] = [];
    const { ctx } = await verifyRun(
      { copilot: recorder(calls), codex: adapter("codex", {}) },
      (id) => four(id).slice(1, 3),
      { yieldRules: {} },
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(calls).toEqual(["one F-0003", "one F-0002"]);
  });

  it("checks each cluster alone when the request turns the rule off", async () => {
    const calls: string[] = [];
    const { ctx } = await verifyRun(
      { copilot: recorder(calls), codex: adapter("codex", {}) },
      four,
      { yieldRules: { batchVerify: false } },
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(calls).toEqual(["one F-0003", "one F-0002", "one F-0004", "one F-0001"]);
  });

  it("gives each cluster member the verdict the batch call gave it", async () => {
    const calls: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => {
            const ids = [...prompt.matchAll(/^### (F-\d+)$/gm)].map((m) => m[1] as string);
            calls.push(`batch ${ids.join(",")}`);
            return {
              verdicts: ids.map((id) => ({
                id,
                ...confirmed,
                ...(id === "F-0001"
                  ? {
                      members: [
                        { id: "F-0002", verdict: "disproved", evidence: "Line 9 returns early." },
                      ],
                    }
                  : {}),
              })),
            };
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => [...emptyCart(id, 1), ...others(id, 4, 1)],
      { yieldRules: {} },
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(calls).toEqual(["batch F-0001,F-0004"]);
    expect(ctx.findings.map((f) => f.verdict)).toEqual([
      "confirmed",
      "disproved",
      "confirmed",
      "confirmed",
    ]);
  });
});
