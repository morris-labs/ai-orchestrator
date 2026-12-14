// The coverage statement as a pure function of a run's records: what the run
// reviewed and with which kind of reviewer, what it skipped and why, what
// happened to its candidates, and when it withholds the word "clean".
import {
  CoverageStatementSchema,
  coverageLines,
  RunRequestSchema,
  type FileGroup,
  type Finding,
  type RunState,
  type RunTask,
} from "@aio/contracts";
import { describe, expect, it } from "vitest";
import {
  buildCoverageStatement,
  type CoverageRecords,
  type CoverageVerifyRecord,
} from "../../src/coverage-statement/statement.js";
import type { ReviewTaskResult } from "../../src/state/steps.js";

const RUN = "01JB8Z5K3W6Q2V9X4T7R0M1N2P";
const T = "2026-12-05T09:00:00.000Z";

function runState(patch: Partial<RunState> = {}, request: Record<string, unknown> = {}): RunState {
  return {
    id: RUN,
    projectId: "example",
    container: "aio-agent-proj-example",
    request: RunRequestSchema.parse({
      projectId: "example",
      repoPath: "/work/example-app",
      depth: "thorough",
      thoroughShape: "full",
      modelTier: "auto",
      ...request,
    }),
    status: "finished",
    stage: "done",
    round: 1,
    profile: "balanced",
    roles: { reviewer: ["claude"], disprover: "claude", confirmer: "claude", fixer: "claude" },
    stopReason: "clean",
    decision: null,
    createdAt: T,
    updatedAt: T,
    ...patch,
  };
}

function group(id: string, files: string[], lines: number): FileGroup {
  return {
    id,
    files,
    kind: lines >= 50 ? "major" : "minor",
    changedLines: lines,
    riskPath: false,
    hunks: files.map((file, i) => ({ id: `${id}-H0${i + 1}`, file, start: 1, end: 10 })),
  };
}

function task(
  key: string,
  groupId: string | null,
  entries: Array<[string, string, "sound" | "findings" | "missing"]>,
  extra: Partial<ReviewTaskResult> = {},
): ReviewTaskResult {
  return {
    key,
    vendor: "claude",
    model: "claude-opus",
    groupId,
    focusAreas: null,
    findings: [],
    ledger: {
      groupId,
      entries: entries.map(([hunkId, file, verdict]) => ({
        hunkId,
        file,
        verdict,
        reason: "",
        reviewers: ["claude-opus"],
      })),
    },
    calls: 1,
    ...extra,
  };
}

function runTask(key: string, groupId: string | null, state: RunTask["state"]): RunTask {
  return { key, round: 1, stage: "find", role: "reviewer", groupId, label: key, state, seq: 0 };
}

function finding(id: string, patch: Partial<Finding> = {}): Finding {
  return {
    id,
    fingerprint: `fp-${id}`,
    severity: "P2",
    title: `Finding ${id}`,
    file: "src/a.ts",
    lines: [1, 2],
    failureCase: "",
    category: "correctness",
    introduced: true,
    reportedBy: "claude-opus",
    alsoReportedBy: [],
    verdict: "confirmed",
    verification: "code-reading",
    evidence: "",
    runId: RUN,
    round: 1,
    groupId: "G01",
    hunkIds: [],
    origin: "reviewer",
    history: [],
    ...patch,
  };
}

const G01 = group("G01", ["src/a.ts", "src/b.ts"], 120);
const G02 = group("G02", ["test/a.test.ts"], 40);
const G03 = group("G03", ["docs/a.md"], 10);

