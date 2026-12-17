// Resolving an escalation: the resolve request records a decision on one
// open escalation and prepares what it paused to run again. The controller
// then resumes the build.
//
// The Project manager resolves what the build plan already covers: retries,
// task order, and clarifications, and can give an escalation's task more
// files to change, such as a file that the plan left out of every task.
// The Contracts step, tests first, the brief tests, harden, the review run's
// fixer, and release ready can get files the same way through their own
// escalations (see `step-files.ts`). A decision that changes the acceptance
// criteria, the scope, or the milestones belongs to the owner, so the engine
// marks such an escalation for the owner instead of resolving it, and an
// escalation for the owner takes only a decision that names the owner.
//
// A resolution can name an engine defect as the escalation's cause. The
// engine then writes the resolver's note to an engine defect note in the
// build directory, for a separate session that fixes the engine, and the
// controller pauses the build until the owner resumes it.
//
// The `park` action names an engine defect in a proof step, tests first,
// harden, or release ready, whose work is done but whose proof the engine
// can't trace or lock. The engine writes the engine defect note, marks the
// criteria parked, and the build goes on without a pause (see `park.ts` and
// `parked.ts`). The push then waits for the owner's acceptance of each
// parked criterion: the owner's `retry --changes scope`, with `criteria`,
// of the escalation that holds the push.
//
// A bug that harden found in use is work that fails, so nobody parks it. The
// owner's `retry --changes scope` accepts it as known, with `bugs` (see
// `steps/harden-use.ts`).
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  OWNER_PLAN_CHANGES,
  type Escalation,
  type EscalationKind,
  type EscalationResolve,
} from "@aio/contracts";
import { EngineError } from "../api/core-interface.js";
import { runningEngineVersion } from "../main/version.js";
import type { BuildContext } from "./context.js";
import { checkPark } from "./park.js";
import { isPathGlob, pathMatcher } from "./paths.js";
import { globToRegExp } from "../policy/glob.js";
import { reopenBriefTests } from "./steps/brief-tests.js";
import { reopenContracts } from "./steps/contracts.js";
import { reopenHarden } from "./steps/harden.js";
import { RELEASE_FILES, reopenReleaseReady } from "./steps/release-ready.js";
import { reopenReview } from "./steps/review.js";
import { reopenTask } from "./steps/tasks.js";
import { reopenTestsFirst } from "./steps/tests-first.js";
import { STEP_OWN_KINDS } from "./step-files.js";
import { readTestLock } from "./test-lock.js";

/** What a resolve request did: resolved the escalation, or handed it to the owner. */
export type ResolveOutcome = "resolved" | "owner";

/** Prepares a step's work to run again; throws `EngineError` to refuse the resolution. */
type Reopen = (
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
) => Promise<void>;

/** The kinds whose step keeps files that a resolution must change before the step runs again. */
const REOPEN: Partial<Record<EscalationKind, Reopen>> = {
  contracts: reopenContracts,
  review: reopenReview,
  release_ready: reopenReleaseReady,
  tests_first: reopenTestsFirst,
  brief_tests: reopenBriefTests,
  harden: reopenHarden,
};

function refuse(message: string): never {
  throw new EngineError("validation", message);
}

/** Checks a new task order: every task that isn't done, once, each after the tasks it depends on. */
function checkOrder(ctx: BuildContext, order: readonly string[]): void {
  const known = new Set(ctx.plan.tasks.map((t) => t.id));
  const unknown = order.filter((id) => !known.has(id));
  if (unknown.length > 0) refuse(`The build plan has no task ${unknown.join(", ")}.`);
  if (new Set(order).size !== order.length) refuse("The task order lists a task twice.");
  const done = new Set(ctx.state.tasks.filter((t) => t.status === "done").map((t) => t.id));
  const missing = ctx.plan.tasks.filter((t) => !done.has(t.id) && !order.includes(t.id));
  if (missing.length > 0) {
    refuse(`The task order leaves out ${missing.map((t) => t.id).join(", ")}, which aren't done.`);
  }
  const placed = new Set(done);
  for (const id of order) {
    const task = ctx.plan.tasks.find((t) => t.id === id);
    const early = task?.dependsOn.filter((dep) => !placed.has(dep)) ?? [];
    if (early.length > 0) {
      refuse(`Task ${id} depends on ${early.join(", ")}, so it can't run before them.`);
    }
    placed.add(id);
  }
}

