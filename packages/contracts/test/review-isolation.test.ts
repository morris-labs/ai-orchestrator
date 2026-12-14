import { describe, expect, it } from "vitest";
import {
  CoverageStatementSchema,
  EngineHealthSchema,
  EngineInfoSchema,
  EngineProjectSettingsSchema,
  GlobalSettingsPatchSchema,
  ReviewIsolationModeSchema,
  RunIsolationSchema,
  RunStateSchema,
  coverageLines,
  parseConfig,
  reviewIsolationMode,
  runIsolationText,
} from "../src/index.js";

describe("the reviewIsolation setting", () => {
  it("takes auto, required, or off", () => {
    for (const mode of ["auto", "required", "off"]) {
      expect(ReviewIsolationModeSchema.parse(mode)).toBe(mode);
    }
    expect(ReviewIsolationModeSchema.safeParse("on").success).toBe(false);
  });

  it("defaults to auto: a configuration without it reads as auto", () => {
    const settings = parseConfig({});
    expect(settings.reviewIsolation).toBeUndefined();
    expect(reviewIsolationMode(settings)).toBe("auto");
    expect(reviewIsolationMode({ reviewIsolation: "required" })).toBe("required");
    expect(parseConfig({ reviewIsolation: "off" }).reviewIsolation).toBe("off");
    expect(() => parseConfig({ reviewIsolation: "sometimes" })).toThrow();
  });

  it("is patched through the settings route, with null going back to auto", () => {
    expect(GlobalSettingsPatchSchema.parse({ reviewIsolation: "required" })).toEqual({
      reviewIsolation: "required",
    });
    expect(GlobalSettingsPatchSchema.parse({ reviewIsolation: null })).toEqual({
      reviewIsolation: null,
    });
    expect(GlobalSettingsPatchSchema.safeParse({ reviewIsolation: "yes" }).success).toBe(false);
  });

  it("reaches the engine in the project settings file, absent meaning auto", () => {
    expect(
      EngineProjectSettingsSchema.parse({ policyPath: "p.yaml", reviewIsolation: "off" }),
    ).toEqual({ policyPath: "p.yaml", reviewIsolation: "off" });
    expect(EngineProjectSettingsSchema.parse({ policyPath: "p.yaml" })).toEqual({
      policyPath: "p.yaml",
    });
  });
});

describe("a run's isolation record", () => {
  const run = {
    id: "01JB8Z5K3W6Q2V9X4T7R0M1N2P",
    projectId: "p1",
    container: "aio-agent-proj-p1",
    request: {
      projectId: "p1",
      repoPath: "/w/repo",
      base: "origin/main",
      mergeBase: true,
      exactBase: false,
      pipeline: "pre-push",
      profile: "offload",
      readOnly: false,
      includeWorktree: false,
      crossVendor: true,
      roundCap: 3,
      overlapThreshold: 0.5,
      continuationCap: 0,
      depth: "standard",
    },
    status: "running",
    stage: "find",
    round: 1,
    profile: "offload",
    roles: { reviewer: ["claude"], disprover: "codex", confirmer: "codex", fixer: "claude" },
    stopReason: null,
    decision: null,
    createdAt: "2026-12-07T10:00:00.000Z",
    updatedAt: "2026-12-07T10:00:00.000Z",
  };

  it("records the mode, the effective user, and the reason", () => {
    const isolation = {
      mode: "auto",
      effective: "container-user",
      reason: "This image has no review launcher.",
    };
    expect(RunStateSchema.parse({ ...run, isolation }).isolation).toEqual(isolation);
    // A run from before the setting has no record.
    expect(RunStateSchema.parse(run).isolation).toBeUndefined();
    expect(
      RunIsolationSchema.safeParse({ mode: "auto", effective: "root", reason: "x" }).success,
    ).toBe(false);
  });

  it("reads as a short label for a person", () => {
    expect(runIsolationText({ mode: "auto", effective: "review-user", reason: "r" })).toBe(
      "review user (auto)",
    );
    expect(runIsolationText({ mode: "off", effective: "container-user", reason: "r" })).toBe(
      "container user (off)",
    );
    expect(runIsolationText(undefined)).toBe("container user (run predates the setting)");
  });
});

