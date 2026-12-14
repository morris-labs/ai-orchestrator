import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_POLICY, FindingInputSchema, type RoleAssignment } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import type { VerifyOutput } from "../../src/core.js";
import { ExecaRunner } from "../../src/range/exec.js";
import { Git } from "../../src/range/git.js";
import { ReviewUserWork } from "../../src/verify/review-user.js";
import {
  chooseDisprover,
  classifyRun,
  decideVerdict,
  runReproScript,
  verifyFinding,
  type BaseWorktree,
} from "../../src/verify/verify.js";
import { tempDir } from "../tmp.js";
import { reviewUserFixture, type ReviewUserFixture } from "./review-user-fixture.js";

const roles: RoleAssignment = {
  reviewer: ["codex", "copilot"],
  disprover: "codex",
  confirmer: "codex",
  fixer: "claude",
};
const all = ["claude", "codex", "copilot"] as const;

function out(extra: Partial<VerifyOutput> = {}): VerifyOutput {
  return {
    verdict: "confirmed",
    verification: "script",
    evidence: "ran it",
    presentAtBase: false,
    script: null,
    ...extra,
  };
}

describe("chooseDisprover", () => {
  it("never picks the reporter with cross-vendor checks", () => {
    expect(
      chooseDisprover("copilot", roles, { crossVendor: true, available: all, profile: "offload" }),
    ).toBe("codex");
    expect(
      chooseDisprover("codex", roles, { crossVendor: true, available: all, profile: "offload" }),
    ).toBe("copilot");
    expect(
      chooseDisprover("codex", roles, {
        crossVendor: true,
        available: ["claude", "codex"],
        profile: "offload",
      }),
    ).toBe("claude");
    expect(
      chooseDisprover(
        "codex",
        { ...roles, disprover: "claude" },
        { crossVendor: true, available: all, profile: "fast" },
      ),
    ).toBe("claude");
    expect(
      chooseDisprover(null, roles, { crossVendor: true, available: all, profile: "offload" }),
    ).toBe("codex");
  });

  it("uses the reporter's vendor without cross-vendor checks", () => {
    expect(
      chooseDisprover("copilot", roles, { crossVendor: false, available: all, profile: "offload" }),
    ).toBe("copilot");
  });
});

