// Severity computed from structured fields, field changes that need a
// reason, and the owner's intent: intent questions wait for a person.
import { FindingInputSchema, type Finding, type SeverityFields, type Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import type { EngineDeps, VendorAdapter } from "../../src/core.js";
import type { GitHubClient, PrInfo } from "../../src/postpush/github.js";
import { resolveRunIntent } from "../../src/state/intent.js";
import { openFindings } from "../../src/state/prepush.js";
import { verifyCandidates, verifyPending } from "../../src/state/steps.js";
import { makeRun } from "./harness.js";

type Handler = (request: { prompt: string; model?: string; repoPath: string }) => unknown;

function adapter(vendor: Vendor, handlers: Record<string, Handler>): VendorAdapter {
  const call = (method: string) => async (request: never) => {
    const handler = handlers[method];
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

const UNDO_500: SeverityFields = {
  impact: "request_fails",
  reach: "ordinary_sequence",
  kind: "product_bug",
};

function finding(n: number, runId: string, fields: SeverityFields | null): Finding {
  const id = `F-${String(n).padStart(4, "0")}`;
  return FindingInputSchema.parse({
    id,
    fingerprint: id,
    severity: "P2",
    ...(fields ? { severityFields: fields } : {}),
    title: `Undo after an edit returns 500, case ${n}`,
    file: `shop/undo${n}.py`,
    lines: [1, 2],
    failureCase: "Complete a chore, edit it, then Undo: the insert breaks UNIQUE.",
    category: "correctness",
    introduced: true,
    reportedBy: "codex-gpt-6-luna",
    verdict: "pending",
    runId,
    round: 1,
    groupId: "G01",
    origin: "reviewer",
  });
}

const answer = (id: string, extra: Record<string, unknown>) => ({
  id,
  verdict: "confirmed",
  verification: "code-reading",
  evidence: "undo.py:98 inserts the closed occurrence after the edit opened another.",
  presentAtBase: false,
  script: null,
  ...extra,
});

async function verifyWith(
  verdicts: (prompt: string) => unknown[],
  findings: (runId: string) => Finding[],
  request: Record<string, unknown> = {},
) {
  const prompts: string[] = [];
  const adapters: EngineDeps["adapters"] = {
    copilot: adapter("copilot", {
      verifyBatch: ({ prompt }) => {
        prompts.push(prompt);
        return { verdicts: verdicts(prompt) };
      },
    }),
    codex: adapter("codex", {}),
  };
  const made = await makeRun({ adapters, request: { depth: "standard", ...request } });
  const { ctx } = made;
  ctx.state.round = 1;
  ctx.findings = findings(ctx.state.id);
  await ctx.store.saveGroups([], 1);
  await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
  return { ctx, prompts };
}

describe("a disprover's severity field changes", () => {
  it("recompute the label and keep each change with its reason in the history", async () => {
    const { ctx } = await verifyWith(
      () => [
        answer("F-0001", {
          severityChanges: [
            {
              field: "reach",
              value: "unusual_input_or_timing",
              reason: "Only a clock step backwards reaches the insert.",
            },
          ],
        }),
      ],
      (id) => [finding(1, id, UNDO_500)],
    );
    const f = ctx.findings[0]!;
    expect(f.verdict).toBe("confirmed");
    expect(f.severity).toBe("P3");
    expect(f.severityFields?.reach).toBe("unusual_input_or_timing");
    expect(f.history.at(-1)?.severityChange).toEqual({
      from: "P2",
      to: "P3",
      fields: [
        {
          field: "reach",
          from: "ordinary_sequence",
          to: "unusual_input_or_timing",
          reason: "Only a clock step backwards reaches the insert.",
        },
      ],
    });
    expect(f.evidence).toMatch(/reach from ordinary_sequence to unusual_input_or_timing/);
  });

  it("don't apply without a reason, and the evidence says why", async () => {
    const { ctx } = await verifyWith(
      () => [
        answer("F-0001", {
          severityChanges: [{ field: "reach", value: "unusual_input_or_timing", reason: "" }],
        }),
      ],
      (id) => [finding(1, id, UNDO_500)],
    );
    const f = ctx.findings[0]!;
    expect(f.severity).toBe("P2");
    expect(f.severityFields).toEqual(UNDO_500);
    expect(f.history.at(-1)?.severityChange).toBeUndefined();
    expect(f.evidence).toMatch(/didn't apply.*no reason/);
  });

  it("can't set a label directly on a finding with fields", async () => {
    const { ctx } = await verifyWith(
      () => [answer("F-0001", { severity: "P3" })],
      (id) => [finding(1, id, UNDO_500)],
    );
    expect(ctx.findings[0]?.severity).toBe("P2");
  });

  it("still rerank a finding without fields by label, such as an imported comment", async () => {
    const { ctx } = await verifyWith(
      () => [answer("F-0001", { severity: "P3" })],
      (id) => [finding(1, id, null)],
    );
    const f = ctx.findings[0]!;
    expect(f.severity).toBe("P3");
    expect(f.history.at(-1)?.severityChange).toEqual({ from: "P2", to: "P3", fields: [] });
  });
});

describe("an intent question", () => {
  const question =
    "The brief says the schedule counts N days from the last completion; the code and its own tests count from today. Which is meant?";

  it("leaves the finding pending for a person, never disproved", async () => {
    const { ctx } = await verifyWith(
      () => [answer("F-0001", { verdict: "intent_question", question })],
      (id) => [finding(1, id, UNDO_500)],
      { intent: { source: "owner", text: "The schedule counts N days from the last completion." } },
    );
    const f = ctx.findings[0]!;
    expect(f.verdict).toBe("pending");
    expect(f.intentQuestion).toBe(question);
    expect(f.history.at(-1)).toMatchObject({
      verdict: "pending",
      actor: { kind: "agent", role: "disprover" },
      evidence: expect.stringContaining(question),
    });
    // It doesn't hold the run open, and no later round sends it to a disprover.
    expect(openFindings(ctx)).toEqual([]);
    expect(await verifyCandidates(ctx)).toEqual([]);
  });

  it("without a question counts as unverified, so the finding is checked again", async () => {
    const { ctx } = await verifyWith(
      () => [answer("F-0001", { verdict: "intent_question" })],
      (id) => [finding(1, id, UNDO_500)],
    );
    const f = ctx.findings[0]!;
    expect(f.verdict).toBe("pending");
    expect(f.intentQuestion).toBeUndefined();
    expect(await verifyCandidates(ctx)).toHaveLength(1);
  });
});

describe("the owner's intent in the disprover prompt", () => {
  it("comes first among the sources, above the change's own tests and comments", async () => {
    const { prompts } = await verifyWith(
      (prompt) => [...prompt.matchAll(/^### (F-\d+)$/gm)].map((m) => answer(m[1]!, {})),
      (id) => [finding(1, id, UNDO_500)],
      { intent: { source: "owner", text: "The schedule counts N days from the last completion." } },
    );
    const prompt = prompts[0]!;
    expect(prompt).toContain("## Intent");
    expect(prompt).toContain("The schedule counts N days from the last completion.");
    expect(prompt).toMatch(
      /tests and comments written in the same change are never evidence of intent/i,
    );
    expect(prompt).toContain("intent_question");
  });

  it("says the run has no statement of intent when the request has none", async () => {
    const { prompts } = await verifyWith(
      (prompt) => [...prompt.matchAll(/^### (F-\d+)$/gm)].map((m) => answer(m[1]!, {})),
      (id) => [finding(1, id, UNDO_500)],
    );
    expect(prompts[0]).not.toContain("## Intent");
    expect(prompts[0]).toMatch(/never evidence of intent/i);
  });
});

describe("a pull request as the source of intent", () => {
  const pr = (title: string, body: string): PrInfo => ({
    number: 7,
    url: "https://example.com/pr/7",
    headRefName: "feature",
    baseRefName: "main",
    headSha: "a".repeat(40),
    state: "OPEN",
    title,
    body,
  });

  it("reads the pull request's title and description when the run starts", async () => {
    const asked: Array<number | string> = [];
    const github = {
      viewPr: async (_repo: string, selector: number | string) => {
        asked.push(selector);
        return pr("Count from the last completion", "Editing N keeps the last completion.");
      },
    } as unknown as GitHubClient;
    const { ctx } = await makeRun({
      request: { prNumber: 7, intent: { source: "pull_request" } },
      deps: { github },
    });
    await resolveRunIntent(ctx);
    expect(asked).toEqual([7]);
    expect(ctx.state.request.intent).toEqual({
      source: "pull_request",
      text: "Count from the last completion\n\nEditing N keeps the last completion.",
    });
  });

  it("goes on without intent, with a notice, when no pull request can be read", async () => {
    const github = {
      viewPr: async () => null,
      findOpenPr: async () => null,
    } as unknown as GitHubClient;
    const { ctx } = await makeRun({
      request: { intent: { source: "pull_request" } },
      deps: { github },
    });
    await resolveRunIntent(ctx);
    expect(ctx.state.request.intent?.text).toBeUndefined();
    expect(ctx.state.notices?.join(" ")).toMatch(/no pull request/i);
  });

  it("leaves an owner's text alone", async () => {
    const { ctx } = await makeRun({ request: { intent: { source: "owner", text: "Keep it." } } });
    await resolveRunIntent(ctx);
    expect(ctx.state.request.intent).toEqual({ source: "owner", text: "Keep it." });
  });
});
