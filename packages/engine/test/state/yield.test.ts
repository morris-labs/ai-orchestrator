// The yield rules, as pure decisions: which groups are low yield, when a
// reviewer continues, which findings the sweep takes, and which clusters a
// thorough run batches.
import { DEFAULT_POLICY, type FileGroup, type Finding, type VendorFinding } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { YIELD_QUESTIONS, continuationPrompt, finderPrompt } from "../../src/prompts/templates.js";
import {
  batchesAtThorough,
  continuationSkipReason,
  isSweepPattern,
  lowYieldKinds,
  yieldKind,
} from "../../src/state/yield.js";

function group(files: string[], riskPath = false): FileGroup {
  return {
    id: "G01",
    files,
    kind: "major",
    changedLines: 10,
    riskPath,
    hunks: files.map((file, i) => ({ id: `G01-H0${i + 1}`, file, start: 1, end: 5 })),
  };
}

describe("yieldKind", () => {
  it("names tests, config, and docs, and leaves product code out", () => {
    const cases: Array<[string, string | null]> = [
      ["tests/server/undo.test.ts", "test"],
      ["tests/e2e/helpers.ts", "test"],
      ["src/orders/orders.spec.tsx", "test"],
      ["README.md", "doc"],
      ["docs/guide.md", "doc"],
      ["CHANGELOG.md", "doc"],
      [".github/workflows/ci.yml", "config"],
      ["Dockerfile", "config"],
      [".dockerignore", "config"],
      [".gitignore", "config"],
      [".prettierrc.json", "config"],
      ["package.json", "config"],
      ["pnpm-lock.yaml", "config"],
      ["tsconfig.server.json", "config"],
      ["vite.config.ts", "config"],
      ["eslint.config.js", "config"],
      ["pyproject.toml", "config"],
      ["src/server/config.ts", null],
      ["src/server/db/migrations/0001_initial.ts", null],
      ["index.html", null],
      ["scripts/generate-icons.mjs", null],
      ["public/manifest.webmanifest", null],
    ];
    for (const [path, kind] of cases) expect([path, yieldKind(path)]).toEqual([path, kind]);
  });
});

describe("lowYieldKinds", () => {
  it("gives the kinds of a group whose files are all tests, config, or docs", () => {
    expect(lowYieldKinds(group(["tests/a.test.ts", "tests/b.test.ts"]), DEFAULT_POLICY)).toEqual([
      "test",
    ]);
    expect(lowYieldKinds(group(["Dockerfile", "README.md"]), DEFAULT_POLICY)).toEqual([
      "config",
      "doc",
    ]);
  });

  it("gives nothing for a group with product code", () => {
    expect(lowYieldKinds(group(["src/a.ts", "tests/a.test.ts"]), DEFAULT_POLICY)).toBeNull();
  });

  it("gives nothing for a group that the policy marks as risky or pins to a tier", () => {
    expect(lowYieldKinds(group(["tests/a.test.ts"], true), DEFAULT_POLICY)).toBeNull();
    const pinned = {
      ...DEFAULT_POLICY,
      tierPaths: [{ paths: ["tests/**"], tier: "large" as const }],
    };
    expect(lowYieldKinds(group(["tests/a.test.ts"]), pinned)).toBeNull();
    const risky = { ...DEFAULT_POLICY, riskPaths: [".github/**"] };
    expect(lowYieldKinds(group([".github/workflows/ci.yml"]), risky)).toBeNull();
  });
});

const raw = (
  severity: VendorFinding["severity"],
  kind?: "product_bug" | "test_gap" | "maintainability" | "docs",
): VendorFinding =>
  ({
    severity,
    title: `A ${kind ?? "plain"} ${severity}`,
    file: "src/a.ts",
    lines: [1, 2],
    failure_case: "x",
    category: "correctness",
    introduced: true,
    verdict: "pending",
    ...(kind
      ? { severity_fields: { impact: "wrong_result", reach: "unusual_input_or_timing", kind } }
      : {}),
  }) as VendorFinding;

