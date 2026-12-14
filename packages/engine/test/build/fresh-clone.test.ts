// The fresh-clone check over a real Git repository and real processes: the
// clone, setup, start with its ready probe, the command criteria's proofs,
// the build, and the gate commands.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BuildCommandsSchema,
  type BuildCommands,
  type BuildCriterion,
  type BuildPlanInput,
} from "@aio/contracts";
import {
  FRESH_CLONE_FIXES,
  checkFreshClone,
  type FreshCloneOptions,
} from "../../src/build/fresh-clone.js";
import { BUILD_PIPELINE } from "../../src/build/index.js";
import { proofProblems } from "../../src/build/plan-check.js";
import { ProcessRunner, ShellRunner } from "../../src/range/exec.js";
import { tempDir } from "../tmp.js";
import { CART_DONE, buildWorld, cartPlan, type MockResponse } from "./harness.js";

/** A server that listens on `PORT` until it is stopped, and writes its pid to `PID_FILE` when set. */
const SERVER = [
  'import { createServer } from "node:http";',
  'import { writeFileSync } from "node:fs";',
  "if (process.env.PID_FILE) writeFileSync(process.env.PID_FILE, String(process.pid));",
  'createServer((_req, res) => res.end("ok")).listen(Number(process.env.PORT), "127.0.0.1");',
  "",
].join("\n");

const pids: string[] = [];

