// Evidence kinds, executed checks for behavior findings, honest reruns, and
// "by design" disproofs that need a citation. Every case is a disprover
// answer with the engine's own rerun of its script: no model call.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_POLICY, FindingInputSchema, type Finding } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import type { VerifyOutput } from "../../src/core.js";
import { ExecaRunner } from "../../src/range/exec.js";
import { ScriptEnvironmentError } from "../../src/verify/environment.js";
import {
  checkDesignCitation,
  claimsByDesign,
  decideVerdict,
  rerunOutcome,
  verifyFinding,
  type BaseWorktree,
  type ScriptRun,
} from "../../src/verify/verify.js";
import { tempDir } from "../tmp.js";

function out(extra: Partial<VerifyOutput> = {}): VerifyOutput {
  return {
    verdict: "confirmed",
    verification: "script",
    evidence: "The handler at src/a.ts:12 throws on an empty list.",
    presentAtBase: false,
    script: null,
    ...extra,
  };
}

const run = (exitCode: number, extra: Partial<ScriptRun> = {}): ScriptRun => ({
  exitCode,
  timedOut: false,
  output: "",
  ...extra,
});

const staticScript = { path: "check.py", interpreter: "python3" };
const executed = { path: "check.mjs", interpreter: "node", runsCode: true };

describe("evidence kinds", () => {
  it("calls a reproduced script that only reads source text a static script", () => {
    expect(decideVerdict(out({ script: staticScript }), run(1), run(0)).evidenceKind).toBe(
      "static-script",
    );
  });

  it("calls a reproduced script that runs the changed code an executed check", () => {
    expect(decideVerdict(out({ script: executed }), run(1), run(0)).evidenceKind).toBe("executed");
  });

  it("calls a verdict without a script, or whose script didn't reproduce or run, reading", () => {
    expect(decideVerdict(out({ verification: "code-reading" }), null, null).evidenceKind).toBe(
      "reading",
    );
    expect(decideVerdict(out({ script: staticScript }), run(0), null).evidenceKind).toBe("reading");
    expect(decideVerdict(out({ script: executed }), run(2), null).evidenceKind).toBe("reading");
    const disproof = out({
      verdict: "disproved",
      verification: "code-reading",
      evidence: "send() checks the attempt count on line 12 and stops after three tries.",
    });
    expect(decideVerdict(disproof, null, null).evidenceKind).toBe("reading");
  });
});

describe("an environment failure in the rerun", () => {
  it("records the rerun as not run with the reason, and leaves the verdict to reading", () => {
    const failed = run(127, {
      notStarted: true,
      environmentError: "The setup command `pnpm install --offline` failed with exit 1.",
    });
    const d = decideVerdict(out({ script: executed }), failed, null);
    expect(d).toMatchObject({
      verdict: "confirmed",
      verification: "code-reading",
      evidenceKind: "reading",
    });
    expect(d.evidence).toMatch(/Engine rerun at tip: not run.*pnpm install --offline/);
    expect(d.evidence).toMatch(/not evidence for or against/);
  });

  it("counts a script that can't load an installed dependency as not run", () => {
    const missing = run(1, { output: "Error: Cannot find module 'hono'\nRequire stack: ..." });
    expect(rerunOutcome(missing)).toBe("not_run");
    expect(rerunOutcome(run(1, { output: "ModuleNotFoundError: No module named 'flask'" }))).toBe(
      "not_run",
    );
    const d = decideVerdict(out({ script: executed }), missing, null);
    expect(d.evidenceKind).toBe("reading");
    expect(d.evidence).toMatch(/not evidence for or against/);
  });

  it("tells the four rerun outcomes apart", () => {
    expect(rerunOutcome(run(1))).toBe("reproduced");
    expect(rerunOutcome(run(0))).toBe("clean");
    expect(rerunOutcome(run(2))).toBe("failed");
    expect(rerunOutcome(run(127, { notStarted: true }))).toBe("not_run");
  });
});

