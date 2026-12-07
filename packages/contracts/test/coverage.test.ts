import { describe, expect, it } from "vitest";
import {
  CoverageStatementSchema,
  FindingSchema,
  coverageLines,
  stopReasonText,
  rankFindings,
  type Finding,
  type Impact,
  type Reach,
} from "../src/index.js";
import { finding } from "./fixtures.js";

function f(id: string, over: Partial<Finding> = {}): Finding {
  const { fixCommit: _fix, ...base } = finding;
  return FindingSchema.parse({ ...base, id, verdict: "confirmed", ...over });
}

const fields = (reach: Reach, impact: Impact = "request_fails") => ({
  severityFields: { impact, reach, kind: "product_bug" as const },
});

describe("rankFindings", () => {
  it("orders by severity, then reach, then reporters, then ID", () => {
    const ranked = rankFindings([
      f("F-0001", { severity: "P3" }),
      f("F-0002", { severity: "P2", ...fields("unusual_input_or_timing", "request_fails") }),
      f("F-0003", { severity: "P2", ...fields("default_path") }),
      f("F-0004", { severity: "P2", alsoReportedBy: [] }),
      f("F-0005", { severity: "P2", alsoReportedBy: ["a", "b"] }),
      f("F-0006", { severity: "P1" }),
    ]);
    expect(ranked.map((c) => c.finding.id)).toEqual([
      "F-0006",
      "F-0003",
      "F-0002",
      "F-0005",
      "F-0004",
      "F-0001",
    ]);
  });

  it("shows a cluster as one item under its representative", () => {
    const ranked = rankFindings([
      f("F-0001", { severity: "P3" }),
      f("F-0002", { severity: "P3", duplicateOf: "F-0001" }),
      f("F-0003", { severity: "P2", duplicateOf: "F-0001" }),
      f("F-0004", { severity: "P2" }),
    ]);
    expect(ranked.map((c) => [c.finding.id, c.members.map((m) => m.id)])).toEqual([
      ["F-0004", []],
      ["F-0001", ["F-0002", "F-0003"]],
    ]);
    // A reporter of each member counts toward the cluster's reporters.
    expect(ranked[1]?.reporters).toBe(6);
  });

  it("keeps a member alone when its representative isn't in the list", () => {
    const ranked = rankFindings([f("F-0002", { duplicateOf: "F-0001" })]);
    expect(ranked.map((c) => c.finding.id)).toEqual(["F-0002"]);
  });
});

describe("stopReasonText", () => {
  it("qualifies a clean stop with what the run checked", () => {
    expect(stopReasonText("clean")).toBe("no confirmed findings left in what the run checked");
    expect(stopReasonText("clean_above_floor")).toBe(
      "no confirmed findings left at or above the verification floor in what the run checked",
    );
    expect(stopReasonText("clean_with_followups")).toBe(
      "no confirmed findings left in what the run checked; some findings wait for a person",
    );
    expect(stopReasonText("round_cap")).toBe("reached the round cap");
    expect(stopReasonText(null)).toBe("no stop reason");
  });
});