afterEach(() => {
  // A leftover server from a test that left one on purpose.
  for (const file of pids.splice(0)) {
    if (!existsSync(file)) continue;
    try {
      process.kill(Number(readFileSync(file, "utf8")), "SIGKILL");
    } catch {
      // Already gone.
    }
  }
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

/** A repository on the branch `build/demo` with `files` committed. */
function repo(files: Record<string, string>): string {
  const root = tempDir("aio-fresh-src-");
  for (const [path, content] of Object.entries({
    ".gitignore": "dist/\nnode_modules/\n",
    ...files,
  })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  git(root, "init", "-q", "-b", "build/demo");
  git(root, "config", "user.name", "Example Owner");
  git(root, "config", "user.email", "owner@example.com");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "feat: add the demo");
  return root;
}

/** A port that nothing listens on. */
/**
 * A free port below the kernel's ephemeral range (32768 and up on Linux).
 * Ports from `listen(0)` come from that range, so another test's outgoing
 * connection could take one, or a probe could connect to itself, and the
 * check would then call the port busy.
 */
async function freePort(): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const port = 20000 + Math.floor(Math.random() * 12000);
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error("No free port between 20000 and 32000.");
}

function commands(input: Partial<Record<keyof BuildCommands, unknown>> = {}): BuildCommands {
  return BuildCommandsSchema.parse({ test: [{ command: "node -e 0" }], ...input });
}

function options(source: string, overrides: Partial<FreshCloneOptions> = {}): FreshCloneOptions {
  return {
    git: new ProcessRunner(),
    shell: new ShellRunner(),
    source,
    branch: "build/demo",
    commands: commands(),
    criteria: [],
    tmpRoot: tempDir("aio-fresh-tmp-"),
    ...overrides,
  };
}

function criterion(id: string, proof: BuildCriterion["proof"]): BuildCriterion {
  return { id, text: `Criterion ${id}.`, verification: "command", alreadyHolds: false, proof };
}

describe("the fresh-clone check", () => {
  it("passes a branch whose setup, start, build, and gate commands work from a clone, and stops the server", async () => {
    const port = await freePort();
    const source = repo({ "server.mjs": SERVER });
    const record = await checkFreshClone(
      options(source, {
        commands: commands({
          setup: [{ command: "mkdir -p node_modules" }],
          start: [{ command: `PORT=${port} node server.mjs`, ready: { port } }],
          build: [{ command: "mkdir -p dist && cp server.mjs dist/" }],
          test: [{ command: "test -f dist/server.mjs" }],
          lint: [{ command: "test -d node_modules" }],
        }),
      }),
    );

    expect(record).toMatchObject({ passed: true, commit: git(source, "rev-parse", "HEAD") });
    expect(record.steps.map((s) => [s.stage, s.passed])).toEqual([
      ["setup", true],
      ["start", true],
      ["build", true],
      ["test", true],
      ["lint", true],
    ]);
    expect(record.notes).toEqual([]);
  });

  it("fails a start that needs build output, which only the worktree has", async () => {
    const port = await freePort();
    // The source has the build output, as a build worktree does, but git ignores it.
    const source = repo({ "server.mjs": SERVER });
    mkdirSync(join(source, "dist"));
    writeFileSync(join(source, "dist/server.mjs"), SERVER);
    const record = await checkFreshClone(
      options(source, {
        commands: commands({
          start: [{ command: `PORT=${port} node dist/server.mjs`, ready: { port } }],
          build: [{ command: "mkdir -p dist && cp server.mjs dist/" }],
        }),
      }),
    );

    expect(record.passed).toBe(false);
    expect(record.blocked).toBeUndefined();
    const start = record.steps.find((s) => s.stage === "start");
    expect(start).toMatchObject({ passed: false, exitCode: 1, timedOut: false });
    expect(start?.reason).toMatch(/exited with status 1 before its ready probe \(port \d+\)/);
    expect(start?.outputTail).toContain("dist/server.mjs");
    // The build and the gate commands still ran, so the report shows them.
    expect(record.steps.map((s) => s.stage)).toEqual(["start", "build", "test"]);
  });

  it("fails a start whose probe times out, and stops the command's process group", async () => {
    const port = await freePort();
    const pidFile = join(tempDir("aio-fresh-pid-"), "pid");
    pids.push(pidFile);
    const source = repo({
      "idle.mjs": `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
    });
    const record = await checkFreshClone(
      options(source, {
        commands: commands({
          // The command after `node` keeps the shell running, so `node` is
          // the shell's child, and only a stop of the whole group ends it.
          start: [{ command: "node idle.mjs; true", ready: { port, timeoutSeconds: 1 } }],
        }),
      }),
    );

    const start = record.steps.find((s) => s.stage === "start");
    expect(start).toMatchObject({ passed: false, timedOut: true });
    expect(start?.reason).toMatch(/didn't succeed within 1 seconds/);
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("fails a start that leaves a process listening after the check stops it", async () => {
    const port = await freePort();
    const pidFile = join(tempDir("aio-fresh-pid-"), "pid");
    pids.push(pidFile);
    const source = repo({ "server.mjs": SERVER });
    const record = await checkFreshClone(
      options(source, {
        commands: commands({
          start: [
            {
              // `setsid` moves the server out of the command's process group.
              command: `PORT=${port} PID_FILE=${pidFile} setsid node server.mjs </dev/null >/dev/null 2>&1 & sleep 120`,
              ready: { port },
            },
          ],
        }),
      }),
    );

    const start = record.steps.find((s) => s.stage === "start");
    expect(start).toMatchObject({ passed: false });
    expect(start?.reason).toMatch(/still in use after the check stopped/);
  }, 30_000);

  it("blocks the check when the probe's port is in use before the start", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const record = await checkFreshClone(
        options(repo({ "server.mjs": SERVER }), {
          commands: commands({
            start: [{ command: `PORT=${port} node server.mjs`, ready: { port } }],
          }),
        }),
      );
      expect(record).toMatchObject({ passed: false, blocked: true });
      expect(record.steps.at(-1)?.reason).toMatch(/already in use before the command started/);
    } finally {
      server.close();
    }
  });

  it("stops at a failing setup command, as an install that the pinned package manager refuses", async () => {
    const record = await checkFreshClone(
      options(repo({ "package.json": "{}\n" }), {
        commands: commands({
          setup: [{ command: "echo 'ERR_PNPM_IGNORED_BUILDS' >&2; exit 1" }],
          start: [{ command: "node server.mjs", ready: { port: 1 } }],
        }),
      }),
    );

    expect(record.passed).toBe(false);
    expect(record.steps).toEqual([
      expect.objectContaining({ stage: "setup", passed: false, exitCode: 1 }),
    ]);
    expect(record.steps[0]?.outputTail).toContain("ERR_PNPM_IGNORED_BUILDS");
  });

  it("notes a plan without start or build commands", async () => {
    const record = await checkFreshClone(options(repo({ "README.md": "# Demo\n" })));

    expect(record.passed).toBe(true);
    expect(record.notes.join(" ")).toMatch(/no start commands/);
    expect(record.notes.join(" ")).toMatch(/no build commands/);
  });

  it("runs the setup commands in the environment of the plan's test commands", async () => {
    const record = await checkFreshClone(
      options(repo({ "README.md": "# Demo\n" }), {
        commands: commands({
          setup: [{ command: "node -e \"process.exit(process.env.DEMO_MODE === 'on' ? 0 : 1)\"" }],
          test: [{ command: "DEMO_MODE=on node -e 0" }],
        }),
      }),
    );

    expect(record.passed).toBe(true);
  });

  it("counts a gate command that fails only in the clone, and leaves one that fails in the worktree too to the final gate", async () => {
    const source = repo({ "README.md": "# Demo\n" });
    const asked: string[] = [];
    const record = await checkFreshClone(
      options(source, {
        commands: commands({
          test: [{ command: "test -f generated.txt" }],
          lint: [{ command: "exit 3" }],
        }),
        passesInWorktree: (_kind, cmd) => {
          asked.push(cmd.command);
          return Promise.resolve(cmd.command !== "exit 3");
        },
      }),
    );

    expect(asked).toEqual(["test -f generated.txt", "exit 3"]);
    expect(record.passed).toBe(false);
    expect(record.steps).toEqual([
      expect.objectContaining({
        stage: "test",
        passed: false,
        reason: expect.stringMatching(/passes in the build worktree and fails in the fresh clone/),
      }),
      expect.objectContaining({
        stage: "lint",
        passed: true,
        reason: expect.stringMatching(/fails in the build worktree too/),
      }),
    ]);
  });

  it("runs each command criterion's proof after setup, before the build", async () => {
    const port = await freePort();
    const record = await checkFreshClone(
      options(repo({ "server.mjs": SERVER }), {
        commands: commands({
          setup: [{ command: "touch installed" }],
          build: [{ command: "touch built" }],
        }),
        criteria: [
          criterion("AC1", { command: "test -f installed && test ! -f built", expect: {} }),
          criterion("AC2", {
            command: "echo 'served on port 3000'",
            expect: { output: "port \\d+" },
          }),
          criterion("AC3", { command: "exit 2", expect: { exitCode: 2 } }),
          criterion("AC4", {
            command: `PORT=${port} node server.mjs`,
            expect: { ready: { url: `http://127.0.0.1:${port}/` } },
          }),
          criterion("AC5", { command: "echo nothing", expect: { output: "^served" } }),
          criterion("AC6", { command: "exit 1", expect: {} }),
        ],
      }),
    );

    const proofs = record.steps.filter((s) => s.stage === "proof");
    expect(proofs.map((s) => [s.criterion, s.passed])).toEqual([
      ["AC1", true],
      ["AC2", true],
      ["AC3", true],
      ["AC4", true],
      ["AC5", false],
      ["AC6", false],
    ]);
    expect(proofs[4]?.reason).toMatch(/doesn't match the pattern/);
    expect(proofs[5]?.reason).toMatch(/exited with status 1, and the proof expects 0/);
    expect(record.passed).toBe(false);
  });

  it("deletes the clone when it finishes", async () => {
    const tmpRoot = tempDir("aio-fresh-tmp-");
    await checkFreshClone(options(repo({ "README.md": "# Demo\n" }), { tmpRoot }));

    expect(execFileSync("ls", ["-A", tmpRoot], { encoding: "utf8" })).toBe("");
  });

  it("blocks the check when git can't clone the branch", async () => {
    const record = await checkFreshClone(
      options(repo({ "README.md": "# Demo\n" }), { branch: "build/missing" }),
    );

    expect(record).toMatchObject({ passed: false, blocked: true, commit: null });
    expect(record.steps[0]?.stage).toBe("clone");
  });
});

