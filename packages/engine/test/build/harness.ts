// The engine build API test seam (spec #55, Testing decisions): a build
// manager over a small Node.js project, with the mock vendor CLIs from
// `tools/mock-clis` answering from a scenario file, and no server. Tests
// drive builds through the build requests and assert on what the Project
// manager can observe: build files, Git branches, events, and the calls
// that reached a vendor CLI.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BUILDS_DIR,
  BuildStateSchema,
  type BuildPlanInput,
  type BuildState,
  type BuildStep,
  type Vendor,
} from "@aio/contracts";
import { bridgeAdapters } from "../../src/adapters/bridge.js";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { CopilotAdapter } from "../../src/adapters/copilot.js";
import type { CliVendorAdapter } from "../../src/adapters/types.js";
import {
  BUILD_PIPELINE,
  STEP_HANDLERS,
  createBuildManager,
  type BuildPipeline,
  type EngineBuildManager,
} from "../../src/build/index.js";
import type { ReviewRuns } from "../../src/build/context.js";
import { GrantingBroker, MemoryEventSink, type CommandRunner } from "../../src/core.js";
import type { GitHubClient } from "../../src/postpush/github.js";
import { silentLogger } from "../../src/main/logger.js";
import { ExecaRunner } from "../../src/range/exec.js";
import { TeamBus } from "../../src/team/index.js";
import { createRunManager, type EngineRunManager } from "../../src/state/manager.js";
import { MOCK_BIN } from "../adapters/helpers.js";
import { closeBeforeRemoval, tempDir } from "../tmp.js";

/** One scripted answer of a mock CLI; see `tools/mock-clis/README.md`. */
export interface MockResponse {
  /** Answers only the call with this call key (`AIO_CALL_KEY`). */
  key?: string;
  match?: string;
  times?: number;
  output?: unknown;
  writeFiles?: Record<string, string>;
  /** A shell command that the mock runs in its working directory before `delayMs` and `writeFiles`. */
  run?: string;
  /** Patches applied after `writeFiles`, in order, each committed when it names a message. */
  patches?: { file: string; commit: string | null }[];
  /** Commits every change after `writeFiles`, with this message. */
  commit?: string;
  /** Raw answer text instead of `output`. */
  text?: string;
  error?: string;
  /** Replaces the error's default text. */
  errorMessage?: string;
  delayMs?: number;
  /** The tokens the call reports in its usage. */
  tokens?: { input: number; output: number };
  /** Codex only: the subagents that the call spawns, each with the tokens its rollout reports. */
  subagents?: { tokens: { input: number; output: number } }[];
  /** MCP tool calls that the mock CLI makes, such as team chat messages. */
  busCalls?: { tool: string; arguments?: Record<string, unknown>; server?: string }[];
}

/** One call that reached a mock CLI, as its log line records it. */
export interface MockCall {
  cli: string;
  /** The engine's key for the call, from `AIO_CALL_KEY`. */
  callKey?: string;
  /** The mock CLI's process ID. */
  pid?: number;
  /** The index of the scenario response that answered, or `-1` for none. */
  responseIndex?: number;
  /** For a `patch` line: why a response's patch didn't apply. */
  patchError?: string;
  /** The directory the CLI ran in. */
  cwd: string;
  prompt: string;
  argv: string[];
  /** The Codex thread a `codex exec resume` call resumed. */
  resumeId?: string | null;
}

/**
 * The calls in a mock CLI log, oldest first. A mock CLI can still be
 * appending its line while a test polls, so the file can end in part of a
 * line. Each whole call ends in a newline, so the read leaves any text after
 * the last newline for a later read.
 */
export function readCalls(log: string): MockCall[] {
  if (!existsSync(log)) return [];
  const text = readFileSync(log, "utf8");
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as MockCall);
}

/**
 * Waits for the first call whose prompt matches `match`, and returns it. A
 * mock CLI logs a call before it waits out its response's `delayMs` and
 * before it writes any files, so the call's folder holds what the call
 * found there while that wait lasts.
 */
