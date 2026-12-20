// The review step: one review pipeline run on the build diff, in the build
// worktree, with no verification floor, so the run fixes every confirmed
// finding. The Developer seat fills the fixer role, as a fresh agent with
// the task context in its prompt; in the single-session flow, the fixer
// resumes the Developer's session instead. A clean run moves the build on; anything
// else becomes an escalation that names the run.
//
// The run's id is saved in `review/run.json` before the run starts, so a
// restarted engine waits for the same run, which the run manager continues,
// instead of starting another one. A retry after a run that ended without
// reporting the diff clean keeps that record as `review/run-ID.json`, and the
// step starts a new run.
import { rename } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  EngineRunCreateSchema,
  INTENT_TEXT_LIMIT,
  buildReviewSettings,
  type BuildPlan,
  type Escalation,
  type FlowReview,
  type EscalationResolve,
  type RunState,
  type RunStatus,
  type SeatPlacement,
  type Severity,
  type StopReason,
} from "@aio/contracts";
import { RunCancelled } from "../../calls/index.js";
import { pathMatcher } from "../paths.js";
import { EngineError } from "../../api/core-interface.js";
import { RangeError as ReviewRangeError } from "../../range/resolve.js";
import { commandKey, loadBaseline, type BaselineTests, type TestBaseline } from "../baseline.js";
import type { BuildContext, ReviewRuns } from "../context.js";
import { escalationForCallError } from "../escalations.js";
import { ulid } from "../ids.js";
import { ownerCriteriaText } from "../owner-criteria.js";
import { briefTestsIntent } from "./brief-tests.js";
import { useIntent } from "./harden-use.js";
import { stepGrants } from "../step-files.js";
import {
  amendLock,
  checkLock,
  lockFiles,
  readTestLock,
  writeTestLock,
  type TestLock,
} from "../test-lock.js";
import type { StepOutcome } from "./types.js";

/** The seat that fills the review run's fixer role. */
export const REVIEW_FIXER_SEAT = "developer";

/**
 * The build review run's verification floor: P3, so a disprover checks every
 * cluster above `nit` in rank order and the fixer gets every confirmed one,
 * P3 included. A `nit` is listed without a disprover call unless it shares a
 * cluster with a finding above the floor. A standalone run at the `standard`
 * depth keeps its P2 floor.
 */
export const BUILD_REVIEW_VERIFY_FLOOR: Severity = "P3";

/** How often the step reads its run's state by default. */
export const REVIEW_POLL_MS = 2000;

/** The run statuses the step stops waiting at. */
const SETTLED: readonly RunStatus[] = ["waiting_decision", "finished", "failed", "cancelled"];

/**
 * The stop reasons that report the build diff clean. A run that ends clean
 * with follow-ups passed the same test as a clean one, with findings that no
 * vendor would check: release ready lists them in the pull request for the
 * owner, who reviews it before any merge.
 */
export const CLEAN_REVIEW: readonly StopReason[] = [
  "clean",
  "clean_above_floor",
  "clean_with_followups",
];

/** What `review/run.json` holds. */
interface ReviewRecord {
  runId: string;
}

/**
 * What the fixer does with a confirmed finding that a derived criterion or a
 * locked test stands against: the owner's criteria decide, not the derived
 * ones.
 */
export const LOCKED_TEST_RULE = [
  "A derived acceptance criterion or a locked test alone is no reason to leave a confirmed finding unfixed.",
  "When a confirmed finding conflicts with a derived acceptance criterion or a locked test, and the owner's criteria support the fix, fix it, update the locked test to match in the same commit, and name the owner's criterion that supports the fix in the commit message.",
  "The engine records each locked test you change as an amendment of the test lock.",
  "Leave a finding unfixed under `notFixed` only when an owner's criterion requires the current behavior, and name that owner's criterion in the reason, such as `owner criterion 8 requires it`.",
].join(" ");