/** The Developer's task: the cart total, and the shop's server when `server` is set. */
function developer(server = false): MockResponse {
  return {
    match: "Task T1",
    output: {
      summary: "Added the cart total.",
      criteria: [
        { id: "AC1", met: true },
        { id: "AC2", met: true },
      ],
    },
    writeFiles: { "src/cart.mjs": CART_DONE, ...(server ? { "server.mjs": SERVER } : {}) },
  };
}

/** The Test engineer's red test for AC1. */
const TEST_ENGINEER: MockResponse = {
  match: "round 1 of",
  output: {
    summary: "Wrote the tests first.",
    tests: [
      {
        file: "test/cart.test.mjs",
        name: "AC1: the cart reports the sum of its item prices",
        criterion: "AC1",
        command: "node test/cart.test.mjs",
      },
    ],
  },
  writeFiles: {
    "test/cart.test.mjs": [
      "// AC1: the cart reports the sum of its item prices.",
      'import assert from "node:assert/strict";',
      'import { total } from "../src/cart.mjs";',
      "assert.equal(total([{ price: 2 }, { price: 3 }]), 5);",
      "",
    ].join("\n"),
  },
};

const SCRIBE: MockResponse = {
  match: "Task release",
  output: {
    summary: "Recorded the cart total.",
    pullRequest: { title: "feat(cart): add the cart total", body: "Adds `total()` to the cart." },
    records: [{ path: "CHANGELOG.md", kind: "changelog" }],
  },
  writeFiles: { "CHANGELOG.md": "# Changelog\n\n- Add the cart total.\n" },
};

