// The fresh-clone check: the build branch must work from an empty folder,
// not only in the build worktree, whose ignored files, such as installed
// dependencies and build output, can hide a missing step.
//
// The harden step runs it before the review, so the review reads its fixes,
// and the release ready step runs it again before the criteria trace, because
// the review's fixes can break it. The check clones the build branch with
// `git clone --no-hardlinks` into a new temporary folder and runs, in order:
//
// 1. The plan's setup commands, in the environment of the plan's test
//    commands, as preflight runs them. A failing setup command ends the
//    check: nothing after it can run.
// 2. The plan's start commands, right after setup and before any build, as
//    the owner runs them from a fresh clone. The engine starts each one,
//    waits for its ready probe, stops its process group, and checks that its
//    port is free again. A port that is already in use before the start
//    blocks the check: that is the environment's problem, not the branch's.
// 3. The proof of each `command` criterion, in the same state: after setup,
//    before the build.
// 4. The plan's build commands.
// 5. The plan's test, type check, and lint commands. The final gate decides
//    a failure that the worktree has too, so the check counts a failure only
//    when the same command passes in the worktree and fails again in the
//    clone.
//
// A failure goes to a Developer fix call with the check's report, at most
// `FRESH_CLONE_FIXES` times, and the check runs again after each one. A
// failure past that, or a blocked check, escalates as the step that ran it,
// `harden` or `release_ready`. The check saves each run in the step's own
// directory, `harden/fresh-clone.json` or `release/fresh-clone.json`; a
// passed record ends that step's part, so a restarted engine doesn't run it
// again.
import { connect } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  BuildCommands,
  BuildCriterion,
  CommandProof,
  PolicyCommand,
  ReadyProbe,
} from "@aio/contracts";
import { RunCancelled, describeError } from "../calls/index.js";
import type { CommandRunner } from "../core.js";
import { GATE_ENV, keptOutput, runGateCommand, type GateCommandKind } from "../gate/gate.js";
import { untrusted } from "../prompts/templates.js";
import { CHECK_DIRS, PASSED_BEFORE, checkGrants, type CheckStep } from "./check-steps.js";
import type { BuildContext } from "./context.js";
import { escalationForCallError } from "./escalations.js";
import { developerFix } from "./fix-call.js";
import type { RoleTask } from "./roles/index.js";
import { inTestEnvironment } from "./test-command.js";
import { callTempPrefix } from "../process/temp-parent.js";

/** The files of the fresh-clone check that `step` runs, relative to the build directory. */
export function freshCloneFiles(step: CheckStep): { record: string; fixes: string } {
  const dir = CHECK_DIRS[step];
  return { record: `${dir}/fresh-clone.json`, fixes: `${dir}/fresh-clone-fixes.json` };
}

/** The start of the fix calls' keys, by the step that runs the check. */
const FIX_KEYS: Readonly<Record<CheckStep, string>> = {
  harden: "harden-fresh-clone-fix",
  release_ready: "fresh-clone-fix",
};

/** The most Developer calls that try to fix a failing fresh-clone check before the step escalates. */
export const FRESH_CLONE_FIXES = 2;

/** How long a ready probe waits when the plan gives no time. */
export const DEFAULT_READY_SECONDS = 60;

/** How long the engine waits for a stopped command's port to close. */
export const PORT_FREE_MS = 10_000;
/** How often the check probes a starting command. */
const PROBE_INTERVAL_MS = 250;

/** What a step of the check ran. */
export type FreshCloneStage =
  "clone" | "setup" | "start" | "proof" | "build" | "test" | "typecheck" | "lint";

/** One command of the check and its result. */
export interface FreshCloneStep {
  stage: FreshCloneStage;
  command: string;
  cwd: string | null;
  passed: boolean;
  /** The command's exit status, or `null` for a command the check stopped or never ran. */
  exitCode: number | null;
  timedOut: boolean;
  /** Why the step failed, or a note about a step that passed, in one sentence. */
  reason?: string;
  /** The criterion whose proof this step ran. */
  criterion?: string;
  outputTail: string;
}