/** The fixer's task context: the owner's criteria, the build plan's title, criteria, and tasks, and the locked tests. */
export function reviewTaskContext(ctx: BuildContext, lock: TestLock | null = null): string {
  const { plan } = ctx;
  const criteria = new Map(plan.criteria.map((c) => [c.id, c.text]));
  const owner = ownerCriteriaText(plan.ownerCriteria);
  const lines = [
    `This change is the build "${plan.title}" on the branch ${ctx.state.branch}. Keep each fix within the task it belongs to.`,
    ...(owner !== "" ? ["", "Owner's criteria:", owner] : []),
  ];
  for (const task of plan.tasks) {
    lines.push(
      "",
      `Task ${task.id}: ${task.title}`,
      task.description,
      `Owned files: ${task.ownedFiles.join(", ")}`,
      "Acceptance criteria:",
      ...task.criteria.map((id) => `- ${id}: ${criteria.get(id) ?? ""}`),
    );
  }
  if (lock && lock.files.length > 0) {
    lines.push(
      "",
      "Locked tests, which check the acceptance criteria:",
      ...lock.files.map((f) => `- ${f.path}`),
    );
  }
  // A resolution of a review escalation can give the fixer files that no
  // task owns, such as a helper that a confirmed finding's fix needs.
  const granted = stepGrants(ctx.state.escalations, "review");
  if (granted.length > 0) {
    lines.push(
      "",
      `The Project manager gave the fixer these files to change beyond the tasks' owned files: ${granted.join(", ")}.`,
    );
  }
  lines.push("", LOCKED_TEST_RULE);
  return lines.join("\n");
}

/**
 * Locks the locked tests that the review run's fixer changed, each as an
 * amendment that names the run, so the test lock matches the reviewed
 * branch. A test the fixer deleted leaves the lock. Does nothing for a
 * build without a test lock or when no locked test changed.
 */
export async function relockReviewed(ctx: BuildContext, runId: string): Promise<void> {
  let lock = await readTestLock(ctx.store);
  if (!lock) return;
  const { changed } = await checkLock(ctx.worktree, lock);
  if (changed.length === 0) return;
  const commit = await ctx.worktree.head();
  const at = new Date(ctx.services.clock.now()).toISOString();
  for (const test of changed) {
    const taskId = ctx.plan.tasks.find((t) => pathMatcher(t.tests)(test))?.id ?? "review";
    const amendment = {
      dispute: `review/run-${runId}`,
      taskId,
      test,
      reason: `The fixer of review run ${runId} changed the test to fix a confirmed finding.`,
      commit,
      at,
    };
    const [file] = await lockFiles(ctx.worktree, [test]);
    if (file) {
      lock = amendLock(
        lock,
        amendment,
        file,
        lock.tests.filter((t) => t.file === test),
      );
    } else {
      lock = {
        ...lock,
        commit,
        files: lock.files.filter((f) => f.path !== test),
        tests: lock.tests.filter((t) => t.file !== test),
        amendments: [...(lock.amendments ?? []), amendment],
      };
    }
  }
  await writeTestLock(ctx.store, lock);
}

/**
 * The baseline's known failing and flaky tests, as failure lines by test
 * command. A line that names one of `protect`, the tasks' own tests, or that
 * a command naming one gave, never counts as excused: the build exists to
 * make those pass.
 */
function excusedTests(baseline: TestBaseline, protect: readonly string[]): BaselineTests[] {
  const byCommand = new Map<string, BaselineTests>();
  const add = (command: string, cwd: string | null, failure: string) => {
    if (protect.some((path) => command.includes(path) || failure.includes(path))) return;
    const key = commandKey({ command, cwd });
    const entry = byCommand.get(key) ?? { command, cwd, failures: [] };
    if (!entry.failures.includes(failure)) entry.failures.push(failure);
    byCommand.set(key, entry);
  };
  for (const e of baseline.knownFailing) for (const f of e.failures) add(e.command, e.cwd, f);
  for (const e of baseline.flaky) add(e.command, e.cwd, e.failure);
  return [...byCommand.values()];
}

/**
 * The Developer session that the review run's fixer resumes in the
 * single-session flow, so the confirmed findings go back to the session
 * that wrote the code. `undefined` for a pipeline build, or when no session
 * on the fixer's placement holds the seat.
 */