/**
 * Refuses to run a placement escalation's work again while the plan breaks
 * the single-vendor setting: the seat would fail to place the same way.
 */
function checkPlacementRetry(ctx: BuildContext, escalation: Escalation): void {
  const single = ctx.state.placements.singleVendor;
  const conflicts = ctx.seats.singleVendorConflicts();
  if (!single || conflicts.length === 0) return;
  const seats = conflicts
    .map((c) =>
      c.level === "plan"
        ? `the build plan places the ${c.seat} seat on ${c.vendor}`
        : `a live change places the ${c.seat} seat on ${c.vendor}`,
    )
    .join("; ");
  const fields = conflicts
    .filter((c) => c.level === "plan")
    .map((c) => `placements.${c.seat}.vendor`);
  const change =
    fields.length > 0
      ? `Remove ${fields.join(" and ")} from the build plan, or set singleVendor to null, in a new build.`
      : "Turn off the single-vendor setting or place the seat on it.";
  refuse(
    `A retry of escalation ${escalation.id} would fail the same way: ${seats}, but the single-vendor setting places every seat on ${single}. ${change} Cancel this build, or hand the escalation to the owner.`,
  );
}

/** Checks that the request fits the escalation. */
function checkRequest(ctx: BuildContext, escalation: Escalation, request: EscalationResolve): void {
  if (request.action === "reorder") {
    if (!escalation.taskId) refuse(`Escalation ${escalation.id} has no task to reorder around.`);
    checkOrder(ctx, request.order ?? []);
  }
  if (request.action === "decide" && !escalation.runId) {
    refuse(
      `Escalation ${escalation.id} isn't about a review run, so it has no decision to answer.`,
    );
  }
  if (escalation.kind === "placement" && request.action !== "escalate") {
    checkPlacementRetry(ctx, escalation);
  }
  if (request.push !== undefined && escalation.kind !== "release_ready") {
    refuse("Only a release ready escalation records the push answer.");
  }
  if (request.push !== undefined && request.by !== "owner") {
    refuse("The push answer is the owner's. Record it with the owner's decision.");
  }
  if (request.action === "retry" && request.criteria !== undefined) {
    checkAcceptance(escalation, request.criteria, request);
  }
  if (request.bugs !== undefined) checkKnownBugs(escalation, request.bugs, request);
}

/**
 * Checks an owner's acceptance of bugs as known: a decision that changes the
 * scope, naming only bugs that the escalation names.
 */
function checkKnownBugs(
  escalation: Escalation,
  bugs: readonly string[],
  request: EscalationResolve,
): void {
  const open = escalation.bugs;
  if (!open) {
    refuse(
      `Escalation ${escalation.id} names no bugs found in use, so it has none to accept. --bugs goes with the harden or release ready escalation that names them.`,
    );
  }
  if (!request.changes.includes("scope")) {
    refuse(
      "Accepting a bug as known changes the scope, which only the owner decides: add --changes scope to the owner's decision.",
    );
  }
  const unknown = bugs.filter((id) => !open.includes(id));
  if (unknown.length > 0) {
    refuse(
      `Escalation ${escalation.id} names ${open.join(", ")} only. It doesn't name ${unknown.join(", ")}.`,
    );
  }
}

/**
 * Checks an owner's acceptance of parked criteria: a retry that changes the
 * scope, of the escalation that holds the push, naming only the criteria
 * that it holds.
 */
function checkAcceptance(
  escalation: Escalation,
  criteria: readonly string[],
  request: EscalationResolve,
): void {
  const held = escalation.parkedCriteria;
  if (!held) {
    refuse(
      `A retry with criteria accepts parked criteria, on the release ready escalation that holds the push. Escalation ${escalation.id} holds no parked criteria. To park criteria, use park.`,
    );
  }
  if (!request.changes.includes("scope")) {
    refuse(
      "Accepting a parked criterion changes the scope, which only the owner decides: add --changes scope to the owner's decision.",
    );
  }
  const unknown = criteria.filter((id) => !held.includes(id));
  if (unknown.length > 0) {
    refuse(
      `Escalation ${escalation.id} holds the push for ${held.join(", ")} only. It doesn't hold ${unknown.join(", ")}.`,
    );
  }
}

