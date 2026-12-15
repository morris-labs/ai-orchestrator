// A small synthetic build to export: a repository whose build branch has
// the commits a real build makes, and a build folder with the records that
// name them. Every name, path, and value in it is made up.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDir } from "./tmp.js";

/** A made-up home folder that the records name, which the export must strip. */
export const HOST_HOME = "/home/example-user";
/** A made-up session ID that the records name, which the export must strip. */
export const SESSION_ID = "sess-0123456789abcdef";
/** A made-up account folder that a call record names. */
export const ACCOUNT = `${HOST_HOME}/.ai-orchestrator/accounts/claude/example-account`;

export interface SyntheticBuild {
  repo: string;
  buildDir: string;
  /** The commits by name: base, testsFirst, agent, finish, setAside, review, stray. */
  commits: Record<string, string>;
  /** Each call's end time. */
  at: Record<string, string>;
  /** The time the build raised escalation E1. */
  escalationAt: string;
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function writeJson(root: string, path: string, value: unknown): void {
  write(root, path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Options for `syntheticBuild`. */
export interface SyntheticOptions {
  /** Text that the Developer's commit adds to `src/cart.mjs`, such as a made-up secret. */
  extra?: string;
}

/**
 * Makes the build: tests first (two calls the engine commits together), a
 * task whose agent commits and leaves changes for the finish commit, a set
 * aside commit, a review fix, and a commit that nothing explains.
 */
export function syntheticBuild(options: SyntheticOptions = {}): SyntheticBuild {
  const root = tempDir("aio-replay-synth-");
  const repo = join(root, "repo");
  mkdirSync(repo);
  let clock = Date.parse("2026-03-01T10:00:00Z");
  const tick = (seconds = 10) => {
    clock += seconds * 1000;
    return new Date(clock).toISOString();
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Example Owner",
        GIT_AUTHOR_EMAIL: "owner@example.com",
        GIT_COMMITTER_NAME: "Example Owner",
        GIT_COMMITTER_EMAIL: "owner@example.com",
        GIT_AUTHOR_DATE: new Date(clock).toISOString(),
        GIT_COMMITTER_DATE: new Date(clock).toISOString(),
      },
    }).trim();
  const commit = (message: string, files: Record<string, string>) => {
    for (const [path, content] of Object.entries(files)) write(repo, path, content);
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };

  git("init", "-q", "-b", "main");
  const base = commit("feat: add the cart", {
    "src/cart.mjs": "export function total() {\n  return 0;\n}\n",
    "README.md": "# Shop\n",
  });
  git("checkout", "-q", "-b", "build/demo");

  const at: Record<string, string> = {};
  at["tests-first-round-1"] = tick();
  at["coverage-check"] = tick();
  tick(2);
  const testsFirst = commit("test(build): add the tests first for Demo", {
    "test/cart.test.mjs": "// AC1: the cart reports the sum.\n",
  });
  tick();
  const agent = commit("feat(cart): add the total", {
    "src/cart.mjs": `export function total(items) {\n  return items.reduce((s, i) => s + i.price, 0);\n}\n${options.extra ?? ""}`,
  });
  at["T1-attempt-1"] = tick(5);
  tick(2);
  const finish = commit("chore(build): finish task T1, Cart total", {
    "src/notes.md": "Left by the Developer.\n",
  });
  tick();
  const setAside = commit("chore(build): set task T2 aside", {});
  const reviewFrom = tick();
  tick();
  const review = commit("fix(cart): round the total (F-0001)", {
    "src/cart.mjs":
      "export function total(items) {\n  return Math.round(items.reduce((s, i) => s + i.price, 0));\n}\n",
  });
  const reviewTo = tick();
  const escalationAt = tick(60);
  tick(60);
  const stray = commit("docs: a hand edit", { "README.md": "# Shop\n\nEdited.\n" });
  git("checkout", "-q", "main");

  const buildDir = join(root, ".aio", "builds", "demo");
  const plan = {
    title: "Demo",
    tasks: [{ id: "T1", title: "Cart total", specialties: ["node-dev"] }],
  };
  writeJson(buildDir, "plan.json", plan);
  writeJson(buildDir, "plans/v1.json", plan);
  writeJson(buildDir, "state.json", {
    slug: "demo",
    title: "Demo",
    base,
    branch: "build/demo",
    repoPath: repo,
    status: "finished",
    step: "release_ready",
    tasks: [
      { id: "T1", status: "done", attempts: 1, base: testsFirst },
      { id: "T2", status: "set_aside", attempts: 0 },
    ],
    escalations: [
      {
        id: "E1",
        kind: "release_ready",
        taskId: null,
        summary: `The check failed in ${repo}/src and ${HOST_HOME}/cache.`,
        status: "resolved",
        createdAt: escalationAt,
        resolution: {
          action: "retry",
          note: "Try again.",
          by: "owner",
          changes: [],
          cause: "engine_defect",
        },
      },
    ],
  });
  writeJson(buildDir, "sessions.json", {
    sessions: [
      {
        sessionId: SESSION_ID,
        turns: [
          { key: "tests-first-round-1", at: at["tests-first-round-1"], head: base },
          { key: "coverage-check", at: at["coverage-check"], head: base },
          { key: "T1-attempt-1", at: at["T1-attempt-1"], head: agent },
        ],
      },
    ],
  });
  const call = (key: string, vendor: string, output: unknown) =>
    writeJson(buildDir, `calls/${key}.json`, {
      vendor,
      model: "example-model",
      sessionId: SESSION_ID,
      accountFolder: ACCOUNT,
      output,
    });
  call("plan-architect-1", "claude", { plan: "a plan" });
  call(
    "tests-first-round-1",
    "codex",
    JSON.stringify({ summary: `Wrote ${repo}/test/cart.test.mjs.` }),
  );
  call("coverage-check", "codex", { covered: true });
  call("T1-attempt-1", "claude", { summary: "Added the total.", session: SESSION_ID });
  writeJson(buildDir, "tests-first/round-1.json", {
    callKey: "tests-first-round-1",
    start: base,
    red: {
      tests: [
        {
          command: "node test/cart.test.mjs",
          exitCode: 1,
          outcome: "failed",
          outputTail: "AssertionError",
        },
      ],
    },
  });
  writeJson(buildDir, "tasks/T1/attempt-1.json", {
    callKey: "T1-attempt-1",
    gate: {
      results: [{ command: "node test/cart.test.mjs", exitCode: 0, output: `ok ${repo}/test` }],
    },
  });
  writeJson(buildDir, "review/run.json", { runId: "RUN-1" });
  writeJson(root, ".aio/runs/RUN-1/state.json", {
    id: "RUN-1",
    status: "finished",
    stopReason: "clean",
    createdAt: reviewFrom,
    finishedAt: reviewTo,
    request: { repoPath: `${repo}/.worktrees/build-demo` },
  });
  writeJson(root, ".aio/runs/RUN-1/findings.json", {
    findings: [{ id: "F-0001", severity: "P2", verdict: "confirmed" }],
  });
  writeJson(buildDir, "test-lock.json", {
    tests: [{ file: "test/cart.test.mjs", name: "AC1 the cart reports the sum" }],
  });
  write(
    buildDir,
    "events.jsonl",
    ["planning", "preflight", "tests_first", "tasks", "review", "release_ready"]
      .map((step) => JSON.stringify({ type: "build.changed", build: { step } }))
      .join("\n") + "\n",
  );
  return {
    repo,
    buildDir,
    commits: { base, testsFirst, agent, finish, setAside, review, stray },
    at,
    escalationAt,
  };
}
