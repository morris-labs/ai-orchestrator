// Flow reviewers: a run's first round can add reviewers that read by feature
// flow, each with an explicit file list and a brief, beside the file groups.
import type { FileGroup, FlowReview } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { FLOW_REVIEW_RULE, finderPrompt } from "../../src/prompts/templates.js";
import { planFlowReviews } from "../../src/state/profiles.js";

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