/**
 * Refuses a setup command on a resolution that doesn't run the preflight
 * again: only a retry or clarify of a preflight escalation records one. It
 * runs before the escalate action hands the escalation to the owner, which
 * would drop the command without a word.
 */
function checkSetup(escalation: Escalation, request: EscalationResolve): void {
  if (request.setup === undefined) return;
  const usage = "Only a retry or clarify of a preflight escalation takes a setup command.";
  if (escalation.kind !== "preflight") {
    refuse(`${usage} Escalation ${escalation.id} is a ${escalation.kind} escalation.`);
  }
  if (request.action !== "retry" && request.action !== "clarify") {
    refuse(
      `${usage} The ${request.action} action doesn't run the setup again, so it would drop the command. Resolve escalation ${escalation.id} with retry --setup "COMMAND".`,
    );
  }
}

/**
 * Adds a hand repair's command to the plan's setup commands, after the
 * repairs that earlier resolutions added and before the plan's own setup
 * commands, which can need it: a repair such as a link fixes what a setup
 * command failed on. A command that the setup holds already stays where it is.
 */
async function recordSetup(ctx: BuildContext, command: string): Promise<void> {
  const setup = ctx.plan.commands.setup;
  if (setup.some((c) => c.command === command)) return;
  const earlier = ctx.state.escalations.filter((e) => e.resolution?.setup !== undefined).length;
  setup.splice(Math.min(earlier, setup.length), 0, { command });
  await ctx.store.savePlan(ctx.plan);
}

/** True when `own`, a path or a glob, names or matches one of `paths`. */
function coversAny(own: string, paths: readonly string[]): boolean {
  if (!isPathGlob(own)) return paths.includes(own);
  const re = globToRegExp(own, { classes: false });
  return paths.some((path) => re.test(path));
}

/**
 * True when glob `own` can cover a path that one of the plan's test entries
 * covers. Two globs can overlap without a common example at hand, so the
 * check matches each against the other's text: `tests/**` covers the entry
 * `tests/*.test.ts`, and the entry `test/**` covers `test/{a,b}.ts`.
 */
function overlapsTests(own: string, tests: readonly string[]): boolean {
  return coversAny(own, tests) || pathMatcher(tests)(own);
}

/**
 * Checks the files that a resolution gives a build step without a task:
 * never a locked test. The Contracts step gets a test path only when the
 * file exists, such as a catalog test that a contract change breaks: tests
 * first writes the new tests.
 */
async function checkStepOwn(
  ctx: BuildContext,
  escalation: Escalation,
  own: readonly string[],
): Promise<void> {
  const locked = (await readTestLock(ctx.store))?.files.map((f) => f.path) ?? [];
  const tests = ctx.plan.tasks.flatMap((t) => t.tests);
  const isTest = pathMatcher(tests);
  for (const path of own) {
    if (coversAny(path, locked)) {
      refuse(`${path} covers a locked test, which no step changes beyond its formatting.`);
    }
    if (escalation.kind === "contracts" && isPathGlob(path) && overlapsTests(path, tests)) {
      refuse(
        `${path} is a glob that can cover test paths, and tests first writes new tests. Name each existing test the Contracts step needs, such as a catalog test that its contract change breaks.`,
      );
    }
    if (
      escalation.kind === "contracts" &&
      isTest(path) &&
      !existsSync(join(ctx.worktree.path, path))
    ) {
      refuse(
        `${path} is a test path that doesn't exist yet, and tests first writes new tests. The Contracts step can get an existing test only, such as a catalog test that its contract change breaks.`,
      );
    }
  }
}

/**
 * Checks the files that a resolution gives: only a retry or a
 * clarification can. An escalation's task can't get a test path, which is
 * the Test engineer's, nor a file that another unfinished task owns. A
 * build step that changes files can get them too (see `checkStepOwn()`).
 */