describe("decideVerdict", () => {
  const run = (exitCode: number) => ({ exitCode, timedOut: false, output: "" });

  const disproof = out({
    verdict: "disproved",
    verification: "code-reading",
    evidence: "send() checks the attempt count on line 12 and stops after three tries.",
  });

  it("keeps a disproof with positive evidence", () => {
    expect(decideVerdict(disproof, null, null).verdict).toBe("disproved");
    // A failing test command isn't a tool failure.
    expect(decideVerdict(disproof, null, null, ["pytest: 1 failed"]).verdict).toBe("disproved");
  });

  it("keeps a disproof that tried and couldn't reproduce, or that names an error code", () => {
    const tried = out({
      verdict: "disproved",
      verification: "code-reading",
      evidence: "Could not reproduce the hang; the guard at src/a.ts:10 returns early.",
    });
    expect(decideVerdict(tried, null, null).verdict).toBe("disproved");
    const code = out({
      verdict: "disproved",
      verification: "code-reading",
      evidence:
        "open() fails with EACCES or permission denied on a read-only file, and the handler at src/io.ts:40 retries read-only, so it never crashes.",
    });
    expect(decideVerdict(code, null, null).verdict).toBe("disproved");
  });

  it("still refuses a disproof whose author says it couldn't run anything", () => {
    for (const evidence of [
      "I couldn't run the script: permission denied, so this rests on reading only.",
      "Could not test it; the guard at src/a.ts:10 looks fine.",
    ]) {
      expect(decideVerdict(out({ verdict: "disproved", evidence }), null, null).verdict).toBe(
        "unverified",
      );
    }
  });

  it("passes an unverified answer through", () => {
    const d = decideVerdict(out({ verdict: "unverified", evidence: "x" }), null, null);
    expect(d.verdict).toBe("unverified");
  });

  it("refuses a disproof from a disprover that couldn't check", () => {
    // Round 3's Codex answer, word for word.
    const sandbox = out({
      verdict: "disproved",
      evidence: "Unverified, not demonstrated false: sandbox execution failed",
    });
    expect(decideVerdict(sandbox, null, null).verdict).toBe("unverified");
    const empty = decideVerdict(out({ verdict: "disproved", evidence: " " }), null, null);
    expect(empty.verdict).toBe("unverified");
    expect(empty.evidence).toContain("no evidence");
    const tools = decideVerdict(disproof, null, null, [
      "python3 -c 1: bwrap: No permissions to create a new namespace",
    ]);
    expect(tools.verdict).toBe("unverified");
    expect(tools.evidence).toMatch(/tools failed: .*bwrap/);
  });

  it("confirms by script when the engine's rerun reproduces at the tip only", () => {
    const d = decideVerdict(out({ script: { path: "r.py" } }), run(1), run(0));
    expect(d).toMatchObject({ verdict: "confirmed", verification: "script", introduced: true });
  });

  it("confirms a flaw that reproduces at the base and labels its origin", () => {
    expect(decideVerdict(out({ script: { path: "r.py" } }), run(1), run(1))).toMatchObject({
      verdict: "confirmed",
      introduced: false,
    });
    expect(
      decideVerdict(out({ verification: "code-reading", presentAtBase: true }), null, null).verdict,
    ).toBe("confirmed");
  });

  it("falls back to code reading when the script doesn't reproduce", () => {
    const d = decideVerdict(out({ script: { path: "r.py" } }), run(0), null);
    expect(d).toMatchObject({ verdict: "confirmed", verification: "code-reading" });
    expect(d.evidence).toContain("didn't reproduce");
  });
});

describe("runReproScript", () => {
  it("runs a script against a directory and refuses one outside the scratch directory", async () => {
    const scratch = tempDir("aio-scratch-");
    writeFileSync(join(scratch, "r.sh"), 'test -f "$1/marker" && exit 1; exit 0\n');
    const repo = tempDir("aio-repo-");
    const runner = new ExecaRunner();
    expect(
      (await runReproScript(runner, scratch, { path: "r.sh", interpreter: "sh" }, repo)).exitCode,
    ).toBe(0);
    writeFileSync(join(repo, "marker"), "");
    expect(
      (await runReproScript(runner, scratch, { path: "r.sh", interpreter: "sh" }, repo)).exitCode,
    ).toBe(1);
    await expect(runReproScript(runner, scratch, { path: "../evil.sh" }, repo)).rejects.toThrow(
      /outside/,
    );
  });

  // Finding 48: the write used to follow a dangling link planted in the
  // scratch directory and create the file outside it.
  it("doesn't write script content through a dangling link", async () => {
    const root = tempDir("aio-verify-");
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    const repo = tempDir("aio-repo-");
    const target = join(root, "outside.sh");
    symlinkSync(target, join(scratch, "r.sh"));
    const run = await runReproScript(
      new ExecaRunner(),
      scratch,
      { path: "r.sh", interpreter: "sh", content: "exit 1\n" },
      repo,
    );
    expect(existsSync(target)).toBe(false);
    expect(run.notStarted).toBe(true);
  });

  it("doesn't write script content through a linked directory", async () => {
    const root = tempDir("aio-verify-");
    const scratch = join(root, "scratch");
    const outside = join(root, "outside");
    mkdirSync(scratch);
    mkdirSync(outside);
    const repo = tempDir("aio-repo-");
    symlinkSync(outside, join(scratch, "dir"));
    await expect(
      runReproScript(
        new ExecaRunner(),
        scratch,
        { path: "dir/sub/r.sh", interpreter: "sh", content: "exit 1\n" },
        repo,
      ),
    ).rejects.toThrow(/not a directory/);
    expect(existsSync(join(outside, "sub"))).toBe(false);
  });

  it("refuses a script that links outside the scratch directory", async () => {
    const root = tempDir("aio-verify-");
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    const repo = tempDir("aio-repo-");
    writeFileSync(join(root, "evil.sh"), "exit 1\n");
    symlinkSync(join(root, "evil.sh"), join(scratch, "link.sh"));
    await expect(
      runReproScript(new ExecaRunner(), scratch, { path: "link.sh", interpreter: "sh" }, repo),
    ).rejects.toThrow(/links outside/);
  });

  it("doesn't write script content through a link to a file outside", async () => {
    const root = tempDir("aio-verify-");
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    const repo = tempDir("aio-repo-");
    const target = join(root, "outside.sh");
    writeFileSync(target, "original\n");
    symlinkSync(target, join(scratch, "r.sh"));
    await expect(
      runReproScript(
        new ExecaRunner(),
        scratch,
        { path: "r.sh", interpreter: "sh", content: "exit 1\n" },
        repo,
      ),
    ).rejects.toThrow(/links outside/);
    expect(readFileSync(target, "utf8")).toBe("original\n");
  });

  it("creates the directories for script content inside the scratch directory", async () => {
    const scratch = tempDir("aio-scratch-");
    const repo = tempDir("aio-repo-");
    const run = await runReproScript(
      new ExecaRunner(),
      scratch,
      { path: "a/b/r.sh", interpreter: "sh", content: "exit 1\n" },
      repo,
    );
    expect(run.exitCode).toBe(1);
    expect(readFileSync(join(scratch, "a/b/r.sh"), "utf8")).toBe("exit 1\n");
  });
});