/** One run of the check, as the step's `fresh-clone.json` file saves it. */
export interface FreshCloneRecord {
  passed: boolean;
  /** True when the environment, not the branch, kept the check from running. */
  blocked?: boolean;
  /** The commit the check cloned, or `null` when the clone failed. */
  commit: string | null;
  steps: FreshCloneStep[];
  /** What the check skipped and why, such as a plan without start commands. */
  notes: string[];
}

/** The check's fix calls, as the step's `fresh-clone-fixes.json` file saves them. */
interface FreshCloneFixes {
  /** Counts the escalations that a check failure resolved, so each round's call keys differ. */
  round: number;
  /** The fix calls this round started. */
  attempts: number;
}

/** What `checkFreshClone()` needs. */
export interface FreshCloneOptions {
  /** Runs `git`. */
  git: CommandRunner;
  /** Runs the plan's command lines through a shell. */
  shell: CommandRunner;
  /** The repository or worktree to clone from. */
  source: string;
  branch: string;
  commands: BuildCommands;
  criteria: readonly BuildCriterion[];
  /** The folder the temporary clone goes in. Default: the system's temporary folder. */
  tmpRoot?: string;
  /**
   * Runs a failing test, type check, or lint command in the build worktree
   * and says whether it passes there. Absent, every such failure counts.
   */
  passesInWorktree?: (kind: GateCommandKind, cmd: PolicyCommand) => Promise<boolean>;
  signal?: AbortSignal;
}

function tail(text: string, lines = 40): string {
  return keptOutput(text).trimEnd().split("\n").slice(-lines).join("\n");
}

/** The `command` criteria of a plan, each with its proof. */
export function commandCriteria(
  criteria: readonly BuildCriterion[],
): Array<BuildCriterion & { proof: CommandProof }> {
  return criteria.filter(
    (c): c is BuildCriterion & { proof: CommandProof } =>
      c.verification === "command" && c.proof !== undefined,
  );
}

/** The probe as words, such as `port 3000` or `http://127.0.0.1:3000/`. */
export function probeText(probe: ReadyProbe): string {
  return probe.url ? probe.url : `port ${probe.port ?? "?"}`;
}

/** The hosts and port that a probe's target listens on. */
function probeTarget(probe: ReadyProbe): { hosts: string[]; port: number } {
  if (probe.url) {
    const url = new URL(probe.url);
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    return { hosts: [url.hostname.replace(/^\[|\]$/g, "")], port };
  }
  return { hosts: ["127.0.0.1", "::1"], port: probe.port ?? 0 };
}

/** True when something accepts a TCP connection on `port` at one of `hosts`. */
async function listening(hosts: readonly string[], port: number): Promise<boolean> {
  const tries = hosts.map(
    (host) =>
      new Promise<boolean>((resolve) => {
        const socket = connect({ host, port });
        const done = (open: boolean) => {
          socket.destroy();
          resolve(open);
        };
        socket.setTimeout(1000, () => done(false));
        socket.once("connect", () => done(true));
        socket.once("error", () => done(false));
      }),
  );
  return (await Promise.all(tries)).some(Boolean);
}

/** The port of a start command's ready probe. */
export function probePort(probe: ReadyProbe): number {
  return probeTarget(probe).port;
}

/** True when a process listens where `probe` looks, after a wait of at most `waitMs` for it to stop. */
export async function probePortInUse(probe: ReadyProbe, waitMs = 0): Promise<boolean> {
  const target = probeTarget(probe);
  const end = Date.now() + waitMs;
  while (await listening(target.hosts, target.port)) {
    if (Date.now() >= end) return true;
    await sleep(200);
  }
  return false;
}