async function checkOwn(
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
): Promise<void> {
  const own = request.own;
  if (!own) return;
  const kinds =
    "an escalation with a task, or of a contracts, tests first, brief tests, harden, review, or release ready escalation";
  if (request.action !== "retry" && request.action !== "clarify") {
    refuse(`Only a retry or clarify of ${kinds}, can give files to change.`);
  }
  if (!escalation.taskId) {
    if (!STEP_OWN_KINDS.has(escalation.kind)) {
      refuse(
        `Only a retry or clarify of ${kinds}, can give files to change. Escalation ${escalation.id} is a ${escalation.kind} escalation without a task.`,
      );
    }
    await checkStepOwn(ctx, escalation, own);
    return;
  }
  const taskId = escalation.taskId;
  const tests = ctx.plan.tasks.flatMap((t) => t.tests);
  const isTest = pathMatcher(tests);
  const locked = (await readTestLock(ctx.store))?.files.map((f) => f.path) ?? [];
  for (const path of own) {
    if (
      isTest(path) ||
      coversAny(path, locked) ||
      (isPathGlob(path) && overlapsTests(path, tests))
    ) {
      refuse(`${path} is or covers a test path, which only the Test engineer changes.`);
    }
    const owner = ctx.plan.tasks.find(
      (t) => t.id !== taskId && ctx.task(t.id).status !== "done" && pathMatcher(t.ownedFiles)(path),
    );
    if (owner) refuse(`${path} belongs to task ${owner.id}, which isn't done.`);
  }
}

/** Where the engine defect note of escalation `id` goes, relative to the build directory. */
export function defectNotePath(id: string): string {
  return `engine-defects/${id}.md`;
}

/**
 * Writes the engine defect note for `escalation`: what the resolver found,
 * what the escalation says, and what the separate session does. Returns the
 * note's path relative to the build directory.
 */
async function writeDefectNote(
  ctx: BuildContext,
  escalation: Escalation,
  request: EscalationResolve,
): Promise<string> {
  const file = defectNotePath(escalation.id);
  const saved = await ctx.store.readJson<{ details?: unknown }>(
    ctx.store.escalationPath(escalation.id),
  );
  const details = typeof saved?.details === "string" ? saved.details.trim() : "";
  const { slug } = ctx.state;
  const engine = runningEngineVersion();
  const who = request.by === "owner" ? "The owner" : "The Project manager";
  const what =
    request.action === "park"
      ? [
          `${who} found that an engine defect keeps the engine from proving`,
          `${(request.criteria ?? []).join(", ")}, and parked ${request.criteria?.length === 1 ? "it" : "them"}. The build goes on`,
          "without a pause: the criteria trace marks the criteria parked, and the",
          'release ready digest and the pull request list them under "Unproven',
          'criteria". The push waits until the owner accepts each parked',
          "criterion. Fix the engine in a separate session, not in the build's",
          "session, and install the fix. Then the owner can rerun the trace with",
          "a retry of the escalation that holds the push.",
        ]
      : [
          `${who} found that an engine defect raised this escalation.`,
          "The build is paused until the owner resumes it. Fix the engine in a",
          "separate session, not in the build's session, and install the fix. Then",
          `the owner resumes the build with \`aio-build resume ${slug}\`, and the`,
          `resolution (${request.action}) runs.`,
        ];
  const lines = [
    `# Engine defect: build ${slug}, escalation ${escalation.id}`,
    "",
    ...what,
    "",
    `The engine that ran the build was version ${engine}. To tell whether a`,
    `new engine runs, compare it with the \`Engine:\` line of \`aio-build status ${slug}\`:`,
    "a different version means the engine was reinstalled and restarted.",
    "",
    "## The defect",
    "",
    request.note ?? "",
    "",
    "## The escalation",
    "",
    `- ID: ${escalation.id}`,
    `- Kind: ${escalation.kind}`,
    `- Engine: ${engine}`,
    `- Task: ${escalation.taskId ?? "none, a build step"}`,
    `- Step: ${ctx.state.step}`,
    `- File: \`${escalation.file}\``,
    `- Summary: ${escalation.summary}`,
    "",
    ...(details ? ["## Details", "", "```text", details, "```", ""] : []),
  ];
  await ctx.store.writeText(ctx.store.path(file), lines.join("\n"));
  return file;
}

/**
 * Resolves escalation `request.escalation` of the build, or marks it for the
 * owner. Throws `EngineError`: `not_found` for an unknown escalation,
 * `invalid_state` for one that is resolved, `conflict` for one whose resolve
 * is under way, and `validation` for a request that doesn't fit it.
 */
