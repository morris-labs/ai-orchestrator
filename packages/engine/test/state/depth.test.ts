// The `standard` depth: batched verification, its fallbacks and resume, one
// reviewer pass, and round 2 on the fixer's diff alone.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FindingInputSchema,
  RunStateSchema,
  type Finding,
  type Severity,
  type Vendor,
} from "@aio/contracts";
import { describe, expect, it } from "vitest";
import type { EngineDeps, VendorAdapter } from "../../src/core.js";
import { parsePolicyExtras } from "../../src/policy/load.js";
import {
  HIGH_EFFORT_BATCH_SIZE,
  TRIAGE_BATCH_LIMIT,
  batchEffort,
  planTriageBatches,
  planVerifyBatches,
  rootCauseDuplicates,
  splitByTokens,
} from "../../src/verify/batch.js";
import { TERSE_LIMITS } from "../../src/prompts/schema.js";
import {
  TERSE_RULE,
  batchDisproverPrompt,
  finderPrompt,
  fixerPrompt,
} from "../../src/prompts/templates.js";
import { stageSweep } from "../../src/state/prepush.js";
import { planReviews } from "../../src/state/profiles.js";
import {
  fixTargets,
  syncFloorLabels,
  triageBelowFloor,
  verifyPending,
  runFind,
  runSweep,
} from "../../src/state/steps.js";
import { RunStore } from "../../src/run/store.js";
import { makeRun, nextRunId } from "./harness.js";
import { buildSampleRepo } from "./scenario.js";
import { briefAware } from "./brief-reviewer.js";

const REFUSED = "This content was flagged for possible cybersecurity risk.";
type Handler = (request: { prompt: string; model?: string; repoPath: string }) => unknown;

/**
 * Holds each fake call until `width` calls run at once, so a test sees the
 * stage's overlap without depending on how fast the machine is. Once the
 * gate opens, later calls pass through. A stage that never reaches `width`
 * calls at once releases its calls after `HANG_GUARD_MS`, and the test's
 * assertion on `most()` then fails.
 */
function overlapGate(width: number): { hold: () => Promise<void>; most: () => number } {
  const HANG_GUARD_MS = 5000;
  let running = 0;
  let most = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    most: () => most,
    hold: async () => {
      running += 1;
      most = Math.max(most, running);
      if (running >= width) open();
      let guard: NodeJS.Timeout | undefined;
      await Promise.race([
        opened,
        new Promise<void>((resolve) => (guard = setTimeout(resolve, HANG_GUARD_MS))),
      ]);
      clearTimeout(guard);
      // Stay busy for a moment, so a stage that starts more calls than its
      // concurrency allows raises the peak above `width`.
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    },
  };
}

