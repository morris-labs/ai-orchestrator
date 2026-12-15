// The replay harness (W11): runs a recorded build, exported as a fixture by
// `tools/replay`, through the real build engine with no model call. The mock
// vendor CLIs answer each call by its call key with the recorded answer, and
// apply the call's recorded patch as its file writes. With `gates: recorded`,
// the plan's commands answer with their recorded results instead of running,
// since a fixture's repository doesn't install offline. The build's review
// runs answer with the recorded runs, and each escalation gets its recorded
// resolution.
//
// A replay ends when the build stops and no recorded resolution answers its
// escalation, when the engine makes a call that the fixture doesn't hold, or,
// for a cut fixture, when the engine makes the fixture's end call. It then
// compares the build's state with the fixture's expected state.
import { execFileSync } from "node:child_process";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  BASE_BRANCH,
  FIXTURE_FILE,
  REPO_PLACEHOLDER,
  loadFixture,
  lockedTestNames,
  type ExpectedState,
  type GatePhase,
  type GateRecord,
  type LoadedFixture,
  type RecordedResolution,
  type RecordedReview,
} from "@aio/replay";
import type {
  BuildPlanInput,
  BuildState,
  DecisionAnswer,
  EngineRunCreate,
  Escalation,
  EscalationResolveInput,
  Finding,
  RunRetry,
  RunState,
} from "@aio/contracts";
import { BUILD_PIPELINE } from "../../src/build/index.js";
import { classifyRun } from "../../src/build/red-check.js";
import type { ReviewRuns } from "../../src/build/context.js";
import type { FindingFilter, PushOptions } from "../../src/api/core-interface.js";
import type { CommandOptions, CommandResult, CommandRunner } from "../../src/core.js";
import { buildWorld, type BuildWorld, type MockCall, type MockResponse } from "../build/harness.js";
import { tempDir } from "../tmp.js";

/** The environment variable that names the folder of fixtures the replay suite runs. */
export const FIXTURES_ENV = "AIO_REPLAY_FIXTURES";

/** Set to `1` to write each replay's final state into its fixture as the expected state. */
export const UPDATE_ENV = "AIO_REPLAY_UPDATE";

/** How long a mock CLI holds a call that the replay stops at: longer than any replay. */
const HOLD_MS = 60 * 60 * 1000;

/** How often the replay checks the mock CLIs' log and the build. */
const POLL_MS = 50;

/** The vendors whose mock CLIs a replay scripts. */
const VENDORS = ["claude", "codex", "copilot"] as const;

/** Options for `replayFixture`. */
export interface ReplayOptions {
  /** How long the whole replay may take. Default: 15 minutes. */
  timeoutMs?: number;
  /** Writes the replay's final state into the fixture as its expected state. */
  update?: boolean;
}

/** How a replay ended. */
export type ReplayEnd =
  /** The build stopped, and no recorded resolution answers it. */
  | "settled"
  /** The engine made the cut fixture's end call. */
  | "end_call"
  /** The engine made a call that the fixture doesn't hold, or made a call again. */
  | "unknown_call"
  /** A recorded patch didn't apply. */
  | "patch_failed"
  | "timeout";

/** What a replay found. */
export interface ReplayResult {
  fixture: string;
  ended: ReplayEnd;
  /** The build's state when the replay ended. */
  state: BuildState | null;
  actual: ExpectedState;
  expected: ExpectedState;
  /** How the final state differs from the expected state. */
  mismatches: string[];
  /** What went wrong in the replay itself, such as a call that the fixture doesn't hold. */
  failures: string[];
  /** The call keys the engine made, in order. */
  calls: string[];
  /** The fixture's calls that the engine never made. */
  unusedCalls: string[];
  /** Each escalation the replay resolved, with the recorded escalation it used. */
  resolved: { escalation: string; kind: string; recorded: string }[];
  /** The recorded escalations whose resolutions the replay never used. */
  unusedResolutions: string[];
  /** The plan commands answered from another call's results, with where from. */
  gateFallbacks: string[];
  /** The plan commands that no recorded result answers. Each failed with exit code 127. */
  unrecordedCommands: string[];
  /** The pipeline steps the replay skipped: the source build predates them. */
  skippedSteps: string[];
  /** The open escalations when the replay ended, with the start of each one's details. */
  open: { id: string; kind: string; summary: string; details: string }[];
  /** True when the replay ended as the fixture expects and its state matches. */
  passed: boolean;
}