describe("classifyRun", () => {
  const r = (extra: Partial<Parameters<typeof classifyRun>[0]>) => ({
    exitCode: 0,
    timedOut: false,
    output: "",
    ...extra,
  });

  it("counts only exit 1 without crash output as a reproduction", () => {
    expect(classifyRun(r({ exitCode: 1 }))).toBe("reproduced");
    expect(classifyRun(r({ exitCode: 0 }))).toBe("clean");
    expect(classifyRun(r({ exitCode: 2 }))).toBe("failed");
    expect(classifyRun(r({ exitCode: 127, notStarted: true }))).toBe("failed");
    expect(classifyRun(r({ exitCode: 126 }))).toBe("failed");
    expect(classifyRun(r({ exitCode: 1, timedOut: true }))).toBe("failed");
    expect(classifyRun(r({ exitCode: 137, signal: "SIGKILL" }))).toBe("failed");
    expect(
      classifyRun(r({ exitCode: 1, output: "Traceback (most recent call last):\n  boom" })),
    ).toBe("failed");
  });

  // Finding 49: a Python `assert` exits 1 with a traceback, which used to
  // count as a crashed script.
  it("counts a failed Python assert as a reproduction", async () => {
    const traceback = (last: string) =>
      `Traceback (most recent call last):\n  File "r.py", line 1, in <module>\n${last}\n`;
    expect(classifyRun(r({ exitCode: 1, output: traceback("AssertionError") }))).toBe("reproduced");
    expect(
      classifyRun(r({ exitCode: 1, output: traceback("AssertionError: total is 10, not 9") })),
    ).toBe("reproduced");
    expect(
      classifyRun(r({ exitCode: 1, output: traceback("ModuleNotFoundError: No module named x") })),
    ).toBe("failed");
    const scratch = tempDir("aio-scratch-");
    const repo = tempDir("aio-repo-");
    const run = await runReproScript(
      new ExecaRunner(),
      scratch,
      { path: "r.py", interpreter: "python3", content: "assert 1 + 1 == 3, 'sum is wrong'\n" },
      repo,
    );
    expect(run.exitCode).toBe(1);
    expect(classifyRun(run)).toBe("reproduced");
  });
});