describe("continuationSkipReason", () => {
  it("lets a reviewer continue after a first pass with a product bug at P3 or above", () => {
    expect(
      continuationSkipReason([raw("nit", "product_bug"), raw("P3", "product_bug")]),
    ).toBeNull();
    expect(continuationSkipReason([raw("P1", "product_bug")])).toBeNull();
  });

  it("counts a finding without severity fields by its severity, since its kind is unknown", () => {
    expect(continuationSkipReason([raw("P3")])).toBeNull();
    expect(continuationSkipReason([raw("nit")])).not.toBeNull();
  });

  it("says why it skips after a first pass with no product bug at P3 or above", () => {
    expect(continuationSkipReason([])).toBe(
      "The first pass found no product bug at P3 or above, so the reviewer didn't continue.",
    );
    expect(
      continuationSkipReason([
        raw("P3", "test_gap"),
        raw("nit", "product_bug"),
        raw("nit", "docs"),
      ]),
    ).toBe(
      "The first pass found 3 findings, none a product bug at P3 or above, so the reviewer didn't continue.",
    );
  });
});

const finding = (
  severity: Finding["severity"],
  kind?: "product_bug" | "test_gap",
): Pick<Finding, "severity" | "severityFields"> => ({
  severity,
  ...(kind ? { severityFields: { impact: "request_fails", reach: "default_path", kind } } : {}),
});

describe("isSweepPattern", () => {
  it("takes product bugs at P3 or above, and findings without fields at P3 or above", () => {
    expect(isSweepPattern(finding("P1", "product_bug"))).toBe(true);
    expect(isSweepPattern(finding("P2", "product_bug"))).toBe(true);
    expect(isSweepPattern(finding("P3", "product_bug"))).toBe(true);
    expect(isSweepPattern(finding("P3"))).toBe(true);
  });

  it("leaves out nits and every kind other than a product bug", () => {
    expect(isSweepPattern(finding("nit"))).toBe(false);
    expect(isSweepPattern(finding("nit", "product_bug"))).toBe(false);
    expect(isSweepPattern(finding("P3", "test_gap"))).toBe(false);
  });
});

describe("batchesAtThorough", () => {
  it("batches P3 and nit findings and checks P1 and P2 findings alone", () => {
    expect(
      ["P1", "P2", "P3", "nit"].map((s) =>
        batchesAtThorough({ severity: s as Finding["severity"] }),
      ),
    ).toEqual([false, false, true, true]);
  });
});

describe("the focused reviewer's prompt", () => {
  const input = {
    range: { repoPath: "/repo", baseSha: "aaaaaaa", tipSha: "bbbbbbb", tipRef: "feature" },
    round: 1,
    groupId: "G07",
    files: ["tests/undo.test.ts", "Dockerfile"],
    hunks: [{ id: "G07-H01", file: "tests/undo.test.ts", start: 1, end: 5 }],
    diff: "+x",
    focusAreas: null,
    findingsLog: [],
    policySection: "",
  };

  it("asks one question per kind in place of the full brief", () => {
    const prompt = finderPrompt({ ...input, question: ["test", "config"] });
    expect(prompt).toContain(YIELD_QUESTIONS.test);
    expect(prompt).toContain(YIELD_QUESTIONS.config);
    expect(prompt).not.toContain("Cover every area");
    expect(prompt).not.toContain("Report every plausible issue");
    expect(prompt).toContain("G07-H01");
    expect(prompt).toContain("```diff");
  });

  it("keeps the full brief for a group without a question", () => {
    const prompt = finderPrompt(input);
    expect(prompt).toContain("Cover every area");
    expect(prompt).not.toContain(YIELD_QUESTIONS.test);
  });

  it("keeps the question when the reviewer continues", () => {
    const more = continuationPrompt({ reported: [], question: ["doc"] });
    expect(more).toContain(YIELD_QUESTIONS.doc);
    expect(more).not.toContain("Report every plausible issue");
  });
});