/** One try of a ready probe: an HTTP answer below 500 from its URL, or a connection to its port. */
async function probeOnce(probe: ReadyProbe): Promise<boolean> {
  if (!probe.url) return listening(probeTarget(probe).hosts, probe.port ?? 0);
  try {
    const response = await fetch(probe.url, {
      redirect: "manual",
      signal: AbortSignal.timeout(2000),
    });
    await response.body?.cancel();
    return response.status < 500;
  } catch {
    return false;
  }
}

/** The result of a started command. */
export interface StartResult {
  passed: boolean;
  /** True when the probe's port was in use before the command started. */
  blocked?: boolean;
  exitCode: number | null;
  timedOut: boolean;
  reason?: string;
  outputTail: string;
}

/**
 * Starts `cmd` in `cwd`, waits until `probe` succeeds, then stops the
 * command's process group and waits for the probe's port to close. Fails
 * when the command exits before its probe succeeds, when the probe doesn't
 * succeed in time, and when the port stays open after the stop, which means
 * a process left the group and still runs.
 */
export async function startAndProbe(
  cmd: PolicyCommand,
  probe: ReadyProbe,
  options: { cwd: string; shell: CommandRunner; signal?: AbortSignal },
): Promise<StartResult> {
  const target = probeTarget(probe);
  if (await listening(target.hosts, target.port)) {
    return {
      passed: false,
      blocked: true,
      exitCode: null,
      timedOut: false,
      reason: `Port ${target.port} was already in use before the command started, so its ready probe can't tell this command's process from another one.`,
      outputTail: "",
    };
  }
  const seconds = probe.timeoutSeconds ?? DEFAULT_READY_SECONDS;
  const stop = new AbortController();
  const cancel = () => stop.abort();
  options.signal?.addEventListener("abort", cancel, { once: true });
  let exited = false;
  const run = options.shell
    .run(cmd.command, [], {
      cwd: cmd.cwd ? join(options.cwd, cmd.cwd) : options.cwd,
      env: GATE_ENV,
      signal: stop.signal,
      // A safety limit: the check stops the command itself.
      timeoutMs: (seconds + 120) * 1000,
    })
    .finally(() => {
      exited = true;
    });
  const deadline = Date.now() + seconds * 1000;
  let ready = false;
  // True when the command exited on its own, before the check stopped it.
  let early = false;
  try {
    while (!options.signal?.aborted && Date.now() < deadline) {
      if (exited) {
        early = true;
        break;
      }
      if (await probeOnce(probe)) {
        ready = true;
        break;
      }
      await sleep(PROBE_INTERVAL_MS);
    }
  } finally {
    stop.abort();
    options.signal?.removeEventListener("abort", cancel);
  }
  const result = await run;
  if (options.signal?.aborted) throw new RunCancelled();
  const outputTail = tail(`${result.stdout}\n${result.stderr}`);
  if (!ready) {
    return {
      passed: false,
      exitCode: early ? result.exitCode : null,
      timedOut: !early,
      reason: early
        ? `The command exited with status ${result.exitCode} before its ready probe (${probeText(probe)}) succeeded.`
        : `The command's ready probe (${probeText(probe)}) didn't succeed within ${seconds} seconds.`,
      outputTail,
    };
  }
  if (await probePortInUse(probe, PORT_FREE_MS)) {
    return {
      passed: false,
      exitCode: null,
      timedOut: false,
      reason: `Port ${target.port} was still in use after the check stopped the command's process group, so a process the command started left the group and still runs.`,
      outputTail,
    };
  }
  return { passed: true, exitCode: null, timedOut: false, outputTail };
}