describe("decideVerdict with failed scripts", () => {
  const ran = (exitCode: number, extra = {}) => ({
    exitCode,
    timedOut: false,
    output: "",
    ...extra,
  });
  // The disprover claims the flaw is at the base, so only the engine's own
  // handling of the failed runs can keep the finding introduced.
  const claimsBase = out({ script: { path: "r.sh" }, presentAtBase: true });

  it("does not label a flaw as already in the base when its script cannot run", () => {
    const missing = ran(127, { notStarted: true });
    const d = decideVerdict(out({ script: { path: "r.sh" } }), missing, missing);
    expect(d).toMatchObject({
      verdict: "confirmed",
      verification: "code-reading",
      introduced: true,
    });
  });

  it("leaves the base claim to the disprover's reading when the script failed at the tip", () => {
    const d = decideVerdict(claimsBase, ran(2), null);
    expect(d).toMatchObject({
      verdict: "confirmed",
      verification: "code-reading",
      introduced: false,
    });
    expect(d.evidence).toContain("failed to run");
  });

  it("treats a base run that failed as introduced, whatever the disprover claimed", () => {
    for (const base of [ran(2), ran(127, { notStarted: true }), ran(1, { timedOut: true })]) {
      const d = decideVerdict(claimsBase, ran(1), base);
      expect(d).toMatchObject({ verdict: "confirmed", verification: "script", introduced: true });
    }
    expect(decideVerdict(claimsBase, ran(1), null)).toMatchObject({
      verdict: "confirmed",
      introduced: true,
    });
  });

  it("ignores the base run when the tip didn't reproduce", () => {
    const d = decideVerdict(out({ script: { path: "r.sh" } }), ran(2), ran(1));
    expect(d.verdict).toBe("confirmed");
  });
});

type Mode = "engine" | "review user";