describe("executed checks for behavior findings", () => {
  const behavior = { behavior: true };
  const disproof = out({
    verdict: "disproved",
    verification: "script",
    evidence: "The guard at src/a.ts:10 returns 400 before the handler reads the list.",
    script: executed,
  });

  it("keeps a disproof whose executed check ran clean, as executed evidence", () => {
    expect(decideVerdict(disproof, run(0), null, [], false, behavior)).toMatchObject({
      verdict: "disproved",
      evidenceKind: "executed",
    });
  });

  it("refuses a disproof that its own executed check contradicts", () => {
    const d = decideVerdict(disproof, run(1), null, [], false, behavior);
    expect(d.verdict).toBe("unverified");
    expect(d.evidence).toMatch(/reproduced the flaw/);
  });

  it("doesn't confirm a behavior finding whose executed check ran clean", () => {
    const d = decideVerdict(out({ script: executed }), run(0), null, [], false, behavior);
    expect(d.verdict).toBe("unverified");
    expect(d.evidence).toMatch(/didn't reproduce/);
  });

  it("keeps a confirmed verdict on reading when only a static script ran clean", () => {
    const d = decideVerdict(out({ script: staticScript }), run(0), null, [], false, behavior);
    expect(d).toMatchObject({ verdict: "confirmed", evidenceKind: "reading" });
  });
});

describe("a disproof that calls the behavior intended", () => {
  const byDesign = out({
    verdict: "disproved",
    verification: "code-reading",
    evidence:
      "The behavior occurs, but it is intended: the ChoreInput doc comment says the start date defaults to today.",
    disproofBasis: "by_design",
  });

  it("becomes an intent question without a citation", () => {
    const d = decideVerdict(byDesign, null, null, [], false, {
      design: { problem: "The disproof cites no source of intent." },
    });
    expect(d.verdict).toBe("intent_question");
    expect(d.question).toMatch(/intended/);
    expect(d.evidence).toMatch(/cites no source of intent/);
  });

  it("stays a disproof with a citation the engine checked", () => {
    expect(
      decideVerdict(byDesign, null, null, [], false, { design: { problem: null } }).verdict,
    ).toBe("disproved");
  });

  it("stays a disproof with a checked citation when its executed check shows the behavior", () => {
    const d = decideVerdict({ ...byDesign, script: executed }, run(1), null, [], false, {
      design: { problem: null },
    });
    expect(d).toMatchObject({ verdict: "disproved", evidenceKind: "reading" });
    expect(d.evidence).toMatch(/checked citation rules intended/);
    // Without the citation, the run still asks a person.
    expect(
      decideVerdict({ ...byDesign, script: executed }, run(1), null, [], false, {
        design: { problem: "The disproof cites no source of intent." },
      }).verdict,
    ).toBe("intent_question");
  });

  it("finds an uncited 'by design' ruling in the evidence when the basis isn't given", () => {
    const { disproofBasis: _basis, ...rest } = byDesign;
    expect(decideVerdict(rest, null, null).verdict).toBe("intent_question");
    const mechanism = out({
      verdict: "disproved",
      verification: "code-reading",
      evidence: "The handler at src/a.ts:20 rejects an empty list with 400 before it reads it.",
    });
    expect(decideVerdict(mechanism, null, null).verdict).toBe("disproved");
  });

  const uncited = (evidence: string) =>
    claimsByDesign({ verdict: "disproved", evidence, disproofBasis: undefined });

  it.each([
    "signin.ts:91-98 locks on the 5th wrong PIN and returns wrong_pin. auth.test.ts:134-140 asserts 401. Tested, deliberate behavior.",
    "The 401 on the fifth attempt is deliberate behavior.",
    "This is a deliberate decision: the lockout starts on the next attempt.",
    "The behavior is intended.",
    "The behavior is expected: the lockout shows on the sixth attempt.",
    "Expected behavior; nothing to fix.",
    "Working as designed.",
    "The handler works as intended.",
    "It returns 401 on purpose.",
    "Tested and asserted behavior: auth.test.ts:134 checks the 401.",
    "The test asserts this behavior at auth.test.ts:134.",
  ])("reads an uncited ruling that the behavior is intended: %s", (evidence) => {
    expect(uncited(evidence)).toBe(true);
  });

  it.each([
    "The handler at src/a.ts:20 rejects an empty list with 400 before it reads it.",
    "Cannot happen: the caller validates the id at src/a.ts:12 first.",
    "The input is expected to be a list, and src/a.ts:12 checks it before the loop.",
    "Can't happen: tests/a.test.ts:12 runs the path and gets 400, and src/a.ts:9 guards it.",
    "The lock is taken deliberately early at src/a.ts:40, so the race can't occur.",
  ])("leaves a disproof that the failure can't happen alone: %s", (evidence) => {
    expect(uncited(evidence)).toBe(false);
  });
});

describe("a disproof whose evidence says the failure can happen", () => {
  const disproof = (evidence: string, extra: Partial<VerifyOutput> = {}) =>
    out({
      verdict: "disproved",
      verification: "code-reading",
      evidence,
      disproofBasis: "cannot_happen",
      ...extra,
    });

  it.each([
    "src/steps.ts:11 maps non-finite input to the first step. Infinity is not a realistic input; trivial cost.",
    "src/group.tsx:41 uses findIndex on the value. Duplicate values are a caller bug, so it does not occur in practice.",
    "The handlers call focusControl without a disabled check. A form focusing a disabled control is a caller error. Negligible impact.",
    "src/a11y.ts:52 misses a closing quote, giving double punctuation. The effect is harmless in speech.",
    "The race is rare: it needs two saves within one tick.",
    "This is unlikely, because callers pass a trimmed name.",
    "An edge case: an empty list reaches the loop at src/a.ts:12.",
    "It fails only when the list is empty, which callers avoid.",
    "The overflow happens only if the count passes 2^31.",
    "In theory a second click can slip through before the flag is set.",
  ])("doesn't accept it as a disproof: %s", (evidence) => {
    const decision = decideVerdict(disproof(evidence), null, null);
    expect(decision.verdict).toBe("unverified");
    expect(decision.evidence).toMatch(/says the failure can happen/);
  });

  it("reads the same words in a disproof that gives no basis", () => {
    const decision = decideVerdict(
      disproof("The race is rare: it needs two saves within one tick.", {
        disproofBasis: undefined,
      }),
      null,
      null,
    );
    expect(decision.verdict).toBe("unverified");
  });

  it.each([
    "The handler at src/a.ts:20 rejects an empty list with 400 before it reads it.",
    "Cannot happen: the caller validates the id at src/a.ts:12 first.",
    "The function is only called when the list is non-empty, at src/a.ts:30, the one call site.",
    "src/a.ts:9 clamps the count to 100, so the overflow can't occur.",
  ])("accepts a disproof that shows the failure can't happen: %s", (evidence) => {
    expect(decideVerdict(disproof(evidence), null, null).verdict).toBe("disproved");
  });

  it("doesn't accept a disproof that only calls the failure not worth fixing", () => {
    const decision = decideVerdict(
      disproof("The double period is cosmetic and costs too little to fix.", {
        disproofBasis: "not_worth_fixing",
      }),
      null,
      null,
    );
    expect(decision.verdict).toBe("unverified");
    expect(decision.evidence).toMatch(/must show that the failure can't happen/);
  });
});

describe("checkDesignCitation", () => {
  function dirs() {
    const root = tempDir("aio-cite-");
    const tip = join(root, "tip");
    const base = join(root, "base");
    mkdirSync(join(tip, "docs", "adr"), { recursive: true });
    mkdirSync(join(tip, "src"), { recursive: true });
    mkdirSync(join(base, "src"), { recursive: true });
    writeFileSync(
      join(tip, "docs", "adr", "0003-start-date.md"),
      "# Start date\n\nAn edit without a start date keeps the stored start date.\n",
    );
    writeFileSync(join(tip, "src", "chore.ts"), "/** Default: today. */\nexport const x = 1;\n");
    writeFileSync(join(base, "src", "rotation.ts"), "// Rotation skips inactive members.\n");
    return { tip, base };
  }
  const answer = (designCitation: VerifyOutput["designCitation"]) =>
    out({
      verdict: "disproved",
      verification: "code-reading",
      evidence: "It is intended.",
      disproofBasis: "by_design",
      ...(designCitation ? { designCitation } : {}),
    });

  it("accepts a quote from the owner's intent, an ADR, or code that existed at the base", async () => {
    const { tip, base } = dirs();
    const ctx = {
      intent: { source: "owner" as const, text: "Members can   undo their own entries only." },
      tipDir: tip,
      baseDir: base,
    };
    for (const citation of [
      { source: "intent" as const, location: "brief", quote: "members can undo their own entries" },
      {
        source: "adr" as const,
        location: "docs/adr/0003-start-date.md",
        quote: "An edit without a start date keeps the stored start date.",
      },
      {
        source: "base_code" as const,
        location: "src/rotation.ts:1",
        quote: "Rotation skips inactive members.",
      },
    ]) {
      expect(await checkDesignCitation(answer(citation), ctx)).toBeNull();
    }
  });

  it("refuses no citation, a quote that isn't there, and code the change introduced", async () => {
    const { tip, base } = dirs();
    const ctx = { intent: undefined, tipDir: tip, baseDir: base };
    expect(await checkDesignCitation(answer(undefined), ctx)).toMatch(/cites no source/);
    expect(
      await checkDesignCitation(
        answer({ source: "intent", location: "brief", quote: "undo their own entries" }),
        ctx,
      ),
    ).toMatch(/no statement of intent/);
    expect(
      await checkDesignCitation(
        answer({ source: "base_code", location: "src/chore.ts:1", quote: "Default: today." }),
        ctx,
      ),
    ).toMatch(/base/);
    expect(
      await checkDesignCitation(
        answer({ source: "adr", location: "src/chore.ts", quote: "Default: today." }),
        ctx,
      ),
    ).toMatch(/ADR/);
    // A file outside the base holds the quote, so only containment refuses it.
    writeFileSync(join(base, "..", "outside.ts"), "// anything at all\n");
    expect(
      await checkDesignCitation(
        answer({ source: "base_code", location: "../outside.ts", quote: "anything at all" }),
        ctx,
      ),
    ).toMatch(/isn't at the base/);
  });

  it("refuses a quote that its source doesn't hold", async () => {
    const { tip, base } = dirs();
    const ctx = {
      intent: { source: "owner" as const, text: "Members can undo their own entries only." },
      tipDir: tip,
      baseDir: base,
    };
    expect(
      await checkDesignCitation(
        answer({ source: "intent", location: "brief", quote: "members can undo any entry" }),
        ctx,
      ),
    ).toMatch(/isn't in the statement of intent/);
    expect(
      await checkDesignCitation(
        answer({
          source: "adr",
          location: "docs/adr/0003-start-date.md",
          quote: "An edit without a start date clears it.",
        }),
        ctx,
      ),
    ).toMatch(/isn't in the ADR/);
    expect(
      await checkDesignCitation(
        answer({
          source: "base_code",
          location: "src/rotation.ts:1",
          quote: "Rotation skips every member.",
        }),
        ctx,
      ),
    ).toMatch(/the change wrote it/);
  });

  it("has nothing to check on a disproof that doesn't call the behavior intended", async () => {
    const { tip } = dirs();
    const plain = out({
      verdict: "disproved",
      verification: "code-reading",
      evidence: "The handler at src/a.ts:20 rejects an empty list with 400.",
    });
    expect(await checkDesignCitation(plain, { tipDir: tip, baseDir: null })).toBeNull();
  });
});

describe("verifyFinding with executed checks and the rerun environment", () => {
  const finding: Finding = FindingInputSchema.parse({
    id: "F-0001",
    fingerprint: "f",
    severity: "P2",
    severityFields: { impact: "request_fails", reach: "ordinary_sequence", kind: "product_bug" },
    title: "Undo after an edit returns 500",
    file: "a.js",
    lines: [1, 2],
    failureCase: "Undo after an edit returns 500.",
    category: "crash",
    introduced: true,
    reportedBy: "copilot-x",
    verdict: "pending",
    evidence: "",
    runId: "01JC0000000000000000000001",
    round: 1,
    groupId: null,
    origin: "reviewer",
  });

  function deps(output: VerifyOutput) {
    const root = tempDir("aio-exec-");
    const scratch = join(root, "scratch");
    const repo = join(root, "repo");
    const base = join(root, "base");
    for (const d of [scratch, repo, base]) mkdirSync(d);
    return {
      runner: new ExecaRunner(),
      range: { repoPath: repo, baseSha: "b", tipSha: "t", tipRef: "main" },
      policy: DEFAULT_POLICY,
      baseWorktree: { ensure: () => Promise.resolve(base) } as unknown as BaseWorktree,
      scratchDirFor: () => scratch,
      timeoutMs: 1000,
      inScriptCheckout: <T>(side: "tip" | "base", fn: (dir: string) => Promise<T>) =>
        fn(side === "tip" ? repo : base),
      callDisprover: () => Promise.resolve({ vendor: "codex" as const, model: "m", output }),
    };
  }

  it("reruns the executed check behind a disproof and keeps the disproof when it runs clean", async () => {
    const output = out({
      verdict: "disproved",
      evidence: "Undo reloads the entry at src/a.js:4 before it writes, so no 500 happens.",
      script: { path: "check.sh", interpreter: "sh", content: "exit 0\n", runsCode: true },
    });
    const result = await verifyFinding(finding, "codex", deps(output));
    expect(result?.tipRun?.exitCode).toBe(0);
    expect(result?.decision).toMatchObject({ verdict: "disproved", evidenceKind: "executed" });
  });

  it("records a rerun whose checkout couldn't be set up as not run", async () => {
    const output = out({
      script: { path: "check.sh", interpreter: "sh", content: "exit 1\n", runsCode: true },
    });
    const result = await verifyFinding(finding, "codex", {
      ...deps(output),
      inScriptCheckout: () =>
        Promise.reject(new ScriptEnvironmentError("The setup command `make deps` failed.")),
    });
    expect(result?.tipRun).toMatchObject({
      notStarted: true,
      environmentError: "The setup command `make deps` failed.",
    });
    expect(result?.decision).toMatchObject({ verdict: "confirmed", evidenceKind: "reading" });
  });

  it("keeps the tip rerun when only the base checkout couldn't be set up", async () => {
    const output = out({
      script: { path: "check.sh", interpreter: "sh", content: "exit 1\n", runsCode: true },
    });
    const base = deps(output);
    const result = await verifyFinding(finding, "codex", {
      ...base,
      inScriptCheckout: <T>(side: "tip" | "base", fn: (dir: string) => Promise<T>) =>
        side === "base"
          ? Promise.reject(new ScriptEnvironmentError("The setup command failed in the base."))
          : base.inScriptCheckout(side, fn),
    });
    expect(result?.tipRun?.exitCode).toBe(1);
    expect(result?.baseRun).toMatchObject({
      notStarted: true,
      environmentError: "The setup command failed in the base.",
    });
    expect(result?.decision).toMatchObject({ verdict: "confirmed", evidenceKind: "executed" });
    expect(result?.decision.evidence).toMatch(/Engine rerun at base: not run/);
  });

  describe("when the disprover returns no script for a behavior finding", () => {
    const linked = { kind: "linked" as const, setup: [] };
    const reading = out({ verification: "code-reading", evidence: "Read src/a.js:4." });
    const scripted = out({
      script: { path: "check.sh", interpreter: "sh", content: "exit 1\n", runsCode: true },
    });

    function withFollowUp(first: VerifyOutput, second: VerifyOutput | null) {
      const asked: Array<{ prompt: string; sessionId: string; scratchDir?: string }> = [];
      return {
        asked,
        deps: {
          ...deps(first),
          environment: linked,
          callDisprover: () =>
            Promise.resolve({
              vendor: "claude" as const,
              model: "m",
              output: first,
              sessionId: "s-1",
            }),
          continueDisprover: (
            _v: string,
            _f: Finding,
            request: { prompt: string; sessionId: string; scratchDir?: string },
          ) => {
            asked.push(request);
            return Promise.resolve(
              second ? { vendor: "claude" as const, model: "m", output: second } : null,
            );
          },
        },
      };
    }

    it("asks once in the same session, and reruns the script the answer returns", async () => {
      const { asked, deps: d } = withFollowUp(reading, scripted);
      const result = await verifyFinding(finding, "claude", d);
      expect(asked).toHaveLength(1);
      expect(asked[0]?.sessionId).toBe("s-1");
      expect(asked[0]?.scratchDir).toBe(d.scratchDirFor());
      expect(asked[0]?.prompt).toMatch(/no script/);
      expect(asked[0]?.prompt).toMatch(/engine reruns it/);
      expect(result?.tipRun?.exitCode).toBe(1);
      expect(result?.decision).toMatchObject({ verdict: "confirmed", evidenceKind: "executed" });
    });

    it("keeps the first answer when the follow-up returns no script either", async () => {
      const { asked, deps: d } = withFollowUp(reading, out({ verdict: "disproved" }));
      const result = await verifyFinding(finding, "claude", d);
      expect(asked).toHaveLength(1);
      expect(result?.tipRun).toBeNull();
      expect(result?.decision).toMatchObject({ verdict: "confirmed", evidenceKind: "reading" });
    });

    it("doesn't ask when the checkouts can't run the code, or the answer can't use a script", async () => {
      const cases: Array<[VerifyOutput, Partial<{ environment: unknown }>, Finding]> = [
        [scripted, {}, finding],
        [reading, { environment: { kind: "none", setup: [] } }, finding],
        [out({ verdict: "unverified", evidence: "x" }), {}, finding],
        [out({ verdict: "intent_question", question: "q?" }), {}, finding],
        [
          out({ verdict: "disproved", evidence: "By design.", disproofBasis: "by_design" }),
          {},
          finding,
        ],
        [
          reading,
          {},
          {
            ...finding,
            severityFields: {
              impact: "misleading_message",
              reach: "ordinary_sequence",
              kind: "docs",
            },
          },
        ],
      ];
      for (const [first, extra, f] of cases) {
        const { asked, deps: d } = withFollowUp(first, scripted);
        await verifyFinding(f, "claude", { ...d, ...extra } as typeof d);
        expect(asked).toHaveLength(0);
      }
    });
  });

  it("asks a person when a disproof calls the behavior intended without a valid citation", async () => {
    const output = out({
      verdict: "disproved",
      verification: "code-reading",
      evidence: "Undo returns 500 here by design, as the comment in src/a.js says.",
      disproofBasis: "by_design",
      designCitation: { source: "base_code", location: "a.js:1", quote: "Undo may fail." },
    });
    const result = await verifyFinding(finding, "codex", deps(output));
    expect(result?.decision.verdict).toBe("intent_question");
  });
});