function records(patch: Partial<CoverageRecords> = {}): CoverageRecords {
  return {
    state: runState(),
    findings: [],
    rounds: [
      {
        round: 1,
        groups: [G01, G02, G03],
        find: {
          round: 1,
          tasks: [
            task("G01-claude", "G01", [
              ["G01-H01", "src/a.ts", "findings"],
              ["G01-H02", "src/b.ts", "sound"],
            ]),
            task("G02-claude", "G02", [["G02-H01", "test/a.test.ts", "sound"]], {
              question: ["test"],
              continuation: {
                calls: 0,
                skipped: "The first pass found no product bug at P3 or above.",
              },
            }),
            task("G03-claude", "G03", [["G03-H01", "docs/a.md", "missing"]], {
              question: ["doc"],
            }),
          ],
        },
        merge: { raisedByVendor: { claude: 3 }, duplicates: [{}] },
        sweep: {
          skipped: true,
          reason: "This round confirmed no finding, so the sweep had no pattern.",
        },
        excluded: [{ path: "package-lock.json", source: "policy" }],
        calls: [
          { key: "find-G01-claude", tier: "large", model: "claude-opus" },
          { key: "find-G02-claude", tier: "medium", model: "claude-sonnet" },
          { key: "find-G03-claude", tier: "medium", model: "claude-sonnet" },
          { key: "verify-F-0001", tier: "large", model: "claude-opus" },
        ],
      },
    ],
    ...patch,
  };
}

