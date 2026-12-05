// Flow reviewers: a run's first round can add reviewers that read by feature
// flow, each with an explicit file list and a brief, beside the file groups.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FileGroup, FlowReview, Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import type { VendorAdapter } from "../../src/core.js";
import { FLOW_REVIEW_RULE, finderPrompt } from "../../src/prompts/templates.js";
import { RunStore } from "../../src/run/store.js";
import { planFlowReviews } from "../../src/state/profiles.js";
import { runFind } from "../../src/state/steps.js";
import { makeRun } from "./harness.js";

function group(id: string, files: string[]): FileGroup {
  return {
    id,
    files,
    kind: "major",
    changedLines: 10,
    riskPath: false,
    hunks: files.map((file, i) => ({ id: `${id}-H0${i + 1}`, file, start: 1, end: 5 })),
  };
}

const groups = [
  group("G01", ["src/auth/session.ts", "src/auth/pin.ts"]),
  group("G02", ["src/chores/today.ts", "README.md"]),
];

const flow = (id: string, files: string[]): FlowReview => ({
  id,
  title: `Flow ${id}`,
  files,
  brief: `Brief of ${id}.`,
});

describe("planFlowReviews", () => {
  it("plans one call per flow that covers a changed file, by path or glob", () => {
    const tasks = planFlowReviews(["codex", "copilot"], groups, [
      flow("M1", ["src/auth/**", "test/auth.test.ts"]),
      flow("M2", ["src/chores/today.ts"]),
      flow("M3", ["src/billing/**"]),
    ]);
    expect(tasks.map((t) => [t.key, t.vendor, t.groupId])).toEqual([
      ["flow-M1-codex", "codex", null],
      ["flow-M2-codex", "codex", null],
    ]);
    expect(tasks[0]?.flow?.changed).toEqual(["src/auth/session.ts", "src/auth/pin.ts"]);
    expect(tasks[1]?.flow?.changed).toEqual(["src/chores/today.ts"]);
  });

  it("takes the first reviewer other than Copilot, or Copilot when it's the only one", () => {
    const flows = [flow("M1", ["src/auth/**"])];
    expect(planFlowReviews(["copilot", "claude"], groups, flows)[0]?.vendor).toBe("claude");
    expect(planFlowReviews(["copilot"], groups, flows)[0]?.vendor).toBe("copilot");
    expect(planFlowReviews([], groups, flows)).toEqual([]);
  });
});

describe("the flow reviewer's prompt", () => {
  const input = {
    range: { repoPath: "/repo", baseSha: "aaaaaaa", tipSha: "bbbbbbb", tipRef: "feature" },
    round: 1,
    groupId: null,
    files: ["src/auth/session.ts", "src/auth/**"],
    hunks: [{ id: "G01-H01", file: "src/auth/session.ts", start: 1, end: 5 }],
    diff: "+x",
    focusAreas: null,
    findingsLog: [],
    policySection: "",
    flow: { title: "Sign-in", brief: "Milestone M1: Sign-in." },
  };

  it("names the flow, its brief, and the rule at the thorough depth", () => {
    const prompt = finderPrompt(input);
    expect(prompt).toContain('Review the "Sign-in" flow');
    expect(prompt).toContain(FLOW_REVIEW_RULE);
    expect(prompt).toContain("Milestone M1: Sign-in.");
    expect(prompt).toContain("- src/auth/**");
    expect(prompt).not.toContain("the whole diff");
  });

  it("lists the flow's files at the standard depth, whose prompt has no files section", () => {
    const prompt = finderPrompt({ ...input, standard: true });
    expect(prompt).toContain('Review the "Sign-in" flow in round 1');
    expect(prompt).toContain("Files of the flow:\n- src/auth/session.ts\n- src/auth/**");
    expect(prompt).toContain("Milestone M1: Sign-in.");
  });

  it("leaves a file group reviewer's prompt without a flow section", () => {
    const prompt = finderPrompt({ ...input, groupId: "G01", flow: undefined });
    expect(prompt).not.toContain(FLOW_REVIEW_RULE);
    expect(prompt).toContain("file group G01");
  });

  it("tells the reviewer to read a diff too large for the prompt with Git", () => {
    const prompt = finderPrompt({ ...input, diff: "", diffOmitted: true });
    expect(prompt).toContain("git diff aaaaaaa bbbbbbb -- PATH");
    expect(prompt).not.toContain("```diff");
  });
});

describe("a flow's files", () => {
  it("leave out lockfiles and generated files, which the group reviewers read", () => {
    const withLock = [
      ...groups,
      group("G03", ["pnpm-lock.yaml", "src/auth/dist/bundle.js", "src/auth/routes.ts"]),
    ];
    const [task] = planFlowReviews(["claude"], withLock, [
      flow("M1", ["src/auth/**", "pnpm-lock.yaml"]),
    ]);
    expect(task?.flow?.changed).toEqual([
      "src/auth/session.ts",
      "src/auth/pin.ts",
      "src/auth/routes.ts",
    ]);
  });
});

/** A fake adapter whose review and continuation calls go to `review`. */
function adapter(
  vendor: Vendor,
  handlers: { review: (request: { prompt: string }) => unknown },
): VendorAdapter {
  const review = async (request: { prompt: string; model?: string }) => ({
    output: await handlers.review(request),
    model: request.model ?? vendor,
    sessionId: "session",
    tokens: { in: 1, out: 1 },
    usage: [],
    premiumRequests: 0,
    costEstimate: 0,
  });
  return {
    vendor,
    review,
    continueReview: review,
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

/** A build's fixer, as an older engine's saved request carries it. */
const FIXER = {
  placement: {
    seat: "developer",
    vendor: "claude",
    tier: "medium",
    effort: "high",
    sources: { vendor: "role", tier: "role", effort: "role" },
    fresh: true,
  },
  context: "Task T1.",
};

describe("a stand-alone run's flow reviewers", () => {
  const signIn = flow("M1", ["src/auth/**"]);
  const reviewer = (prompts: string[]) =>
    adapter("claude", {
      review: ({ prompt }) => {
        prompts.push(prompt);
        return { findings: [], ledger: [] };
      },
    });

  it("review the first round from the request's own flows, with no build", async () => {
    const prompts: string[] = [];
    const { ctx } = await makeRun({
      adapters: { claude: reviewer(prompts) },
      request: { flowReviews: [signIn] },
    });
    expect(ctx.state.request.build).toBeUndefined();
    ctx.state.round = 1;
    ctx.state.roles.reviewer = ["claude"];
    await runFind(ctx, groups);
    expect(prompts.filter((p) => p.includes('Review the "Flow M1" flow'))).toHaveLength(1);
  });

  it("resume a saved run whose flows sit in its build option", async () => {
    const { ctx } = await makeRun({ adapters: { claude: reviewer([]) } });
    const store = new RunStore(ctx.store.projectRoot, ctx.state.id);
    const build = { buildId: "01M8SGJR43MB3TZKADDSC2T0B8", fixer: FIXER, flowReviews: [signIn] };
    const saved = { ...ctx.state, request: { ...ctx.state.request, build }, stateVersion: 2 };
    writeFileSync(join(store.dir, "state.json"), JSON.stringify(saved));
    const loaded = await store.loadState();
    expect(loaded.request.flowReviews).toEqual([signIn]);
    expect(loaded.request.build).not.toHaveProperty("flowReviews");
  });
});