function adapter(vendor: Vendor, handlers: Record<string, Handler>): VendorAdapter {
  const call = (method: string) => async (request: never) => {
    // A Claude reviewer answers the brief's two calls (`briefAware`).
    const own = handlers[method];
    const handler =
      own && method === "review" ? briefAware(own as Parameters<typeof briefAware>[0]) : own;
    if (!handler) throw new Error(`Unexpected ${method} call on ${vendor}.`);
    return {
      output: await handler(request),
      model: (request as { model?: string }).model ?? vendor,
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
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

const verdict = (id: string, v: "confirmed" | "disproved" = "disproved") => ({
  id,
  verdict: v,
  verification: "code-reading",
  evidence: "The code path shows what happens with this input.",
  presentAtBase: false,
  script: null,
});

const idsIn = (prompt: string) => [...prompt.matchAll(/^### (F-\d+)$/gm)].map((m) => m[1]);

function finding(
  n: number,
  runId: string,
  patch: Partial<{ severity: Severity; reportedBy: string; groupId: string; title: string }> = {},
): Finding {
  const id = `F-${String(n).padStart(4, "0")}`;
  return FindingInputSchema.parse({
    id,
    fingerprint: id,
    severity: patch.severity ?? "P2",
    title: patch.title ?? `Unrelated problem number ${n} with word${n}`,
    file: `shop/file${n}.py`,
    lines: [1, 2],
    failureCase: `Input ${n} gives wrong output ${n * 7}.`,
    category: "correctness",
    introduced: true,
    reportedBy: patch.reportedBy ?? "codex-gpt-6-luna",
    verdict: "pending",
    evidence: "",
    runId,
    round: 1,
    groupId: patch.groupId ?? "G01",
    origin: "reviewer",
  });
}

async function verifyRun(adapters: EngineDeps["adapters"], findings: (id: string) => Finding[]) {
  const made = await makeRun({ adapters, request: { depth: "standard" } });
  const { ctx } = made;
  ctx.state.round = 1;
  ctx.findings = findings(ctx.state.id);
  await ctx.store.saveGroups([], 1);
  return made;
}

describe("batched verification", () => {
  it("checks a group's findings in one call, and asks the session for a verdict it left out", async () => {
    const calls: Array<{ prompt: string; sessionId?: string }> = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: (request) => {
            const { prompt, sessionId } = request as { prompt: string; sessionId?: string };
            calls.push({ prompt, ...(sessionId ? { sessionId } : {}) });
            return calls.length === 1
              ? { verdicts: [verdict("F-0001"), verdict("F-0002", "confirmed")] }
              : { verdicts: [verdict("F-0003", "confirmed")] };
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => [finding(1, id), finding(2, id), finding(3, id)],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(calls).toHaveLength(2);
    expect(idsIn(calls[0]?.prompt as string)).toEqual(["F-0001", "F-0002", "F-0003"]);
    expect(calls[1]?.sessionId).toBe("session");
    expect(calls[1]?.prompt).toContain("no `verdicts` entry for F-0003.");
    expect(ctx.findings.map((f) => f.verdict)).toEqual(["disproved", "confirmed", "confirmed"]);
  });

  it("takes a batch finding's verdict from a member entry, and asks again only for one that differs", async () => {
    const calls: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => {
            calls.push(prompt);
            if (calls.length > 1) return { verdicts: [verdict("F-0003")] };
            return {
              verdicts: [
                {
                  ...verdict("F-0001"),
                  members: [
                    { id: "F-0002", verdict: "confirmed", evidence: "The same path fails here." },
                    { id: "F-0003", verdict: "differs", evidence: "Another flaw." },
                  ],
                },
              ],
            };
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => [finding(1, id), finding(2, id), finding(3, id)],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("no `verdicts` entry for F-0003.");
    expect(calls[1]).not.toContain("F-0002");
    expect(ctx.findings.map((f) => f.verdict)).toEqual(["disproved", "confirmed", "disproved"]);
    expect(ctx.findings[1]?.evidence).toContain("checked this finding as another report");
    expect(ctx.findings[1]?.evidence).toContain("The same path fails here.");
  });

  it("checks a finding alone when the session still leaves it out", async () => {
    const batches: string[] = [];
    const alone: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => {
            batches.push(prompt);
            return { verdicts: batches.length === 1 ? [verdict("F-0001")] : [] };
          },
          verify: ({ prompt }) => {
            alone.push(prompt);
            const { id: _id, ...answer } = verdict("F-0002", "confirmed");
            return answer;
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => [finding(1, id), finding(2, id)],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(batches).toHaveLength(2);
    expect(alone).toHaveLength(1);
    expect(alone[0]).toContain("F-0002");
    expect(alone[0]).not.toContain("F-0001");
    expect(ctx.findings.map((f) => f.verdict)).toEqual(["disproved", "confirmed"]);
  });

  it("checks a finding with no verdict again in the next round", async () => {
    let calls = 0;
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => {
            calls += 1;
            return {
              verdicts: idsIn(prompt)
                .slice(1)
                .map((id) => verdict(id as string)),
            };
          },
          // Checked alone, the disprover can't tell.
          verify: () => ({ ...verdict("F-0001"), verdict: "unverified" }),
        }),
        codex: adapter("codex", {}),
      },
      (id) => [finding(1, id), finding(2, id)],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(ctx.findings[0]?.verdict).toBe("pending");
    // The first call and its follow-up in the same session.
    expect(calls).toBe(2);
    calls = 1;
    ctx.state.round = 2;
    await ctx.store.saveGroups([], 2);
    let second: string[] = [];
    ctx.deps.adapters.copilot = adapter("copilot", {
      verifyBatch: ({ prompt }) => {
        second = idsIn(prompt) as string[];
        return { verdicts: second.map((id) => verdict(id)) };
      },
    });
    await verifyPending(ctx, ctx.store.roundFile(2, "verify"));
    expect(calls).toBe(1);
    expect(second).toEqual(["F-0001"]);
    expect(ctx.findings[0]?.verdict).toBe("disproved");
  });

  it("partitions by reporter, so no vendor checks its own findings", async () => {
    const seen: Record<string, unknown[]> = { codex: [], copilot: [], claude: [] };
    const record = (v: Vendor) =>
      adapter(v, {
        verifyBatch: ({ prompt }) => {
          const ids = idsIn(prompt);
          (seen[v] as unknown[]).push(...ids);
          return { verdicts: ids.map((id) => verdict(id as string)) };
        },
      });
    const { ctx } = await verifyRun(
      { codex: record("codex"), copilot: record("copilot"), claude: record("claude") },
      (id) => [
        finding(1, id, { reportedBy: "codex-x" }),
        finding(2, id, { reportedBy: "copilot-x" }),
        finding(3, id, { reportedBy: "codex-x" }),
      ],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(seen.codex).toEqual(["F-0002"]);
    expect(seen.copilot).toEqual(["F-0001", "F-0003"]);
    expect(seen.claude).toEqual([]);
  });

  it("retries a refused batch through the fallback before it splits", async () => {
    const calls: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {}),
        codex: adapter("codex", {
          verifyBatch: ({ prompt, model }) => {
            calls.push(`codex:${model}`);
            if (model !== "gpt-6-luna") throw new Error(REFUSED);
            return { verdicts: idsIn(prompt).map((id) => verdict(id as string)) };
          },
        }),
      },
      (id) => [
        finding(1, id, { reportedBy: "copilot-x" }),
        finding(2, id, { reportedBy: "copilot-x" }),
      ],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(calls.at(-1)).toBe("codex:gpt-6-luna");
    expect(ctx.findings.map((f) => f.verdict)).toEqual(["disproved", "disproved"]);
  });

  it("splits a batch every model refused, so one finding can't flag the group", async () => {
    const single: string[] = [];
    const refuseAll = () => {
      throw new Error(REFUSED);
    };
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {}),
        claude: adapter("claude", {
          verifyBatch: refuseAll,
          verify: ({ prompt }) => {
            if (prompt.includes("file1.py")) throw new Error(REFUSED);
            return verdict("x");
          },
        }),
        codex: adapter("codex", {
          verifyBatch: refuseAll,
          verify: ({ prompt }) => {
            single.push(prompt);
            if (prompt.includes("file1.py")) throw new Error(REFUSED);
            return verdict("x");
          },
        }),
      },
      (id) => [
        finding(1, id, { reportedBy: "copilot-x" }),
        finding(2, id, { reportedBy: "copilot-x" }),
      ],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(single.length).toBeGreaterThanOrEqual(2);
    expect(ctx.findings[0]?.verdict).toBe("pending");
    expect(ctx.findings[0]?.followUpReason).toMatch(/cybersecurity/);
    expect(ctx.findings[1]?.verdict).toBe("disproved");
    expect(ctx.findings[1]?.followUpReason).toBeUndefined();
  });

  it("keeps split batches within the run's concurrency", async () => {
    const gate = overlapGate(2);
    const made = await makeRun({
      adapters: {
        copilot: adapter("copilot", {}),
        codex: adapter("codex", {
          verifyBatch: () => {
            throw new Error(REFUSED);
          },
          verify: async () => {
            await gate.hold();
            return verdict("x");
          },
        }),
      },
      request: { depth: "standard", concurrency: 2 },
    });
    const { ctx } = made;
    ctx.state.round = 1;
    ctx.findings = [1, 2, 3, 4, 5, 6].map((n) =>
      finding(n, ctx.state.id, { reportedBy: "copilot-x", groupId: n <= 3 ? "G01" : "G02" }),
    );
    await ctx.store.saveGroups([], 1);
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(ctx.findings.map((f) => f.verdict)).toEqual(Array(6).fill("disproved"));
    expect(gate.most()).toBe(2);
  });

  it("runs a refused batch's single calls in the stage's idle slots", async () => {
    const gate = overlapGate(4);
    const made = await makeRun({
      adapters: {
        copilot: adapter("copilot", {}),
        codex: adapter("codex", {
          verifyBatch: () => {
            throw new Error(REFUSED);
          },
          verify: async () => {
            await gate.hold();
            return verdict("x");
          },
        }),
      },
      request: { depth: "standard", concurrency: 4 },
    });
    const { ctx } = made;
    ctx.state.round = 1;
    ctx.findings = [1, 2, 3, 4].map((n) =>
      finding(n, ctx.state.id, { reportedBy: "copilot-x", groupId: "G01" }),
    );
    await ctx.store.saveGroups([], 1);
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(ctx.findings.map((f) => f.verdict)).toEqual(Array(4).fill("disproved"));
    expect(gate.most()).toBe(4);
  });

  it("flags a lone refused finding without a second round of calls", async () => {
    let batchCalls = 0;
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {}),
        codex: adapter("codex", {
          verifyBatch: () => {
            batchCalls += 1;
            throw new Error(REFUSED);
          },
        }),
      },
      (id) => [finding(1, id, { reportedBy: "copilot-x" })],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(batchCalls).toBe(2); // The call, and the small model.
    expect(ctx.findings[0]?.followUpReason).toBeTruthy();
  });

  it("answers from a saved call when verdicts were part applied before a restart", async () => {
    let calls = 0;
    const answer = {
      verifyBatch: ({ prompt }: { prompt: string }) => {
        calls += 1;
        return { verdicts: idsIn(prompt).map((id) => verdict(id as string)) };
      },
    };
    const { ctx } = await verifyRun(
      { copilot: adapter("copilot", answer), codex: adapter("codex", {}) },
      (id) => [finding(1, id), finding(2, id)],
    );
    const file = ctx.store.roundFile(1, "verify");
    await verifyPending(ctx, file);
    expect(calls).toBe(1);
    const second = ctx.findings[1] as Finding;
    second.verdict = "pending";
    second.history = second.history.filter((h) => h.verdict !== "disproved");
    await verifyPending(ctx, file);
    expect(calls).toBe(1);
    expect(second.verdict).toBe("disproved");
  });

  it("reruns a reproduction script that a batch verdict supplies", async () => {
    const script = "#!/bin/sh\nexit 1\n";
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: () => ({
            verdicts: [
              {
                ...verdict("F-0001", "confirmed"),
                script: { path: "repro.sh", interpreter: "sh", content: script },
              },
            ],
          }),
        }),
        codex: adapter("codex", {}),
      },
      (id) => [finding(1, id)],
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    const f = ctx.findings[0] as Finding;
    // The script exits 1 at the tip and at the base, so the flaw predates the change.
    expect(f.verdict).toBe("confirmed");
    expect(f.introduced).toBe(false);
    expect(f.verification).toBe("script");
    expect(f.evidence).toMatch(/Engine rerun at tip: exit 1/);
  });

  it("drops a same-root-cause duplicate from the prompt, then gives it the verdict", async () => {
    let ids: unknown[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => {
            ids = idsIn(prompt);
            return { verdicts: ids.map((id) => verdict(id as string, "confirmed")) };
          },
        }),
        codex: adapter("codex", {}),
      },
      (id) => {
        const a = finding(1, id, { title: "Parser drops the last record of the file" });
        const b = finding(2, id, {
          title: "Parser drops the last record of the file",
          severity: "P1",
        });
        return [a, { ...b, file: a.file }];
      },
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(ids).toEqual(["F-0002"]);
    expect(ctx.findings.map((f) => f.verdict)).toEqual(["confirmed", "confirmed"]);
    expect(ctx.findings[0]?.evidence).toMatch(/same root cause as F-0002/);
  });

  it("splits only on tokens, never on the number of findings", async () => {
    const many = Array.from({ length: 90 }, (_, i) => finding(i + 1, nextRunId()));
    const options = {
      vendorFor: () => "codex" as const,
      reporterFor: () => "copilot" as const,
      tokensFor: () => 10,
    };
    expect(planVerifyBatches(many, options)).toHaveLength(1);
    const big = planVerifyBatches(many, { ...options, tokensFor: () => 20_000 });
    expect(big.length).toBeGreaterThan(1);
    expect(big.flatMap((b) => b.ids)).toHaveLength(90);
  });

  it("finds no duplicate among unrelated findings", () => {
    expect(rootCauseDuplicates([finding(1, nextRunId()), finding(2, nextRunId())]).size).toBe(0);
  });

  it("keeps a thorough run on per-finding calls", async () => {
    const prompts: string[] = [];
    const made = await makeRun({
      adapters: {
        copilot: adapter("copilot", {
          verify: ({ prompt }) => {
            prompts.push(prompt);
            return verdict("x");
          },
        }),
        codex: adapter("codex", {}),
      },
      request: { depth: "thorough" },
    });
    const { ctx } = made;
    ctx.state.round = 1;
    ctx.findings = [finding(1, ctx.state.id), finding(2, ctx.state.id)];
    await ctx.store.saveGroups([], 1);
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(prompts).toHaveLength(2);
  });
});