describe("buildCoverageStatement", () => {
  it("says which groups each kind of reviewer read, with the ledger and the tiers per role", () => {
    const s = CoverageStatementSchema.parse(buildCoverageStatement(records()));
    expect(s.settings).toMatchObject({
      depth: "thorough",
      thoroughShape: "full",
      profile: "balanced",
      modelTier: "auto",
      rounds: 1,
      roles: [
        {
          role: "reviewer",
          calls: 3,
          tiers: ["large", "medium"],
          models: ["claude-opus", "claude-sonnet"],
        },
        { role: "disprover", calls: 1, tiers: ["large"], models: ["claude-opus"] },
      ],
    });
    expect(s.rounds[0]).toMatchObject({
      round: 1,
      complete: true,
      groups: 3,
      files: 4,
      lines: 170,
      reviewed: [
        { kind: "full", groups: 1, files: 2, lines: 120 },
        { kind: "question", groups: 2, files: 2, lines: 50 },
      ],
      unreviewed: [],
      hunks: { total: 4, sound: 2, findings: 1, missing: 1 },
      continuations: { calls: 0, skipped: 1 },
    });
    expect(s.excluded).toEqual([{ path: "package-lock.json", source: "policy" }]);
    expect(s.intent).toEqual({ supplied: false, source: null });
    expect(s.skipped.map((k) => k.kind)).toEqual(["yield_rule", "yield_rule", "not_needed"]);
    expect(s.notChecked.join(" ")).toMatch(/behavior/i);
    expect(s.notChecked.join(" ")).toMatch(/outside the diff/i);
    expect(s.notChecked.join(" ")).toMatch(/statement of intent/i);
  });

  it("says a focused group of a lean thorough run kept the run's reviewer tier", () => {
    const lean = buildCoverageStatement(
      records({ state: runState({}, { thoroughShape: "lean" }) }),
    ).skipped.map((k) => k.reason);
    expect(lean.join(" ")).toContain("focused question");
    expect(lean.join(" ")).not.toContain("medium tier");
    const full = buildCoverageStatement(records()).skipped.map((k) => k.reason);
    expect(full.join(" ")).toContain("at the medium tier at most");
  });

  it("says when disprovers' checkouts had no dependencies, so no check could run the code's packages", () => {
    const base = records();
    const none = buildCoverageStatement({
      ...base,
      rounds: base.rounds.map((r) => ({ ...r, scriptEnvironment: { kind: "none" } })),
    });
    expect(none.notChecked.join(" ")).toMatch(/no installed dependencies and no setup commands/);
    const failed = buildCoverageStatement({
      ...base,
      rounds: base.rounds.map((r) => ({
        ...r,
        scriptEnvironment: { kind: "none", setupFailed: "pnpm install exited 1" },
      })),
    });
    expect(failed.notChecked.join(" ")).toMatch(/setup commands failed/);
    const linked = buildCoverageStatement({
      ...base,
      rounds: base.rounds.map((r) => ({ ...r, scriptEnvironment: { kind: "linked" } })),
    });
    expect(linked.notChecked.join(" ")).not.toMatch(/dependencies/);
  });

  it("says when only the base checkout had no dependencies because its setup failed", () => {
    const base = records();
    const s = buildCoverageStatement({
      ...base,
      rounds: base.rounds.map((r) => ({
        ...r,
        scriptEnvironment: { kind: "setup", baseSetupFailed: "no package.json" },
      })),
    });
    const text = s.notChecked.join(" ");
    expect(text).toMatch(/setup commands failed in the base checkout/);
    expect(text).toMatch(/tip/);
    expect(text).not.toMatch(/disprovers' checkouts had no installed dependencies/);
  });

  it("counts candidates through merge, clusters, and verdicts", () => {
    const s = buildCoverageStatement(
      records({
        state: runState({ stopReason: "clean_above_floor" }, { verifyFloor: "P3" }),
        findings: [
          finding("F-0001", { verdict: "fixed", verification: "script" }),
          finding("F-0002", { duplicateOf: "F-0001", verdict: "fixed" }),
          finding("F-0003", { verdict: "disproved" }),
          finding("F-0004", {
            severity: "nit",
            verdict: "pending",
            verification: null,
            unverifiedReason: "below_verify_floor",
          }),
          finding("F-0005", { verdict: "pending", verification: null, intentQuestion: "Meant?" }),
        ],
      }),
    );
    expect(s.candidates).toEqual({
      raised: 3,
      merged: 1,
      findings: 5,
      clusters: 1,
      clusterMembers: 1,
      verified: 3,
      scriptChecks: { total: 1, reproduced: 0, clean: 0, failed: 0, notRun: 1 },
      evidence: { executed: 0, staticScript: 1, reading: 2 },
      confirmed: 0,
      fixed: 2,
      disproved: 1,
      waived: 0,
      belowFloor: 1,
      triageDeclined: 0,
      unverified: 0,
      intentQuestions: 1,
      followUps: 0,
      uncheckedAtP2: 1,
    });
    // A P2 intent question has no verdict, so the run isn't called clean.
    expect(s.outcome).toBe("clean_withheld");
    expect(s.cleanWithheld.join(" ")).toMatch(/1 finding at P1 or P2 has no verdict/);
  });

  it("counts findings that a triage call declined apart from those nobody read", () => {
    const below = { severity: "P3" as const, verdict: "pending" as const, verification: null };
    const s = buildCoverageStatement(
      records({
        state: runState({ stopReason: "clean_above_floor" }, { verifyFloor: "P2" }),
        findings: [
          finding("F-0001", { ...below, unverifiedReason: "below_verify_floor" }),
          finding("F-0002", {
            ...below,
            unverifiedReason: "triage_declined",
            triageDecline: { basis: "cannot_happen", evidence: "src/a.ts:9 clamps it." },
          }),
          finding("F-0003", {
            ...below,
            unverifiedReason: "triage_declined",
            triageDecline: { basis: "not_worth_fixing", evidence: "A cosmetic period." },
          }),
        ],
      }),
    );
    expect(s.candidates).toMatchObject({ belowFloor: 1, triageDeclined: 2, unverified: 0 });
    const skipped = s.skipped.map((k) => k.reason).join(" ");
    expect(skipped).toMatch(/1 finding below the verification floor \(P2\) got no disprover/);
    expect(skipped).toMatch(
      /2 findings below the verification floor were declined by a P3 triage call: 1 can't happen, 1 not worth fixing/,
    );
    expect(coverageLines(s).join("\n")).toMatch(/1 below the floor, 2 declined by triage/);
  });

  it("counts script checks by what their reruns did, and never counts the environment as a result", () => {
    const run = (exitCode: number, extra: Record<string, unknown> = {}) => ({
      exitCode,
      timedOut: false,
      output: "",
      ...extra,
    });
    const verify = (
      findingId: string,
      verification: string,
      tipRun: CoverageVerifyRecord["tipRun"],
    ): CoverageVerifyRecord => ({
      findingId,
      decision: { verdict: "confirmed", verification },
      tipRun,
    });
    const base = records({
      findings: ["F-0001", "F-0002", "F-0003", "F-0004", "F-0005"].map((id) =>
        finding(id, { verification: "code-reading" }),
      ),
    });
    const withRuns = (runs: CoverageRecords["rounds"][number]["verify"]) =>
      buildCoverageStatement({ ...base, rounds: [{ ...base.rounds[0]!, verify: runs }] });

    // Exit 1 is how a script says the flaw reproduced; it isn't a failure.
    const counted = withRuns([
      verify("F-0001", "script", run(1)),
      verify("F-0002", "code-reading", run(2)),
      verify("F-0003", "code-reading", run(127, { notStarted: true })),
      verify("F-0004", "script", null),
      verify("F-0005", "code-reading", run(0)),
      verify("F-0006", "code-reading", run(1, { output: "Error: Cannot find module 'hono'" })),
      verify(
        "F-0007",
        "code-reading",
        run(127, { notStarted: true, environmentError: "The setup command failed." }),
      ),
      verify("F-0008", "code-reading", null),
    ]);
    expect(counted.candidates.scriptChecks).toEqual({
      total: 7,
      reproduced: 1,
      clean: 1,
      failed: 1,
      notRun: 4,
    });
    const behavior = counted.notChecked.find((n) => n.startsWith("Behavior"));
    expect(behavior).toBe(
      "Behavior: no executed check ran the change for this review; every verdict rests on a static script or code reading.",
    );

    // A later record of the same finding replaces the earlier one.
    const later = withRuns([
      verify("F-0001", "script", run(1)),
      verify("F-0001", "code-reading", run(0)),
    ]);
    expect(later.candidates.scriptChecks).toMatchObject({ total: 1, reproduced: 0, clean: 1 });

    const none = withRuns([]);
    expect(none.notChecked.find((n) => n.startsWith("Behavior"))).toBe(
      "Behavior: no executed check ran the change for this review; every verdict came from reading code.",
    );
  });

  it("gives each evidence kind's share of the verdicts, and says which verdicts ran the code", () => {
    const s = buildCoverageStatement(
      records({
        findings: [
          finding("F-0001", {
            verdict: "confirmed",
            verification: "script",
            evidenceKind: "executed",
          }),
          finding("F-0002", {
            verdict: "disproved",
            verification: "script",
            evidenceKind: "executed",
          }),
          finding("F-0003", {
            verdict: "confirmed",
            verification: "script",
            evidenceKind: "static-script",
          }),
          // Saved before evidence kinds: a script verification counts as static.
          finding("F-0004", { verdict: "fixed", verification: "script" }),
          finding("F-0005", { verdict: "confirmed", verification: "code-reading" }),
          finding("F-0006", { verdict: "pending", verification: null }),
        ],
      }),
    );
    expect(s.candidates.evidence).toEqual({ executed: 2, staticScript: 2, reading: 1 });
    expect(s.notChecked.find((n) => n.startsWith("Behavior"))).toBe(
      "Behavior: 2 of 5 verdicts rest on an executed check that ran the changed code; the others rest on a static script or code reading. No test suite ran the change for this review.",
    );
  });

  it("calls a clean run clean only when nothing withholds the word", () => {
    const clean = buildCoverageStatement(
      records({ state: runState({ derivedFlows: { flows: [], notes: ["No shared state."] } }) }),
    );
    expect(clean.outcome).toBe("clean");
    expect(clean.cleanWithheld).toEqual([]);
    expect(clean.summary).toMatch(/^Reviewed 3 of 3 file groups \(4 files, 170 changed lines\)/);
    expect(clean.summary).toMatch(/no confirmed finding is left in what the run checked/i);
    expect(clean.summary).not.toMatch(/\bclean\b/);
  });

  it("reports findings, not clean, when confirmed findings are left, whatever the stop reason says", () => {
    const left = [finding("F-0001", { verdict: "confirmed", severity: "P2" })];
    // A read-only run saved before the findings_reported stop reason.
    const older = buildCoverageStatement(
      records({
        state: runState({ stopReason: "clean_with_followups" }, { readOnly: true }),
        findings: left,
      }),
    );
    expect(older.outcome).toBe("findings");
    expect(older.summary).toMatch(/ended with findings for a person/);
    const reported = buildCoverageStatement(
      records({
        state: runState({ stopReason: "findings_reported" }, { readOnly: true }),
        findings: left,
      }),
    );
    expect(reported.outcome).toBe("findings");
    // A confirmed nit leaves no finding for a person to act on.
    const nit = buildCoverageStatement(
      records({
        state: runState({ derivedFlows: { flows: [], notes: [] } }),
        findings: [finding("F-0001", { verdict: "confirmed", severity: "nit" })],
      }),
    );
    expect(nit.outcome).toBe("clean");
  });

  it("withholds clean when files share state and no flow reviewer ran", () => {
    const s = buildCoverageStatement(
      records({
        state: runState({
          derivedFlows: {
            flows: [
              {
                id: "households",
                title: "households table",
                files: ["src/a.ts", "src/b.ts"],
                brief: "Follow households.",
                entities: [{ kind: "table", name: "households" }],
                writers: ["src/a.ts", "src/b.ts"],
                readers: [],
              },
            ],
            notes: [],
          },
        }),
      }),
    );
    expect(s.outcome).toBe("clean_withheld");
    expect(s.flows).toEqual([
      {
        id: "households",
        title: "households table",
        source: "derived",
        entities: ["table households"],
        files: 2,
        ran: false,
        diffOmitted: false,
      },
    ]);
    expect(s.cleanWithheld.join(" ")).toMatch(/write the same state \(table households\)/);
  });

  it("withholds clean when a large change produced no candidates", () => {
    const big = group("G01", ["src/a.ts"], 2400);
    const base = records();
    const s = buildCoverageStatement({
      ...base,
      state: runState({ derivedFlows: { flows: [], notes: [] } }),
      rounds: [
        {
          ...base.rounds[0]!,
          groups: [big],
          merge: { raisedByVendor: { claude: 0 }, duplicates: [] },
          find: {
            round: 1,
            tasks: [task("G01-claude", "G01", [["G01-H01", "src/a.ts", "sound"]])],
          },
        },
      ],
    });
    expect(s.outcome).toBe("clean_withheld");
    expect(s.cleanWithheld.join(" ")).toMatch(/2,400 changed lines produced no candidates/);
  });

  it("withholds clean when a file group had no reviewer that finished", () => {
    const base = records();
    const find = base.rounds[0]!.find!;
    const s = buildCoverageStatement({
      ...base,
      state: runState({
        derivedFlows: { flows: [], notes: [] },
        tasks: [runTask("find-G03-claude", "G03", "failed")],
      }),
      rounds: [
        {
          ...base.rounds[0]!,
          find: { ...find, tasks: find.tasks.filter((t) => t.groupId !== "G03") },
        },
      ],
    });
    expect(s.rounds[0]?.unreviewed).toMatchObject([{ groupId: "G03" }]);
    expect(s.outcome).toBe("clean_withheld");
    expect(s.cleanWithheld).toContain("1 file group had no reviewer that finished.");
  });

  it("names the groups a budget stop left unreviewed, from the task list when find has no output", () => {
    const s = buildCoverageStatement(
      records({
        state: runState({
          status: "waiting_decision",
          stage: "find",
          stopReason: null,
          decision: {
            kind: "budget",
            findingIds: [],
            options: ["resume", "cancel"],
            message: "The run spent 3 of 3 calls.",
          },
          tasks: [
            runTask("find-G01-claude", "G01", "done"),
            runTask("find-G02-claude", "G02", "queued"),
            runTask("find-G03-claude", "G03", "failed"),
          ],
        }),
        rounds: [{ ...records().rounds[0]!, find: undefined }],
      }),
    );
    expect(s.outcome).toBe("incomplete");
    expect(s.rounds[0]).toMatchObject({
      complete: false,
      reviewed: [{ kind: "full", groups: 1, files: 2, lines: 120 }],
      unreviewed: [
        { groupId: "G02", reason: "The run stopped at a budget decision before its reviewer ran." },
        { groupId: "G03", reason: "Its reviewer call failed." },
      ],
    });
    expect(s.rounds[0]?.hunks).toBeUndefined();
    expect(s.skipped).toContainEqual({ kind: "budget", reason: "The run spent 3 of 3 calls." });
    expect(s.summary).toMatch(/^Reviewed 1 of 3 file groups/);
  });
});

describe("the review areas under the checklist template", () => {
  const raw = (category: string) => ({
    title: "x",
    file: "src/a.ts",
    lines: [1, 2] as [number, number],
    failure_case: "y",
    category,
    introduced: true,
    severity: "P3" as const,
    verdict: "pending" as const,
  });

  function checklistRecords(): CoverageRecords {
    const own = task("G01-claude", "G01", [
      ["G01-H01", "src/a.ts", "findings"],
      ["G01-H02", "src/b.ts", "sound"],
    ]);
    own.ledger.entries[0]!.areas = ["state", "logic"];
    own.ledger.entries[1]!.areas = [];
    own.findings = [raw("logic"), raw("logic"), raw("correctness")] as never;
    const docs = task("G03-claude", "G03", [["G03-H01", "docs/a.md", "sound"]]);
    docs.ledger.entries[0]!.areas = [];
    return records({
      state: runState({}, { depth: "standard", finderTemplate: "checklist" }),
      findings: [
        finding("F-0001", { category: "logic", verdict: "confirmed" }),
        finding("F-0002", { category: "logic", verdict: "disproved" }),
      ],
      rounds: [
        {
          ...records().rounds[0]!,
          groups: [G01, G03],
          find: { round: 1, tasks: [own, docs] },
        },
      ],
    });
  }

  it("counts hunks examined, findings raised, and findings confirmed for each area", () => {
    const s = buildCoverageStatement(checklistRecords());
    expect(CoverageStatementSchema.parse(s)).toEqual(s);
    expect(s.settings.finderTemplate).toBe("checklist");
    expect(s.rounds[0]?.areas?.list).toEqual([
      { area: "logic", hunks: 1, findings: 2, confirmed: 1 },
      { area: "state", hunks: 1, findings: 0, confirmed: 0 },
    ]);
  });

  it("counts a sound code hunk that states no area, but not a doc hunk", () => {
    const s = buildCoverageStatement(checklistRecords());
    expect(s.rounds[0]?.areas?.soundNoArea).toBe(1);
  });

  it("leaves the areas out under the current template", () => {
    expect(buildCoverageStatement(records()).rounds[0]?.areas).toBeUndefined();
    expect(buildCoverageStatement(records()).settings.finderTemplate).toBe("current");
  });
});

describe("the run's accounts in the coverage statement", () => {
  it("names the accounts the run asked for, and none for a run on the defaults", () => {
    const own = buildCoverageStatement(
      records({ state: runState({}, { accounts: { claude: "claude/work" } }) }),
    );
    expect(CoverageStatementSchema.parse(own)).toEqual(own);
    expect(own.settings.accounts).toEqual({ claude: "claude/work" });
    expect(buildCoverageStatement(records()).settings.accounts).toBeUndefined();
  });
});

describe("two finder passes in the coverage statement", () => {
  const twoPasses = () =>
    records({
      state: runState({}, { finderPasses: 2 }),
      rounds: [
        {
          round: 1,
          groups: [G01],
          find: {
            round: 1,
            tasks: [
              task("G01-claude", "G01", [
                ["G01-H01", "src/a.ts", "sound"],
                ["G01-H02", "src/b.ts", "missing"],
              ]),
              task(
                "G01-claude-pass2",
                "G01",
                [
                  ["G01-H01", "src/a.ts", "findings"],
                  ["G01-H02", "src/b.ts", "sound"],
                ],
                { pass: 2 },
              ),
            ],
          },
          calls: [
            { key: "find-G01-claude", tier: "large", model: "claude-opus" },
            { key: "find-G01-claude-pass2", tier: "large", model: "claude-opus" },
          ],
        },
      ],
    });

  it("counts a hunk that either pass flagged as having findings, and one either pass examined as examined", () => {
    const s = CoverageStatementSchema.parse(buildCoverageStatement(twoPasses()));
    expect(s.rounds[0]?.hunks).toEqual({ total: 2, sound: 1, findings: 1, missing: 0 });
    expect(s.rounds[0]?.reviewed).toEqual([{ kind: "full", groups: 1, files: 2, lines: 120 }]);
  });

  it("records two passes in the settings, and nothing for one", () => {
    const s = CoverageStatementSchema.parse(buildCoverageStatement(twoPasses()));
    expect(s.settings.finderPasses).toBe(2);
    expect(coverageLines(s).join("\n")).toContain("two finder passes");
    expect(buildCoverageStatement(records()).settings.finderPasses).toBeUndefined();
  });
});

describe("the requirements inventory in the coverage statement", () => {
  it("counts the requirements that reviewers got and those dropped", () => {
    const s = buildCoverageStatement(
      records({
        requirements: {
          requirements: [
            {
              id: "R-01",
              text: "A PIN has 4 to 8 digits.",
              quote: "4 to 8 digit PIN",
              actor: "member",
              paths: [],
              inferred: false,
            },
          ],
          dropped: [{ id: "R-02", reason: "The quote isn't in the statement of intent." }],
          conflicts: [],
        },
      }),
    );
    expect(s.settings.requirements).toEqual({ listed: 1, dropped: 1 });
  });

  it("leaves the count out for a run that took no inventory, or whose call failed", () => {
    expect(buildCoverageStatement(records()).settings.requirements).toBeUndefined();
    const failed = buildCoverageStatement(
      records({ requirements: { requirements: [], dropped: [], conflicts: [], failed: "x" } }),
    );
    expect(failed.settings.requirements).toBeUndefined();
  });
});

describe("review isolation in the coverage statement", () => {
  it("states the run's isolation and the roles that moved to Claude to run as the review user", () => {
    const s = buildCoverageStatement(
      records({
        state: runState({
          isolation: { mode: "required", effective: "review-user", reason: "uid 64900" },
        }),
        reroutes: [{ role: "disprover", from: ["codex"], round: 1 }],
      }),
    );
    expect(CoverageStatementSchema.parse(s)).toEqual(s);
    expect(s.isolation).toEqual({
      run: { mode: "required", effective: "review-user", reason: "uid 64900" },
      reroutes: [{ role: "disprover", from: ["codex"], round: 1 }],
    });
    expect(coverageLines(s)).toContain(
      "- The disprover role moved from codex to Claude in round 1, to run as the review user.",
    );
  });

  it("warns when review roles ran as the container user, also for a run from before the setting", () => {
    const s = buildCoverageStatement(
      records({
        state: runState({
          isolation: {
            mode: "auto",
            effective: "container-user",
            reason: "The image has no review launcher.",
          },
        }),
      }),
    );
    expect(coverageLines(s).filter((l) => l.startsWith("Warning:"))).toEqual([
      "Warning: review roles ran as the container user, which can read the container's credentials (setting auto): The image has no review launcher.",
    ]);
    expect(buildCoverageStatement(records()).isolation).toEqual({});
  });
});