/** Runs a `command` criterion's proof in the clone. */
async function runProof(
  criterion: BuildCriterion & { proof: CommandProof },
  options: { cwd: string; shell: CommandRunner; commands: BuildCommands; signal?: AbortSignal },
): Promise<{ step: FreshCloneStep; blocked: boolean }> {
  const { proof } = criterion;
  const cmd: PolicyCommand = {
    command: inTestEnvironment(proof.command, options.commands),
    ...(proof.cwd ? { cwd: proof.cwd } : {}),
  };
  const base = {
    stage: "proof" as const,
    command: proof.command,
    cwd: proof.cwd ?? null,
    criterion: criterion.id,
  };
  if (proof.expect.ready) {
    const started = await startAndProbe(cmd, proof.expect.ready, options);
    return {
      step: {
        ...base,
        passed: started.passed,
        exitCode: started.exitCode,
        timedOut: started.timedOut,
        ...(started.reason ? { reason: started.reason } : {}),
        outputTail: started.outputTail,
      },
      blocked: started.blocked === true,
    };
  }
  const run = await runGateCommand("test", cmd, {
    repoPath: options.cwd,
    shell: options.shell,
    keepOutput: true,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const want = proof.expect.exitCode ?? 0;
  let reason: string | undefined;
  if (run.timedOut) {
    reason = "The command timed out.";
  } else if (run.exitCode !== want) {
    reason = `The command exited with status ${run.exitCode}, and the proof expects ${want}.`;
  } else if (proof.expect.output) {
    let pattern: RegExp | null = null;
    try {
      pattern = new RegExp(proof.expect.output, "m");
    } catch (error) {
      reason = `The proof's output pattern isn't a valid regular expression: ${describeError(error)}`;
    }
    if (pattern && !pattern.test(run.output ?? "")) {
      reason = `The command's output doesn't match the pattern /${proof.expect.output}/.`;
    }
  }
  return {
    step: {
      ...base,
      passed: reason === undefined,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      ...(reason ? { reason } : {}),
      outputTail: run.outputTail,
    },
    blocked: false,
  };
}

/** A clone of a build branch, or the step that failed to make it. */
export interface BranchClone {
  /** The clone's folder. */
  dir: string;
  /** The commit the clone is at, or `null` when the clone failed. */
  commit: string | null;
  failed?: FreshCloneStep;
}

/** Clones `options.branch` of `options.source` into the folder `repo` in `options.holder`. */
export async function cloneBranch(options: {
  git: CommandRunner;
  source: string;
  branch: string;
  holder: string;
  signal?: AbortSignal;
}): Promise<BranchClone> {
  const { branch, holder, signal } = options;
  const dir = join(holder, "repo");
  const clone = await options.git.run(
    "git",
    ["clone", "--quiet", "--no-hardlinks", "--branch", branch, options.source, dir],
    { cwd: holder, timeoutMs: 10 * 60_000, ...(signal ? { signal } : {}) },
  );
  if (signal?.aborted) throw new RunCancelled();
  if (clone.exitCode !== 0) {
    const failed: FreshCloneStep = {
      stage: "clone",
      command: `git clone --no-hardlinks --branch ${branch}`,
      cwd: null,
      passed: false,
      exitCode: clone.exitCode,
      timedOut: clone.timedOut,
      reason: "Git couldn't clone the build branch.",
      outputTail: tail(`${clone.stdout}\n${clone.stderr}`),
    };
    return { dir, commit: null, failed };
  }
  const head = await options.git.run("git", ["rev-parse", "HEAD"], { cwd: dir });
  return { dir, commit: head.exitCode === 0 ? head.stdout.trim() : null };
}

/**
 * Runs the plan's setup or build commands in the clone at `dir`, in the
 * environment of the plan's test commands. Setup stops at its first failure:
 * nothing after it can run.
 */
export async function runCloneCommands(
  stage: "setup" | "build",
  options: { dir: string; commands: BuildCommands; shell: CommandRunner; signal?: AbortSignal },
): Promise<FreshCloneStep[]> {
  const { dir, commands, shell, signal } = options;
  const steps: FreshCloneStep[] = [];
  for (const cmd of commands[stage] ?? []) {
    const line = { ...cmd, command: inTestEnvironment(cmd.command, commands) };
    const run = await runGateCommand("setup", line, {
      repoPath: dir,
      shell,
      ...(signal ? { signal } : {}),
    });
    if (signal?.aborted) throw new RunCancelled();
    const stops = stage === "setup" && !run.passed;
    steps.push({
      stage,
      command: cmd.command,
      cwd: cmd.cwd ?? null,
      passed: run.passed,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      ...(stops ? { reason: "The setup command failed, so the check stopped." } : {}),
      outputTail: run.outputTail,
    });
    if (stops) break;
  }
  return steps;
}

/**
 * Clones `options.branch` into a new temporary folder and runs the check's
 * steps there (see the file comment). Deletes the clone before it returns.
 */
export async function checkFreshClone(options: FreshCloneOptions): Promise<FreshCloneRecord> {
  const { commands, shell, signal } = options;
  const holder = await mkdtemp(callTempPrefix("fresh-clone", options.tmpRoot));
  const steps: FreshCloneStep[] = [];
  const notes: string[] = [];
  const record = (passed: boolean, commit: string | null, blocked = false): FreshCloneRecord => ({
    passed,
    ...(blocked ? { blocked: true } : {}),
    commit,
    steps,
    notes,
  });
  const cancelled = () => {
    if (signal?.aborted) throw new RunCancelled();
  };
  try {
    const clone = await cloneBranch({ ...options, holder });
    const { dir, commit } = clone;
    if (clone.failed) {
      steps.push(clone.failed);
      return record(false, null, true);
    }
    const gate = { repoPath: dir, shell, ...(signal ? { signal } : {}) };

    // 1. Setup: nothing else can run without it.
    steps.push(...(await runCloneCommands("setup", { ...options, dir })));
    if (steps.some((s) => !s.passed)) return record(false, commit);

    // 2. Start, right after setup, as the owner runs it.
    const start = commands.start ?? [];
    if (start.length === 0) {
      notes.push("The plan has no start commands, so the check didn't start the product.");
    }
    for (const cmd of start) {
      const line = {
        command: inTestEnvironment(cmd.command, commands),
        ...(cmd.cwd ? { cwd: cmd.cwd } : {}),
      };
      const started = await startAndProbe(line, cmd.ready, {
        cwd: dir,
        shell,
        ...(signal ? { signal } : {}),
      });
      steps.push({
        stage: "start",
        command: cmd.command,
        cwd: cmd.cwd ?? null,
        passed: started.passed,
        exitCode: started.exitCode,
        timedOut: started.timedOut,
        ...(started.reason ? { reason: started.reason } : {}),
        outputTail: started.outputTail,
      });
      if (started.blocked) return record(false, commit, true);
    }

    // 3. The proofs of the command criteria, in the same state.
    for (const criterion of commandCriteria(options.criteria)) {
      const proof = await runProof(criterion, {
        cwd: dir,
        shell,
        commands,
        ...(signal ? { signal } : {}),
      });
      cancelled();
      steps.push(proof.step);
      if (proof.blocked) return record(false, commit, true);
    }

    // 4. Build.
    if ((commands.build ?? []).length === 0) notes.push("The plan has no build commands.");
    steps.push(...(await runCloneCommands("build", { ...options, dir })));

    // 5. The gate commands. The final gate decides what fails in the worktree too.
    const gateCommands: Array<{ kind: "test" | "typecheck" | "lint"; cmd: PolicyCommand }> = [
      ...commands.test.map((cmd) => ({ kind: "test" as const, cmd })),
      ...commands.typecheck.map((cmd) => ({ kind: "typecheck" as const, cmd })),
      ...commands.lint.map((cmd) => ({ kind: "lint" as const, cmd })),
    ];
    for (const { kind, cmd } of gateCommands) {
      let run = await runGateCommand(kind, cmd, gate);
      cancelled();
      let reason: string | undefined;
      let passed = run.passed;
      if (!run.passed && options.passesInWorktree) {
        if (!(await options.passesInWorktree(kind, cmd))) {
          passed = true;
          reason = "It fails in the build worktree too, so the final gate decides it.";
        } else {
          // A second run in the clone tells a flaky test from a clone's defect.
          run = await runGateCommand(kind, cmd, gate);
          passed = run.passed;
          reason = run.passed
            ? "It failed once in the clone and passed when the check ran it again."
            : "It passes in the build worktree and fails in the fresh clone.";
        }
        cancelled();
      }
      steps.push({
        stage: kind,
        command: cmd.command,
        cwd: cmd.cwd ?? null,
        passed,
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        ...(reason ? { reason } : {}),
        outputTail: run.outputTail,
      });
    }
    return record(
      steps.every((s) => s.passed),
      commit,
    );
  } finally {
    await rm(holder, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** One step as words, such as `setup` and its command. */
export function stepLabel(step: FreshCloneStep): string {
  const where = step.cwd ? ` in \`${step.cwd}\`` : "";
  const proof = step.criterion ? ` (proof of ${step.criterion})` : "";
  return `${step.stage}${proof} \`${step.command}\`${where}`;
}

/** The failing steps of a record as a report for a prompt or an escalation. */
export function freshCloneReport(record: FreshCloneRecord): string {
  const failed = record.steps.filter((s) => !s.passed);
  const lines = [
    `The engine cloned the build branch${record.commit ? ` at ${record.commit.slice(0, 12)}` : ""} into an empty folder and ran the plan's setup commands, then its start commands and the command criteria's proofs, then its build, test, type check, and lint commands.`,
    "",
    "Steps:",
    ...record.steps.map(
      (s) =>
        `- ${stepLabel(s)}: ${s.passed ? "passed" : "FAILED"}${s.reason ? `. ${s.reason}` : ""}`,
    ),
    ...record.notes.map((n) => `- ${n}`),
  ];
  for (const step of failed) {
    lines.push("", `Output of ${stepLabel(step)}:`, "", step.outputTail || "(no output)");
  }
  return lines.join("\n");
}

/** A record as one line for the digest. */
export function freshCloneLine(record: FreshCloneRecord | null): string {
  if (!record) return "- Fresh clone: not checked; an earlier engine passed this point.";
  const ran = [...new Set(record.steps.map((s) => s.stage))].join(", ");
  return `- Fresh clone: passed (${ran || "nothing to run"}).${record.notes.length > 0 ? ` ${record.notes.join(" ")}` : ""}`;
}

/** The Developer's task for fix `n` of a failing check. */
async function fixTask(
  ctx: BuildContext,
  step: CheckStep,
  record: FreshCloneRecord,
  n: number,
): Promise<RoleTask> {
  const owned = [
    ...new Set([
      ...ctx.plan.tasks.flatMap((t) => t.ownedFiles),
      ...(await ctx.worktree.changedSince(ctx.state.base)),
      ...checkGrants(ctx.state.escalations, step),
    ]),
  ].sort();
  return {
    id: "fresh-clone",
    title: `Fresh-clone fix for ${ctx.plan.title}`,
    description: `${PASSED_BEFORE[step]} The fresh-clone check failed: a step that works in the build worktree fails in an empty clone of the build branch, where nothing is installed or built beforehand. Make each failing step work from a fresh clone with the smallest change that does it, such as a missing dependency, a script that relies on build output, or a file that git ignores, and change nothing else about what the code does. Commit nothing that a build or an install writes.`,
    repoPath: ctx.worktree.path,
    branch: ctx.state.branch,
    ownedFiles: owned,
    criteria: ctx.plan.criteria.map((c) => ({ id: c.id, text: c.text })),
    context: [
      `This is fix ${n} of at most ${FRESH_CLONE_FIXES}. After it, the engine runs the fresh-clone check again; a check that still fails after the last fix goes to the Project manager.`,
      "",
      "The fresh-clone check's report:",
      "",
      untrusted(freshCloneReport(record)),
    ].join("\n"),
  };
}

/** Runs the check once in the build's context, comparing a failing gate command with the worktree. */
export async function runFreshClone(ctx: BuildContext): Promise<FreshCloneRecord> {
  return checkFreshClone({
    git: ctx.services.runner,
    shell: ctx.services.shell,
    source: ctx.worktree.path,
    branch: ctx.state.branch,
    commands: ctx.plan.commands,
    criteria: ctx.plan.criteria,
    signal: ctx.signal,
    passesInWorktree: async (kind, cmd) => {
      const before = new Set(await ctx.worktree.untracked());
      const run = await runGateCommand(kind, cmd, {
        repoPath: ctx.worktree.path,
        shell: ctx.services.shell,
        signal: ctx.signal,
      });
      const leftovers = (await ctx.worktree.untracked()).filter((path) => !before.has(path));
      await ctx.worktree.remove(leftovers);
      return run.passed;
    },
  });
}

/**
 * Runs the fresh-clone check for `step`, or returns the step's saved record
 * when it already passed there. A failure goes to a Developer fix call, and
 * the check runs again, up to `FRESH_CLONE_FIXES` calls. Returns `null` when
 * the step escalated.
 */
export async function freshCloneGate(
  ctx: BuildContext,
  step: CheckStep,
): Promise<FreshCloneRecord | null> {
  const files = freshCloneFiles(step);
  const path = ctx.store.path(files.record);
  const saved = await ctx.store.readJson<FreshCloneRecord>(path);
  if (saved?.passed) return saved;
  const fixesPath = ctx.store.path(files.fixes);
  for (;;) {
    const record = await runFreshClone(ctx);
    await ctx.store.writeJson(path, record);
    if (record.passed) return record;
    const failed = record.steps.filter((s) => !s.passed);
    const summary = failed.map(stepLabel).join(", ");
    if (record.blocked) {
      await ctx.escalate({
        kind: step,
        level: "project_manager",
        taskId: null,
        summary: `The fresh-clone check couldn't run: ${summary}.`,
        details: [
          freshCloneReport(record),
          "",
          "The environment, not the build branch, kept the check from running, so no Developer fix call can help. Free the port or fix the clone, then resolve this escalation with a retry.",
        ].join("\n"),
      });
      return null;
    }
    const fixes = (await ctx.store.readJson<FreshCloneFixes>(fixesPath)) ?? {
      round: 0,
      attempts: 0,
    };
    if (fixes.attempts >= FRESH_CLONE_FIXES) {
      await ctx.escalate({
        kind: step,
        level: "project_manager",
        taskId: null,
        summary: `The build branch doesn't work from a fresh clone: ${summary}.`,
        details: [
          freshCloneReport(record),
          "",
          `The Developer tried to fix it ${fixes.attempts} times, and the check still fails. A retry gives the Developer ${FRESH_CLONE_FIXES} more fix calls, and --own FILES gives the fix calls files outside their paths, such as a new configuration file.`,
        ].join("\n"),
      });
      return null;
    }
    fixes.attempts += 1;
    await ctx.store.writeJson(fixesPath, fixes);
    try {
      await developerFix(
        ctx,
        await fixTask(ctx, step, record, fixes.attempts),
        `${FIX_KEYS[step]}-${fixes.round}-${fixes.attempts}`,
        fixes.attempts,
        "fix: make the build work from a fresh clone",
        step,
      );
    } catch (error) {
      const draft = escalationForCallError(error, null);
      if (!draft) throw error;
      await ctx.escalate(draft);
      return null;
    }
  }
}

/**
 * Starts a new round of `step`'s fix calls while its check hasn't passed, so
 * a retry after its escalation doesn't only run the same failing check again.
 */
export async function nextFreshCloneFixRound(ctx: BuildContext, step: CheckStep): Promise<void> {
  const files = freshCloneFiles(step);
  const saved = await ctx.store.readJson<FreshCloneRecord>(ctx.store.path(files.record));
  if (saved?.passed) return;
  const path = ctx.store.path(files.fixes);
  const fixes = await ctx.store.readJson<FreshCloneFixes>(path);
  if (!fixes || fixes.attempts === 0) return;
  await ctx.store.writeJson(path, {
    round: fixes.round + 1,
    attempts: 0,
  } satisfies FreshCloneFixes);
}
