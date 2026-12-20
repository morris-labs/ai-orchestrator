// What the exploring call needs apart from a running build: the report, the
// basis check, the rule for test files, and the clone.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { BuildPlanSchema, type BuildPlan, type BuildPlanInput } from "@aio/contracts";
import {
  basisProblem,
  bugTestRule,
  closeExploreClone,
  neededFiles,
  openExploreClone,
  parseReport,
  takeTests,
  type ExploreClone,
} from "../../src/build/explore.js";
import { briefText } from "../../src/build/steps/brief-tests.js";
import { ExecaRunner, ShellRunner } from "../../src/range/exec.js";
import { tempDir } from "../tmp.js";
import { cartPlan } from "./harness.js";

function plan(overrides: Partial<BuildPlanInput> = {}): BuildPlan {
  return BuildPlanSchema.parse(cartPlan(overrides));
}

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

describe("the report", () => {
  it("is nothing without a list of bugs", () => {
    expect(parseReport(null)).toBeNull();
    expect(parseReport({ summary: "Nothing." })).toBeNull();
  });

  it("reads an unknown severity as medium, and drops a test path outside the repository", () => {
    const report = parseReport({
      bugs: [
        { title: "One", severity: "HIGH", test: { file: "./test/a.test.mjs" } },
        { title: "Two", severity: "urgent", test: { file: "../outside.test.mjs" } },
        { severity: "low" },
      ],
    });
    expect(report?.bugs.map((b) => [b.title, b.severity, b.test.file])).toEqual([
      ["One", "high", "test/a.test.mjs"],
      ["Two", "medium", ""],
    ]);
  });
});

describe("a bug's basis", () => {
  const withBrief = plan({
    ownerBrief: "The shop adds prices.\n\nThe total never goes down.",
    ownerCriteria: [{ id: "OC1", text: "The total is exact." }],
  });

  it.each(["AC1", "OC1", "crash", "server error", "Data-loss", "security", "AC1, crash"])(
    "takes %s",
    (basis) => expect(basisProblem(basis, withBrief)).toBeNull(),
  );

  it.each(["", "AC9", "looks odd", "L900", "AC1, AC9"])("refuses %j", (basis) =>
    expect(basisProblem(basis, withBrief)).not.toBeNull(),
  );

  it("takes a line of the owner's brief, and refuses an empty one", () => {
    const line = (text: string) => {
      const prompt = briefText(withBrief).split("\n");
      return `L${prompt.findIndex((l) => l.includes(text)) + 1}`;
    };
    expect(basisProblem(line("never goes down"), withBrief)).toBeNull();
    const blank = briefText(withBrief)
      .split("\n")
      .findIndex((l, i, all) => l === "" && all[i - 1]?.includes("adds prices"));
    expect(basisProblem(`L${blank + 1}`, withBrief)).toContain("isn't a line of the owner's brief");
  });
});

describe("the files that the engine takes", () => {
  const rule = bugTestRule(
    { tasks: plan().tasks },
    ["test/cart.test.mjs"],
    ["src/cart.mjs", "e2e/new.mjs"],
  );

  it.each([
    ["test/bug.test.mjs", false, null],
    ["test/cart.test.mjs", true, "it's a locked test"],
    [
      "test/other.test.mjs",
      true,
      "it's a file of the branch that the plan's test paths don't name",
    ],
    ["src/total.mjs", false, "it's outside the plan's test folders"],
    // A grant takes a new file, and never an existing source file.
    ["e2e/new.mjs", false, null],
    ["src/cart.mjs", true, "it's outside the plan's test folders"],
  ])("%s (existed: %s) gives %j", (path, existed, problem) => {
    expect(rule.problem(path, existed)).toBe(problem);
  });

  it("keeps a helper that a listed test names, and leaves out a test that no bug lists", async () => {
    const root = tempDir("aio-needed-");
    write(root, {
      "test/a.test.mjs": 'import { go } from "./server-helper.mjs";\n',
      "test/server-helper.mjs": "export const go = 1;\n",
      "test/b.test.mjs": "",
    });
    expect(
      await neededFiles(
        ["test/a.test.mjs"],
        ["test/a.test.mjs", "test/b.test.mjs", "test/server-helper.mjs"],
        root,
      ),
    ).toEqual(["test/a.test.mjs", "test/server-helper.mjs"]);
  });
});

describe("the throwaway clone", () => {
  const runner = new ExecaRunner();

  function source(): string {
    const root = tempDir("aio-explore-source-");
    write(root, { "src/cart.mjs": "export const total = 1;\n", "test/cart.test.mjs": "// AC1\n" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Example Owner");
    git("config", "user.email", "owner@example.com");
    git("add", "-A");
    git("commit", "-q", "-m", "feat: add the cart");
    return root;
  }

  function open(root: string, commands: Partial<BuildPlan["commands"]>, opened: string[]) {
    return openExploreClone({
      git: runner,
      shell: new ShellRunner(runner),
      source: root,
      branch: "main",
      commands: { ...plan().commands, ...commands },
      opened: async (folder) => {
        opened.push(folder);
      },
    });
  }

  it("runs setup and build, has no remote, and gives back only the allowed test files", async () => {
    const root = source();
    const opened: string[] = [];
    const result = await open(
      root,
      {
        setup: [{ command: "echo s > setup.txt" }],
        build: [{ command: "cat setup.txt > built.txt" }],
      },
      opened,
    );
    const { clone } = result as { clone: ExploreClone };
    expect(opened).toEqual([clone.folder]);
    expect(readFileSync(join(clone.repo, "built.txt"), "utf8")).toBe("s\n");
    expect(execFileSync("git", ["remote"], { cwd: clone.repo, encoding: "utf8" })).toBe("");

    write(clone.repo, {
      "test/bug.test.mjs": "bug\n",
      "test/cart.test.mjs": "weaker\n",
      "src/cart.mjs": "export const total = 2;\n",
    });
    symlinkSync("/etc/hostname", join(clone.repo, "test/link.test.mjs"));
    const into = tempDir("aio-taken-");
    const rule = bugTestRule({ tasks: plan().tasks }, ["test/cart.test.mjs"]);
    const { files, ignored } = await takeTests(runner, clone, rule, into);

    expect(files).toEqual(["test/bug.test.mjs"]);
    expect(readFileSync(join(into, "test/bug.test.mjs"), "utf8")).toBe("bug\n");
    expect(Object.fromEntries(ignored.map((f) => [f.path, f.reason]))).toMatchObject({
      "src/cart.mjs": "it's outside the plan's test folders",
      "test/cart.test.mjs": "it's a locked test",
      "test/link.test.mjs": "it's a link, or behind one",
    });

    await closeExploreClone(clone.folder);
    expect(existsSync(clone.folder)).toBe(false);
  });

  it("goes away when a setup or build command fails", async () => {
    const opened: string[] = [];
    const result = await open(source(), { build: [{ command: "echo broken; exit 3" }] }, opened);
    expect(result).toMatchObject({ failed: { stage: "build", exitCode: 3 } });
    expect(opened).toHaveLength(1);
    expect(existsSync(opened[0] ?? "/")).toBe(false);
  });
});