export async function resolveEscalation(
  ctx: BuildContext,
  request: EscalationResolve,
): Promise<ResolveOutcome> {
  // Two resolves of one escalation would both pass the open check across
  // the awaits below, and both reopen its step.
  const busy = resolving.get(ctx) ?? new Set<string>();
  resolving.set(ctx, busy);
  if (busy.has(request.escalation)) {
    throw new EngineError(
      "conflict",
      `Escalation ${request.escalation} of build ${ctx.state.slug} is being resolved already.`,
    );
  }
  busy.add(request.escalation);
  try {
    return await resolveOne(ctx, request);
  } finally {
    busy.delete(request.escalation);
  }
}

/** The escalations of each build whose resolve is under way. */
const resolving = new WeakMap<BuildContext, Set<string>>();

async function resolveOne(ctx: BuildContext, request: EscalationResolve): Promise<ResolveOutcome> {
  const escalation = ctx.state.escalations.find((e) => e.id === request.escalation);
  if (!escalation) {
    throw new EngineError(
      "not_found",
      `Build ${ctx.state.slug} has no escalation ${request.escalation}.`,
    );
  }
  if (escalation.status !== "open") {
    throw new EngineError("invalid_state", `Escalation ${escalation.id} is resolved already.`);
  }
  const now = new Date(ctx.services.clock.now()).toISOString();
  const ownerChanges = request.changes.filter((c) => OWNER_PLAN_CHANGES.includes(c));
  if (escalation.level === "owner" && request.by !== "owner") {
    refuse(
      `Escalation ${escalation.id} waits for the owner. Ask the owner, then record the owner's decision.`,
    );
  }
  if (request.action === "escalate" && request.by === "owner") {
    refuse(`Escalation ${escalation.id} is with the owner already.`);
  }
  checkSetup(escalation, request);
  await checkOwn(ctx, escalation, request);
  if (request.by !== "owner" && (request.action === "escalate" || ownerChanges.length > 0)) {
    escalation.level = "owner";
    escalation.ownerReason =
      ownerChanges.length > 0
        ? `The Project manager's decision changes the ${ownerChanges.join(", ")}, which only the owner decides.${request.note ? ` ${request.note}` : ""}`
        : (request.note ?? "The Project manager handed the escalation to the owner.");
    await ctx.saveEscalation(escalation);
    return "owner";
  }
  checkRequest(ctx, escalation, request);
  if (request.action === "park") await checkPark(ctx, escalation, request);
  // Only the push answer's escalation, raised once the pull request
  // description is written, needs the answer; an earlier one, such as a
  // UI check's, retries without it.
  if (
    request.push === undefined &&
    escalation.kind === "release_ready" &&
    ctx.plan.push === null &&
    existsSync(ctx.store.path(RELEASE_FILES.pullRequest))
  ) {
    refuse("The build plan has no push answer. Record the owner's answer to resolve this.");
  }
  // A tests first park locks the last round as it is, so no new round starts.
  if (request.action !== "park" || escalation.kind !== "tests_first") {
    await REOPEN[escalation.kind]?.(ctx, escalation, request);
  }
  if (request.push !== undefined) await ctx.recordPush(request.push);
  if (request.own && escalation.taskId) await ctx.recordOwned(escalation.taskId, request.own);
  if (request.setup !== undefined) await recordSetup(ctx, request.setup);
  if (request.action === "reorder" && request.order) ctx.state.taskOrder = request.order;
  if (request.cause === "engine_defect") {
    escalation.defectNote = await writeDefectNote(ctx, escalation, request);
  }
  reopenTask(ctx, escalation);
  escalation.status = "resolved";
  escalation.resolution = {
    action: request.action,
    by: request.by,
    ...(request.note !== undefined ? { note: request.note } : {}),
    ...(request.order !== undefined ? { order: request.order } : {}),
    ...(request.decision !== undefined ? { decision: request.decision } : {}),
    ...(request.push !== undefined ? { push: request.push } : {}),
    ...(request.own !== undefined ? { own: request.own } : {}),
    ...(request.setup !== undefined ? { setup: request.setup } : {}),
    ...(request.cause !== undefined ? { cause: request.cause } : {}),
    ...(request.criteria !== undefined ? { criteria: request.criteria } : {}),
    ...(request.bugs !== undefined ? { bugs: request.bugs } : {}),
    changes: request.changes,
    resolvedAt: now,
  };
  // The task statuses change in the same turn as the escalation's status.
  await ctx.refreshTaskStatuses();
  await ctx.saveEscalation(escalation);
  return "resolved";
}
