// The value redaction rule and the test question patterns: what reviewers,
// the sweep, and disprovers read about secrets and personal data, and what a
// reviewer of a tests-only group looks for.
import type { Finding } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import {
  VALUE_REDACTION_RULE,
  YIELD_QUESTIONS,
  batchDisproverPrompt,
  disproverPrompt,
  finderPrompt,
  sweepPrompt,
  type FinderPromptInput,
} from "../../src/prompts/templates.js";

const range = { repoPath: "/repo", baseSha: "aaaaaaa", tipSha: "bbbbbbb", tipRef: "feature" };

const base: FinderPromptInput = {
  range,
  round: 1,
  groupId: "G01",
  files: ["src/config.ts"],
  hunks: [{ id: "G01-H01", file: "src/config.ts", start: 1, end: 4 }],
  diff: "+const key = readKey();",
  focusAreas: null,
  findingsLog: [],
  policySection: "",
};

const finding: Finding = {
  id: "F-0001",
  fingerprint: "fp",
  title: "API key in config",
  file: "src/config.ts",
  lines: [1, 2],
  severity: "P2",
  category: "exposure",
  failureCase: "The key ships in the image.",
  introduced: true,
  verdict: "pending",
  reportedBy: "claude:model",
  alsoReportedBy: [],
  evidence: "",
  hunkIds: ["G01-H01"],
  history: [],
  round: 1,
} as unknown as Finding;

describe("the value redaction rule", () => {
  it("asks for the location and the kind of value, never the value", () => {
    expect(VALUE_REDACTION_RULE).toBe(
      "When a finding concerns a secret or personal data, give its location and what kind of value it is. Never copy the value into a finding.",
    );
  });

  it.each([
    ["the checklist template", { ...base, standard: true, template: "checklist" as const }],
    ["the current template", base],
    ["the current template at the standard depth", { ...base, standard: true }],
    ["a focused tests-only reviewer", { ...base, question: ["test" as const] }],
  ])("reaches the reviewer under %s", (_name, input) => {
    expect(finderPrompt(input)).toContain(VALUE_REDACTION_RULE);
  });

  it("reaches the sweep", () => {
    const prompt = sweepPrompt({ range, patterns: [finding], diff: "", policySection: "" });
    expect(prompt).toContain(VALUE_REDACTION_RULE);
  });

  it("reaches every disprover prompt, since a disprover's evidence is exported too", () => {
    const input = { range, scratchDir: "/s", baseWorktree: "/b", policySection: "" };
    for (const prompt of [
      disproverPrompt({ ...input, finding }),
      disproverPrompt({ ...input, finding, standard: true }),
      batchDisproverPrompt({ ...input, findings: [finding] }),
    ]) {
      expect(prompt).toContain(VALUE_REDACTION_RULE);
    }
  });
});

describe("the tests-only reviewer's question", () => {
  it("names the patterns of a test that passes with the behavior broken", () => {
    expect(YIELD_QUESTIONS.test).toContain(
      "Look for a mock that supplies the result under test, a check of the status code alone, a snapshot updated to match the change, and an assertion or a test that the change removed or skipped.",
    );
    expect(finderPrompt({ ...base, question: ["test"] })).toContain("a snapshot updated to match");
  });
});
