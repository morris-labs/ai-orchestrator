import { PolicyFileSchema } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../../src/core.js";
import {
  compareGate,
  DIAGNOSTICS_FORMAT,
  diagnosticLines,
  extractFailures,
  formatRegressions,
  isCountLine,
  isKnownFailure,
  keptOutput,
  newDiagnostics,
  runGate,
  type GateRun,
} from "../../src/gate/gate.js";

function run(
  ...commands: Array<{ command: string; passed: boolean; failures?: string[] }>
): GateRun {
  return {
    passed: commands.every((c) => c.passed),
    commands: commands.map((c) => ({
      kind: "test",
      command: c.command,
      cwd: null,
      exitCode: c.passed ? 0 : 1,
      passed: c.passed,
      timedOut: false,
      failures: c.failures ?? [],
      outputTail: "tail",
    })),
  };
}

describe("gate", () => {
  it("extracts failure lines without timings or colors", () => {
    const out =
      "\u001b[31mFAIL\u001b[0m src/a.test.ts (12 ms)\nok 1\nFAIL src/a.test.ts (40 ms)\nError: boom at 0x7ffd\n";
    expect(extractFailures(out)).toEqual(["Error: boom at 0x", "FAIL src/a.test.ts"]);
  });

  it("skips the lines of passing tests whose names hold a failure word", () => {
    const out = [
      "packages/engine test: \u2713 a failed agent call (1) 812ms",
      "packages/engine test:    \u2713 keeps polling after a failed GitHub call 402ms",
      "\u2714 retries a failed write (3.2ms)",
      "ok 4 - reports an Error to the caller",
      "PASS test/failed-runs.test.ts",
      "packages/server test: \u00d7 sends neither message when a release follows a hold 20ms",
      "packages/server test: AssertionError: expected false to be true",
    ].join("\n");
    expect(extractFailures(out)).toEqual([
      "packages/server test: AssertionError: expected false to be true",
      "packages/server test: \u00d7 sends neither message when a release follows a hold",
    ]);
  });

  it("doesn't count fewer failures than the baseline as a regression", () => {
    const vitest = (failing: string[], passed: number) =>
      [
        ...failing.map((name) => ` FAIL  test/${name}.test.ts > ${name}`),
        ` Test Files  ${failing.length} failed | 3 passed (${failing.length + 3})`,
        `      Tests  ${failing.length} failed | ${passed} passed (${failing.length + passed})`,
      ].join("\n");
    const jest = (failing: string[], passed: number) =>
      [
        ...failing.map((name) => `FAIL test/${name}.test.js`),
        `Test Suites: ${failing.length} failed, 3 passed, ${failing.length + 3} total`,
        `Tests:       ${failing.length} failed, ${passed} passed, ${failing.length + passed} total`,
      ].join("\n");
    for (const output of [vitest, jest]) {
      const baseline = run({
        command: "test",
        passed: false,
        failures: extractFailures(output(["a", "b"], 40)),
      });
      const better = run({
        command: "test",
        passed: false,
        failures: extractFailures(output(["a"], 41)),
      });
      expect(compareGate(baseline, better).regressed).toBe(false);
      const worse = compareGate(
        baseline,
        run({ command: "test", passed: false, failures: extractFailures(output(["a", "c"], 40)) }),
      );
      expect(worse.regressed).toBe(true);
      expect(worse.regressions[0]?.newFailures).toHaveLength(1);
      expect(worse.regressions[0]?.newFailures[0]).toContain("c.test");
    }
  });

  it("flags a passing command that fails, and new failures in a failing one", () => {
    const baseline = run(
      { command: "test", passed: true },
      { command: "lint", passed: false, failures: ["E1"] },
    );
    expect(
      compareGate(
        baseline,
        run(
          { command: "test", passed: true },
          { command: "lint", passed: false, failures: ["E1"] },
        ),
      ).regressed,
    ).toBe(false);
    const worse = compareGate(
      baseline,
      run(
        { command: "test", passed: false, failures: ["T1"] },
        { command: "lint", passed: false, failures: ["E1", "E2"] },
      ),
    );
    expect(worse.regressions.map((r) => [r.command, r.newFailures])).toEqual([
      ["test", ["T1"]],
      ["lint", ["E2"]],
    ]);
    expect(formatRegressions(worse)).toContain("Command: lint");
  });

  it("doesn't count a test command that fails only on excused lines, and counts any other line", () => {
    const baseline = run({ command: "test", passed: true });
    const excused = [{ command: "test", cwd: null, failures: ["not ok - stock sync"] }];

    const flaky = run({ command: "test", passed: false, failures: ["not ok - stock sync"] });
    expect(compareGate(baseline, flaky, excused).regressed).toBe(false);

    const both = run({
      command: "test",
      passed: false,
      failures: ["not ok - stock sync", "not ok - cart total"],
    });
    expect(compareGate(baseline, both, excused).regressed).toBe(true);
    // Without the excused lines, the flaky failure is a regression too.
    expect(compareGate(baseline, flaky).regressed).toBe(true);
  });

  it("runs test and lint commands in the repository", async () => {
    const seen: Array<{ line: string; cwd: string }> = [];
    const shell: CommandRunner = {
      run: async (line, _args, options) => {
        seen.push({ line, cwd: options.cwd });
        return {
          exitCode: line.includes("lint") ? 2 : 0,
          stdout: "ERROR x\n",
          stderr: "",
          timedOut: false,
        };
      },
    };
    const policy = PolicyFileSchema.parse({
      version: 1,
      tests: [{ command: "npm test", cwd: "web" }],
      lint: [{ command: "npm run lint" }],
    });
    const result = await runGate(policy, { repoPath: "/repo", shell });
    expect(seen).toEqual([
      { line: "npm test", cwd: "/repo/web" },
      { line: "npm run lint", cwd: "/repo" },
    ]);
    expect(result.passed).toBe(false);
    expect(result.commands.map((c) => [c.kind, c.passed])).toEqual([
      ["test", true],
      ["lint", false],
    ]);
  });

  it("flags a lint command that failed at the baseline and now reports a file without a failure word", async () => {
    // Prettier names each unformatted file on a `[warn]` line, which holds
    // no failure word, so only the lint's diagnostic lines tell two runs apart.
    const prettier = (files: string[]) => ({
      exitCode: 1,
      stdout: "Checking formatting...\n",
      stderr: [
        ...files.map((f) => `[warn] ${f}`),
        `[warn] Code style issues found in ${files.length} files. Run Prettier with --write to fix.`,
      ].join("\n"),
      timedOut: false,
    });
    let files = ["test/legacy.test.ts"];
    const shell: CommandRunner = { run: async () => prettier(files) };
    const policy = PolicyFileSchema.parse({
      version: 1,
      lint: [{ command: "pnpm exec prettier --check ." }],
    });
    const baseline = await runGate(policy, { repoPath: "/repo", shell });
    expect(
      compareGate(baseline, await runGate(policy, { repoPath: "/repo", shell })).regressed,
    ).toBe(false);

    files = ["src/records/events.ts", "test/legacy.test.ts"];
    const worse = compareGate(baseline, await runGate(policy, { repoPath: "/repo", shell }));

    expect(worse.regressed).toBe(true);
    expect(worse.regressions[0]?.newFailures).toContain("[warn] src/records/events.ts");
    expect(worse.regressions[0]?.newFailures).not.toContain("[warn] test/legacy.test.ts");
    expect(formatRegressions(worse)).toContain("src/records/events.ts");
  });

  it("doesn't flag a lint command that fixed some of the files Prettier warned about", async () => {
    // Prettier's summary line counts the files, which isn't a problem of its own.
    const prettier = (files: string[]) => ({
      exitCode: 1,
      stdout: "Checking formatting...\n",
      stderr: [
        ...files.map((f) => `[warn] ${f}`),
        `[warn] Code style issues found in ${files.length} files. Run Prettier with --write to fix.`,
      ].join("\n"),
      timedOut: false,
    });
    let files = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const shell: CommandRunner = { run: async () => prettier(files) };
    const policy = PolicyFileSchema.parse({
      version: 1,
      lint: [{ command: "pnpm exec prettier --check ." }],
    });
    const baseline = await runGate(policy, { repoPath: "/repo", shell });

    files = ["src/a.ts", "src/c.ts"];

    expect(compareGate(baseline, await runGate(policy, { repoPath: "/repo", shell }))).toEqual({
      regressed: false,
      regressions: [],
    });
  });

  it("flags one more of a lint problem that the baseline had, in the same file or another", async () => {
    const eslint = (problems: Array<[string, string]>) => {
      const byFile = new Map<string, string[]>();
      for (const [file, line] of problems) byFile.set(file, [...(byFile.get(file) ?? []), line]);
      return {
        exitCode: 1,
        stdout: [
          ...[...byFile].flatMap(([file, lines]) => ["", file, ...lines]),
          "",
          `✖ ${problems.length} problems (${problems.length} errors, 0 warnings)`,
        ].join("\n"),
        stderr: "",
        timedOut: false,
      };
    };
    const VAR = "  3:1  error  Unexpected var, use let or const instead  no-var";
    let problems: Array<[string, string]> = [["/repo/src/a.ts", VAR]];
    const shell: CommandRunner = { run: async () => eslint(problems) };
    const policy = PolicyFileSchema.parse({ version: 1, lint: [{ command: "eslint ." }] });
    const baseline = await runGate(policy, { repoPath: "/repo", shell });

    problems = [["/repo/src/a.ts", VAR.replace("3:1", "9:1")]];
    expect(
      compareGate(baseline, await runGate(policy, { repoPath: "/repo", shell })).regressed,
    ).toBe(false);

    problems = [
      ["/repo/src/a.ts", VAR],
      ["/repo/src/a.ts", VAR.replace("3:1", "7:1")],
    ];
    const twice = compareGate(baseline, await runGate(policy, { repoPath: "/repo", shell }));
    expect(twice.regressions[0]?.newFailures).toEqual([
      "/repo/src/a.ts L:C error Unexpected var, use let or const instead no-var",
    ]);

    problems = [
      ["/repo/src/a.ts", VAR],
      ["/repo/src/b.ts", VAR],
    ];
    const elsewhere = compareGate(baseline, await runGate(policy, { repoPath: "/repo", shell }));
    expect(elsewhere.regressions[0]?.newFailures).toContain(
      "/repo/src/b.ts L:C error Unexpected var, use let or const instead no-var",
    );
  });

  it("doesn't flag a type check problem that only moved to another line", async () => {
    let line = 12;
    const shell: CommandRunner = {
      run: async () => ({
        exitCode: 1,
        stdout: `src/a.py:${line}: error: Name "x" is not defined  [name-defined]\nFound 1 error in 1 file (checked 4 source files)\n`,
        stderr: "",
        timedOut: false,
      }),
    };
    const policy = PolicyFileSchema.parse({ version: 1, typecheck: [{ command: "mypy src" }] });
    const baseline = await runGate(policy, { repoPath: "/repo", shell });

    line = 13;

    expect(
      compareGate(baseline, await runGate(policy, { repoPath: "/repo", shell })).regressed,
    ).toBe(false);
  });

  it("compares with a baseline from an older engine by the lines it names, without counting them", async () => {
    const output = [
      "",
      "/repo/src/a.ts",
      "  3:1  error  Unexpected var  no-var",
      "  8:1  error  Unexpected var  no-var",
      'src/b.py:14: error: Name "x" is not defined',
    ].join("\n");
    const baseline: GateRun = {
      passed: false,
      commands: [
        {
          kind: "lint",
          command: "lint",
          cwd: null,
          exitCode: 1,
          passed: false,
          timedOut: false,
          failures: [],
          outputTail: "",
          diagnostics: [
            "/repo/src/a.ts",
            "L:C error Unexpected var no-var",
            'src/b.py:12: error: Name "x" is not defined',
          ],
        },
      ],
    };
    let extra = "";
    const shell: CommandRunner = {
      run: async () => ({ exitCode: 1, stdout: output + extra, stderr: "", timedOut: false }),
    };
    const policy = PolicyFileSchema.parse({ version: 1, lint: [{ command: "lint" }] });
    expect(
      compareGate(baseline, await runGate(policy, { repoPath: "/repo", shell })).regressed,
    ).toBe(false);

    extra = "\n  9:1  error  Unexpected console statement  no-console";

    expect(
      compareGate(baseline, await runGate(policy, { repoPath: "/repo", shell })).regressions[0]
        ?.newFailures,
    ).toEqual(["/repo/src/a.ts L:C error Unexpected console statement no-console"]);
  });

  it("runs the policy's type check commands between its tests and lint", async () => {
    const seen: string[] = [];
    const shell: CommandRunner = {
      run: async (line) => {
        seen.push(line);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };
    const policy = PolicyFileSchema.parse({
      version: 1,
      tests: [{ command: "npm test" }],
      typecheck: [{ command: "npx tsc --noEmit" }],
      lint: [{ command: "npm run lint" }],
    });
    const result = await runGate(policy, { repoPath: "/repo", shell });
    expect(seen).toEqual(["npm test", "npx tsc --noEmit", "npm run lint"]);
    expect(result.commands.map((c) => c.kind)).toEqual(["test", "typecheck", "lint"]);
  });

  it("runs commands without Python bytecode and lists the untracked files they made", async () => {
    const { execFileSync } = await import("node:child_process");
    const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tempDir } = await import("../tmp.js");
    const { ExecaRunner, ShellRunner } = await import("../../src/range/exec.js");
    const repo = tempDir("gate-clean-");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, ".gitignore"), "ignored/\n");
    writeFileSync(join(repo, "mine.txt"), "untracked before the gate");
    const policy = PolicyFileSchema.parse({
      version: 1,
      tests: [
        {
          command:
            'echo "$PYTHONDONTWRITEBYTECODE" > flag.out; mkdir -p cache ignored .aio; touch cache/a.pyc ignored/keep .aio/run.json',
        },
      ],
    });
    mkdirSync(join(repo, "sub"));
    const result = await runGate(policy, {
      repoPath: repo,
      shell: new ShellRunner(),
      git: new ExecaRunner(),
    });
    expect(result.passed).toBe(true);
    // The gate deletes nothing: it can't tell its own files from a person's.
    expect(readFileSync(join(repo, "flag.out"), "utf8")).toBe("1\n");
    expect(existsSync(join(repo, "cache", "a.pyc"))).toBe(true);
    expect(result.leftovers).toEqual(["cache/a.pyc", "flag.out"]);
    expect(existsSync(join(repo, "mine.txt"))).toBe(true);
    expect(existsSync(join(repo, "ignored", "keep"))).toBe(true);
    expect(existsSync(join(repo, ".aio", "run.json"))).toBe(true);
    expect(result.commands[0]?.outputTail).toBe("");
  });

  it("keeps a file that someone else creates in the checkout while the gate runs", async () => {
    const { execFileSync } = await import("node:child_process");
    const { readFileSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tempDir } = await import("../tmp.js");
    const { ExecaRunner, ShellRunner } = await import("../../src/range/exec.js");
    const repo = tempDir("gate-person-");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const policy = PolicyFileSchema.parse({ version: 1, tests: [{ command: "sleep 1" }] });
    // A person saves new work 300 ms into the gate's test command.
    const timer = setTimeout(
      () => writeFileSync(join(repo, "SYNTHETIC_notes.py"), "print('mine')\n"),
      300,
    );
    try {
      const result = await runGate(policy, {
        repoPath: repo,
        shell: new ShellRunner(),
        git: new ExecaRunner(),
      });
      expect(result.leftovers).toEqual(["SYNTHETIC_notes.py"]);
    } finally {
      clearTimeout(timer);
    }
    expect(readFileSync(join(repo, "SYNTHETIC_notes.py"), "utf8")).toBe("print('mine')\n");
  });

  it("passes PYTHONDONTWRITEBYTECODE to every command", async () => {
    const envs: Array<Record<string, string> | undefined> = [];
    const shell: CommandRunner = {
      run: async (_line, _args, options) => {
        envs.push(options.env);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
    };
    const policy = PolicyFileSchema.parse({
      version: 1,
      tests: [{ command: "t" }],
      lint: [{ command: "l" }],
    });
    await runGate(policy, { repoPath: "/repo", shell });
    expect(envs).toEqual([{ PYTHONDONTWRITEBYTECODE: "1" }, { PYTHONDONTWRITEBYTECODE: "1" }]);
  });
});