describe("reviewer effort", () => {
  it.each([
    [{ reviewerEffort: "high" as const }, "high"],
    [{}, undefined],
  ])("passes %j to the reviewer call", async (extra, expected) => {
    const efforts: unknown[] = [];
    const { ctx } = await makeRun({
      adapters: {
        claude: adapter("claude", {
          review: (request) => {
            efforts.push((request as { effort?: unknown }).effort);
            return { findings: [], ledger: [] };
          },
        }),
      },
      request: { depth: "standard", ...extra },
    });
    ctx.state.round = 1;
    ctx.state.roles.reviewer = ["claude"];
    await runFind(ctx, [
      {
        id: "G01",
        kind: "major",
        reason: "test",
        files: ["a.ts"],
        hunks: [],
      },
    ] as never);
    expect(efforts).toEqual([expected]);
  });
  it.each([
    { vendor: "codex", model: "gpt-5.5", requested: "max", expected: "xhigh" },
    { vendor: "codex", model: "gpt-6.1-sol", requested: "max", expected: "max" },
    { vendor: "codex", model: "gpt-5-mini", requested: "minimal", expected: "minimal" },
    { vendor: "claude", model: "claude-opus-5-5", requested: "minimal", expected: "low" },
    { vendor: "claude", model: "claude-opus-5-5", requested: "max", expected: "max" },
    { vendor: "copilot", model: "gpt-5.5", requested: "high", expected: "high" },
    { vendor: "copilot", model: "auto", requested: "high", expected: undefined },
  ] as const)(
    "uses $expected effort on $vendor with $model when $requested is requested",
    async ({ vendor, model, requested, expected }) => {
      const efforts: unknown[] = [];
      const repo = buildSampleRepo();
      mkdirSync(join(repo, ".aio"), { recursive: true });
      writeFileSync(
        join(repo, ".aio", "policy.yaml"),
        `version: 1\ntierModels:\n  ${vendor}:\n    medium: "${model}"\n`,
      );
      const { ctx, events } = await makeRun({
        repo,
        adapters: {
          [vendor]: adapter(vendor, {
            review: (request) => {
              efforts.push((request as { effort?: unknown }).effort);
              return { findings: [], ledger: [] };
            },
          }),
        },
        request: { depth: "standard", reviewerEffort: requested },
      });
      ctx.state.round = 1;
      ctx.state.roles.reviewer = [vendor];
      await runFind(ctx, [
        {
          id: "G01",
          kind: "major",
          reason: "test",
          files: ["a.ts"],
          hunks: [],
        },
      ] as never);
      expect(efforts).toEqual([expected]);
      const call = events.ofType("agent.started").find((event) => event.role === "reviewer");
      expect(call?.effort).toBe(expected);
      if (expected !== requested) {
        expect(call?.tierReason).toContain(`instead of ${requested}`);
        expect(call?.tierReason).toContain(expected ?? "default effort");
      }
    },
  );
});