describe("the launcher probe on engine health", () => {
  const health = {
    version: "3.24.0",
    uptimeS: 1,
    engineVersion: "3.24.0",
    container: "aio-agent-proj-p1",
    projectRoot: "/w",
    streamId: "s",
    versionMatches: true,
  };

  it("carries the engine's probe result, and an older engine's health still parses", () => {
    const probe = { kind: "missing", reason: "No launcher at /usr/local/libexec/aio-review-run." };
    expect(EngineHealthSchema.parse({ ...health, reviewIsolation: probe }).reviewIsolation).toEqual(
      probe,
    );
    expect(EngineHealthSchema.parse(health).reviewIsolation).toBeUndefined();
    expect(
      EngineInfoSchema.parse({
        hostPort: 1,
        version: "v",
        healthy: true,
        versionMatches: true,
        reviewIsolation: { kind: "available", reason: "uid 64900", reviewUid: 64900 },
      }).reviewIsolation?.reviewUid,
    ).toBe(64900);
  });
});

describe("the coverage statement's isolation lines", () => {
  const base = CoverageStatementSchema.parse({
    runId: "01JB8Z5K3W6Q2V9X4T7R0M1N2P",
    outcome: "findings",
    summary: "Reviewed 1 of 1 file group.",
    settings: {
      depth: "standard",
      profile: "offload",
      modelTier: null,
      verifyFloor: null,
      readOnly: false,
      wholeProject: false,
      rounds: 1,
      yieldRulesOff: [],
      roles: [],
    },
    intent: { supplied: false, source: null },
    rounds: [],
    excluded: [],
    flows: [],
    flowNotes: [],
    skipped: [],
    candidates: {
      raised: 0,
      merged: 0,
      findings: 0,
      clusters: 0,
      clusterMembers: 0,
      verified: 0,
      scriptChecks: { total: 0, reproduced: 0, clean: 0, failed: 0, notRun: 0 },
      evidence: { executed: 0, staticScript: 0, reading: 0 },
      confirmed: 0,
      fixed: 0,
      disproved: 0,
      waived: 0,
      belowFloor: 0,
      unverified: 0,
      intentQuestions: 0,
      followUps: 0,
      uncheckedAtP2: 0,
    },
    cleanWithheld: [],
    notChecked: [],
  });
  const withIsolation = (isolation: unknown, reroutes?: unknown) =>
    coverageLines(
      CoverageStatementSchema.parse({
        ...base,
        isolation: { run: isolation, ...(reroutes ? { reroutes } : {}) },
      }),
    ).filter((l) => l.startsWith("Isolation") || l.startsWith("Warning") || l.startsWith("- The"));

  it("says nothing for a statement from an engine that predates isolation", () => {
    expect(
      coverageLines(base).filter((l) => /^(Isolation|Warning)|review (roles|user)/.test(l)),
    ).toEqual([]);
  });

  it("states that review roles ran as the review user", () => {
    expect(withIsolation({ mode: "auto", effective: "review-user", reason: "r" })).toEqual([
      "Isolation: review roles ran as the review user, aio-review (setting auto).",
    ]);
  });

  it("warns when review roles ran as the container user, with the reason", () => {
    expect(
      withIsolation({
        mode: "auto",
        effective: "container-user",
        reason: "This image has no review launcher.",
      }),
    ).toEqual([
      "Warning: review roles ran as the container user, which can read the container's credentials (setting auto): This image has no review launcher.",
    ]);
  });

  it("lists the roles that moved to Claude to run as the review user", () => {
    expect(
      withIsolation({ mode: "required", effective: "review-user", reason: "r" }, [
        { role: "disprover", from: ["codex"], round: 1 },
        { role: "reviewer", from: ["copilot", "codex"], round: 2 },
      ]),
    ).toEqual([
      "Isolation: review roles ran as the review user, aio-review (setting required).",
      "- The disprover role moved from codex to Claude in round 1, to run as the review user.",
      "- The reviewer role moved from copilot and codex to Claude in round 2, to run as the review user.",
    ]);
  });
});