const CLEAN_REVIEW: MockResponse = { output: { findings: [] } };

/** A fresh-clone fix that changes nothing. */
const NO_FIX: MockResponse = {
  match: "Task fresh-clone",
  output: { summary: "Found nothing to change.", criteria: [] },
};

/** The cart plan with a start command, and AC2 as a command criterion with `proof`. */
function shopPlan(port: number, proof?: BuildCriterion["proof"]): BuildPlanInput {
  const plan = cartPlan({ push: false });
  return {
    ...plan,
    criteria: [
      ...plan.criteria,
      {
        id: "AC2",
        text: "`node server.mjs` serves the shop.",
        verification: "command",
        ...(proof ? { proof } : {}),
      },
    ],
    tasks: plan.tasks.map((t) => ({
      ...t,
      criteria: ["AC1", "AC2"],
      ownedFiles: [...(t.ownedFiles ?? []), "server.mjs"],
    })),
    commands: {
      ...plan.commands,
      // The plan-approval check refuses a command criterion in a plan
      // without setup commands.
      setup: [{ command: "node --version" }],
      start: [{ command: `PORT=${port} node server.mjs`, ready: { port } }],
    },
  };
}

describe("the fresh-clone check in the release ready step", () => {
  it("sends a start that fails from a fresh clone to a Developer fix call, then traces the command criterion to its proof", async () => {
    const port = await freePort();
    const world = await buildWorld({ steps: BUILD_PIPELINE, review: true, release: true });
    world.script({
      codex: [TEST_ENGINEER, SCRIBE, CLEAN_REVIEW],
      claude: [
        {
          match: "Task fresh-clone",
          output: { summary: "Added the server.", criteria: [] },
          writeFiles: { "server.mjs": SERVER },
        },
        developer(),
        CLEAN_REVIEW,
      ],
    });

    await world.start("cart-total", shopPlan(port, { command: "test -f server.mjs", expect: {} }));
    const state = await world.settle("cart-total");

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(state.escalations).toEqual([]);
    const fixes = world.calls().filter((c) => c.prompt.includes("Task fresh-clone"));
    expect(fixes).toHaveLength(1);
    expect(fixes[0]?.prompt).toMatch(/start `PORT=\d+ node server\.mjs`: FAILED/);
    expect(world.git(world.root, "log", "--format=%s", "build/cart-total")).toContain(
      "fix: make the build work from a fresh clone",
    );
    const record = JSON.parse(world.file("cart-total", "release/fresh-clone.json")) as {
      passed: boolean;
      steps: { stage: string }[];
    };
    expect(record.passed).toBe(true);
    expect(record.steps.map((s) => s.stage)).toEqual([
      "setup",
      "start",
      "proof",
      "test",
      "typecheck",
      "lint",
    ]);
    const trace = JSON.parse(world.file("cart-total", "release/trace.json")) as {
      criteria: unknown[];
    };
    expect(trace.criteria).toEqual([
      expect.objectContaining({ id: "AC1", passed: true }),
      expect.objectContaining({
        id: "AC2",
        passed: true,
        proof: { command: "test -f server.mjs", passed: true },
      }),
    ]);
    expect(world.file("cart-total", "release/pull-request.md")).toContain(
      "AC2: `node server.mjs` serves the shop. Verified by `test -f server.mjs` in a fresh clone of the branch.",
    );
    expect(world.file("cart-total", "digests/release-ready.md")).toContain(
      "- Fresh clone: passed (setup, start, proof, test, typecheck, lint). The plan has no build commands.",
    );
  }, 60_000);

  it("escalates a failing proof after its fix calls, and a retry that gives a file starts new ones", async () => {
    const port = await freePort();
    const world = await buildWorld({ steps: BUILD_PIPELINE, review: true, release: true });
    world.script({
      codex: [TEST_ENGINEER, SCRIBE, CLEAN_REVIEW],
      claude: [
        { ...NO_FIX, times: FRESH_CLONE_FIXES },
        {
          match: "Task fresh-clone",
          output: { summary: "Added the proof file.", criteria: [] },
          writeFiles: { "proof.txt": "ok\n" },
        },
        developer(true),
        CLEAN_REVIEW,
      ],
    });

    await world.start(
      "cart-total",
      shopPlan(port, { command: "cat proof.txt", expect: { output: "^ok$" } }),
    );
    const waiting = await world.settle("cart-total");

    expect(waiting).toMatchObject({ step: "release_ready", status: "waiting_escalation" });
    const escalation = waiting.escalations.find((e) => e.status === "open");
    expect(escalation).toMatchObject({ kind: "release_ready", level: "project_manager" });
    expect(escalation?.summary).toContain(
      "doesn't work from a fresh clone: proof (proof of AC2) `cat proof.txt`",
    );
    expect(world.calls().filter((c) => c.prompt.includes("Task fresh-clone"))).toHaveLength(
      FRESH_CLONE_FIXES,
    );
    expect(existsSync(join(world.dir("cart-total"), "release/trace.json"))).toBe(false);

    await world.manager.resolve("cart-total", {
      escalation: escalation!.id,
      action: "retry",
      own: ["proof.txt"],
    });
    const state = await world.settle("cart-total");

    expect(state).toMatchObject({ step: "release_ready", status: "finished" });
    expect(world.calls().filter((c) => c.prompt.includes("Task fresh-clone"))).toHaveLength(
      FRESH_CLONE_FIXES + 1,
    );
    expect(world.git(world.root, "show", "build/cart-total:proof.txt")).toBe("ok");
  }, 60_000);

  it("refuses a proof that the fresh-clone check can't run", () => {
    const base = { text: "A criterion.", alreadyHolds: false } as const;
    expect(
      proofProblems([
        { ...base, id: "AC1", verification: "test", proof: { command: "x", expect: {} } },
      ]),
    ).toEqual([
      expect.stringMatching(
        /^proof-without-command: Criterion AC1 has a proof, but its verification method is test/,
      ),
    ]);
    expect(
      proofProblems([
        {
          ...base,
          id: "AC2",
          verification: "command",
          proof: { command: "x", expect: { output: "(" } },
        },
      ]),
    ).toEqual([expect.stringMatching(/^proof-bad-output: .*isn't a valid regular expression/)]);
    expect(
      proofProblems([
        {
          ...base,
          id: "AC3",
          verification: "command",
          proof: { command: "x", expect: { exitCode: 0, ready: { port: 3000 } } },
        },
      ]),
    ).toEqual([expect.stringMatching(/^proof-ready-and-exit: .*ready probe and an exit status/)]);
    expect(
      proofProblems([
        { ...base, id: "AC4", verification: "command", proof: { command: "x", expect: {} } },
      ]),
    ).toEqual([]);
  });

  it("refuses a plan whose command criterion has no proof", async () => {
    const world = await buildWorld();

    await expect(world.start("cart-total", shopPlan(await freePort()))).rejects.toThrow(
      /command-without-proof: Criterion AC2 takes the command method but has no proof/,
    );
  });
});