describe("diagnosticLines", () => {
  it("keeps every lint and type check line, without positions or count lines", () => {
    const before = [
      "src/a.ts(10,5): error TS2322: Type 'number' is not assignable to type 'string'.",
      "  3:1  error  Unexpected var  no-var",
      "Found 2 errors in 1 file.",
      "",
    ].join("\n");
    const after = [
      "src/a.ts(14,5): error TS2322: Type 'number' is not assignable to type 'string'.",
      "  7:1  error  Unexpected var  no-var",
      "Found 3 errors in 2 files.",
    ].join("\n");

    expect(diagnosticLines(before)).toEqual([
      "L:C error Unexpected var no-var",
      "src/a.ts(L,C): error TS2322: Type 'number' is not assignable to type 'string'.",
    ]);
    expect(diagnosticLines(after)).toEqual(diagnosticLines(before));
  });
});

describe("diagnosticLines summaries and repeats", () => {
  it("leaves out summary lines and keeps each repeat of a problem", () => {
    const output = [
      'src/a.py:3: error: Name "x" is not defined  [name-defined]',
      'src/a.py:9: error: Name "x" is not defined  [name-defined]',
      "Found 2 errors in 1 file (checked 4 source files)",
      "[*] 2 fixable with the `--fix` option.",
      "[warn] Code style issues found in 3 files. Run Prettier with --write to fix.",
      "Your code has been rated at 9.50/10 (previous run: 9.40/10, +0.10)",
      "3",
    ].join("\n");

    expect(diagnosticLines(output)).toEqual([
      'src/a.py:L: error: Name "x" is not defined [name-defined]',
      'src/a.py:L: error: Name "x" is not defined [name-defined]',
    ]);
  });

  it("keeps a positioned problem whose message counts files", () => {
    const output = [
      "src/a.py:12:0: R0801: Similar lines in 2 files",
      "src/b.ts(3,1): error TS2305: Module has 2 issues",
      "Found 2 errors in 2 files",
    ].join("\n");

    expect(diagnosticLines(output)).toEqual([
      "src/a.py:L:C: R0801: Similar lines in 2 files",
      "src/b.ts(L,C): error TS2305: Module has 2 issues",
    ]);
  });

  it("names the file on each line under an ESLint file heading", () => {
    const output = ["", "/repo/src/a.ts", "  3:1  error  Unexpected var  no-var", ""].join("\n");

    expect(diagnosticLines(output)).toEqual([
      "/repo/src/a.ts",
      "/repo/src/a.ts L:C error Unexpected var no-var",
    ]);
  });
});