describe("reviewer plan at the standard depth", () => {
  const groups = [
    { id: "G01", files: ["a"], kind: "major", changedLines: 90, riskPath: false, hunks: [] },
    { id: "G02", files: ["b"], kind: "major", changedLines: 90, riskPath: false, hunks: [] },
  ] as const;

  it("gives each group one reviewer and leaves Copilot out unless named", () => {
    const tasks = planReviews(["claude", "codex", "copilot"], groups as never, "balanced", {
      depth: "standard",
    });
    expect(tasks.map((t) => t.key)).toEqual(["G01-claude", "G02-codex"]);
    expect(
      planReviews(["codex", "copilot"], groups as never, "offload", {
        depth: "standard",
        named: ["codex", "copilot"],
      }).map((t) => t.vendor),
    ).toEqual(["copilot", "codex", "codex"]);
    expect(
      planReviews(["copilot"], groups as never, "offload", { depth: "standard" }).map((t) => t.key),
    ).toEqual(["all-copilot"]);
  });

  it("keeps the thorough plan", () => {
    expect(planReviews(["codex", "claude"], groups as never, "balanced")).toHaveLength(4);
  });
});

describe("rounds at the standard depth", () => {
  const raw = (file: string, line: number) => ({
    severity: "P1",
    title: `Bug in ${file}`,
    file,
    lines: [line, line],
    failure_case: "Input breaks it.",
    category: "correctness",
    introduced: true,
  });

  it("reviews the fixer's diff alone in round 2, and stops clean after it", async () => {
    const reviews: string[] = [];
    const continued: string[] = [];
    let repo = "";
    const review: Handler = ({ prompt }) => {
      reviews.push(prompt);
      return { findings: reviews.length === 1 ? [raw("shop/cart.py", 1)] : [], ledger: [] };
    };
    const made = await makeRun({
      adapters: {
        codex: adapter("codex", {
          review,
          continueReview: ({ prompt }) => {
            continued.push(prompt);
            return { findings: [], ledger: [] };
          },
          confirm: () => ({ incomplete: [], findings: [] }),
          sweep: () => ({ findings: [] }),
        }),
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => ({
            verdicts: idsIn(prompt).map((id) => verdict(id as string, "confirmed")),
          }),
        }),
        claude: adapter("claude", {
          fix: () => {
            writeFileSync(join(repo, "fix_marker.py"), "FIXED_BY_THE_FIXER = 1\n");
            execFileSync("git", ["add", "fix_marker.py"], { cwd: repo });
            execFileSync("git", ["commit", "-qm", "Fix F-0001"], { cwd: repo });
            return { fixed: ["F-0001"], notFixed: [], summary: "" };
          },
        }),
      },
      request: { depth: "standard" },
    });
    repo = made.repo;
    const { run, ctx } = made;
    await run.start();
    const state = await run.settled();
    expect(state.error).toBeUndefined();
    expect(state.stopReason).toBe("clean");
    expect(ctx.round).toBe(2);
    expect(continued).toEqual([]);
    // Every reviewer call of round 2 reads only the fix, and one has it.
    const second = reviews.filter((p) => p.includes("in round 2"));
    expect(second.length).toBeGreaterThan(0);
    expect(second.join("\n")).toContain("FIXED_BY_THE_FIXER");
    expect(second.join("\n")).toContain("only what the fixer changed");
    expect(second.join("\n")).not.toContain("diff --git a/shop/cart.py");
    // The standard depth uses the checklist template by default.
    expect(reviews[0]).toContain("## Checklist");
  });

  it("stops after one round when round 1 confirms nothing", async () => {
    const made = await makeRun({
      adapters: {
        codex: adapter("codex", { review: () => ({ findings: [], ledger: [] }) }),
        copilot: adapter("copilot", {}),
        claude: adapter("claude", {}),
      },
      request: { depth: "standard" },
    });
    await made.run.start();
    const state = await made.run.settled();
    expect(state.stopReason).toBe("clean");
    expect(made.ctx.round).toBe(1);
  });

  it("spends no reviewer call in round 2 when no fix changed anything", async () => {
    const reviews: string[] = [];
    const made = await makeRun({
      adapters: {
        codex: adapter("codex", {
          review: ({ prompt }) => {
            reviews.push(prompt);
            return { findings: [raw("shop/cart.py", 1)], ledger: [] };
          },
          sweep: () => ({ findings: [] }),
        }),
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => ({
            verdicts: idsIn(prompt).map((id) => verdict(id as string, "confirmed")),
          }),
        }),
        claude: adapter("claude", {}),
      },
      request: { depth: "standard", readOnly: true },
    });
    await made.run.start();
    const state = await made.run.settled();
    expect(state.error).toBeUndefined();
    expect(made.ctx.round).toBe(1);
    expect(reviews.length).toBeGreaterThan(0);
    expect(reviews.filter((p) => p.includes("in round 2"))).toEqual([]);
  });

  it("uses the small Codex model for a disprover on a docs-only group", async () => {
    const models: unknown[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {}),
        codex: adapter("codex", {
          verifyBatch: ({ prompt, model }) => {
            models.push(model);
            return { verdicts: idsIn(prompt).map((id) => verdict(id as string)) };
          },
        }),
      },
      (id) => [{ ...finding(1, id, { reportedBy: "copilot-x" }), file: "docs/a.md" }],
    );
    await ctx.store.saveGroups(
      [
        {
          id: "G01",
          files: ["docs/a.md"],
          kind: "minor",
          changedLines: 2,
          riskPath: false,
          hunks: [],
          tier: "small",
          tierReason: "docs",
        },
      ],
      1,
    );
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(models).toEqual(["gpt-6-luna"]);
  });

  it("lets an explicit round cap and continuation cap override the depth", async () => {
    const { ctx } = await makeRun({
      adapters: { codex: adapter("codex", {}) },
      request: { depth: "standard", roundCap: 5, continuationCap: 2, verifyFloor: "P3" },
    });
    expect(ctx.state.request).toMatchObject({ roundCap: 5, continuationCap: 2, verifyFloor: "P3" });
  });
});