async function fixerSession(
  ctx: BuildContext,
  placement: SeatPlacement,
): Promise<{ id: string; folder?: string | null } | undefined> {
  const taskId = ctx.plan.tasks[0]?.id;
  if (ctx.plan.flow !== "single_session" || taskId === undefined) return undefined;
  const session = await ctx.sessions.resumable(REVIEW_FIXER_SEAT, taskId, {
    ...placement,
    fresh: false,
  });
  if (!session?.sessionId) return undefined;
  return {
    id: session.sessionId,
    ...(session.accountFolder !== undefined ? { folder: session.accountFolder } : {}),
  };
}

/**
 * The brief every flow reviewer of a build gets, before its milestone's
 * facts.
 */
export const FLOW_REVIEW_BRIEF =
  "This flow is one milestone of a build: its tasks were written one at a time, by agents that each saw only their own task. Find behavior that breaks when two features meet, such as a state one task changes and another reads, or a rule one task enforces and another path skips.";

/**
 * The flow reviewers of a build's review run: one for each milestone of the
 * plan, which reads every file of the milestone's tasks, with a brief that
 * holds the milestone's goal, tasks, acceptance criteria, and contracts. A
 * plan without milestones gets none.
 */
export function milestoneFlowReviews(plan: BuildPlan): FlowReview[] {
  const criteria = new Map(plan.criteria.map((c) => [c.id, c.text]));
  return plan.milestones.map((milestone) => {
    const tasks = plan.tasks.filter((t) => milestone.tasks.includes(t.id));
    const files = [...new Set(tasks.flatMap((t) => [...t.ownedFiles, ...t.tests, ...t.contracts]))];
    const ids = [...new Set(tasks.flatMap((t) => t.criteria))];
    const contracts = [...new Set(tasks.flatMap((t) => t.contracts))];
    const brief = [
      FLOW_REVIEW_BRIEF,
      "",
      `Milestone ${milestone.id}: ${milestone.title}. Goal: ${milestone.goal}`,
      "",
      "Tasks:",
      ...tasks.map((t) => `- ${t.id}: ${t.title}`),
      "",
      "Acceptance criteria that the milestone's features must meet together:",
      ...ids.map((id) => `- ${id}: ${criteria.get(id) ?? ""}`),
      ...(contracts.length > 0
        ? [
            "",
            "Contracts: the shared types, routes, and commands that the tasks implement:",
            ...contracts.map((c) => `- ${c}`),
          ]
        : []),
    ].join("\n");
    return {
      id: milestone.id.replace(/[^A-Za-z0-9_-]/g, "_"),
      title: milestone.title,
      files,
      brief,
    };
  });
}

/**
 * The build's statement of intent for its review run: the owner's criteria
 * first, in the owner's words, then the spec, then the derived acceptance
 * criteria, which rank lowest. Reviewers and disprovers rank it above the
 * code's own comments and tests, which the build wrote in the same change.
 * `briefTests`, the brief tests' trace, comes last: it tells the reviewers
 * what behavior tests already cover.
 */
export function buildReviewIntent(plan: BuildPlan, briefTests = "", use = ""): string {
  const lines = [`The build "${plan.title}".`];
  const owner = ownerCriteriaText(plan.ownerCriteria);
  if (owner !== "") lines.push("", "Owner's criteria:", owner);
  if (plan.spec) {
    lines.push(
      "",
      "Spec, from the Analyst:",
      plan.spec.summary,
      ...plan.spec.stories.map((story) => `- ${story}`),
      ...(plan.spec.edgeCases.length > 0
        ? ["Edge cases:", ...plan.spec.edgeCases.map((c) => `- ${c}`)]
        : []),
    );
  }
  lines.push(
    "",
    "Derived acceptance criteria, which the planning team wrote from the above and which rank below it:",
    ...plan.criteria.map((c) => `- ${c.id}: ${c.text}`),
  );
  if (briefTests !== "") lines.push("", briefTests);
  if (use !== "") lines.push("", use);
  const text = lines.join("\n");
  return text.length > INTENT_TEXT_LIMIT
    ? `${text.slice(0, INTENT_TEXT_LIMIT - 40)}\n[cut at the intent limit]`
    : text;
}