describe("coverageLines", () => {
  const statement = CoverageStatementSchema.parse({
    runId: "01JB8Z5K3W6Q2V9X4T7R0M1N2P",
    outcome: "clean_withheld",
    summary: "Reviewed 2 of 3 file groups (4 files, 170 changed lines).",
    settings: {
      depth: "thorough",
      profile: "balanced",
      modelTier: "auto",
      verifyFloor: "P3",
      readOnly: true,
      wholeProject: false,
      rounds: 1,
      yieldRulesOff: ["sweep"],
      roles: [
        { role: "reviewer", calls: 3, tiers: ["large", "medium"], models: ["m1"] },
        { role: "disprover", calls: 1, tiers: [], models: ["m1"] },
      ],
    },
    intent: { supplied: true, source: "owner" },
    rounds: [
      {
        round: 1,
        complete: true,
        groups: 3,
        files: 4,
        lines: 170,
        reviewed: [
          { kind: "full", groups: 1, files: 2, lines: 120 },
          { kind: "question", groups: 1, files: 1, lines: 40 },
        ],
        unreviewed: [{ groupId: "G03", files: 1, lines: 10, reason: "Its reviewer call failed." }],
        hunks: { total: 4, sound: 2, findings: 1, missing: 1 },
        continuations: { calls: 2, skipped: 1 },
      },
    ],
    excluded: [{ path: "package-lock.json", source: "policy" }],
    flows: [
      {
        id: "households",
        title: "households table",
        source: "derived",
        entities: ["table households"],
        files: 2,
        ran: true,
        diffOmitted: false,
      },
    ],
    flowNotes: [],
    skipped: [{ kind: "failed", reason: "1 agent call failed: Review G03." }],
    candidates: {
      raised: 5,
      merged: 1,
      findings: 4,
      clusters: 1,
      clusterMembers: 1,
      verified: 3,
      scriptChecks: { total: 3, reproduced: 1, clean: 1, failed: 0, notRun: 1 },
      evidence: { executed: 1, staticScript: 0, reading: 2 },
      confirmed: 1,
      fixed: 0,
      disproved: 2,
      waived: 0,
      belowFloor: 1,
      unverified: 0,
      intentQuestions: 0,
      followUps: 0,
      uncheckedAtP2: 0,
    },
    cleanWithheld: ["1 file group had no reviewer that finished."],
    notChecked: ["Runtime: the configuration, data, services, and deployment."],
  });

  it("lists the settings, reviewers, flows, skips, candidates, and what the run didn't check", () => {
    expect(coverageLines(statement)).toEqual([
      "Reviewed 2 of 3 file groups (4 files, 170 changed lines).",
      "Not called clean:",
      "- 1 file group had no reviewer that finished.",
      "Settings: thorough depth, balanced profile, tier auto, verification floor P3, read-only, 1 round, intent from the owner, yield rules off: sweep.",
      "Roles: reviewer 3 calls (large, medium; m1); disprover 1 call (m1).",
      "Round 1: 3 groups, 4 files, 170 changed lines.",
      "- Full review: 1 group, 2 files, 120 lines.",
      "- Focused question (tests, config, or docs): 1 group, 1 file, 40 lines.",
      "- Not reviewed: G03 (1 file, 10 lines): Its reviewer call failed.",
      "- Hunks: 4, with 2 sound, 1 with findings, and 1 with no verdict.",
      "- Continuations: 2 calls; 1 reviewer stopped by a yield rule.",
      "Flows: households (households table; derived from table households; 2 files).",
      "Excluded: package-lock.json (policy).",
      "Skipped:",
      "- 1 agent call failed: Review G03.",
      "Candidates: 5 raised, 1 merged, 4 findings in 1 cluster with 1 member; 3 verified: 1 confirmed, 0 fixed, 2 disproved, 0 waived; 1 below the floor, 0 unverified, 0 intent questions, 0 follow-ups.",
      "Evidence: 3 verdicts: 1 executed check (33%), 0 static script (0%), 2 code reading (67%).",
      "Script reruns: 3: 1 reproduced the flaw, 1 ran clean, 0 failed, and 1 didn't run.",
      "Not checked:",
      "- Runtime: the configuration, data, services, and deployment.",
    ]);
  });

  it("names the requirements inventory when the run took one", () => {
    const inventory = CoverageStatementSchema.parse({
      ...statement,
      settings: { ...statement.settings, requirements: { listed: 5, dropped: 1 } },
    });
    expect(coverageLines(inventory).find((l) => l.startsWith("Settings:"))).toContain(
      ", requirements inventory: 5 requirements, 1 dropped because its quote isn't in the statement of intent.",
    );
    const clean = CoverageStatementSchema.parse({
      ...statement,
      settings: { ...statement.settings, requirements: { listed: 1, dropped: 0 } },
    });
    expect(coverageLines(clean).find((l) => l.startsWith("Settings:"))).toContain(
      ", requirements inventory: 1 requirement.",
    );
  });

  it("names the accounts a run asked for", () => {
    const own = CoverageStatementSchema.parse({
      ...statement,
      settings: {
        ...statement.settings,
        accounts: { claude: "claude/work", codex: "codex/personal" },
      },
    });
    expect(coverageLines(own).find((l) => l.startsWith("Settings:"))).toContain(
      ", accounts claude/work and codex/personal",
    );
    expect(coverageLines(statement).find((l) => l.startsWith("Settings:"))).not.toContain(
      "accounts",
    );
  });

  it("names the shape of a thorough run", () => {
    const lean = CoverageStatementSchema.parse({
      ...statement,
      settings: { ...statement.settings, thoroughShape: "lean" },
    });
    expect(coverageLines(lean).find((l) => l.startsWith("Settings:"))).toMatch(
      /^Settings: thorough depth \(lean\), /,
    );
  });

  it("states the stop reason of a read-only run that reported findings", () => {
    expect(stopReasonText("findings_reported")).toBe(
      "a read-only run ended with confirmed findings for a person",
    );
  });

  it("lists the review areas of a round under the checklist template", () => {
    const checklist = CoverageStatementSchema.parse({
      ...statement,
      settings: { ...statement.settings, finderTemplate: "checklist" },
      rounds: [
        {
          ...statement.rounds[0],
          areas: {
            list: [{ area: "access", hunks: 3, findings: 1, confirmed: 0 }],
            soundNoArea: 2,
          },
        },
      ],
    });
    const lines = coverageLines(checklist);
    expect(lines.find((l) => l.startsWith("Settings:"))).toContain("checklist finder template");
    expect(lines).toContain("- Area access: 3 hunks examined, 1 finding raised, 0 confirmed.");
    expect(lines).toContain("- Unexamined areas: 2 sound hunks of code state no area.");
  });
});