/** Makes the fixture's base repository in a new folder, on `main`, and returns its path. */
function baseRepository(fixture: LoadedFixture): string {
  const root = tempDir("aio-replay-");
  const base = fixture.fixture.base;
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" });
  if ("bundle" in base) {
    git("init", "-q", "-b", BASE_BRANCH);
    git("fetch", "-q", join(fixture.dir, base.bundle), BASE_BRANCH);
    git("reset", "-q", "--hard", "FETCH_HEAD");
  } else {
    cpSync(join(fixture.dir, base.files), root, { recursive: true });
    git("init", "-q", "-b", BASE_BRANCH);
    git("add", "-A");
    git(
      "-c",
      "user.name=Example Owner",
      "-c",
      "user.email=owner@example.com",
      "commit",
      "-q",
      "-m",
      "chore: the build's base",
    );
  }
  git("config", "user.name", "Example Owner");
  git("config", "user.email", "owner@example.com");
  return root;
}

/**
 * A skills folder with a stand-in for each specialty the plan names: the
 * packs only shape prompts, which a replay never sends to a model.
 */
function stubSpecialties(plan: unknown): string {
  const dir = tempDir("aio-replay-skills-");
  const tasks = (plan as { tasks?: { specialties?: string[] }[] }).tasks ?? [];
  for (const name of new Set(tasks.flatMap((t) => t.specialties ?? []))) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(
      join(dir, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: A replay's stand-in.\n---\n\nA replay's stand-in for the ${name} specialty.\n`,
    );
  }
  return dir;
}

/** The mock CLI scenario: one response for each call key, and a last response that holds any other call. */
function scenarioOf(fixture: LoadedFixture): Record<string, MockResponse[]> {
  const sections: Record<string, MockResponse[]> = Object.fromEntries(VENDORS.map((v) => [v, []]));
  const renamed = new Map(
    Object.entries(fixture.fixture.aliases ?? {}).map(([now, recorded]) => [recorded, now]),
  );
  for (const call of fixture.calls) {
    const response: MockResponse = {
      key: renamed.get(call.key) ?? call.key,
      times: 1,
      ...(typeof call.output === "string" ? { text: call.output } : { output: call.output }),
      ...(call.patches.length > 0
        ? {
            patches: call.patches.map((p) => ({
              file: join(fixture.dir, p.file),
              commit: p.commit,
            })),
          }
        : {}),
    };
    (sections[call.vendor] ??= []).push(response);
  }
  const end = fixture.fixture.end?.call;
  for (const vendor of Object.keys(sections)) {
    // The cut fixture's end call waits, so the build's state stays as it was when the call started.
    if (end) sections[vendor]!.push({ key: end, delayMs: HOLD_MS, output: {} });
    sections[vendor]!.push({ delayMs: HOLD_MS, output: {} });
  }
  return sections;
}

/** Reads the lines a file gained since the last read. */
class LogTail {
  private offset = 0;
  private rest = "";

  constructor(private readonly file: string) {}

  lines(): MockCall[] {
    if (!existsSync(this.file)) return [];
    const fd = openSync(this.file, "r");
    try {
      const chunks: Buffer[] = [];
      const buffer = Buffer.alloc(1 << 20);
      for (;;) {
        const n = readSync(fd, buffer, 0, buffer.length, this.offset);
        if (n === 0) break;
        chunks.push(Buffer.from(buffer.subarray(0, n)));
        this.offset += n;
      }
      const text = this.rest + Buffer.concat(chunks).toString("utf8");
      const end = text.lastIndexOf("\n");
      this.rest = text.slice(end + 1);
      return text
        .slice(0, end + 1)
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as MockCall);
    } finally {
      closeSync(fd);
    }
  }
}

/** A command line without leading variable assignments, such as `CI=1 pnpm test`. */
function bareCommand(line: string): string {
  return line.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, "").trim();
}

/**
 * Answers the plan's commands with their recorded results. A command runs
 * through the build's shell runner as `sh -c LINE`; every other program,
 * such as `git`, runs for real. A command takes the next recorded result
 * of the same command after the current call, then the last recorded one
 * after an earlier call, then the first after a later call. A command with
 * no recorded result fails with exit code 127.
 */
class RecordedShell implements CommandRunner {
  private readonly order: (string | null)[];
  private readonly phases = new Map<string | null, GateRecord[]>();
  private readonly used = new Map<string, number>();
  readonly fallbacks: string[] = [];
  readonly unrecorded: string[] = [];

  constructor(
    private readonly inner: CommandRunner,
    phases: readonly GatePhase[],
    callOrder: readonly string[],
    private readonly phase: () => string | null,
    private readonly root: () => string,
  ) {
    this.order = [null, ...callOrder];
    for (const p of phases) this.phases.set(p.after, p.results);
  }

  run(program: string, args: readonly string[], options: CommandOptions): Promise<CommandResult> {
    if (program !== "sh" || args.length !== 2 || args[0] !== "-c") {
      return this.inner.run(program, args, options);
    }
    return Promise.resolve(this.answer(args[1]!));
  }

  private matches(phase: string | null, line: string): GateRecord[] {
    const bare = bareCommand(line);
    return (this.phases.get(phase) ?? []).filter(
      (r) => r.command === line || bareCommand(r.command) === bare,
    );
  }

  private answer(line: string): CommandResult {
    const current = this.phase();
    const here = this.matches(current, line);
    let record: GateRecord | undefined;
    if (here.length > 0) {
      const slot = `${current ?? ""}\u0000${line}`;
      const n = this.used.get(slot) ?? 0;
      this.used.set(slot, n + 1);
      record = here[Math.min(n, here.length - 1)];
    } else {
      const at = this.order.indexOf(current);
      for (let i = at - 1; i >= 0 && !record; i -= 1) {
        record = this.matches(this.order[i]!, line).at(-1);
        if (record) this.fallbacks.push(`${line} (after ${this.order[i] ?? "the start"})`);
      }
      for (let i = at + 1; i < this.order.length && !record; i += 1) {
        record = this.matches(this.order[i]!, line)[0];
        if (record) this.fallbacks.push(`${line} (after ${this.order[i]}, later)`);
      }
    }
    if (!record) {
      this.unrecorded.push(`${line} (after ${current ?? "the start"})`);
      return {
        exitCode: 127,
        stdout: "",
        stderr: `replay: the fixture holds no result for this command: ${line}`,
        timedOut: false,
      };
    }
    return {
      exitCode: record.exitCode ?? 1,
      stdout: readsAsRecorded(record).split(REPO_PLACEHOLDER).join(this.root()),
      stderr: "",
      timedOut: record.timedOut,
    };
  }
}

/**
 * The recorded output, with the lines that the record says the full output
 * had and its tail lacks: the failure lines the engine took from it, and,
 * for a red check, a line that makes the engine read the run as it did.
 */
function readsAsRecorded(record: GateRecord): string {
  let output = record.output;
  const missing = (record.failures ?? []).filter((line) => !output.includes(line));
  if (missing.length > 0) output = `${missing.join("\n")}\n${output}`;
  if (record.outcome === undefined) return output;
  const run = { exitCode: record.exitCode, timedOut: record.timedOut, output };
  if (classifyRun(run).outcome === record.outcome) return output;
  if (record.outcome === "failed") {
    output = `AssertionError: the recorded run failed on an assertion that its kept output leaves out.\n${output}`;
  } else if (record.outcome === "error") {
    output = `SyntaxError: the recorded run failed on an error that its kept output leaves out.\n${output}`;
  }
  return output;
}

/** The build's review runs, answered by the recorded runs in order. */
class RecordedReviews implements ReviewRuns {
  private readonly runs = new Map<string, { state: RunState; findings: Finding[] }>();
  private next = 0;

  constructor(
    private readonly recorded: readonly RecordedReview[],
    private readonly dir: string,
    private readonly failures: string[],
  ) {}

  start(request: EngineRunCreate): Promise<RunState> {
    const record = this.recorded[this.next];
    this.next += 1;
    if (!record) {
      const message = `The engine started review run ${this.next}, and the fixture records ${this.recorded.length}.`;
      this.failures.push(message);
      return Promise.reject(new Error(message));
    }
    for (const patch of record.patches) {
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: request.repoPath, stdio: "pipe" });
      git("apply", "--binary", "--whitespace=nowarn", join(this.dir, patch.file));
      if (patch.commit) {
        git("add", "-A");
        git(
          "-c",
          "user.name=Mock Agent",
          "-c",
          "user.email=mock-agent@example.com",
          "commit",
          "-q",
          "--no-verify",
          "-m",
          patch.commit,
        );
      }
    }
    const runId = request.runId ?? `replay-run-${this.next}`;
    const state = { ...record.state, id: runId, projectId: request.projectId } as RunState;
    this.runs.set(runId, { state, findings: record.findings as unknown as Finding[] });
    return Promise.resolve(state);
  }

  get(runId: string): Promise<RunState | null> {
    return Promise.resolve(this.runs.get(runId)?.state ?? null);
  }

  findings(runId: string, filter: FindingFilter): Promise<Finding[]> {
    const all = this.runs.get(runId)?.findings ?? [];
    return Promise.resolve(
      all.filter(
        (f) =>
          (filter.verdict === undefined ||
            (f as unknown as { verdict?: string }).verdict === filter.verdict) &&
          (filter.severity === undefined || f.severity === filter.severity) &&
          (filter.round === undefined ||
            (f as unknown as { round?: number }).round === filter.round),
      ),
    );
  }

  private unsupported(what: string): Promise<never> {
    const message = `The engine asked a recorded review run to ${what}, which a fixture doesn't record.`;
    this.failures.push(message);
    return Promise.reject(new Error(message));
  }

  push(_runId: string, _options: PushOptions): Promise<RunState> {
    return this.unsupported("push");
  }

  decide(_runId: string, _answer: DecisionAnswer): Promise<RunState> {
    return this.unsupported("take a decision");
  }

  retry(_runId: string, _options: RunRetry): Promise<RunState> {
    return this.unsupported("continue");
  }

  pause(runId: string): Promise<RunState> {
    return this.get(runId) as Promise<RunState>;
  }

  resume(runId: string): Promise<RunState> {
    return this.get(runId) as Promise<RunState>;
  }

  cancel(runId: string): Promise<RunState> {
    return this.get(runId) as Promise<RunState>;
  }
}

/** The recorded resolution for `escalation`: same kind and task, the same summary first. */
function resolutionFor(
  escalation: Escalation,
  recorded: readonly RecordedResolution[],
  used: ReadonlySet<string>,
): RecordedResolution | undefined {
  const fits = recorded.filter(
    (r) => !used.has(r.id) && r.kind === escalation.kind && r.taskId === escalation.taskId,
  );
  return fits.find((r) => r.summary === escalation.summary) ?? fits[0];
}

/** The state a replay ended in, in the shape of a fixture's expected state. */
function actualState(world: BuildWorld, state: BuildState | null): ExpectedState {
  if (!state) {
    return { status: "missing", step: null, tasks: null, escalations: [], lockedTests: null };
  }
  let lockedTests: string[];
  try {
    const lock = JSON.parse(world.file(state.slug, "test-lock.json")) as {
      tests?: { file: string; name: string }[];
    };
    lockedTests = lockedTestNames(lock.tests ?? []);
  } catch {
    // A build that stopped before tests first has no test lock.
    lockedTests = [];
  }
  return {
    status: state.status,
    step: state.step,
    tasks: Object.fromEntries(
      state.tasks.map((t) => [t.id, { status: t.status, attempts: t.attempts }]),
    ),
    escalations: state.escalations.map((e) => e.kind),
    lockedTests,
  };
}

/** How `actual` differs from `expected`, one line for each difference. */
export function compareStates(expected: ExpectedState, actual: ExpectedState): string[] {
  const out: string[] = [];
  if (actual.status !== expected.status) {
    out.push(`status: expected ${expected.status}, got ${actual.status}`);
  }
  if (expected.step !== null && actual.step !== expected.step) {
    out.push(`step: expected ${expected.step}, got ${String(actual.step)}`);
  }
  if (expected.tasks !== null) {
    const ids = [...new Set([...Object.keys(expected.tasks), ...Object.keys(actual.tasks ?? {})])];
    for (const id of ids) {
      const want = expected.tasks[id];
      const got = actual.tasks?.[id];
      if (!want || !got) {
        out.push(
          `task ${id}: expected ${want ? JSON.stringify(want) : "none"}, got ${got ? JSON.stringify(got) : "none"}`,
        );
        continue;
      }
      if (want.status !== got.status) {
        out.push(`task ${id} status: expected ${want.status}, got ${got.status}`);
      }
      if (want.attempts !== got.attempts) {
        out.push(`task ${id} attempts: expected ${want.attempts}, got ${got.attempts}`);
      }
    }
  }
  if (expected.escalations.join(",") !== actual.escalations.join(",")) {
    out.push(
      `escalation kinds: expected [${expected.escalations.join(", ")}], got [${actual.escalations.join(", ")}]`,
    );
  }
  if (expected.lockedTests !== null) {
    const got = new Set(actual.lockedTests ?? []);
    const want = new Set(expected.lockedTests);
    const missing = [...want].filter((t) => !got.has(t));
    const extra = [...got].filter((t) => !want.has(t));
    if (missing.length > 0) {
      out.push(`locked tests missing (${missing.length}): ${missing.slice(0, 5).join("; ")}`);
    }
    if (extra.length > 0) {
      out.push(`locked tests not expected (${extra.length}): ${extra.slice(0, 5).join("; ")}`);
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs the fixture in `dir` through the build engine and reports how it ended. */
export async function replayFixture(
  dir: string,
  options: ReplayOptions = {},
): Promise<ReplayResult> {
  const fixture = await loadFixture(dir);
  const { slug, end } = fixture.fixture;
  const failures: string[] = [];
  const callOrder = fixture.calls.map((c) => c.key);
  let root = "";
  // The shell reads the log itself, so a command that runs right after a
  // call counts after it even before the loop below reads the call.
  let phaseTail: LogTail | null = null;
  let phase: string | null = null;
  const aliases = fixture.fixture.aliases ?? {};
  /** The fixture's key for a call key the engine uses. */
  const recordedKey = (key: string) => aliases[key] ?? key;
  const currentPhase = () => {
    for (const line of phaseTail?.lines() ?? []) {
      if (line.callKey) phase = recordedKey(line.callKey);
    }
    return phase;
  };
  const shells: RecordedShell[] = [];
  const reviews = new RecordedReviews(fixture.reviews, fixture.dir, failures);
  const skills = stubSpecialties(fixture.plan);
  const steps = fixture.fixture.steps;
  const skipped = steps ? BUILD_PIPELINE.filter((step) => !steps.includes(step)) : [];
  const world = await buildWorld({
    steps: steps ? BUILD_PIPELINE.filter((step) => steps.includes(step)) : BUILD_PIPELINE,
    review: true,
    release: true,
    project: () => (root = baseRepository(fixture)),
    reviews,
    skillDirs: () => [skills],
    ...(fixture.fixture.gates === "recorded"
      ? {
          runner: (inner: CommandRunner) => {
            const shell = new RecordedShell(
              inner,
              fixture.gates,
              callOrder,
              currentPhase,
              () => root,
            );
            shells.push(shell);
            return shell;
          },
        }
      : {}),
  });
  const scenario = scenarioOf(fixture);
  world.script(scenario);
  const tail = new LogTail(world.log);
  phaseTail = new LogTail(world.log);
  const made: string[] = [];
  const resolved: ReplayResult["resolved"] = [];
  const usedResolutions = new Set<string>();
  const catchAll = new Map(Object.entries(scenario).map(([cli, list]) => [cli, list.length - 1]));
  let ended: ReplayEnd | null = null;
  let state: BuildState | null = null;

  await world.start(slug, fixture.plan as BuildPlanInput);
  const deadline = Date.now() + (options.timeoutMs ?? 15 * 60_000);
  while (!ended) {
    for (const line of tail.lines()) {
      if (line.patchError) {
        failures.push(`A recorded patch didn't apply: ${line.patchError}`);
        ended = "patch_failed";
        break;
      }
      const key = recordedKey(line.callKey ?? "(no call key)");
      if (end && key === end.call) {
        state = await world.manager.get(slug);
        ended = "end_call";
        break;
      }
      if (line.responseIndex === catchAll.get(line.cli) || line.responseIndex === -1) {
        failures.push(
          callOrder.includes(key)
            ? `The engine made call ${key} again; the fixture holds it once.`
            : `The engine made call ${key}, which the fixture doesn't hold.`,
        );
        state = await world.manager.get(slug);
        ended = "unknown_call";
        break;
      }
      made.push(key);
    }
    if (ended) break;
    if (Date.now() > deadline) {
      failures.push(
        `The replay took longer than ${Math.round((options.timeoutMs ?? 900_000) / 1000)} seconds.`,
      );
      state = await world.manager.get(slug);
      ended = "timeout";
      break;
    }
    const settled = await world.settled(slug);
    if (!settled) {
      await sleep(POLL_MS);
      continue;
    }
    state = settled;
    if (settled.pausedBy === "engine_defect") {
      await world.manager.resume(slug);
      await waitForChange(world, slug, settled);
      continue;
    }
    const open = settled.escalations.find((e) => e.status === "open");
    const recorded = open ? resolutionFor(open, fixture.resolutions, usedResolutions) : undefined;
    if (!open || !recorded) {
      ended = "settled";
      break;
    }
    usedResolutions.add(recorded.id);
    resolved.push({ escalation: open.id, kind: open.kind, recorded: recorded.id });
    await world.manager.resolve(slug, {
      ...(recorded.resolution as Omit<EscalationResolveInput, "escalation">),
      escalation: open.id,
    } as EscalationResolveInput);
    await waitForChange(world, slug, settled);
  }
  // A running drive stops with the manager; a held call doesn't end on its
  // own, and a call can start after the loop stopped reading the log.
  await world.close();
  for (const pid of new Set(world.calls().map((c) => c.pid))) {
    if (pid !== undefined) stopMock(pid);
  }
  const open = (state?.escalations ?? [])
    .filter((e) => e.status === "open")
    .map((e) => {
      let details: string;
      try {
        details = (JSON.parse(world.file(slug, e.file)) as { details?: string }).details ?? "";
      } catch {
        details = "";
      }
      return { id: e.id, kind: e.kind, summary: e.summary, details: details.slice(0, 2000) };
    });
  const actual = actualState(world, state);
  const expected = fixture.fixture.expected;
  const mismatches = compareStates(expected, actual);
  const wantedEnd: ReplayEnd = end ? "end_call" : "settled";
  if (ended !== wantedEnd && failures.length === 0) {
    failures.push(
      end
        ? `The replay ended (${ended}) before the engine made the end call ${end.call}.`
        : `The replay ended (${ended}).`,
    );
  }
  if (options.update && mismatches.length > 0) {
    const note = `${new Date().toISOString().slice(0, 10)}: a replay with ${UPDATE_ENV} replaced the expected state. It differed in: ${mismatches.join("; ")}.`;
    writeFileSync(
      join(fixture.dir, FIXTURE_FILE),
      `${JSON.stringify({ ...fixture.fixture, expected: actual, notes: [...fixture.fixture.notes, note] }, null, 2)}\n`,
    );
  }
  return {
    fixture: dir,
    ended: ended ?? "timeout",
    state,
    actual,
    expected,
    mismatches,
    failures,
    calls: made,
    unusedCalls: callOrder.filter((k) => !made.includes(k) && k !== end?.call),
    resolved,
    unusedResolutions: fixture.resolutions
      .filter((r) => !usedResolutions.has(r.id))
      .map((r) => r.id),
    gateFallbacks: shells.flatMap((s) => s.fallbacks),
    unrecordedCommands: shells.flatMap((s) => s.unrecorded),
    skippedSteps: skipped,
    open,
    passed: failures.length === 0 && mismatches.length === 0,
  };
}

/**
 * Stops the mock CLI with process ID `pid`, if it still runs. The process
 * must still be a mock CLI, since an ended one's ID can belong to another
 * process by now.
 */
function stopMock(pid: number): void {
  try {
    if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("mock-clis")) return;
    process.kill(pid);
  } catch {
    // It already ended, or this system has no /proc.
  }
}

/** Waits until the build's state differs from `before`, such as after a resolution. */
async function waitForChange(world: BuildWorld, slug: string, before: BuildState): Promise<void> {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const now = await world.manager.get(slug);
    if (
      !now ||
      now.status !== before.status ||
      now.updatedAt !== before.updatedAt ||
      now.escalations.length !== before.escalations.length
    ) {
      return;
    }
    await sleep(POLL_MS);
  }
}

/** A one-paragraph account of a replay, for a test failure or a log. */
export function describeReplay(result: ReplayResult): string {
  return [
    `Replay of ${result.fixture}: ${result.passed ? "passed" : "failed"} (${result.ended}).`,
    `Build: ${result.actual.status} at ${String(result.actual.step)}.`,
    ...(result.skippedSteps.length > 0
      ? [`Steps skipped, which the recording predates: ${result.skippedSteps.join(", ")}.`]
      : []),
    `Calls made: ${result.calls.length}${result.unusedCalls.length > 0 ? `; never made: ${result.unusedCalls.join(", ")}` : ""}.`,
    `Resolved: ${result.resolved.map((r) => `${r.escalation} (${r.kind}) with ${r.recorded}`).join(", ") || "none"}${result.unusedResolutions.length > 0 ? `; unused: ${result.unusedResolutions.join(", ")}` : ""}.`,
    ...result.open.map((e) => `Open escalation ${e.id} (${e.kind}): ${e.summary}\n${e.details}`),
    ...(result.failures.length > 0 ? ["Failures:", ...result.failures.map((f) => `- ${f}`)] : []),
    ...(result.mismatches.length > 0
      ? ["State differences:", ...result.mismatches.map((m) => `- ${m}`)]
      : []),
    ...(result.unrecordedCommands.length > 0
      ? [
          `Commands without a recorded result (${result.unrecordedCommands.length}):`,
          ...result.unrecordedCommands.slice(0, 10).map((c) => `- ${c}`),
        ]
      : []),
    `Commands answered from another call's results: ${result.gateFallbacks.length}.`,
    ...result.gateFallbacks.slice(0, 10).map((c) => `- ${c}`),
  ].join("\n");
}

/** The fixture folders under `root`: each folder that holds a `fixture.json` file. */
export function fixtureDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  if (existsSync(join(root, FIXTURE_FILE))) return [root];
  const found: string[] = [];
  for (const name of readdirSync(root)) {
    if (name.startsWith(".")) continue;
    const dir = join(root, name);
    if (existsSync(join(dir, FIXTURE_FILE))) found.push(dir);
  }
  return found.sort();
}