describe("runs that predate depths", () => {
  it("loads a stored run with no depth, which keeps the thorough behavior", async () => {
    const { ctx } = await makeRun({ adapters: { codex: adapter("codex", {}) } });
    const { depth: _depth, ...request } = ctx.state.request;
    const stored = RunStateSchema.parse({ ...ctx.state, request });
    expect(stored.request.depth).toBeUndefined();
    const store = new RunStore(ctx.store.projectRoot, ctx.state.id);
    await store.saveState(stored);
    expect((await store.loadState())?.request.depth).toBeUndefined();
  });
});

describe("the policy's group size limit", () => {
  it("counts as named only when the file names it", () => {
    expect(parsePolicyExtras("version: 1\n").groupSizeLimit).toBeNull();
    expect(parsePolicyExtras("version: 1\ngroupSizeLimit: 77\n").groupSizeLimit).toBe(77);
  });
});

describe("batch disprover effort", () => {
  const efforts = async (vendor: Vendor, count: number) => {
    const seen: unknown[] = [];
    const other: Vendor = vendor === "codex" ? "copilot" : "codex";
    const made = await makeRun({
      adapters: {
        [vendor]: adapter(vendor, {
          verifyBatch: (request) => {
            seen.push((request as { effort?: unknown }).effort);
            return { verdicts: idsIn(request.prompt).map((id) => verdict(id as string)) };
          },
        }),
        [other]: adapter(other, {}),
      },
      request: { depth: "standard", roles: { disprover: vendor } },
    });
    const { ctx } = made;
    ctx.state.round = 1;
    ctx.state.roles.disprover = vendor;
    ctx.findings = Array.from({ length: count }, (_, i) =>
      finding(i + 1, ctx.state.id, {
        reportedBy: `${other}-model`,
        title: `Problem ${i} about word${i}`,
      }),
    );
    await ctx.store.saveGroups([], 1);
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    return seen;
  };

  it("picks medium, then high from the named size", () => {
    expect(batchEffort(1)).toBe("medium");
    expect(batchEffort(HIGH_EFFORT_BATCH_SIZE - 1)).toBe("medium");
    expect(batchEffort(HIGH_EFFORT_BATCH_SIZE)).toBe("high");
  });

  it("sends the effort to Codex and leaves it off for Copilot", async () => {
    expect(await efforts("codex", 2)).toEqual(["medium"]);
    expect(await efforts("codex", HIGH_EFFORT_BATCH_SIZE)).toEqual(["high"]);
    expect(await efforts("copilot", 2)).toEqual([undefined]);
  });
});

describe("compact prompts at the standard depth", () => {
  const range = { repoPath: "/repo", baseSha: "b", tipSha: "t", tipRef: "main" };

  it("sends a disprover only what it needs, with field limits", () => {
    const f = { ...finding(1, nextRunId()), evidence: "EVIDENCE_FROM_EARLIER" };
    const prompt = batchDisproverPrompt({
      range,
      findings: [f],
      scratchDir: "/s",
      baseWorktree: "/b",
      policySection: "",
    });
    expect(prompt).toContain("P2 shop/file1.py:1-2");
    expect(prompt).not.toContain("Category:");
    expect(prompt).not.toContain("EVIDENCE_FROM_EARLIER");
    expect(prompt).toContain(`Max ${TERSE_LIMITS.evidence} chars`);
    expect(prompt).toContain(TERSE_RULE);
    expect(prompt).toContain("`unverified`");
  });

  it("is shorter than the thorough prompt, for a reviewer and a fixer", () => {
    const f = finding(1, nextRunId());
    const finder = {
      range,
      round: 1,
      groupId: "G01",
      files: ["a.py"],
      hunks: [],
      diff: "",
      focusAreas: null,
      findingsLog: [],
      policySection: "",
    };
    const terse = finderPrompt({ ...finder, standard: true });
    expect(terse.length).toBeLessThan(finderPrompt(finder).length * 0.7);
    expect(terse).toContain(`Max ${TERSE_LIMITS.title} chars`);
    const fixer = { range, findings: [f], policySection: "" };
    const fixPrompt = fixerPrompt({ ...fixer, standard: true });
    expect(fixPrompt.length).toBeLessThan(fixerPrompt(fixer).length);
    expect(fixPrompt).toContain(f.failureCase);
  });

  it("keeps a thorough prompt's full text", () => {
    const prompt = fixerPrompt({ range, findings: [finding(1, nextRunId())], policySection: "" });
    expect(prompt).not.toContain(TERSE_RULE);
    expect(prompt).toContain("Failure case:");
  });
});