/** Starts the build's review run with the run id `runId`. */
async function startRun(ctx: BuildContext, runs: ReviewRuns, runId: string): Promise<void> {
  const placement = ctx.seats.place(REVIEW_FIXER_SEAT);
  const session = await fixerSession(ctx, placement);
  // A single-vendor build's run gives every role to its vendor, with the
  // cross-vendor rule off, as the fixer's placement already does.
  const single = ctx.state.placements.singleVendor;
  // The build size sets how deep the run reads, and the plan can change it.
  const settings = buildReviewSettings(ctx.plan.size, ctx.plan.review);
  const flows = settings.flowReviews ? milestoneFlowReviews(ctx.plan) : [];
  // Flows from shared state cross the milestones, so a run with milestone
  // flows derives them too. A plan that turns flow reviewers off turns both
  // off; otherwise the run derives them as any run does.
  const deriveFlows =
    ctx.plan.review?.flowReviews === false ? false : flows.length > 0 ? true : undefined;
  await runs.start(
    EngineRunCreateSchema.parse({
      runId,
      projectId: ctx.state.projectId,
      repoPath: ctx.worktree.path,
      base: ctx.state.base,
      tip: ctx.state.branch,
      roles: { fixer: placement.vendor },
      ...(single ? { singleVendor: single } : {}),
      ...(ctx.plan.codexAstra ? { codexAstra: true } : {}),
      verifyFloor: BUILD_REVIEW_VERIFY_FLOOR,
      profile: settings.profile,
      depth: settings.depth,
      modelTier: settings.modelTier,
      ...(settings.roundCap !== undefined ? { roundCap: settings.roundCap } : {}),
      ...(flows.length > 0 ? { flowReviews: flows } : {}),
      ...(deriveFlows !== undefined ? { deriveFlows } : {}),
      ...(settings.yieldRules ? { yieldRules: settings.yieldRules } : {}),
      intent: {
        source: "build",
        text: buildReviewIntent(ctx.plan, await briefTestsIntent(ctx), await useIntent(ctx)),
      },
      build: {
        buildId: ctx.state.id,
        fixer: {
          placement: { ...placement, fresh: session === undefined },
          context: reviewTaskContext(ctx, await readTestLock(ctx.store)),
          ...(session ? { session } : {}),
        },
        gate: {
          tests: ctx.plan.commands.test,
          typecheck: ctx.plan.commands.typecheck,
          lint: ctx.plan.commands.lint,
          excused: excusedTests(
            await loadBaseline(ctx.store),
            ctx.plan.tasks.flatMap((t) => t.tests),
          ),
        },
      },
    }),
  );
}

/** Waits until the run stops at a decision or ends. */
async function settled(ctx: BuildContext, runs: ReviewRuns, runId: string): Promise<RunState> {
  const pollMs = ctx.services.reviewPollMs ?? REVIEW_POLL_MS;
  for (;;) {
    const run = await runs.get(runId);
    if (!run) throw new Error(`The build's review run ${runId} is missing.`);
    if (SETTLED.includes(run.status)) return run;
    try {
      await sleep(pollMs, undefined, { signal: ctx.signal });
    } catch {
      throw new RunCancelled();
    }
  }
}

/** Why the run didn't report the build diff clean, in one line. */
function summaryOf(run: RunState): string {
  if (run.status === "waiting_decision") {
    return `The review run needs a decision (${run.decision?.kind ?? "unknown"}).`;
  }
  if (run.status === "finished") {
    return `The review run ended without reporting the diff clean (${run.stopReason ?? "unknown"}).`;
  }
  return `The review run is ${run.status}${run.error ? `: ${run.error}` : "."}`;
}

/** Everything the resolver needs to find and answer the run. */
function detailsOf(run: RunState): string {
  const lines = [
    `Review run: ${run.id}`,
    `Run files: .aio/runs/${run.id}/`,
    `Status: ${run.status}`,
    `Stop reason: ${run.stopReason ?? "none"}`,
    `Round: ${run.round}`,
  ];
  if (run.decision) {
    lines.push(
      `Decision: ${run.decision.kind}`,
      `Findings: ${run.decision.findingIds.join(", ") || "none"}`,
      `Options: ${run.decision.options.join(", ")}`,
      "",
      run.decision.message,
    );
  }
  if (run.error) lines.push("", `Error: ${run.error}`);
  return lines.join("\n");
}

