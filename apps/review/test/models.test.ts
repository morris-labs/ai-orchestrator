import { DEFAULT_POLICY, defaultConfig, introducedLabel, VerdictSchema } from "@aio/contracts";
import type { Finding } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import {
  canWaive,
  filterFindings,
  findingVendors,
  NO_FILTER,
} from "../src/screens/findingsModel.js";
import {
  DEFAULT_FORM,
  buildRunRequest,
  formFromBox,
  formRoles,
  setFormProfile,
  setFormRole,
} from "../src/screens/launcherModel.js";
import {
  commaList,
  lines,
  mergePolicyYaml,
  parsePolicyYaml,
  policyToYaml,
} from "../src/screens/policyModel.js";
import {
  draftFrom,
  settingsPatch,
  switchCeilingKind,
  vendorDefaultsPatch,
} from "../src/screens/settingsModel.js";
import { roleConflicts } from "../src/components/rolesModel.js";
import { deepLink, href, parseHash } from "../src/state/router.js";
import { demoBox, demoFindings } from "./helpers/data.js";

describe("buildRunRequest", () => {
  const ok = { ...DEFAULT_FORM, projectId: "p", repoPath: "/r" };
  it("passes parallel calls from 1 to 20 and refuses others", () => {
    expect(buildRunRequest({ ...ok, concurrency: "12" })).toMatchObject({
      ok: true,
      request: { concurrency: 12 },
    });
    for (const bad of ["0", "21", "2.5"]) {
      expect(buildRunRequest({ ...ok, concurrency: bad }).ok).toBe(false);
    }
    const plain = buildRunRequest(ok);
    expect(plain.ok && "concurrency" in plain.request).toBe(false);
  });
  it("refuses parallel calls for a server that would drop them", () => {
    const old = { concurrency: "no" as const };
    const refused = buildRunRequest({ ...ok, concurrency: "1" }, old);
    expect(refused).toMatchObject({ ok: false, errors: [expect.stringMatching(/too old/)] });
    expect(buildRunRequest(ok, old).ok).toBe(true);
  });
  it("refuses parallel calls for a server it can't confirm, without calling it too old", () => {
    const unknown = { concurrency: "unknown" as const };
    const refused = buildRunRequest({ ...ok, concurrency: "1" }, unknown);
    expect(refused).toMatchObject({ ok: false, errors: [expect.stringMatching(/can't confirm/)] });
    expect(refused.ok || refused.errors.join(" ")).not.toMatch(/too old/);
    expect(buildRunRequest(ok, unknown).ok).toBe(true);
  });
  it("applies the design defaults", () => {
    const r = buildRunRequest(ok);
    expect(r).toMatchObject({
      ok: true,
      request: {
        base: "origin/main",
        mergeBase: true,
        exactBase: false,
        profile: "offload",
        depth: "standard",
        roundCap: 2,
        crossVendor: true,
      },
    });
  });

  it.each([
    [{ projectId: "" }, /container/],
    [{ repoPath: "" }, /repository/],
    [{ base: " " }, /base/],
    [{ roundCap: "0" }, /round cap/],
    [{ pipeline: "post-push" as const, prNumber: "" }, /pull request number/],
    [{ base: "pr", tip: "" }, /tip branch/],
  ])("refuses %o", (patch, message) => {
    const r = buildRunRequest({ ...ok, ...patch });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(message);
  });

  it("folds the exact base into mergeBase false and keeps the PR number", () => {
    const r = buildRunRequest({
      ...ok,
      baseMode: "exact",
      pipeline: "post-push",
      prNumber: "42",
      tip: "x",
    });
    expect(r).toMatchObject({
      ok: true,
      request: { mergeBase: false, exactBase: true, prNumber: 42, tip: "x" },
    });
  });

  it("follows the profile's roles until a person changes one", () => {
    expect(formRoles(ok).reviewer).toEqual(["codex", "copilot"]);
    const fast = setFormProfile(ok, "fast");
    expect(fast.roles).toBeNull();
    expect(formRoles(fast).disprover).toEqual(["claude"]);
    const edited = setFormRole(ok, "disprover", ["copilot"]);
    expect(edited.roles).toEqual({ disprover: ["copilot"] });
    // Choosing the defaults again drops the edit.
    expect(setFormRole(edited, "disprover", ["codex"]).roles).toBeNull();
  });

  it("keeps only edited roles when the profile switches", () => {
    const edited = setFormRole(ok, "disprover", ["copilot"]);
    const switched = setFormProfile(edited, "fast");
    expect(formRoles(switched).disprover).toEqual(["copilot"]);
    // The reviewers the person never touched follow the new profile.
    expect(formRoles(switched).reviewer).toEqual(["claude", "codex"]);
    const built = buildRunRequest(switched);
    expect(built.ok).toBe(true);
    if (built.ok) expect(built.request.roles).toEqual({ disprover: "copilot" });
  });

  it("holds a choice that matches only round 1 of a profile", () => {
    const pinned = setFormRole(ok, "reviewer", ["claude", "codex", "copilot"]);
    const built = buildRunRequest(setFormProfile(pinned, "balanced"));
    expect(built.ok).toBe(true);
    if (built.ok) expect(built.request.roles?.reviewer).toEqual(["claude", "codex", "copilot"]);
  });

  it("sends only the roles a person edited", () => {
    const r0 = buildRunRequest(ok);
    expect(r0.ok).toBe(true);
    if (r0.ok) expect(r0.request).not.toHaveProperty("roles");
    const form = setFormRole(setFormRole(ok, "confirmer", ["copilot"]), "reviewer", ["codex"]);
    const r = buildRunRequest(form);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.request.roles).toEqual({ reviewer: ["codex"], confirmer: "copilot" });
    // The same vendors in another order are no change.
    const r2 = buildRunRequest(setFormRole(ok, "reviewer", ["copilot", "codex"]));
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.request).not.toHaveProperty("roles");
  });

  it("leaves the fixer and confirmer out of a read-only request", () => {
    const form = setFormRole(setFormRole(ok, "fixer", ["codex"]), "disprover", ["copilot"]);
    const r = buildRunRequest({ ...form, readOnly: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.request.roles).toEqual({ disprover: "copilot" });
  });

  it("sends the cross-vendor choice and warns about conflicting roles", () => {
    const r = buildRunRequest({ ...ok, crossVendor: false });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.request.crossVendor).toBe(false);
    const conflicts = formRoles(setFormRole(ok, "confirmer", ["claude"]));
    expect(roleConflicts(conflicts, true).join()).toMatch(/claude can't confirm/);
    expect(roleConflicts(conflicts, false)).toEqual([]);
    const reviewerDisproves = formRoles(ok);
    expect(roleConflicts(reviewerDisproves, true).join()).toMatch(/codex can't disprove/);
  });

  it("refuses a run with no reviewer", () => {
    const r = buildRunRequest(setFormRole(ok, "reviewer", []));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toContain("Choose at least one reviewer.");
  });

  it("prefills from a box", () => {
    const f = formFromBox(DEFAULT_FORM, demoBox());
    expect(f).toMatchObject({
      projectId: "example-app-1a2b3c4d",
      boxId: "aio-agent-emails_not_sending",
      repoPath: "/home/user/src/example-app/.worktrees/Emails_not_sending",
      tip: "claude/Emails_not_sending",
    });
  });

  it("prefills the container path of a Windows box", () => {
    const box = { ...demoBox(), worktree: "C:/Users/dev/app/.worktrees/fix" };
    expect(formFromBox(DEFAULT_FORM, box).repoPath).toBe(
      "/mnt/host/c/Users/dev/app/.worktrees/fix",
    );
    expect(formFromBox(DEFAULT_FORM, box, "/mnt/host/c/x").repoPath).toBe("/mnt/host/c/x");
  });
});

describe("finding origin label", () => {
  it("labels bugs already in the base without adding a separate verdict", () => {
    expect(introducedLabel(false)).toBe("Already in the base");
    expect(introducedLabel(null)).toMatch(/^Unknown/);
    expect(VerdictSchema.options).toEqual(["pending", "confirmed", "disproved", "fixed", "waived"]);
  });
});

describe("filterFindings", () => {
  const all = demoFindings();
  it.each([
    [NO_FILTER, ["F-0001", "F-0007", "F-0002", "F-0003", "F-0008", "F-0004"]],
    [{ ...NO_FILTER, round: 2 }, ["F-0007", "F-0008"]],
    [{ ...NO_FILTER, vendor: "copilot" as const }, ["F-0001", "F-0002", "F-0008"]],
    [{ ...NO_FILTER, severity: "P1" as const }, ["F-0001", "F-0007"]],
    [{ ...NO_FILTER, verdict: "fixed" as const }, ["F-0001", "F-0003"]],
  ])("%o", (filter, want) => {
    expect(filterFindings(all, filter).map((f) => f.id)).toEqual(want);
  });

  it("ranks by severity, then reach, and lists a cluster's members after their representative", () => {
    const [base] = all;
    const f = (id: string, patch: Partial<Finding>): Finding => ({ ...base!, id, ...patch });
    const ranked = filterFindings(
      [
        f("F-0101", { severity: "P3" }),
        f("F-0102", { severity: "P2", duplicateOf: "F-0104" }),
        f("F-0103", {
          severity: "P2",
          severityFields: {
            impact: "wrong_result",
            reach: "unusual_input_or_timing",
            kind: "product_bug",
          },
        }),
        f("F-0104", {
          severity: "P2",
          severityFields: { impact: "wrong_result", reach: "default_path", kind: "product_bug" },
        }),
      ],
      NO_FILTER,
    );
    expect(ranked.map((x) => x.id)).toEqual(["F-0104", "F-0102", "F-0103", "F-0101"]);
  });

  it("lists every vendor that raised a finding", () => {
    expect(findingVendors(all.find((f) => f.id === "F-0001")!)).toEqual(["codex", "copilot"]);
  });

  it.each([
    ["pending", true],
    ["confirmed", true],
    ["fixed", false],
    ["disproved", false],
    ["waived", false],
  ] as const)("canWaive(%s)", (verdict, want) => {
    expect(canWaive({ ...all[0]!, verdict })).toBe(want);
  });
});

describe("policy YAML", () => {
  it("round-trips the default policy", () => {
    const r = parsePolicyYaml(policyToYaml(DEFAULT_POLICY));
    expect(r).toEqual({ ok: true, policy: DEFAULT_POLICY });
  });

  it.each([
    ["version: 1\nriskPaths: [src/auth/**]\n", true, ""],
    ["", false, /version/],
    ["version: 2\n", false, /version/],
    ["version: 1\nrisk_paths: []\n", false, /Unrecognized key/],
    ["version: 1\n  bad: [", false, /YAML/],
  ])("%j", (text, ok, message) => {
    const r = parsePolicyYaml(text);
    expect(r.ok).toBe(ok);
    if (!r.ok) expect(r.errors.join(" ")).toMatch(message);
  });

  it("splits form fields", () => {
    expect(lines(" a \n\n b\n")).toEqual(["a", "b"]);
    expect(commaList("a, b ,")).toEqual(["a", "b"]);
    expect(commaList(" ")).toBeUndefined();
  });
});

describe("settingsPatch", () => {
  const s = defaultConfig();
  it("returns null when nothing changed", () => {
    expect(settingsPatch(s, draftFrom(s))).toBeNull();
  });

  it("sends only the changed ceiling and toggle", () => {
    const d = draftFrom(s);
    d.ceilings.codex = { kind: "utilization", window: "5h", max: 0.5 };
    d.notifications.roundSummary = false;
    expect(settingsPatch(s, d)).toEqual({
      ceilings: { codex: { kind: "utilization", window: "5h", max: 0.5 } },
      notifications: { roundSummary: false },
    });
  });

  it("sends changed vendor defaults and clears an emptied one with null", () => {
    const set = {
      ...s,
      vendorDefaults: {
        claude: { model: "claude-opus-5-5", effort: "high" as const },
        codex: {},
        copilot: { model: "auto" },
      },
    };
    const d = draftFrom(set);
    expect(d.vendorDefaults).toEqual({
      claudeModel: "claude-opus-5-5",
      claudeEffort: "high",
      codexModel: "",
      copilotModel: "auto",
    });
    d.vendorDefaults.claudeEffort = "";
    d.vendorDefaults.codexModel = " gpt-6-codex ";
    d.vendorDefaults.copilotModel = "";
    expect(vendorDefaultsPatch(set, d.vendorDefaults)).toEqual({
      claude: { effort: null },
      codex: { model: "gpt-6-codex" },
    });
    d.vendorDefaults.copilotModel = "gpt-6";
    expect(settingsPatch(set, d)?.vendorDefaults?.copilot).toEqual({ model: "gpt-6" });
  });

  it("switches a ceiling kind with defaults", () => {
    expect(switchCeilingKind(s.ceilings.claude, "spend")).toEqual({
      kind: "spend",
      period: "month",
      maxUsd: 70,
    });
    expect(switchCeilingKind(s.ceilings.claude, "utilization")).toBe(s.ceilings.claude);
  });
});

describe("router", () => {
  it.each([
    ["", "launch", {}],
    ["#/runs", "runs", {}],
    ["#/runs/ABC", "run", { runId: "ABC" }],
    ["#/findings?run=R&finding=F-0001", "findings", {}],
    ["#/nowhere", "launch", {}],
  ])("parseHash(%j)", (hash, name, params) => {
    const r = parseHash(hash);
    expect(r.name).toBe(name);
    expect(r.params).toEqual(params);
  });

  it("builds hrefs and reads the deep link", () => {
    expect(href("/findings", { run: "R", finding: undefined })).toBe("#/findings?run=R");
    expect(parseHash("#/findings?run=R&finding=F-0001").query.get("finding")).toBe("F-0001");
    expect(deepLink("?project=p&box=b")).toEqual({ project: "p", box: "b", machine: null });
    expect(deepLink("")).toEqual({ project: null, box: null, machine: null });
    expect(deepLink("?box=b&machine=m1")).toEqual({ project: null, box: "b", machine: "m1" });
  });

  it("keeps a malformed percent-escape in the hash instead of throwing", () => {
    expect(() => parseHash("#/runs/%E0%A4")).not.toThrow();
    expect(parseHash("#/runs/%E0%A4").params.runId).toBe("%E0%A4");
    expect(parseHash("#/runs/a%20b").params.runId).toBe("a b");
  });
});

describe("buildRunRequest model tier", () => {
  const form = { ...DEFAULT_FORM, projectId: "p", repoPath: "/w" };
  it("sends codexAstra only when chosen, and only to a server that takes it", () => {
    const plain = buildRunRequest(form);
    expect(plain.ok && "codexAstra" in plain.request).toBe(false);
    const astra = buildRunRequest({ ...form, codexAstra: true });
    expect(astra.ok && astra.request.codexAstra).toBe(true);
    for (const codexAstra of ["no", "unknown"] as const) {
      const refused = buildRunRequest(
        { ...form, codexAstra: true },
        { concurrency: "yes", codexAstra },
      );
      expect(refused.ok).toBe(false);
      expect(buildRunRequest(form, { concurrency: "yes", codexAstra }).ok).toBe(true);
    }
  });

  it("sends auto by default and a fixed tier when chosen", () => {
    const auto = buildRunRequest(form);
    expect(auto.ok && auto.request.modelTier).toBe("auto");
    const fixed = buildRunRequest({ ...form, modelTier: "medium" });
    expect(fixed.ok && fixed.request.modelTier).toBe("medium");
    expect(auto.ok && auto.request.verifyFloor).toBe("P2");
    const all = buildRunRequest({ ...form, verifyFloor: "all" });
    expect(all.ok && all.request.verifyFloor).toBe("nit");
    const thorough = buildRunRequest({ ...form, depth: "thorough" });
    expect(thorough.ok && thorough.request.verifyFloor).toBe("P2");
    expect(thorough.ok && thorough.request.finderTemplate).toBe("checklist");
    expect(thorough.ok && thorough.request.roundCap).toBe(25);
    const capped = buildRunRequest({ ...form, roundCap: "9" });
    expect(capped.ok && capped.request.roundCap).toBe(9);
    const floor = buildRunRequest({ ...form, verifyFloor: "P2" });
    expect(floor.ok && floor.request.verifyFloor).toBe("P2");
  });
});

describe("the policy file's groupSizeLimit", () => {
  it("stays out of a file written from the default", () => {
    expect(policyToYaml(DEFAULT_POLICY)).not.toContain("groupSizeLimit");
    expect(mergePolicyYaml("", DEFAULT_POLICY)).not.toContain("groupSizeLimit");
  });

  it("is written when it differs, and removed when it returns to the default", () => {
    const text = mergePolicyYaml("version: 1\n", { ...DEFAULT_POLICY, groupSizeLimit: 77 });
    expect(text).toContain("groupSizeLimit: 77");
    expect(mergePolicyYaml(text, DEFAULT_POLICY)).not.toContain("groupSizeLimit");
  });

  it("keeps a named value that didn't change", () => {
    const text = `version: 1\ngroupSizeLimit: ${DEFAULT_POLICY.groupSizeLimit}\n`;
    expect(mergePolicyYaml(text, DEFAULT_POLICY)).toBe(text);
  });
});