describe("P3 triage", () => {
  const p3s = (runId: string) => [
    finding(1, runId, { severity: "P3" }),
    finding(2, runId, { severity: "P3", title: "Second unrelated claim" }),
    finding(3, runId, { severity: "nit", title: "A nit with no claim" }),
  ];
  const pick = (id: string, v = "confirmed") => ({ ...verdict(id), verdict: v });

  it("sends the selected P3 to the fixer, confirms the selected nit as a nit, and keeps the rest labeled", async () => {
    const prompts: string[] = [];
    const seen: unknown[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: (request) => {
            prompts.push(request.prompt);
            seen.push(request.model);
            return {
              verdicts: [
                pick("F-0001", "disproved"),
                pick("F-0002"),
                pick("F-0003"),
                pick("F-9999"),
              ],
            };
          },
        }),
        codex: adapter("codex", {}),
      },
      p3s,
    );
    ctx.state.roles.disprover = "copilot";
    await syncFloorLabels(ctx);
    expect(await triageBelowFloor(ctx)).toBe(1);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("F-0001");
    expect(prompts[0]).toContain("F-0003");
    const [first, second, nit] = ctx.findings;
    expect(second).toMatchObject({ verdict: "confirmed", verification: "code-reading" });
    expect(second?.floorBypassReason).toBeDefined();
    expect(second?.unverifiedReason).toBeUndefined();
    expect(second?.fixHeldReason).toBeUndefined();
    expect(fixTargets(ctx).map((f) => f.id)).toEqual(["F-0002"]);
    expect(first).toMatchObject({
      verdict: "pending",
      unverifiedReason: "triage_declined",
      triageDecline: { basis: "cannot_happen" },
    });
    expect(nit).toMatchObject({ verdict: "confirmed", severity: "nit" });
    expect(nit?.unverifiedReason).toBeUndefined();
    expect(ctx.state.notices?.join(" ")).toContain("read 2 P3 findings and 1 nit");
    expect(ctx.state.notices?.join(" ")).toContain("sent 1 to the fixer; it confirmed 1 as a nit.");
    // A finding it read isn't asked about again.
    await triageBelowFloor(ctx);
    expect(prompts).toHaveLength(1);
  });

  it("reuses a saved call when the stage resumes", async () => {
    let calls = 0;
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: () => {
            calls += 1;
            return {
              verdicts: [pick("F-0001"), pick("F-0002", "disproved"), pick("F-0003", "disproved")],
            };
          },
        }),
        codex: adapter("codex", {}),
      },
      p3s,
    );
    ctx.state.roles.disprover = "copilot";
    await triageBelowFloor(ctx);
    // A crash before the engine state saved: the finding reverts, the call stays.
    ctx.eng.triaged = [];
    const first = ctx.findings[0] as Finding;
    first.verdict = "pending";
    delete first.floorBypassReason;
    await triageBelowFloor(ctx);
    expect(calls).toBe(1);
    expect(first.verdict).toBe("confirmed");
  });

  it("leaves the labels when the call fails, and doesn't fail the run", async () => {
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: () => {
            throw new Error("The vendor call broke.");
          },
        }),
        codex: adapter("codex", {}),
      },
      p3s,
    );
    ctx.state.roles.disprover = "copilot";
    await syncFloorLabels(ctx);
    expect(await triageBelowFloor(ctx)).toBe(0);
    expect(ctx.findings[0]).toMatchObject({
      verdict: "pending",
      unverifiedReason: "below_verify_floor",
    });
    expect(fixTargets(ctx)).toEqual([]);
  });

  it("moves a refused call through the fallback", async () => {
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: () => {
            throw new Error(REFUSED);
          },
        }),
        codex: adapter("codex", {}),
        claude: adapter("claude", {
          verifyBatch: () => ({ verdicts: [pick("F-0001"), pick("F-0002", "disproved")] }),
        }),
      },
      p3s,
    );
    ctx.state.roles.disprover = "copilot";
    expect(await triageBelowFloor(ctx)).toBe(1);
    expect(ctx.state.notices?.join(" ")).toContain("Claude answered for the P3 triage");
  });

  it("skips a thorough run and a read-only run", async () => {
    const thorough = await makeRun({
      adapters: { codex: adapter("codex", {}), copilot: adapter("copilot", {}) },
      request: { depth: "thorough", verifyFloor: "P2" },
    });
    thorough.ctx.findings = p3s(thorough.ctx.state.id);
    expect(await triageBelowFloor(thorough.ctx)).toBe(0);
    expect(thorough.ctx.state.notices ?? []).toEqual([]);
    const readOnly = await verifyRun(
      { codex: adapter("codex", {}), copilot: adapter("copilot", {}) },
      p3s,
    );
    readOnly.ctx.state.request.readOnly = true;
    expect(await triageBelowFloor(readOnly.ctx)).toBe(0);
  });

  it("selects real P3 findings in a read-only run under the checklist template", async () => {
    const prompts: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: (request) => {
            prompts.push(request.prompt);
            return {
              verdicts: [pick("F-0001", "disproved"), pick("F-0002"), pick("F-0003", "disproved")],
            };
          },
        }),
        codex: adapter("codex", {}),
      },
      p3s,
    );
    ctx.state.roles.disprover = "copilot";
    ctx.state.request.readOnly = true;
    ctx.state.request.finderTemplate = "checklist";
    await syncFloorLabels(ctx);
    expect(await triageBelowFloor(ctx)).toBe(1);
    expect(prompts).toHaveLength(1);
    expect(ctx.findings[1]).toMatchObject({ verdict: "confirmed" });
    expect(ctx.findings[0]).toMatchObject({
      verdict: "pending",
      unverifiedReason: "triage_declined",
    });
    const notices = ctx.state.notices?.join(" ") ?? "";
    expect(notices).toContain("selected 1 as real");
    expect(notices).not.toContain("fixer");
  });

  it("fixes a selected P3 in a whole run with nothing above the floor", async () => {
    const fixed: string[] = [];
    let repo = "";
    let reviews = 0;
    const triage: Handler = ({ prompt }) => ({
      verdicts: [...prompt.matchAll(/^- (F-\d+) /gm)].map((m) => pick(m[1] as string)),
    });
    const made = await makeRun({
      adapters: {
        codex: adapter("codex", {
          review: () => {
            reviews += 1;
            return {
              findings:
                reviews === 1
                  ? [
                      {
                        severity: "P3",
                        title: "A small flaw in the cart",
                        file: "shop/cart.py",
                        lines: [1, 2],
                        failure_case: "Empty cart > wrong total",
                        category: "correctness",
                        introduced: true,
                      },
                    ]
                  : [],
              ledger: [],
            };
          },
          continueReview: () => ({ findings: [], ledger: [] }),
          confirm: () => ({ incomplete: [], findings: [] }),
          sweep: () => ({ findings: [] }),
          verifyBatch: triage,
        }),
        copilot: adapter("copilot", { verifyBatch: triage }),
        claude: adapter("claude", {
          verifyBatch: triage,
          fix: ({ prompt }) => {
            fixed.push(prompt);
            writeFileSync(join(repo, "fix_marker.py"), "FIXED = 1\n");
            execFileSync("git", ["add", "fix_marker.py"], { cwd: repo });
            execFileSync("git", ["commit", "-qm", "Fix F-0001"], { cwd: repo });
            return { fixed: ["F-0001"], notFixed: [], summary: "" };
          },
        }),
      },
      request: { depth: "standard" },
    });
    repo = made.repo;
    await made.run.start();
    const state = await made.run.settled();
    expect(state.error).toBeUndefined();
    expect(fixed).toHaveLength(1);
    expect(state.notices?.join(" ")).toContain("sent 1 to the fixer");
  });

  it("asks again for findings an answer left out, in the session and then afresh, and records the rest", async () => {
    const calls: Array<{ prompt: string; sessionId?: string }> = [];
    const answers = [
      { verdicts: [pick("F-0001")] },
      { verdicts: [pick("F-0002", "disproved")] },
      { verdicts: [] },
    ];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: (request) => {
            const { prompt, sessionId } = request as { prompt: string; sessionId?: string };
            calls.push({ prompt, ...(sessionId ? { sessionId } : {}) });
            return answers[calls.length - 1] ?? { verdicts: [] };
          },
        }),
        codex: adapter("codex", {}),
      },
      (runId) => [1, 2, 3].map((n) => finding(n, runId, { severity: "P3", title: `Claim ${n}` })),
    );
    ctx.state.roles.disprover = "copilot";
    await syncFloorLabels(ctx);
    expect(await triageBelowFloor(ctx)).toBe(1);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.prompt).toMatch(/a `verdicts` entry for every finding/);
    // The follow-up resumes the session and names only the missing findings.
    expect(calls[1]?.sessionId).toBe("session");
    expect(calls[1]?.prompt).toContain("F-0002, F-0003");
    expect(calls[1]?.prompt).not.toContain("F-0001");
    // The fresh call reads only the finding still missing.
    expect(calls[2]?.sessionId).toBeUndefined();
    expect(calls[2]?.prompt).toContain("F-0003");
    expect(calls[2]?.prompt).not.toMatch(/F-0001|F-0002/);
    expect(ctx.findings.map((f) => f.verdict)).toEqual(["confirmed", "pending", "pending"]);
    const notices = ctx.state.notices?.join(" ") ?? "";
    expect(notices).toContain(
      "The triage answers left out 1 finding even after a follow-up in the same session and a fresh call: F-0003.",
    );
    expect(notices).not.toMatch(/left out.*F-0002/);
  });

  it("counts a finding that an answer covers as a member as answered", async () => {
    const prompts: string[] = [];
    const { ctx } = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => {
            prompts.push(prompt);
            return {
              verdicts: [
                {
                  ...pick("F-0001"),
                  members: [
                    { id: "F-0002", verdict: "confirmed", evidence: "The same two-digit year." },
                    { id: "F-0003", verdict: "disproved", evidence: "Not worth fixing." },
                  ],
                },
              ],
            };
          },
        }),
        codex: adapter("codex", {}),
      },
      (runId) => [1, 2, 3].map((n) => finding(n, runId, { severity: "P3", title: `Claim ${n}` })),
    );
    ctx.state.roles.disprover = "copilot";
    await syncFloorLabels(ctx);
    expect(await triageBelowFloor(ctx)).toBe(2);
    expect(prompts).toHaveLength(1);
    expect(ctx.findings.map((f) => f.verdict)).toEqual(["confirmed", "confirmed", "pending"]);
    expect(ctx.findings[1]?.floorBypassReason).toBeDefined();
    expect(ctx.findings[1]?.evidence).toContain("The same two-digit year.");
    expect(ctx.state.notices?.join(" ") ?? "").not.toContain("left out");
  });

  it("caps a triage batch at TRIAGE_BATCH_LIMIT findings, in parts of even size", () => {
    expect(TRIAGE_BATCH_LIMIT).toBe(8);
    const ids = Array.from({ length: 22 }, (_, i) => i);
    const parts = planTriageBatches(ids, () => 10);
    expect(parts.map((p) => p.length)).toEqual([8, 7, 7]);
    expect(parts.flat()).toEqual(ids);
    expect(planTriageBatches([1, 2, 3], () => 10)).toEqual([[1, 2, 3]]);
    // The token limit still splits first.
    expect(planTriageBatches([1, 2, 3], () => 600, 1100)).toEqual([[1], [2], [3]]);
  });

  it("splits only by token size", () => {
    const parts = splitByTokens([1, 2, 3], () => 600, 1100);
    expect(parts).toEqual([[1], [2], [3]]);
    expect(splitByTokens([1, 2, 3], () => 1, 10_000)).toEqual([[1, 2, 3]]);
  });
});