/**
 * The build's review run: the one that `review/run.json` names, started when
 * the run manager doesn't know it, or a new one when the file is missing.
 * Returns the run's ID, or `null` when the run can't start and the build
 * escalated with `kind`.
 */
export async function ensureRun(
  ctx: BuildContext,
  runs: ReviewRuns,
  kind: "review" | "release_ready",
): Promise<string | null> {
  const file = ctx.store.path("review", "run.json");
  let record = await ctx.store.readJson<ReviewRecord>(file);
  if (!record) {
    record = { runId: ulid(ctx.services.clock.now()) };
    await ctx.store.writeJson(file, record);
  }
  if (!(await runs.get(record.runId))) {
    try {
      await startRun(ctx, runs, record.runId);
    } catch (error) {
      const draft = escalationForCallError(error, null);
      if (draft) {
        await ctx.escalate(draft);
        return null;
      }
      if (!(error instanceof EngineError) && !(error instanceof ReviewRangeError)) throw error;
      await ctx.escalate({
        kind,
        level: "project_manager",
        taskId: null,
        summary: `The review run can't start: ${error.message}`,
        details: `Review run: ${record.runId}\n\n${error.message}`,
      });
      return null;
    }
  }
  return record.runId;
}

/** The review step. */
export async function runReview(ctx: BuildContext): Promise<StepOutcome> {
  const runs = ctx.services.reviews;
  if (!runs) throw new Error("This engine has no review runs for the build's review step.");
  const runId = await ensureRun(ctx, runs, "review");
  if (runId === null) return "wait";
  const run = await settled(ctx, runs, runId);
  if (run.status === "finished" && run.stopReason && CLEAN_REVIEW.includes(run.stopReason)) {
    await relockReviewed(ctx, run.id);
    return "next";
  }
  await ctx.escalate({
    kind: "review",
    level: "project_manager",
    taskId: null,
    runId: run.id,
    summary: summaryOf(run),
    details: detailsOf(run),
  });
  return "wait";
}

/** Turns a refusal of the run manager into one the build request reports. */
async function asRequest<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof EngineError) throw error;
    const code = (error as { code?: unknown }).code === "invalid_state" ? "invalid_state" : null;
    if (code) throw new EngineError(code, (error as Error).message);
    throw error;
  }
}

/**
 * Prepares the review run that an escalation names for the step to wait on
 * it again: answers its decision, continues it when it failed, or, when it
 * ended without reporting the diff clean, sets the step to start a new run.
 * Throws `EngineError` for a retry of a run that waits for a decision.
 */
export async function reopenRun(
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
  ended: (run: RunState) => "rerun" | "keep",
): Promise<void> {
  const runs = ctx.services.reviews;
  const run = escalation.runId && runs ? await runs.get(escalation.runId) : null;
  if (!runs || !run) return;
  if (request.action === "decide" && request.decision) {
    const decision = request.decision;
    await asRequest(() => runs.decide(run.id, decision));
    return;
  }
  if (run.status === "waiting_decision") {
    throw new EngineError(
      "validation",
      `Review run ${run.id} waits for a decision (${run.decision?.kind ?? "unknown"}). Answer it with decide and one of: ${run.decision?.options.join(", ") ?? "none"}.`,
    );
  }
  if (run.status === "failed") {
    await asRequest(() => runs.retry(run.id, {}));
    return;
  }
  if (ended(run) === "rerun") {
    const file = ctx.store.path("review", "run.json");
    await rename(file, ctx.store.path("review", `run-${run.id}.json`));
  }
}

/** Prepares the review step to run again after its escalation was resolved. */
export function reopenReview(
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
): Promise<void> {
  return reopenRun(ctx, escalation, request, (run) =>
    run.status === "finished" || run.status === "cancelled" ? "rerun" : "keep",
  );
}