describe("isCountLine", () => {
  it("is true for a runner's count line", () => {
    for (const line of [
      "Tests N failed | N passed (N)",
      "Tests: N failed, N passed, N total",
      "✖ N problems (N errors, N warnings)",
      "[warn] Code style issues found in N files. Run Prettier with --write to fix.",
    ]) {
      expect(isCountLine(line), line).toBe(true);
    }
  });

  it("is false for a failing test whose name counts", () => {
    for (const line of [
      "× merges N files",
      "packages/engine test:  FAIL  src/a.test.ts > merges N files",
      "✕ reports N issues",
      "FAILED tests/test_a.py::test_merge - assert N files",
      "not ok N - merges N files",
      "N) merges N files",
      "--- FAIL: TestMerge (N files)",
    ]) {
      expect(isCountLine(line), line).toBe(false);
    }
  });
});

describe("extractFailures with counts in test names", () => {
  it("keeps the numbers of a failing test's name", () => {
    expect(extractFailures("× uploads 2 files\n× uploads 3 files")).toEqual([
      "× uploads 2 files",
      "× uploads 3 files",
    ]);
  });

  it("reports a failing test that differs from a known one only by a number", () => {
    const result = compareGate(
      run({ command: "pnpm test", passed: false, failures: extractFailures("× uploads 2 files") }),
      run({ command: "pnpm test", passed: false, failures: extractFailures("× uploads 3 files") }),
    );
    expect(result.regressions.map((r) => r.newFailures)).toEqual([["× uploads 3 files"]]);
  });
});