export async function startedCall(
  world: Pick<BuildWorld, "calls">,
  match: RegExp | string,
  ms = 20_000,
): Promise<MockCall> {
  const fits = (call: MockCall) =>
    typeof match === "string" ? call.prompt.includes(match) : match.test(call.prompt);
  const end = Date.now() + ms;
  for (;;) {
    const call = world.calls().find(fits);
    if (call) return call;
    if (Date.now() > end) throw new Error(`No call matched ${String(match)}.`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The project id the build requests name. */
export const PROJECT_ID = "proj-shop";

/** The stub that the task replaces. */
export const CART_STUB = "export function total(items) {\n  return 0;\n}\n";
/** A cart module that passes the task's tests and lint. */
export const CART_DONE =
  "export function total(items) {\n  return items.reduce((sum, item) => sum + item.price, 0);\n}\n";
/** A cart module that fails the task's test. */
export const CART_WRONG = "export function total(items) {\n  return items.length;\n}\n";

/** A Developer report with every criterion met. */
export const REPORT = {
  summary: "Added the cart total.",
  criteria: [{ id: "AC1", met: true }],
};

/** A small, one-task plan over the sample project. */
export function cartPlan(overrides: Partial<BuildPlanInput> = {}): BuildPlanInput {
  return {
    title: "Add a total to the cart",
    size: "small",
    criteria: [{ id: "AC1", text: "The cart reports the sum of its item prices." }],
    tasks: [
      {
        id: "T1",
        title: "Cart total",
        description: "Make total() return the sum of the item prices.",
        ownedFiles: ["src/cart.mjs"],
        criteria: ["AC1"],
        tests: ["test/cart.test.mjs"],
      },
    ],
    commands: {
      test: [{ command: "node test/cart.test.mjs" }],
      typecheck: [{ command: "node --check src/cart.mjs" }],
      lint: [{ command: "node lint.mjs" }],
    },
    ...overrides,
  };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

/** A Git repository with a cart module stub, its test, and a lint script. */
function sampleProject(): string {
  const root = tempDir("aio-build-");
  const files: Record<string, string> = {
    "src/cart.mjs": CART_STUB,
    "test/cart.test.mjs": [
      'import assert from "node:assert/strict";',
      'import { total } from "../src/cart.mjs";',
      "assert.equal(total([{ price: 2 }, { price: 3 }]), 5);",
      'console.log("ok");',
      "",
    ].join("\n"),
    "lint.mjs": [
      'import { readFileSync } from "node:fs";',
      'if (readFileSync("src/cart.mjs", "utf8").includes("console.log")) {',
      '  console.error("src/cart.mjs: no console.log");',
      "  process.exit(1);",
      "}",
      "",
    ].join("\n"),
    "README.md": "# Shop\n",
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "Example Owner");
  git(root, "config", "user.email", "owner@example.com");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "feat: add the cart");
  return root;
}

/**
 * The steps a build world runs unless a test asks for others: the build
 * pipeline without tests first, the brief tests, and harden, so a scenario
 * about a later step scripts only the seats of that step and runs the plan's
 * commands no more often than it needs. Scenarios about those steps pass the
 * steps they need.
 */
export const WORLD_STEPS: readonly BuildStep[] = BUILD_PIPELINE.filter(
  (step) => step !== "tests_first" && step !== "brief_tests" && step !== "harden",
);

/**
 * The steps of an engine from before harden. A build that it took to the
 * review or past it reaches release ready with nothing that harden proves,
 * so release ready's own checks do the work.
 */
export const STEPS_BEFORE_HARDEN: readonly BuildStep[] = BUILD_PIPELINE.filter(
  (step) => step !== "harden",
);

export interface BuildWorldOptions {
  /** The steps the builds run, in order. Default: `WORLD_STEPS`. */
  steps?: readonly BuildStep[];
  /** Runs the review step. Off by default: the build then waits at that step. */
  review?: boolean;
  /** Runs the release ready step. Off by default: the build then waits at that step. */
  release?: boolean;
  /** The GitHub client of the review runs' post-push loop. Default: none, which never reaches the network. */
  github?: GitHubClient;
  /** The secret names the project gives builds. Default: none, and preflight doesn't check secrets. */
  secretNames?: () => Promise<string[]>;
  /** Adds the Copilot mock CLI to Claude and Codex. */
  copilot?: boolean;
  /** The account folder of each vendor's calls, asked on every call. Default: none. */
  accountDirs?: Partial<Record<Vendor, () => string | undefined>>;
  /** Step handlers that take the place of the pipeline's own. */
  handlers?: BuildPipeline["handlers"];
  /** The container's start identity, asked on every drive. Default: the engine's own reading. */
  containerStart?: () => Promise<string | null>;
  /**
   * Makes the Git repository the builds run in, and returns its path.
   * Default: a small Node.js project with a cart module stub (`CART_STUB`).
   */
  project?: () => string;
  /**
   * Wraps the command runner of the engines, which runs `git` and, through a
   * shell, the plan's commands. Default: the engine's own runner.
   */
  runner?: (inner: CommandRunner) => CommandRunner;
  /** The review runs the builds start, in place of the engine's run manager. */
  reviews?: ReviewRuns;
  /** More environment for the mock CLIs. */
  env?: Record<string, string>;
  /** The account skills folders that hold specialties. Default: none. */
  skillDirs?: () => string[];
}

/**
 * The handlers a build world runs: every step's, without the review's unless
 * `review` is set, and without the release ready step's unless `release` is.
 */
function worldPipeline(options: BuildWorldOptions): BuildPipeline {
  const skip = new Set<string>([
    ...(options.review ? [] : ["review"]),
    ...(options.release ? [] : ["release_ready"]),
  ]);
  return {
    steps: options.steps ?? WORLD_STEPS,
    handlers: {
      ...Object.fromEntries(Object.entries(STEP_HANDLERS).filter(([step]) => !skip.has(step))),
      ...options.handlers,
    },
  };
}

/** A GitHub client that refuses every call, so a world without a fake never reaches GitHub. */
const NO_GITHUB: GitHubClient = new Proxy({} as GitHubClient, {
  get: (_target, name) =>
    name === "then"
      ? undefined
      : () => Promise.reject(new Error(`This build world has no GitHub client (${String(name)}).`)),
});

export interface BuildWorld {
  root: string;
  manager: EngineBuildManager;
  /** The review runs that builds start. */
  runs: EngineRunManager;
  events: MemoryEventSink;
  broker: GrantingBroker;
  /** The team chat bus that the builds' seat calls reach. */
  team: TeamBus;
  /** Starts build `slug` from `plan` (default: `cartPlan()`) with the build request. */
  start(slug: string, plan?: BuildPlanInput): Promise<BuildState>;
  /** Sets the mock CLIs' answers, by vendor. */
  script(responses: Partial<Record<Vendor, MockResponse[]>>): void;
  /** The calls that reached a mock CLI, oldest first. */
  calls(): MockCall[];
  /** The mock CLIs' log file, one JSON line per call. */
  readonly log: string;
  /** The mock CLIs' scenario file, which `script()` writes. */
  readonly scenario: string;
  /**
   * Closes the manager, as an engine shutdown does, and starts a new one over
   * the same files. `between` runs while no manager runs, such as to leave
   * the files as a crash would.
   */
  restart(between?: () => void | Promise<void>): Promise<void>;
  /** Closes the manager and the run manager, as an engine shutdown does, and starts none. */
  close(): Promise<void>;
  /** Waits until the build's state satisfies `done`. */
  waitFor(slug: string, done: (state: BuildState) => boolean, ms?: number): Promise<BuildState>;
  /**
   * Waits until the build stops running and its last `build.changed` event
   * shows it, or, when this manager sent no event for the build, until it
   * stops running.
   */
  settle(slug: string): Promise<BuildState>;
  /** The build's state when `settle()` would return it now, and `null` while it still runs. */
  settled(slug: string): Promise<BuildState | null>;
  /** The build's directory. */
  dir(slug: string): string;
  /** A file in the build's directory, as text. */
  file(slug: string, path: string): string;
  /** The JSON files in a directory of the build's directory. */
  jsonFiles(slug: string, path: string): unknown[];
  git(cwd: string, ...args: string[]): string;
}

/** Starts a build world. Close it with `restart()` or let the test end. */
export async function buildWorld(options: BuildWorldOptions = {}): Promise<BuildWorld> {
  const root = (options.project ?? sampleProject)();
  const work = tempDir("aio-build-cli-");
  const scenario = join(work, "scenario.json");
  const log = join(work, "calls.jsonl");
  writeFileSync(scenario, "{}");
  const env = {
    ...options.env,
    MOCK_CLI_SCENARIO: scenario,
    MOCK_CLI_LOG: log,
    ANTHROPIC_API_KEY: undefined,
  };
  const cliOptions = (vendor: Vendor) => ({
    env,
    account: "user@example.com",
    ...(options.accountDirs?.[vendor] ? { accountDir: options.accountDirs[vendor] } : {}),
  });
  // Each engine gets adapters of its own, as a restarted engine does.
  const adapters = (): Partial<Record<Vendor, CliVendorAdapter>> => ({
    claude: new ClaudeAdapter({
      ...cliOptions("claude"),
      command: join(MOCK_BIN, "claude"),
      bare: false,
      persistSessions: false,
    }),
    codex: new CodexAdapter({ ...cliOptions("codex"), command: join(MOCK_BIN, "codex") }),
    // The review runs that builds start pick from every vendor, so Copilot
    // takes part only in the worlds that ask for it.
    ...(options.copilot
      ? {
          copilot: new CopilotAdapter({
            ...cliOptions("copilot"),
            command: join(MOCK_BIN, "copilot"),
          }),
        }
      : {}),
  });
  const team = new TeamBus({ log: silentLogger });
  await team.start();
  const make = async () => {
    const events = new MemoryEventSink("engine:test", "stream-build");
    const broker = new GrantingBroker();
    const core = {
      projectRoot: root,
      container: "aio-agent-proj-build",
      events,
      leases: broker,
      adapters: bridgeAdapters(adapters()),
      log: silentLogger,
      github: options.github ?? NO_GITHUB,
      ...(options.runner ? { runner: options.runner(new ExecaRunner()) } : {}),
    };
    const runs = await createRunManager(core);
    const manager = await createBuildManager({
      ...core,
      skillDirs: options.skillDirs ?? (() => []),
      team,
      reviews: options.reviews ?? runs,
      reviewPollMs: 25,
      pipeline: worldPipeline(options),
      ...(options.secretNames ? { secretNames: options.secretNames } : {}),
      ...(options.containerStart ? { containerStart: options.containerStart } : {}),
    });
    return { events, broker, manager, runs };
  };
  let current = await make();
  // A build that the test leaves running keeps writing to its directory, so
  // the world stops before the directories go.
  closeBeforeRemoval(async () => {
    await current.manager.close().catch(() => undefined);
    await current.runs.close().catch(() => undefined);
    await team.close().catch(() => undefined);
  });
  const dir = (slug: string) => join(root, BUILDS_DIR, slug);
  // The build's state changes before its `build.changed` event goes out,
  // and the event reaches `events.jsonl` after the stream, so a settled
  // build is one whose last event shows the same status and whose file
  // holds every `build.changed` event the stream sent. A restarted
  // manager sends no event for a build that stays waiting, so a build
  // with no event in this manager's stream settles on its status alone.
  const isSettled = (s: BuildState): boolean => {
    const sent = current.events.ofType("build.changed").filter((e) => e.build.id === s.id);
    if (sent.length === 0) return s.status !== "running";
    const shown = sent.at(-1)?.build;
    const file = join(dir(s.slug), "events.jsonl");
    const saved = existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter((line) => line.includes('"type":"build.changed"')).length
      : 0;
    return (
      s.status !== "running" &&
      shown?.status === s.status &&
      shown.step === s.step &&
      saved >= sent.length
    );
  };
  const world: BuildWorld = {
    root,
    get manager() {
      return current.manager;
    },
    get events() {
      return current.events;
    },
    get broker() {
      return current.broker;
    },
    team,
    get runs() {
      return current.runs;
    },
    start(slug, plan = cartPlan()) {
      return current.manager.start({ projectId: PROJECT_ID, slug, plan });
    },
    script(responses) {
      writeFileSync(
        scenario,
        JSON.stringify(
          Object.fromEntries(
            Object.entries(responses).map(([vendor, list]) => [vendor, { responses: list }]),
          ),
        ),
      );
    },
    calls() {
      return readCalls(log);
    },
    log,
    scenario,
    async close() {
      await current.manager.close();
      await current.runs.close();
    },
    async restart(between) {
      await current.manager.close();
      await current.runs.close();
      await between?.();
      current = await make();
    },
    async waitFor(slug, done, ms = 30_000) {
      const end = Date.now() + ms;
      let last: BuildState | null = null;
      while (Date.now() < end) {
        last = await current.manager.get(slug);
        if (last && done(last)) return BuildStateSchema.parse(last);
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`build ${slug} didn't reach the state; last: ${JSON.stringify(last)}`);
    },
    settle(slug) {
      return world.waitFor(slug, isSettled);
    },
    async settled(slug) {
      const state = await current.manager.get(slug);
      return state && isSettled(state) ? BuildStateSchema.parse(state) : null;
    },
    dir,
    file(slug, path) {
      return readFileSync(join(dir(slug), path), "utf8");
    },
    jsonFiles(slug, path) {
      const at = join(dir(slug), path);
      if (!existsSync(at)) return [];
      return readdirSync(at)
        .filter((name) => name.endsWith(".json"))
        .sort()
        .map((name) => JSON.parse(readFileSync(join(at, name), "utf8")) as unknown);
    },
    git,
  };
  return world;
}