describe("the sweep stage", () => {
  /** The finding ids a triage prompt lists. */
  const listed = (prompt: string) =>
    [...prompt.matchAll(/^- (F-\d+) /gm)].map((m) => m[1] as string);

  /**
   * A `standard` run at the P2 floor whose triage call selects every finding
   * it reads, and whose sweeper reports `found(n)` on its `n`th call.
   */
  async function sweepStageRun(
    findings: (runId: string) => Finding[],
    found: (n: number) => unknown[] = () => [],
  ) {
    const triaged: string[][] = [];
    const sweeps: string[] = [];
    const made = await verifyRun(
      {
        copilot: adapter("copilot", {
          verifyBatch: ({ prompt }) => {
            const read = listed(prompt);
            triaged.push(read);
            return { verdicts: read.map((id) => ({ ...verdict(id), verdict: "confirmed" })) };
          },
        }),
        codex: adapter("codex", {
          sweep: ({ prompt }) => {
            sweeps.push(prompt);
            return { findings: found(sweeps.length) };
          },
        }),
      },
      findings,
    );
    made.ctx.state.roles.disprover = "copilot";
    made.ctx.state.roles.reviewer = ["codex"];
    // The seeded findings take the first ids, as if the engine had made them.
    made.ctx.eng.counters.finding = made.ctx.findings.length;
    return { ...made, triaged, sweeps };
  }

  it("takes a P3 product bug that triage confirms in this round as a pattern", async () => {
    const title = "The selected mark vanishes in high contrast mode";
    const { ctx, sweeps } = await sweepStageRun((runId) => [
      finding(1, runId, { severity: "P3", title }),
    ]);
    await stageSweep(ctx);
    expect(ctx.findings[0]).toMatchObject({ verdict: "confirmed", severity: "P3" });
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]).toContain(title);
  });

  it("never takes a nit that triage confirms as a pattern", async () => {
    const p3 = "The selected mark vanishes in high contrast mode";
    const nit = "The label has a stray space";
    const { ctx, sweeps } = await sweepStageRun((runId) => [
      finding(1, runId, { severity: "P3", title: p3 }),
      finding(2, runId, { severity: "nit", title: nit }),
    ]);
    await stageSweep(ctx);
    expect(ctx.findings[1]).toMatchObject({ verdict: "confirmed", severity: "nit" });
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]).toContain(p3);
    expect(sweeps[0]).not.toContain(nit);
  });

  it("skips the sweep when triage confirms only a nit", async () => {
    const { ctx, sweeps } = await sweepStageRun((runId) => [
      finding(1, runId, { severity: "nit", title: "The label has a stray space" }),
    ]);
    expect(await stageSweep(ctx)).toBeNull();
    expect(ctx.findings[0]).toMatchObject({ verdict: "confirmed", severity: "nit" });
    expect(sweeps).toHaveLength(0);
  });

  it("keeps a nit that triage confirms out of the patterns when the request turns the yield rule off", async () => {
    const p3 = "The selected mark vanishes in high contrast mode";
    const nit = "The label has a stray space";
    const { ctx, sweeps } = await sweepStageRun((runId) => [
      finding(1, runId, { severity: "P3", title: p3 }),
      finding(2, runId, { severity: "nit", title: nit }),
    ]);
    ctx.state.request.yieldRules = { sweep: false };
    await stageSweep(ctx);
    expect(ctx.findings[1]).toMatchObject({ verdict: "confirmed", severity: "nit" });
    expect(sweeps).toHaveLength(1);
    expect(sweeps[0]).toContain(p3);
    expect(sweeps[0]).not.toContain(nit);
  });

  /** A P3 instance of the pattern in another file, as the sweeper reports it. */
  const instance = {
    severity: "P3",
    title: "The selected mark vanishes in high contrast mode in the cart",
    file: "shop/cart.py",
    lines: [1, 2],
    failure_case: "High contrast mode > no selected mark",
    category: "correctness",
    introduced: true,
  };

  /** A run with one P3 pattern, whose sweeper finds one more P3 instance. */
  const withInstance = () =>
    sweepStageRun(
      (runId) => [
        finding(1, runId, {
          severity: "P3",
          title: "The selected mark vanishes in high contrast mode",
        }),
      ],
      () => [instance],
    );

  it("triages the P3 findings that the sweep creates in a second call", async () => {
    const { ctx, sweeps, triaged } = await withInstance();
    const sweep = await stageSweep(ctx);
    expect(sweeps).toHaveLength(1);
    expect(sweep?.created).toHaveLength(1);
    const created = ctx.findingById(sweep?.created[0] as string) as Finding;
    expect(created).toMatchObject({ severity: "P3", verdict: "confirmed" });
    expect(triaged).toEqual([["F-0001"], [created.id]]);
    expect(fixTargets(ctx).map((f) => f.id)).toEqual(["F-0001", created.id]);
    const notices = (ctx.state.notices ?? []).filter((n) => n.startsWith("A triage call read"));
    expect(notices).toEqual([
      "A triage call read 1 P3 finding below the verification floor and sent 1 to the fixer.",
      "A triage call read 1 P3 finding from the sweep below the verification floor and sent 1 to the fixer.",
    ]);
  });

  it("repeats no call when it resumes after a crash in the second triage pass", async () => {
    const { ctx, sweeps, triaged } = await withInstance();
    const sweep = await stageSweep(ctx);
    const notices = [...(ctx.state.notices ?? [])];
    // A crash before the engine state saved: the second pass's finding
    // reverts, and the saved calls stay.
    ctx.eng.triaged = ["F-0001"];
    const created = ctx.findingById(sweep?.created[0] as string) as Finding;
    created.verdict = "pending";
    delete created.floorBypassReason;
    expect(await stageSweep(ctx)).toEqual(sweep);
    expect(sweeps).toHaveLength(1);
    expect(triaged).toHaveLength(2);
    expect(created.verdict).toBe("confirmed");
    expect(ctx.state.notices).toEqual(notices);
  });

  it("runs the sweep and the second pass when it resumes after the first triage pass", async () => {
    const { ctx, sweeps, triaged } = await withInstance();
    // The first pass finished before a crash.
    await triageBelowFloor(ctx, "triage");
    expect(triaged).toHaveLength(1);
    const sweep = await stageSweep(ctx);
    expect(sweeps).toHaveLength(1);
    expect(triaged).toEqual([["F-0001"], [sweep?.created[0]]]);
    expect(ctx.findingById(sweep?.created[0] as string)?.verdict).toBe("confirmed");
  });

  it("replays a sweep stage that an older engine saved with triage after the sweep", async () => {
    const { ctx, sweeps, triaged } = await withInstance();
    // The older order: the sweep, its verification, and then one triage call.
    expect(await runSweep(ctx, [])).toBeNull();
    await verifyPending(ctx, ctx.store.roundFile(1, "sweep-verify"));
    await triageBelowFloor(ctx);
    const notices = [...(ctx.state.notices ?? [])];
    expect(await stageSweep(ctx)).toBeNull();
    expect(sweeps).toHaveLength(0);
    expect(triaged).toEqual([["F-0001"]]);
    expect(ctx.state.notices).toEqual(notices);
  });

  it("replays the triage call of a sweep finding that an older engine made before a crash", async () => {
    const { ctx, sweeps, triaged } = await sweepStageRun(
      (runId) => [finding(1, runId, { title: "The selected mark vanishes in high contrast mode" })],
      () => [instance],
    );
    const pattern = ctx.findings[0] as Finding;
    await ctx.setVerdict(pattern, "confirmed", { kind: "agent", vendor: "copilot" }, "Seen.");
    // The older order: the sweep and its verification, then one triage call
    // under the first pass's name, whose plan holds the sweep's finding.
    const sweep = await runSweep(ctx, []);
    const created = ctx.findingById(sweep?.created[0] as string) as Finding;
    await verifyPending(ctx, ctx.store.roundFile(1, "sweep-verify"));
    await ctx.store.writeJson(ctx.store.roundFile(1, "triage"), {
      batches: [[created.id]],
      nits: [],
    });
    await triageBelowFloor(ctx, "triage");
    expect(triaged).toEqual([[created.id]]);
    // A crash before the engine state saved: the finding reverts, the call stays.
    ctx.eng.triaged = [];
    created.verdict = "pending";
    delete created.floorBypassReason;
    expect(await stageSweep(ctx)).toEqual(sweep);
    expect(sweeps).toHaveLength(1);
    expect(triaged).toEqual([[created.id]]);
    expect(created.verdict).toBe("confirmed");
  });
});