describe("isKnownFailure", () => {
  it("matches a line as an earlier engine saved it", () => {
    expect(isKnownFailure(new Set(["× merges N files"]), "× merges 2 files")).toBe(true);
    expect(isKnownFailure(new Set(["× merges N errors"]), "× merges 2 errors")).toBe(true);
  });

  it("keeps lines that differ by a number apart", () => {
    expect(isKnownFailure(new Set(["× uploads 2 files"]), "× uploads 3 files")).toBe(false);
  });

  it("lets a stored baseline excuse a failure in the earlier form", () => {
    const result = compareGate(
      run({ command: "pnpm test", passed: false, failures: ["× merges N files"] }),
      run({ command: "pnpm test", passed: false, failures: extractFailures("× merges 2 files") }),
    );
    expect(result.regressed).toBe(false);
  });
});

describe("newDiagnostics", () => {
  it("counts each repeat against the known lines", () => {
    expect(newDiagnostics(["a", "a", "b"], ["a", "b", "b"], DIAGNOSTICS_FORMAT)).toEqual(["b"]);
  });

  it("compares lines from an older engine as a set, without files or line numbers", () => {
    expect(
      newDiagnostics(
        ["L:C error Unexpected var no-var", "src/a.py:12: error: x"],
        [
          "/repo/a.ts L:C error Unexpected var no-var",
          "src/a.py:L: error: x",
          "src/a.py:L: error: y",
        ],
        undefined,
      ),
    ).toEqual(["src/a.py:L: error: y"]);
  });
});

describe("keptOutput", () => {
  it("keeps short output whole, without colors", () => {
    expect(keptOutput("\u001b[31mAssertionError\u001b[0m: expected 1 to be 2")).toBe(
      "AssertionError: expected 1 to be 2",
    );
  });

  it("keeps the start and the end of output longer than the limit", () => {
    const output = `AssertionError: head\n${"x".repeat(1000)}\nTests  1 failed`;
    const kept = keptOutput(output, 100);
    expect(kept.startsWith("AssertionError: head")).toBe(true);
    expect(kept.endsWith("Tests  1 failed")).toBe(true);
    expect(kept).toContain("[... output cut ...]");
    expect(kept.length).toBeLessThan(150);
  });
});