describe.each<Mode>(["engine", "review user"])("verifyFinding as the %s", (mode) => {
  const finding = FindingInputSchema.parse({
    id: "F-0001",
    fingerprint: "f",
    severity: "P1",
    title: "Crash on empty input",
    file: "a.py",
    lines: [1, 2],
    failureCase: "Empty input crashes.",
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

  /** The review user's work of the test's latest `dirs()`, in that mode. */
  let work: ReviewUserWork | null = null;
  let fixture: ReviewUserFixture | null = null;
  let record = "";

  function deps(script: VerifyOutput["script"], scratch: string, repo: string, base: string) {
    return {
      runner: work ? work.commands : new ExecaRunner(),
      ...(work ? { scratch: work.scratchArea((name) => join(record, name)) } : {}),
      range: { repoPath: repo, baseSha: "b", tipSha: "t", tipRef: "main" },
      policy: DEFAULT_POLICY,
      baseWorktree: { ensure: () => Promise.resolve(base) } as unknown as BaseWorktree,
      scratchDirFor: () => scratch,
      timeoutMs: 1000,
      inScriptCheckout: <T>(side: "tip" | "base", fn: (dir: string) => Promise<T>) =>
        fn(side === "tip" ? repo : base),
      callDisprover: () =>
        Promise.resolve({ vendor: "codex" as const, model: "m", output: out({ script }) }),
    };
  }

  function dirs() {
    const root = tempDir("aio-verify-");
    let scratch = join(root, "scratch");
    const repo = join(root, "repo");
    const base = join(root, "base");
    record = join(root, "record");
    work = null;
    fixture = null;
    if (mode === "review user") {
      fixture = reviewUserFixture();
      work = new ReviewUserWork({
        runner: fixture.runner(),
        paths: fixture.paths,
        reviewUid: process.getuid?.() ?? 0,
        runId: "01JC0000000000000000000001",
        git: new Git(new ExecaRunner(), repo),
      });
      // The disprover, as the review user, writes here.
      scratch = work.scratchDir(finding.id);
      mkdirSync(scratch, { recursive: true });
    }
    for (const d of [scratch, repo, base]) mkdirSync(d, { recursive: true });
    return { root, scratch, repo, base };
  }

  it("passes the call's tool errors to the verdict", async () => {
    const { scratch, repo, base } = dirs();
    const result = await verifyFinding(finding, "codex", {
      ...deps(null, scratch, repo, base),
      callDisprover: () =>
        Promise.resolve({
          vendor: "codex" as const,
          model: "m",
          output: out({
            verdict: "disproved",
            evidence: "The caller always passes a non-empty list, so the index is valid.",
          }),
          toolErrors: ["cat a.py: bwrap: No permissions to create a new namespace"],
        }),
    });
    expect(result?.decision.verdict).toBe("unverified");
  });

  it("keeps a confirmed finding when the script the disprover named doesn't exist", async () => {
    const { scratch, repo, base } = dirs();
    const result = await verifyFinding(
      finding,
      "codex",
      deps({ path: "repro.sh", interpreter: "sh" }, scratch, repo, base),
    );
    expect(result?.decision).toMatchObject({ verdict: "confirmed", verification: "code-reading" });
    expect(result?.baseRun).toBeNull();
  });

  it("keeps a confirmed finding when the script crashes at the tip and the base", async () => {
    const { scratch, repo, base } = dirs();
    writeFileSync(join(scratch, "r.py"), "raise RuntimeError('broken script')\n");
    const result = await verifyFinding(
      finding,
      "codex",
      deps({ path: "r.py", interpreter: "python3" }, scratch, repo, base),
    );
    expect(result?.decision.verdict).toBe("confirmed");
    expect(result?.decision.verification).toBe("code-reading");
  });

  it("writes the script text the disprover returned and runs it", async () => {
    const { scratch, repo, base } = dirs();
    const result = await verifyFinding(
      finding,
      "codex",
      deps({ path: "r.sh", interpreter: "sh", content: "exit 1\n" }, scratch, repo, base),
    );
    expect(result?.decision).toMatchObject({ verdict: "confirmed", verification: "script" });
  });

  it.runIf(mode === "review user")(
    "writes the script so that the engine, another user, can read it back",
    async () => {
      const { scratch, repo, base } = dirs();
      await verifyFinding(
        finding,
        "codex",
        deps({ path: "r.sh", interpreter: "sh", content: "exit 1\n" }, scratch, repo, base),
      );
      expect(statSync(join(scratch, "r.sh")).mode & 0o777).toBe(0o755);
    },
  );

  it("runs the script only in the engine's script checkouts, never in the checkout under review", async () => {
    const { root, scratch, repo, base } = dirs();
    const tipCopy = join(root, "tip-copy");
    const baseCopy = join(root, "base-copy");
    for (const d of [tipCopy, baseCopy]) mkdirSync(d);
    const sides: string[] = [];
    const result = await verifyFinding(finding, "codex", {
      ...deps(
        {
          path: "r.sh",
          interpreter: "sh",
          content: 'echo helper > "$1/SYNTHETIC_helper.txt"\nexit 1\n',
        },
        scratch,
        repo,
        base,
      ),
      inScriptCheckout: <T>(side: "tip" | "base", fn: (dir: string) => Promise<T>) => {
        sides.push(side);
        return fn(side === "tip" ? tipCopy : baseCopy);
      },
    });
    expect(sides).toEqual(["tip", "base"]);
    expect(result?.tipRun?.exitCode).toBe(1);
    expect(existsSync(join(repo, "SYNTHETIC_helper.txt"))).toBe(false);
    expect(existsSync(join(base, "SYNTHETIC_helper.txt"))).toBe(false);
    expect(existsSync(join(tipCopy, "SYNTHETIC_helper.txt"))).toBe(true);
  });

  it("stops a reproduction script when the run is cancelled", async () => {
    const { scratch, repo, base } = dirs();
    const abort = new AbortController();
    const started = Date.now();
    setTimeout(() => abort.abort(), 200);
    await expect(
      verifyFinding(finding, "codex", {
        ...deps({ path: "r.sh", interpreter: "sh", content: "sleep 30\n" }, scratch, repo, base),
        signal: abort.signal,
      }),
    ).rejects.toThrow(/cancelled/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  if (mode !== "review user") return;

  it("gives the disprover the scratch folder on the review volume, in the request and the prompt", async () => {
    const { scratch, repo, base } = dirs();
    const requests: Array<{ scratchDir?: string; prompt: string; shellCommands?: string[] }> = [];
    await verifyFinding(finding, "codex", {
      ...deps(null, scratch, repo, base),
      scratchDirFor: () => join(record, finding.id),
      callDisprover: (_v, _f, request) => {
        requests.push(request);
        return Promise.resolve({ vendor: "codex" as const, model: "m", output: out() });
      },
    });
    const seen = requests[0];
    const volumeScratch = join(
      fixture?.root ?? "",
      "runs",
      "01JC0000000000000000000001",
      "scratch",
      "F-0001",
    );
    expect(seen?.scratchDir).toBe(volumeScratch);
    expect(seen?.prompt).toContain(volumeScratch);
    expect(seen?.prompt).not.toContain(record);
    expect(seen?.shellCommands).toContain(`node ${volumeScratch}/*`);
  });

  it("writes and runs the script as the review user and keeps a copy in the run record", async () => {
    const { scratch, repo, base } = dirs();
    const result = await verifyFinding(
      finding,
      "codex",
      deps(
        { path: "sub/r.sh", interpreter: "sh", content: 'echo "$HOME" > "$1/home.txt"\nexit 1\n' },
        scratch,
        repo,
        base,
      ),
    );
    expect(result?.decision).toMatchObject({ verdict: "confirmed", verification: "script" });
    // The launcher's environment: the review user's home.
    expect(readFileSync(join(repo, "home.txt"), "utf8").trim()).toBe(
      join(fixture?.root ?? "", "home"),
    );
    expect(readFileSync(join(scratch, "sub", "r.sh"), "utf8")).toContain("exit 1");
    expect(readFileSync(join(record, finding.id, "sub", "r.sh"), "utf8")).toContain("exit 1");
    const calls = fixture?.invocations().filter((a) => a[0] === "call") ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  it("never copies a link planted in the scratch folder into the run record", async () => {
    const { root, scratch, repo, base } = dirs();
    const secret = join(root, "engine.token");
    writeFileSync(secret, "SYNTHETIC-not-for-the-record\n", { mode: 0o600 });
    writeFileSync(join(scratch, "r.sh"), "exit 0\n");
    symlinkSync(secret, join(scratch, "token.txt"));
    await verifyFinding(
      finding,
      "codex",
      deps({ path: "r.sh", interpreter: "sh" }, scratch, repo, base),
    );
    expect(readFileSync(join(record, finding.id, "r.sh"), "utf8")).toBe("exit 0\n");
    expect(existsSync(join(record, finding.id, "token.txt"))).toBe(false);
  });
});

describe("decideVerdict with no base", () => {
  const confirmed = {
    verdict: "confirmed",
    verification: "code-reading",
    evidence: "The flaw is in the code at the tip.",
    presentAtBase: true,
    script: null,
  } as const;
  const reproduced = { exitCode: 1, timedOut: false, output: "" };

  it("keeps introduced unknown without a base, whatever the disprover or script reports", () => {
    expect(decideVerdict(confirmed, null, null, [], true)).toMatchObject({
      verdict: "confirmed",
      introduced: null,
    });
    const scripted = decideVerdict(confirmed, reproduced, null, [], true);
    expect(scripted).toMatchObject({
      verdict: "confirmed",
      verification: "script",
      introduced: null,
    });
    expect(scripted.evidence).not.toMatch(/base/);
    expect(decideVerdict(confirmed, null, null, [], false).verdict).toBe("confirmed");
  });
});
