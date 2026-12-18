// The stage bodies that the pre-push and post-push drivers share. Each step
// reads its inputs from the run context, writes its output file to the run
// directory, and emits handoff events with counts.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import {
  adaptLegacyFinding,
  VENDOR_ROLES,
  belowVerifyFloor,
  evidenceKindOf,
  resolveReviewEffort,
  runDepth,
  isLeanThorough,
  finderPasses,
  finderTemplate,
  takesRequirementsInventory,
  taskLabel,
  triageDeclineText,
  waitsForPerson,
  yieldRules,
} from "@aio/contracts";
import type {
  Actor,
  AgentRole,
  RootCause,
  FileGroup,
  Finding,
  FindingOrigin,
  Hunk,
  RoundSummary,
  RunState,
  Stage,
  Vendor,
  VendorFinding,
  VendorRoundStats,
} from "@aio/contracts";
import type {
  ClusterOutput,
  ConfirmOutput,
  FixOutput,
  ReviewOutput,
  SweepOutput,
  VerifyBatchOutput,
  VerifyOutput,
} from "../core.js";
import { compareGate, formatRegressions, runGate, type GateRun } from "../gate/gate.js";
import { hasExclusions } from "../group/exclude.js";
import { deriveFlows, isFlowSource, type FlowSource } from "../group/flows.js";
import { roleTier, strongestGroupTier, tierRank } from "../group/tier.js";
import {
  hunksForFinding,
  hunksWithoutAreas,
  missingHunks,
  newLedger,
  recordVerdicts,
  type GroupLedger,
} from "../ledger/ledger.js";
import { enclosingSymbol, fingerprint } from "../merge/fingerprint.js";
import {
  findingsLog,
  mergeCandidates,
  sameCandidateIssue,
  type Candidate,
  type MergeResult,
} from "../merge/merge.js";
import { isRiskPath, policyPromptSection } from "../policy/rules.js";
import { checklistAreas } from "../prompts/checklist.js";
import {
  BRIEF_REVIEW_NAME,
  briefFinderPrompt,
  REVIEW_CONVERSION_JSON_SCHEMA,
  reviewConversionPrompt,
} from "../prompts/brief.js";
import {
  REQUIREMENTS_FILE,
  REQUIREMENTS_OUTPUT_JSON_SCHEMA,
  RequirementsOutputSchema,
  checkRequirements,
  requirementsFor,
  requirementsInventoryPrompt,
  type Requirement,
  type RequirementsOutput,
  type RequirementsRecord,
} from "../prompts/requirements.js";
import { checklistReviewSchema } from "../prompts/schema.js";
import { ReviewOutputSchema } from "../core.js";
import {
  batchDisproverPrompt,
  clusterPrompt,
  isExternal,
  triageLine,
  triagePrompt,
  batchFindingBlock,
  confirmerPrompt,
  continuationPrompt,
  finderPrompt,
  fixerPrompt,
  ledgerFollowUpPrompt,
  missingVerdictsPrompt,
  disproverShellCommands,
  type ScriptEnvironmentPrompt,
  sweepPrompt,
  verifyClusterPrompt,
  type FinderPromptInput,
  type SweepPromptInput,
} from "../prompts/templates.js";
import { parseDiff } from "../range/diff.js";
import {
  batchEffort,
  planVerifyBatches,
  relatedFindings,
  rootCauseDuplicates,
  planTriageBatches,
  type VerifyBatch,
} from "../verify/batch.js";
import {
  CLUSTER_CALL_MIN_FINDINGS,
  buildClusters,
  clusterChunks,
  keyLinks,
  modelLinks,
  rankRepresentatives,
  type ClusterLink,
  type VerifyCluster,
} from "../verify/cluster.js";
import {
  FALLBACK_ORDER,
  checkDesignCitation,
  chooseDisprover,
  claimsByDesign,
  concedesFailure,
  decideVerdict,
  disproofProblem,
  judgeAnswer,
  verifyFinding,
  type VerifyResult,
} from "../verify/verify.js";
import { disproverSeverity } from "../verify/severity.js";
import { ScriptEnvironment, ScriptEnvironmentError } from "../verify/environment.js";
import { reviewUserWork, type ReviewUserWork } from "../verify/review-user.js";
import { removeCheckout, scriptCheckoutsDir, type CheckoutState } from "./checkout.js";
import {
  AgentFailed,
  chooseCallModel,
  RoleDenied,
  DecisionNeeded,
  RunCancelled,
  SafetyRefused,
  type AgentCallSpec,
  type AgentOutcome,
  type CallTier,
  type RunContext,
} from "./context.js";
import { placeCall } from "../build/placements/index.js";
import { snapshotTree } from "./tree-guard.js";
import { EXCLUDED_FILE, SCRIPT_ENVIRONMENT_FILE } from "../coverage-statement/load.js";
import { planFlowReviews, planReviews, type ReviewTask } from "./profiles.js";
import {
  batchesAtThorough,
  continuationSkipReason,
  isSweepPattern,
  lowYieldKinds,
  type YieldKind,
} from "./yield.js";

/** Ledger follow-ups per reviewer before the engine accepts missing verdicts. */
export const LEDGER_FOLLOW_UPS = 2;
/** Fix attempts in one round before a gate regression needs a person. */
export const GATE_ATTEMPTS = 3;
/** Parallel disprover calls. */
const VERIFY_CONCURRENCY = 4;
/** The most a batched disprover call's time limit grows over one finding's. */
const BATCH_TIMEOUT_FACTOR = 4;
/**
 * The largest sweep prompt, in tokens by `strictTokenCount`, that carries
 * its diff inline. It leaves room for the reply in a 128,000-token context
 * window, the smallest that a sweeper model has.
 */
export const SWEEP_PROMPT_TOKEN_LIMIT = 96_000;
/**
 * The most patterns in one sweeper call. Given many patterns at once, a
 * sweeper searches for one or two and skips the rest, so the sweep splits
 * them into batches of this size at most, one call each.
 */
export const SWEEP_BATCH_SIZE = 4;
/**
 * The most tokens, by `strictTokenCount`, of the diff in one area's sweep
 * call. The rest of `SWEEP_PROMPT_TOKEN_LIMIT` holds the patterns, the
 * policy, and the rules. A change whose diff doesn't fit one prompt is swept
 * area by area: each pattern takes the largest folder around its file whose
 * diff fits, so a sweeper reads that part inline instead of paging through
 * the whole diff from a file.
 */
export const SWEEP_AREA_DIFF_TOKEN_LIMIT = 64_000;
/** The order of sweep patterns in their batches: most severe first. */
const SWEEP_SEVERITY_RANK: Record<Finding["severity"], number> = { P1: 0, P2: 1, P3: 2, nit: 3 };

/**
 * The most tokens, by `strictTokenCount`, of a flow reviewer's prompt with
 * its diff inline. A larger one leaves the diff out.
 */
export const FLOW_PROMPT_TOKEN_LIMIT = SWEEP_PROMPT_TOKEN_LIMIT;
/**
 * Parallel reviewer tasks per vendor in the find stage. Each task is one
 * CLI agent; without a limit a large range starts one per group at once,
 * which spends a usage window before a ceiling or a cancel can react.
 */
export const FIND_CONCURRENCY_PER_VENDOR = 6;

const SEVERITY_ABOVE_NIT = new Set(["P1", "P2", "P3"]);

export function aboveNit(f: Pick<Finding, "severity">): boolean {
  return SEVERITY_ABOVE_NIT.has(f.severity);
}

/**
 * Runs `fn` over items with at most `limit` in flight per vendor, every
 * vendor at once, and returns the results in the items' order.
 */
export async function runPerVendor<T extends { vendor: Vendor }, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const byVendor = new Map<Vendor, number[]>();
  items.forEach((item, index) => {
    const list = byVendor.get(item.vendor) ?? [];
    list.push(index);
    byVendor.set(item.vendor, list);
  });
  const results: R[] = new Array<R>(items.length);
  await Promise.all(
    [...byVendor.values()].map((indexes) =>
      mapLimit(indexes, limit, async (index) => {
        results[index] = await fn(items[index] as T);
      }),
    ),
  );
  return results;
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  // After one item fails, the other workers take no new items: the stage is
  // over, and work started now would outlive it.
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !failed) {
      const index = next++;
      try {
        results[index] = await fn(items[index] as T);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Returns a function that runs tasks with at most `limit` in flight. After
 * one task fails, queued tasks never start, as in `mapLimit`.
 */
function slotLimiter(limit: number): <R>(task: () => Promise<R>) => Promise<R> {
  let active = 0;
  let failed = false;
  const waiting: Array<() => void> = [];
  return async <R>(task: () => Promise<R>): Promise<R> => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    if (failed) {
      waiting.shift()?.();
      throw new Error("The stage stopped after an earlier call failed.");
    }
    active++;
    try {
      return await task();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/** Rough token estimate for a prompt: four characters per token. */
export function estimateTokens(prompt: string): number {
  return Math.ceil(prompt.length / 4);
}

/**
 * A token count that a prompt is unlikely to exceed: two and a half ASCII
 * characters per token, and one token per two UTF-8 bytes of any other
 * character. Code full of symbols and short names takes about three ASCII
 * characters per token, so `estimateTokens` can count a prompt well short
 * of what the model's context window holds. A CJK character takes three
 * bytes and often one or more tokens, so counting it as a fraction of a
 * token would let such a diff overflow the window.
 */
export function strictTokenCount(prompt: string): number {
  let ascii = 0;
  let otherBytes = 0;
  for (const ch of prompt) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x80) ascii += 1;
    else otherBytes += code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return Math.ceil(ascii / 2.5 + otherBytes / 2);
}

/** True when a sweep prompt fits every sweeper's context window. */
export function sweepPromptFits(prompt: string): boolean {
  return strictTokenCount(prompt) <= SWEEP_PROMPT_TOKEN_LIMIT;
}

/**
 * The sweep prompt that reads the diff from a file, cut to fit every
 * sweeper's context window, or `null` when not even one pattern fits. It
 * drops the policy section first, then the patterns from the end.
 */
export function fitSweepFallback(input: SweepPromptInput): {
  prompt: string;
  patterns: number;
} | null {
  const attempt = (i: SweepPromptInput) => {
    const prompt = sweepPrompt(i);
    return sweepPromptFits(prompt) ? { prompt, patterns: i.patterns.length } : null;
  };
  const whole = attempt(input);
  if (whole) return whole;
  const bare = { ...input, policySection: "" };
  for (let n = input.patterns.length; n >= 1; n -= 1) {
    const fits = attempt({ ...bare, patterns: input.patterns.slice(0, n) });
    if (fits) return fits;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Diff and groups

/** True when the round reviews the working tree: round 1, when range resolution allowed it. */
export function reviewsWorktree(ctx: RunContext): boolean {
  const resolved = ctx.eng.includeWorktree ?? ctx.state.request.includeWorktree;
  return resolved && ctx.round <= 1;
}

/** Gets the saved commit whose files every stage reads. */
async function diffTip(ctx: RunContext): Promise<string> {
  return (await ctx.ensureReviewRange()).tipCommit;
}

/** Gets the saved code version that finding lines refer to. */
export async function linesVersion(ctx: RunContext): Promise<{ linesAt?: string }> {
  if (!ctx.state.tipSha) return {};
  return { linesAt: (await ctx.ensureReviewRange()).linesAt };
}

/** Gets the checkout state from the round's persisted range. */
async function readOnlyState(ctx: RunContext): Promise<CheckoutState> {
  return (await ctx.ensureReviewRange()).tipCheckout;
}

/**
 * The engine-owned checkout that the current stage's read-only calls run
 * in, created or moved to the stage's state (see `checkout.ts`). Read-only
 * calls never run in the checkout under review, so a person, the box's
 * session, or another run can keep working there, and restoring the
 * checkout after a call changed it can't touch their files.
 */
export async function readOnlyRepo(ctx: RunContext): Promise<string> {
  if (ctx.cancelled) throw new RunCancelled();
  return ctx.readOnlyCheckout.ensure(await readOnlyState(ctx));
}

function isWholeProject(ctx: RunContext): boolean {
  return ctx.state.request.scope === "whole";
}

function reviewsWholeProject(ctx: RunContext): boolean {
  return ctx.eng.reviewRange?.wholeProject ?? isWholeProject(ctx);
}

/** Recreates the deterministic empty base for a whole-project review. */
export async function ensureWholeBase(ctx: RunContext): Promise<void> {
  if (isWholeProject(ctx)) await ctx.git.emptyBaseCommit();
}

/** Gets the groups selected by the shared review-range resolver. */
export async function computeGroups(ctx: RunContext): Promise<FileGroup[]> {
  const range = await ctx.ensureReviewRange();
  // The coverage statement names the files each round left out.
  await ctx.store.writeJson(ctx.store.roundFile(ctx.round, EXCLUDED_FILE), range.excluded);
  if (range.excluded.length)
    ctx.deps.log?.info?.("Left files out of the review", {
      runId: ctx.state.id,
      round: ctx.round,
      count: range.excluded.length,
    });
  for (const group of range.groups) {
    if (group.tier)
      ctx.deps.log?.info?.("Chose a group's model tier", {
        runId: ctx.state.id,
        round: ctx.round,
        groupId: group.id,
        tier: group.tier,
        reason: group.tierReason,
      });
  }
  return range.groups;
}

/** The largest file, in characters, that flow derivation reads. */
const FLOW_SOURCE_MAX_CHARS = 1_000_000;
/** Files that flow derivation reads from Git at once. */
const FLOW_SOURCE_READS = 16;

/**
 * True when the run derives flows from shared state: as the request's
 * `deriveFlows` says, or, when it says nothing, only when the request names
 * no flows of its own.
 */
export function derivesFlows(request: RunState["request"]): boolean {
  return request.deriveFlows ?? (request.flowReviews ?? []).length === 0;
}

/**
 * Derives the first round's flow reviewers from shared state, in code with
 * no model call, and records them in `RunState.derivedFlows` and the
 * `flows.json` file. Runs once, when the run first groups its files.
 */
export async function deriveRunFlows(ctx: RunContext, groups: readonly FileGroup[]): Promise<void> {
  if (ctx.state.derivedFlows || !derivesFlows(ctx.state.request)) return;
  const read = tipReader(ctx);
  const paths = [...new Set(groups.flatMap((g) => g.files))].filter(isFlowSource);
  const sources: FlowSource[] = [];
  for (let i = 0; i < paths.length; i += FLOW_SOURCE_READS) {
    const batch = paths.slice(i, i + FLOW_SOURCE_READS);
    const contents = await Promise.all(batch.map((path) => read(path)));
    batch.forEach((path, j) => {
      const content = contents[j];
      if (content && content.length <= FLOW_SOURCE_MAX_CHARS) sources.push({ path, content });
    });
  }
  const derived = deriveFlows(sources);
  // A request's own flow keeps its ID.
  const taken = new Set((ctx.state.request.flowReviews ?? []).map((f) => f.id));
  derived.flows = derived.flows.filter((f) => !taken.has(f.id));
  ctx.state.derivedFlows = derived;
  await ctx.store.writeJson("flows.json", derived);
  await ctx.persist();
  ctx.deps.log?.info?.("Derived flow reviewers from shared state", {
    runId: ctx.state.id,
    flows: derived.flows.map((f) => f.id),
    notes: derived.notes,
  });
  await ctx.handoff(
    { stage: "group" },
    { stage: "find" },
    "flows",
    derived.flows.length,
    "flows.json",
  );
}

/**
 * The tier of a call that covers `files`, or all of `groups` when `files` is
 * absent. Absent when the run doesn't use tiers. Group ids change from round
 * to round, so the lookup goes by file.
 */
export function callTier(
  ctx: RunContext,
  role: AgentRole,
  groups: readonly FileGroup[],
  files?: readonly string[],
): CallTier | undefined {
  const choice = ctx.state.request.modelTier;
  if (!choice) return undefined;
  const covering = files ? groups.filter((g) => g.files.some((f) => files.includes(f))) : groups;
  let base = strongestGroupTier(covering);
  if (runDepth(ctx.state.request) === "standard") {
    // A finding from an earlier round can sit in a file this round's groups
    // leave out, and a risk path keeps its tier there too.
    if (!base && files?.some((f) => isRiskPath(ctx.policy, f))) {
      base = { tier: "large", reason: "A file of the call matches a risk path." };
    }
    return {
      ...roleTier(base, role, { choice, persisting: false, depth: "standard" }),
      fixed: choice !== "auto",
    };
  }
  if (isLeanThorough(ctx.state.request)) {
    return {
      ...roleTier(base, role, { choice, persisting: false, depth: "thorough", lean: true }),
      fixed: choice !== "auto",
    };
  }
  const declined = new Set(ctx.eng.declined);
  const scope = new Set(files ?? groups.flatMap((g) => g.files));
  // A finding persists when a fix had its chance and it's still confirmed. A
  // nit, a read-only run, and an unverified finding give no fix that chance.
  const persisting =
    !ctx.state.request.readOnly &&
    ctx.findings.some(
      (f) =>
        f.verdict === "confirmed" &&
        aboveNit(f) &&
        !belowVerifyFloor(f, ctx.state.request.verifyFloor) &&
        f.round < ctx.round &&
        !declined.has(f.id) &&
        f.file !== null &&
        f.file !== undefined &&
        scope.has(f.file),
    );
  return { ...roleTier(base, role, { choice, persisting }), fixed: choice !== "auto" };
}

/**
 * The kinds of `group` when its reviewer answers focused questions in place
 * of the full brief (the `lowYieldGroups` yield rule), or `null`. Only a
 * file group reviewer of a thorough run qualifies; a flow reviewer never does.
 */
export function focusedKinds(
  ctx: RunContext,
  group: FileGroup | undefined,
  flow?: ReviewTask["flow"],
): YieldKind[] | null {
  const request = ctx.state.request;
  if (!group || flow || runDepth(request) !== "thorough") return null;
  if (!yieldRules(request).lowYieldGroups) return null;
  return lowYieldKinds(group, ctx.policy);
}

/**
 * The tier of a reviewer call: `callTier`, at most medium for a group whose
 * reviewer answers focused questions, even in a run with a fixed tier. A
 * lean thorough run keeps `callTier` for every reviewer: large under the
 * `auto` tier, whatever the group holds, or the tier the request names.
 */
function reviewerTier(
  ctx: RunContext,
  groups: readonly FileGroup[],
  task: Pick<ReviewTask, "groupId" | "flow">,
): CallTier | undefined {
  const group = task.groupId ? groups.find((g) => g.id === task.groupId) : undefined;
  const tier = callTier(
    ctx,
    "reviewer",
    groups,
    task.flow ? task.flow.changed : group ? group.files : undefined,
  );
  if (
    !tier ||
    isLeanThorough(ctx.state.request) ||
    tierRank(tier.tier) <= tierRank("medium") ||
    !focusedKinds(ctx, group, task.flow)
  ) {
    return tier;
  }
  return {
    ...tier,
    tier: "medium",
    reason: `${tier.reason}; a group of only tests, config, or docs takes medium at most (yield rules)`,
  };
}

/** The current round's groups, or none when the round has no group stage. */
async function roundGroups(ctx: RunContext): Promise<FileGroup[]> {
  return (await ctx.store.loadGroups(ctx.round)) ?? [];
}

/** Reads a file at the current tip, with a per-call cache. */
function tipReader(ctx: RunContext): (path: string) => Promise<string | null> {
  const cache = new Map<string, Promise<string | null>>();
  let tip: Promise<string> | null = null;
  return (path) => {
    let p = cache.get(path);
    if (!p) {
      tip ??= diffTip(ctx);
      p = tip.then((rev) => ctx.git.show(rev, path));
      cache.set(path, p);
    }
    return p;
  };
}

// ---------------------------------------------------------------------------
// Find

export interface ReviewTaskResult {
  key: string;
  vendor: Vendor;
  model: string;
  groupId: string | null;
  focusAreas: readonly string[] | null;
  findings: VendorFinding[];
  ledger: GroupLedger;
  calls: number;
  /**
   * The continuations ("more" calls) the reviewer made, and why it made none
   * when the `continuations` yield rule stopped it. Absent when the run has
   * no continuations or the reviewer had no session to continue, and in
   * find files saved before the yield rules.
   */
  continuation?: { calls: number; skipped?: string };
  /**
   * The kinds of a low-yield group whose reviewer answered focused questions
   * in place of the full brief (yield rules). Absent for a full review, and
   * in find files saved before the coverage statement.
   */
  question?: YieldKind[];
  /** True when a flow's diff didn't fit the prompt, so the reviewer read it with Git. */
  diffOmitted?: boolean;
  /** 2 for a file group reviewer's second finder pass (`finderPasses`). Absent for the first. */
  pass?: 2;
}

export interface FindOutput {
  round: number;
  tasks: ReviewTaskResult[];
}

function reviewerLabel(vendor: Vendor, model: string): string {
  return model === vendor || model.startsWith(`${vendor}-`) ? model : `${vendor}-${model}`;
}

function dedupeKey(f: VendorFinding): string {
  return `${f.file}:${f.lines[0]}:${f.title.toLowerCase()}`;
}

/** Runs one reviewer: the review, ledger follow-ups, and continuations until dry. */
/**
 * The requirements inventory (`RunRequest.requirementsInventory`): one call,
 * before the first find stage, that lists the requirements of the run's
 * statement of intent from the statement and the changed files alone. The
 * engine drops a requirement whose quote isn't in the statement and saves
 * the rest in the `requirements.json` file, which later stages and a resumed
 * run read. A run without the option, or without a statement of intent,
 * makes no call. A failed call adds a notice, and the run goes on without
 * requirements.
 */
export async function inventoryRequirements(
  ctx: RunContext,
  groups: readonly FileGroup[],
): Promise<void> {
  if (!takesRequirementsInventory(ctx.state.request)) return;
  if (await ctx.store.readJson<RequirementsRecord>(REQUIREMENTS_FILE)) return;
  const intent = ctx.state.request.intent;
  const statement = intent?.text?.trim();
  if (!intent || !statement) {
    await addNotice(
      ctx,
      "The run asked for a requirements inventory but has no statement of intent, so it took none.",
    );
    return;
  }
  const files = [...new Set(groups.flatMap((g) => g.files))];
  const prompt = requirementsInventoryPrompt({ intent, files });
  let record: RequirementsRecord;
  try {
    const out = await ctx.callAgent<RequirementsOutput>({
      key: "requirements",
      role: "sweeper",
      vendor: chooseSweeper(ctx.state.roles.reviewer),
      method: "cluster",
      request: {
        prompt,
        repoPath: ctx.state.request.repoPath,
        toolPolicy: "read-only",
        output: { schema: RequirementsOutputSchema, json: REQUIREMENTS_OUTPUT_JSON_SCHEMA },
      },
      groupId: null,
      estimateTokens: estimateTokens(prompt) + 2000,
      allowFallback: true,
      ...(ctx.state.request.modelTier
        ? {
            tier: {
              tier: "medium" as const,
              reason: "The requirements inventory",
              fixed: true,
            },
          }
        : {}),
    });
    record = checkRequirements(out.output, statement);
  } catch (error) {
    if (
      !(error instanceof AgentFailed) &&
      !(error instanceof RoleDenied) &&
      !(error instanceof SafetyRefused)
    ) {
      throw error;
    }
    const reason = (error as Error).message.slice(0, 500);
    record = { requirements: [], dropped: [], conflicts: [], failed: reason };
    await addNotice(
      ctx,
      "The requirements inventory call failed, so reviewers got no requirements list.",
    );
  }
  await ctx.store.writeJson(REQUIREMENTS_FILE, record);
  await ctx.handoff(
    { stage: "find", role: "sweeper" },
    { stage: "find", role: "reviewer" },
    "requirements",
    record.requirements.length,
    REQUIREMENTS_FILE,
  );
}

/** The requirements that the inventory kept, or none when the run took no inventory. */
async function savedRequirements(ctx: RunContext): Promise<Requirement[]> {
  if (!takesRequirementsInventory(ctx.state.request)) return [];
  const saved = await ctx.store.readJson<RequirementsRecord>(REQUIREMENTS_FILE);
  return saved?.requirements ?? [];
}

async function runReviewTask(
  ctx: RunContext,
  task: ReviewTask,
  groups: readonly FileGroup[],
  requirements: readonly Requirement[] = [],
  broad = false,
): Promise<ReviewTaskResult> {
  const group = task.groupId ? groups.find((g) => g.id === task.groupId) : undefined;
  // A flow reviewer reviews the changed lines of its flow's files, and its
  // prompt names every file of the flow, changed or not, to read as context.
  const flow = task.flow;
  const changed = flow
    ? flow.changed
    : group
      ? group.files
      : [...new Set(groups.flatMap((g) => g.files))];
  const files = flow ? [...new Set([...flow.changed, ...flow.review.files])] : changed;
  const hunks: Hunk[] = flow
    ? groups.flatMap((g) => g.hunks).filter((h) => flow.changed.includes(h.file))
    : group
      ? group.hunks
      : groups.flatMap((g) => g.hunks);
  const standard = runDepth(ctx.state.request) === "standard";
  const reviewRange = await ctx.ensureReviewRange();
  const fixDiffOnly = reviewRange.fixDiffOnly;
  const diffBase = reviewRange.changeBase;
  // A low-yield group's reviewer answers focused questions (yield rules).
  const question = focusedKinds(ctx, group, flow);
  // A Claude reviewer gets the brief (`runBriefReview`), which reads the
  // diff with Git, so its prompt carries none.
  const brief = task.vendor === "claude" && !question;
  const diff = brief ? "" : await ctx.git.diffForPrompt(diffBase, await diffTip(ctx), changed);
  const repoPath = await readOnlyRepo(ctx);
  const dependencies = await reviewerDependencies(ctx, repoPath);
  /** The dependency folders a call may read, linked again before each call. */
  const readable = async (): Promise<{ readDirs?: string[] }> => {
    const linked = await reviewerDependencies(ctx, repoPath);
    return linked.readDirs.length > 0 ? { readDirs: linked.readDirs } : {};
  };
  // The checklist template applies to file group and flow reviewers at
  // either depth; a focused-question group keeps its own prompt. A second
  // finder pass takes the other template, so it reads the group another way.
  const template = finderTemplate(ctx.state.request);
  const passTemplate =
    task.pass === 2 ? (template === "checklist" ? "current" : "checklist") : template;
  const checklist = !question && passTemplate === "checklist";
  const areas = checklist ? checklistAreas(flow !== undefined) : undefined;
  const promptInput = {
    range: { ...reviewRange.promptRange, repoPath },
    round: ctx.round,
    groupId: task.groupId,
    files,
    // A second finder pass lists the hunks in reverse order. Its ledger
    // keeps the group's order.
    hunks: task.pass === 2 ? [...hunks].reverse() : hunks,
    diff,
    focusAreas: task.focusAreas,
    findingsLog: findingsLog(ctx.findings),
    policySection: policyPromptSection(ctx.policy, files),
    standard,
    fixDiffOnly,
    ...(flow ? { flow: { title: flow.review.title, brief: flow.review.brief } } : {}),
    intent: ctx.state.request.intent,
    ...(question ? { question } : {}),
    ...(checklist ? { template: "checklist" as const } : {}),
    ...(dependencies.dirs.length > 0 ? { dependencies: dependencies.dirs } : {}),
    requirements: requirementsFor(requirements, {
      files,
      broad: broad || flow !== undefined || task.groupId === null,
    }),
  };
  if (brief) {
    return runBriefReview(ctx, task, {
      input: promptInput,
      hunks,
      repoPath,
      readDirs: dependencies.readDirs,
      tier: reviewerTier(ctx, groups, task),
    });
  }
  let prompt = finderPrompt(promptInput);
  // A flow spans many groups, so its diff can outgrow a model's context
  // window; the reviewer then reads the diff with Git.
  let diffOmitted = false;
  if (flow && strictTokenCount(prompt) > FLOW_PROMPT_TOKEN_LIMIT) {
    prompt = finderPrompt({ ...promptInput, diff: "", diffOmitted: true });
    diffOmitted = true;
  }
  const tier = reviewerTier(ctx, groups, task);
  const effort = ctx.state.request.reviewerEffort;
  const reviewerEffort = effort ? { effort } : {};
  const base = {
    role: "reviewer" as const,
    groupId: task.groupId,
    allowFallback: true,
  };
  // The checklist answer's own schema, so the CLI enforces each ledger
  // entry's `areas` and an area code as a finding's category.
  const output = areas
    ? { output: { schema: ReviewOutputSchema, json: checklistReviewSchema(areas) } }
    : {};
  const first = await ctx.callAgent<ReviewOutput>({
    ...base,
    ...(tier ? { tier } : {}),
    key: `find-${task.key}`,
    vendor: task.vendor,
    method: "review",
    request: {
      prompt,
      repoPath,
      toolPolicy: "read-only",
      ...(dependencies.readDirs.length > 0 ? { readDirs: dependencies.readDirs } : {}),
      ...reviewerEffort,
      ...output,
    },
    estimateTokens: estimateTokens(prompt) + 4000,
  });
  const vendor = first.vendor;
  const label = reviewerLabel(vendor, first.model);
  const collected: VendorFinding[] = [...first.output.findings];
  const seen = new Set(collected.map(dedupeKey));
  let ledger = recordVerdicts(
    newLedger(task.groupId, hunks, { areas: checklist }),
    hunks,
    label,
    first.output.ledger,
    collected,
  );
  let calls = 1;
  let continuation: ReviewTaskResult["continuation"];
  const sessionId = first.sessionId;
  // A session keeps a tier that a malformed answer raised, and never drops back.
  let sessionTier = tier;
  const keepTier = (out: AgentOutcome<ReviewOutput>): void => {
    if (sessionTier && out.tier && out.tier.tier !== sessionTier.tier) {
      sessionTier = { ...sessionTier, ...out.tier };
    }
  };
  keepTier(first);

  const absorb = (out: ReviewOutput): VendorFinding[] => {
    const fresh = out.findings.filter((f) => !seen.has(dedupeKey(f)));
    for (const f of fresh) {
      seen.add(dedupeKey(f));
      collected.push(f);
    }
    ledger = recordVerdicts(ledger, hunks, label, out.ledger, fresh);
    return fresh;
  };

  if (sessionId) {
    // At `standard`, a hunk with no verdict goes without one: one pass per group.
    // A hunk of code whose entry states no area is asked about once.
    let askedAreas = false;
    for (let i = 0; i < (standard ? 0 : LEDGER_FOLLOW_UPS); i++) {
      const missing = missingHunks(ledger, hunks);
      const noAreas = areas && !askedAreas ? hunksWithoutAreas(ledger, hunks) : [];
      if (missing.length === 0 && noAreas.length === 0) break;
      if (noAreas.length > 0) askedAreas = true;
      const followUp = ledgerFollowUpPrompt(missing, areas, noAreas);
      const out = await ctx.callAgent<ReviewOutput>({
        ...base,
        ...(sessionTier ? { tier: sessionTier } : {}),
        key: `find-${task.key}-ledger${i + 1}`,
        vendor,
        method: "continueReview",
        request: {
          prompt: followUp,
          repoPath,
          toolPolicy: "read-only",
          sessionId,
          ...(await readable()),
          ...reviewerEffort,
          ...output,
        },
        estimateTokens: estimateTokens(followUp) + 2000,
        allowFallback: false,
      });
      calls += 1;
      keepTier(out);
      absorb(out.output);
    }
    const cap = ctx.state.request.continuationCap;
    // Only a first pass that found a product bug earns a continuation.
    const skipped = yieldRules(ctx.state.request).continuations
      ? continuationSkipReason(collected)
      : null;
    if (cap > 0) continuation = skipped ? { calls: 0, skipped } : { calls: 0 };
    if (skipped && cap > 0) {
      ctx.deps.log?.info?.("Skipped a reviewer's continuations", {
        runId: ctx.state.id,
        round: ctx.round,
        task: task.key,
        reason: skipped,
      });
    }
    for (let i = 0; i < (skipped ? 0 : cap); i++) {
      const more = continuationPrompt({
        reported: collected.map((f) => f.title),
        standard,
        ...(question ? { question } : {}),
        ...(areas ? { template: "checklist" as const, areas } : {}),
      });
      const out = await ctx.callAgent<ReviewOutput>({
        ...base,
        ...(sessionTier ? { tier: sessionTier } : {}),
        key: `find-${task.key}-more${i + 1}`,
        vendor,
        method: "continueReview",
        request: {
          prompt: more,
          repoPath,
          toolPolicy: "read-only",
          sessionId,
          ...(await readable()),
          ...reviewerEffort,
          ...output,
        },
        estimateTokens: estimateTokens(more) + 2000,
        allowFallback: false,
      });
      calls += 1;
      if (continuation) continuation.calls += 1;
      keepTier(out);
      const fresh = absorb(out.output);
      // Under the checklist template a reviewer reports P3 findings too, so
      // it continues while a continuation finds one.
      const counts = checklist
        ? (f: VendorFinding) => f.severity !== "nit"
        : (f: VendorFinding) => f.severity === "P1" || f.severity === "P2";
      if (!fresh.some(counts)) break;
    }
  }
  return {
    key: task.key,
    vendor,
    model: first.model,
    groupId: task.groupId,
    focusAreas: task.focusAreas,
    findings: collected,
    ledger,
    calls,
    ...(continuation ? { continuation } : {}),
    ...(question ? { question } : {}),
    ...(diffOmitted ? { diffOmitted } : {}),
    ...(task.pass ? { pass: task.pass } : {}),
  };
}

/** Where a brief review's Markdown is kept in the run record. */
function briefReviewFile(round: number, key: string): string {
  return `rounds/${round}/reviews/${key}.md`;
}

/**
 * A Claude reviewer's review under the brief (`briefFinderPrompt`). The
 * reviewer gets the method and the task in one prompt, with Claude Code's
 * own system prompt and no answer schema, and writes its review as Markdown
 * to a file in its scratch folder. A second call, at the medium tier, turns
 * the review into findings. The reviewer makes no ledger follow-ups or
 * continuations, so its ledger records only the hunks its findings touch.
 * The run record keeps the review at `briefReviewFile`.
 */
async function runBriefReview(
  ctx: RunContext,
  task: ReviewTask,
  opts: {
    input: FinderPromptInput;
    hunks: readonly Hunk[];
    repoPath: string;
    readDirs: readonly string[];
    tier: CallTier | undefined;
  },
): Promise<ReviewTaskResult> {
  const { input, repoPath } = opts;
  const key = `find-${task.key}`;
  const scratchName = `round-${ctx.round}-${key}`;
  const recordFile = briefReviewFile(ctx.round, key);
  // The scratch folder is on the review volume when reviewers run as the
  // review user, who writes the review there.
  const work = await reviewUser(ctx);
  let scratchDir: string;
  if (work) scratchDir = await work.prepareScratch(scratchName);
  else {
    scratchDir = ctx.store.scratchDir(scratchName);
    await mkdir(scratchDir, { recursive: true });
  }
  const prompt = briefFinderPrompt(input, join(scratchDir, BRIEF_REVIEW_NAME));
  const effort = ctx.state.request.reviewerEffort;
  const first = await ctx.callAgent<string>({
    role: "reviewer",
    groupId: task.groupId,
    allowFallback: true,
    ...(opts.tier ? { tier: opts.tier } : {}),
    key,
    vendor: task.vendor,
    method: "review",
    request: {
      prompt,
      repoPath,
      toolPolicy: "read-only",
      scratchDir,
      ...(opts.readDirs.length > 0 ? { readDirs: [...opts.readDirs] } : {}),
      ...(effort ? { effort } : {}),
      textAnswer: true,
    },
    estimateTokens: estimateTokens(prompt) + 4000,
  });
  // A resumed run reads the review it kept. Otherwise the review is the
  // file the reviewer wrote, or its last message when it wrote none.
  let review = await ctx.store.readText(recordFile);
  if (review === null) {
    if (work) await work.keepScratch(scratchName, ctx.store.scratchDir(scratchName));
    const written = await readFile(
      join(ctx.store.scratchDir(scratchName), BRIEF_REVIEW_NAME),
      "utf8",
    ).catch(() => "");
    review = written.trim() !== "" ? written : first.output;
    await ctx.store.writeText(recordFile, review);
  }
  const label = reviewerLabel(first.vendor, first.model);
  let findings: VendorFinding[] = [];
  if (review.trim() !== "") {
    const convertPrompt = reviewConversionPrompt({ review, files: input.files });
    const converted = await ctx.callAgent<ReviewOutput>({
      role: "reviewer",
      groupId: task.groupId,
      allowFallback: true,
      ...(ctx.state.request.modelTier
        ? {
            tier: {
              tier: "medium" as const,
              reason: "Turning a review into findings",
              fixed: true,
            },
          }
        : {}),
      key: `${key}-convert`,
      vendor: first.vendor,
      method: "review",
      request: {
        prompt: convertPrompt,
        repoPath,
        toolPolicy: "read-only",
        effort: "low",
        output: { schema: ReviewOutputSchema, json: REVIEW_CONVERSION_JSON_SCHEMA },
      },
      estimateTokens: estimateTokens(convertPrompt) + 4000,
    });
    findings = converted.output.findings;
  }
  return {
    key: task.key,
    vendor: first.vendor,
    model: first.model,
    groupId: task.groupId,
    focusAreas: task.focusAreas,
    findings,
    ledger: recordVerdicts(newLedger(task.groupId, opts.hunks), opts.hunks, label, [], findings),
    calls: review.trim() !== "" ? 2 : 1,
    ...(task.pass ? { pass: task.pass } : {}),
  };
}

/**
 * The second, independent finder pass of each file group reviewer, after
 * its first, when the run asks for two (`finderPasses`). A whole-diff or
 * flow reviewer, and a low-yield group's focused-question reviewer, makes
 * one pass. The pass's key extends the first pass's, which keeps its own.
 */
function withSecondPasses(
  ctx: RunContext,
  tasks: readonly ReviewTask[],
  groups: readonly FileGroup[],
): ReviewTask[] {
  if (finderPasses(ctx.state.request) !== 2) return [...tasks];
  return tasks.flatMap((t) => {
    const group = t.groupId && !t.flow ? groups.find((g) => g.id === t.groupId) : undefined;
    if (!group || focusedKinds(ctx, group)) return [t];
    return [t, { ...t, key: `${t.key}-pass2`, pass: 2 as const }];
  });
}

/** The find stage: every reviewer task of the round, in parallel. */
export async function runFind(ctx: RunContext, groups: readonly FileGroup[]): Promise<FindOutput> {
  const file = ctx.store.roundFile(ctx.round, "find");
  const saved = await ctx.store.readJson<FindOutput>(file);
  if (saved) return saved;
  const flows =
    ctx.round === 1
      ? [...(ctx.state.request.flowReviews ?? []), ...(ctx.state.derivedFlows?.flows ?? [])]
      : [];
  const tasks = [
    ...withSecondPasses(
      ctx,
      planReviews(ctx.state.roles.reviewer, groups, ctx.state.profile, {
        depth: runDepth(ctx.state.request),
        named: ctx.eng.manualRoles.reviewer,
        groupsOnly: reviewsWholeProject(ctx),
        oneReviewer: (g) => focusedKinds(ctx, g) !== null,
      }),
      groups,
    ),
    ...planFlowReviews(ctx.state.roles.reviewer, groups, flows),
  ];
  const effort = ctx.state.request.reviewerEffort;
  await ctx.planTasks(
    tasks.map((t) => {
      const tier = reviewerTier(ctx, groups, t);
      const { model } = chooseCallModel(
        ctx.deps.models,
        ctx.policy.tierModels,
        t.vendor,
        tier?.tier,
        "reviewer",
        ctx.state.request.codexAstra,
      );
      return {
        key: `find-${t.key}`,
        role: "reviewer" as const,
        groupId: t.groupId,
        label: `${taskLabel("reviewer", `find-${t.key}`, t.groupId)}${t.pass === 2 ? " (second pass)" : ""}`,
        vendor: t.vendor,
        effort: resolveReviewEffort(effort, t.vendor, model).effort,
      };
    }),
    "find",
  );
  // A requirement with no path goes to the flow reviewers, or to every
  // reviewer when the round has none.
  const requirements = await savedRequirements(ctx);
  const noFlows = !tasks.some((t) => t.flow !== undefined);
  const results = await runPerVendor(
    tasks,
    ctx.state.request.concurrency ?? FIND_CONCURRENCY_PER_VENDOR,
    (t) => runReviewTask(ctx, t, groups, requirements, noFlows),
  );
  const output: FindOutput = { round: ctx.round, tasks: results };
  await ctx.store.writeJson(file, output);
  await ctx.store.writeJson(
    ctx.store.roundFile(ctx.round, "ledger"),
    results.map((r) => ({ key: r.key, vendor: r.vendor, ...r.ledger })),
  );
  const perVendor = new Map<Vendor, number>();
  for (const r of results)
    perVendor.set(r.vendor, (perVendor.get(r.vendor) ?? 0) + r.findings.length);
  for (const [vendor, count] of perVendor) {
    await ctx.handoff(
      { stage: "find", vendor, role: "reviewer" },
      { stage: "merge" },
      "findings",
      count,
      file,
    );
  }
  return output;
}

// ---------------------------------------------------------------------------
// Merge

export interface MergeOutput {
  round: number;
  created: string[];
  duplicates: MergeResult["duplicates"];
  known: MergeResult["known"];
  oscillations: MergeResult["oscillations"];
  overlapRate: number;
  raisedByVendor: Partial<Record<Vendor, number>>;
}

/** Turns raw findings into merge candidates with fingerprints and hunk ids. */
export async function toCandidates(
  ctx: RunContext,
  raw: ReadonlyArray<{
    finding: VendorFinding;
    vendor: Vendor;
    model: string;
    groupId: string | null;
  }>,
  origin: FindingOrigin,
  groups: readonly FileGroup[],
): Promise<Candidate[]> {
  const read = tipReader(ctx);
  const out: Candidate[] = [];
  for (const r of raw) {
    const content = await read(r.finding.file);
    // The engine's own reading keeps fingerprints the same across vendors; a
    // symbol the reviewer named fills in where the scan finds none.
    const symbol = enclosingSymbol(content, r.finding.lines[0]) || (r.finding.symbol ?? "");
    const hunks = r.groupId
      ? (groups.find((g) => g.id === r.groupId)?.hunks ?? [])
      : groups.flatMap((g) => g.hunks);
    const hunkIds = hunksForFinding(r.finding, hunks);
    const groupId =
      r.groupId ??
      groups.find((g) => g.hunks.some((h) => hunkIds.includes(h.id)))?.id ??
      groups.find((g) => g.files.includes(r.finding.file))?.id ??
      null;
    out.push({
      raw: r.finding,
      reportedBy: reviewerLabel(r.vendor, r.model),
      vendor: r.vendor,
      groupId,
      hunkIds,
      origin,
      fingerprint: fingerprint(r.finding.file, symbol, r.finding.title),
      symbol,
    });
  }
  return out;
}

async function symbolsOfFixed(ctx: RunContext): Promise<Map<string, string>> {
  const read = tipReader(ctx);
  const map = new Map<string, string>();
  for (const f of ctx.findings) {
    if (f.verdict !== "fixed" || !f.file || !f.lines) continue;
    map.set(f.id, enclosingSymbol(await read(f.file), f.lines[0]));
  }
  return map;
}

interface MergeCommit {
  result: Omit<MergeResult, "findings">;
  findings: Finding[];
  findingCounter: number;
}

/**
 * Merges candidates into the run's findings and announces the new ones.
 * The merge result and the findings after it are saved in one file
 * (`<name>-commit.json`) before the findings file, so a stage that resumes
 * after a crash restores that result instead of merging the same
 * candidates into their own copies. A stage that stopped before every new
 * finding was announced announces them all again when it resumes.
 */
export async function mergeInto(
  ctx: RunContext,
  candidates: readonly Candidate[] | (() => Promise<readonly Candidate[]>),
  name: string,
): Promise<Omit<MergeResult, "findings">> {
  const file = ctx.store.roundFile(ctx.round, `${name}-commit`);
  let commit = await ctx.store.readJson<MergeCommit>(file);
  if (!commit) {
    const list = typeof candidates === "function" ? await candidates() : candidates;
    const { findings, ...result } = mergeCandidates(
      ctx.findings,
      list,
      {
        runId: ctx.state.id,
        round: Math.max(1, ctx.round),
        nextId: () => ctx.nextFindingId(),
        acceptedOscillations: ctx.eng.acceptedOscillations,
        now: () => ctx.nowIso(),
        ...(await linesVersion(ctx)),
        ...(ctx.state.request.scope === "whole" ? { noBase: true } : {}),
      },
      await symbolsOfFixed(ctx),
    );
    commit = { result, findings, findingCounter: ctx.eng.counters.finding };
    await ctx.store.writeJson(file, commit);
  }
  if (!ctx.eng.appliedMerges.includes(file)) {
    ctx.findings = commit.findings.map(adaptLegacyFinding);
    ctx.eng.counters.finding = Math.max(ctx.eng.counters.finding, commit.findingCounter);
    await ctx.persist();
    for (const id of commit.result.created) {
      const f = ctx.findingById(id);
      if (f) await ctx.announceFinding(f);
    }
    // Marked as applied only after the announcements, so an engine that stops
    // between the two applies the same commit again and announces it again.
    ctx.eng.appliedMerges = [...ctx.eng.appliedMerges, file];
    await ctx.persist();
  }
  return commit.result;
}

/** The decision for findings that came back after their fix. */
export function oscillationDecision(
  ctx: RunContext,
  oscillations: MergeResult["oscillations"],
): DecisionNeeded {
  const ids = oscillations.flatMap((o) => [o.fixedId, o.returnedId]);
  const pairs = oscillations
    .map((o) => {
      const fixed = ctx.findingById(o.fixedId);
      const back = ctx.findingById(o.returnedId);
      return `${o.fixedId} (fixed in ${fixed?.fixCommit ?? "an earlier round"}: ${fixed?.title ?? ""}) came back as ${o.returnedId} (${back?.title ?? ""})`;
    })
    .join("; ");
  return new DecisionNeeded({
    kind: "oscillation",
    findingIds: ids,
    options: ["resume", "resume_waive", "cancel"],
    message: `A fixed finding came back: ${pairs}. Resume to work on it again, waive the returned finding, or cancel.`,
  });
}

/** The merge stage of a pre-push round. Raises a decision for an oscillation. */
export async function runMerge(
  ctx: RunContext,
  find: FindOutput,
  groups: readonly FileGroup[],
): Promise<MergeOutput> {
  const file = ctx.store.roundFile(ctx.round, "merge");
  const saved = await ctx.store.readJson<MergeOutput>(file);
  if (saved) return saved;
  const raw = find.tasks.flatMap((t) =>
    t.findings.map((finding) => ({
      finding,
      vendor: t.vendor,
      model: t.model,
      groupId: t.groupId,
    })),
  );
  const raisedByVendor: Partial<Record<Vendor, number>> = {};
  for (const r of raw) raisedByVendor[r.vendor] = (raisedByVendor[r.vendor] ?? 0) + 1;
  let candidates: readonly Candidate[] | (() => Promise<readonly Candidate[]>) = () =>
    toCandidates(ctx, raw, "reviewer", groups);
  if (find.tasks.some((t) => t.pass === 2)) {
    // A second finder pass's report of an issue that its own first pass
    // raised is no new issue for the vendor. The merge folds it in, and
    // since both reports carry one reviewer label, the overlap rate doesn't
    // count it either.
    const list = await toCandidates(ctx, raw, "reviewer", groups);
    const taskOf = find.tasks.flatMap((t) => t.findings.map(() => t));
    list.forEach((c, i) => {
      const task = taskOf[i];
      if (task?.pass !== 2) return;
      const first = task.key.replace(/-pass2$/, "");
      const repeat = list.some((o, j) => {
        const other = taskOf[j];
        return other?.key === first && other.vendor === task.vendor && sameCandidateIssue(o, c);
      });
      if (repeat) raisedByVendor[task.vendor] = (raisedByVendor[task.vendor] ?? 1) - 1;
    });
    candidates = list;
  }
  const result = await mergeInto(ctx, candidates, "merge");
  const output: MergeOutput = {
    round: ctx.round,
    created: result.created,
    duplicates: result.duplicates,
    known: result.known,
    oscillations: result.oscillations,
    overlapRate: result.overlapRate,
    raisedByVendor,
  };
  await ctx.store.writeJson(file, output);
  const pending = ctx.findings.filter((f) => f.verdict === "pending").length;
  await ctx.handoff(
    { stage: "merge" },
    { stage: "verify", role: "disprover" },
    "findings",
    pending,
    "findings.json",
  );
  return output;
}

// ---------------------------------------------------------------------------
// Verify

export function reporterVendor(f: Finding): Vendor | null {
  if (f.origin === "pr_comment") return "copilot";
  if (f.origin === "check_run") return null;
  const v = f.reportedBy.split("-")[0];
  return v === "claude" || v === "codex" || v === "copilot" ? v : null;
}

/** The vendors a disprover of `f` must not be: its reporter, when known. */
function avoidFor(f: Finding): Vendor[] {
  const reporter = reporterVendor(f);
  return reporter ? [reporter] : [];
}

/** The longest a policy setup command can run for a script checkout. */
const SCRIPT_SETUP_TIMEOUT_MS = 15 * 60_000;

const scriptEnvironments = new WeakMap<RunContext, Promise<ScriptEnvironment>>();

const reviewUsers = new WeakMap<RunContext, Promise<ReviewUserWork | null>>();

/**
 * The run's work as the review user, or `null` when the run runs its review
 * roles as the container user (`RunState.isolation`, which the run chose at
 * its start from the `reviewIsolation` setting). Probes the launcher on
 * first use. Rejects when a review-user run's launcher can't run the work,
 * so no untrusted code of such a run runs as the engine's user.
 */
export function reviewUser(ctx: RunContext): Promise<ReviewUserWork | null> {
  let work = reviewUsers.get(ctx);
  if (!work) {
    work =
      ctx.state.isolation?.effective === "review-user"
        ? reviewUserWork(ctx.deps.reviewIsolation ?? {}, ctx.state.id, ctx.git, {
            required: true,
          })
        : Promise.resolve(null);
    reviewUsers.set(ctx, work);
    const made = work;
    made.catch(() => {
      if (reviewUsers.get(ctx) === made) reviewUsers.delete(ctx);
    });
  }
  return work;
}

/**
 * The run's script environment: how a script checkout gets the dependencies
 * that let a script run the project's code. Made on first use. With review
 * isolation, its checkouts are review-user clones and its setup commands
 * run as the review user.
 */
export function scriptEnvironment(ctx: RunContext): Promise<ScriptEnvironment> {
  let env = scriptEnvironments.get(ctx);
  if (!env) {
    env = reviewUser(ctx).then(
      (work) =>
        new ScriptEnvironment({
          git: ctx.git,
          shell: ctx.shell,
          dir: scriptCheckoutsDir(ctx.state.id),
          sourceRepo: ctx.state.request.repoPath,
          setup: ctx.policy.setup ?? [],
          timeoutMs: SCRIPT_SETUP_TIMEOUT_MS,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(work ? { workspace: work } : {}),
        }),
    );
    scriptEnvironments.set(ctx, env);
    const made = env;
    made.catch(() => {
      if (scriptEnvironments.get(ctx) === made) scriptEnvironments.delete(ctx);
    });
  }
  return env;
}

/**
 * Runs `fn` in a new engine-owned checkout for one run of a reproduction
 * script, with the dependencies the script environment gives it, and removes
 * the checkout afterwards. A script can write anything there without
 * touching the checkout under review or the checkout that parallel
 * disprovers read. Throws `ScriptEnvironmentError` when the checkout
 * couldn't be set up.
 */
async function inScriptCheckout<T>(
  ctx: RunContext,
  name: string,
  side: "tip" | "base",
  state: CheckoutState,
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  if (ctx.cancelled) throw new RunCancelled();
  return (await scriptEnvironment(ctx)).inCheckout(name, side, state, fn);
}

/**
 * Gives the checkouts that disprovers read the project's dependencies, as
 * the engine's script checkouts get them, and says what the disprover
 * prompt can promise: with none to give, or a failed setup at the tip, the
 * kind is `none`. A setup that fails only at the base leaves the tip as it
 * is and sets `baseSetupFailed`, since the base of a change can lack what
 * the setup needs, such as a manifest that the change adds. Records the
 * answer in the round's `script-environment.json` file for the coverage
 * statement. Test commands with a `cwd` aren't offered, since a disprover
 * runs them from the tip checkout.
 */
async function disproverEnvironment(
  ctx: RunContext,
  tipDir: string,
  tip: CheckoutState,
  base: CheckoutState | null | undefined,
  baseWorktree: { ensure: () => Promise<string> } | null,
): Promise<ScriptEnvironmentPrompt> {
  const env = await scriptEnvironment(ctx);
  const setup = env.setupCommands();
  const tests = ctx.policy.tests.filter((t) => !t.cwd).map((t) => t.command);
  let out: ScriptEnvironmentPrompt = { kind: await env.kind(), setup, tests };
  const failure = (error: unknown, message: string): string => {
    if (!(error instanceof ScriptEnvironmentError)) throw error;
    ctx.deps.log?.warn(message, { runId: ctx.state.id, error: error.message.slice(0, 500) });
    return error.message;
  };
  const readDirs: string[] = [];
  if (out.kind !== "none") {
    try {
      readDirs.push(...(await env.linkInto(tipDir, "tip", tip)));
    } catch (error) {
      const why = failure(
        error,
        "The disprovers' checkouts have no dependencies: the setup failed",
      );
      out = { kind: "none", setup, setupFailed: why };
    }
  }
  if (out.kind !== "none" && base && baseWorktree) {
    try {
      readDirs.push(...(await env.linkInto(await baseWorktree.ensure(), "base", base)));
    } catch (error) {
      const why = failure(
        error,
        "The disprovers' base checkout has no dependencies: the setup failed there",
      );
      out = { ...out, baseSetupFailed: why };
    }
  }
  // A tip whose setup failed has nothing linked, so it offers nothing to read.
  if (out.kind !== "none" && readDirs.length > 0)
    out = { ...out, readDirs: [...new Set(readDirs)] };
  await ctx.store.writeJson(ctx.store.roundFile(ctx.round, SCRIPT_ENVIRONMENT_FILE), {
    kind: out.kind,
    ...(out.setupFailed ? { setupFailed: out.setupFailed } : {}),
    ...(out.baseSetupFailed ? { baseSetupFailed: out.baseSetupFailed } : {}),
  });
  return out;
}

/** The dependency folders a reviewer's call can read. */
interface ReviewerDependencies {
  /** The folders, relative to the checkout, for the prompt. */
  dirs: string[];
  /** Where the links point, which the call may read. */
  readDirs: string[];
}

/**
 * Links the dependency folders installed in the checkout under review, such
 * as `node_modules`, into the read-only checkout at `repoPath` that a
 * reviewer reads, so the reviewer can check how a library that the change
 * relies on behaves. Called before each reviewer call, since the tree guard's
 * reset of the checkout removes the links. Only the `linked` kind applies: a
 * reviewer never waits for the policy's setup commands, which the verify
 * stage runs. Gives nothing, and logs why, when linking fails.
 */
async function reviewerDependencies(
  ctx: RunContext,
  repoPath: string,
): Promise<ReviewerDependencies> {
  try {
    const env = await scriptEnvironment(ctx);
    if ((await env.kind()) !== "linked") return { dirs: [], readDirs: [] };
    const readDirs = await env.linkInto(repoPath, "tip", await readOnlyState(ctx));
    const source = ctx.state.request.repoPath;
    return { dirs: readDirs.map((d) => relative(source, d)), readDirs };
  } catch (error) {
    ctx.deps.log?.warn("A reviewer's checkout has no dependencies: linking them failed", {
      runId: ctx.state.id,
      error: (error as Error).message.slice(0, 500),
    });
    return { dirs: [], readDirs: [] };
  }
}

/** Removes the verifier checkout before changing the named base. */
export async function disposeBaseWorktree(ctx: RunContext): Promise<void> {
  await ctx.verificationCheckout.dispose();
}

/**
 * Removes every checkout the run made: the base, the read-only checkout, and
 * script checkouts, the review user's included. With `final`, for a run
 * that ends for good, also removes the run's folder on the review volume,
 * its scratch folders included, and the review user's session logs of its
 * calls; otherwise they stay for a resumed verify stage, which reruns the
 * scripts in them, and for resumed sessions, which read their logs.
 */
export async function disposeCheckouts(
  ctx: RunContext,
  options: { final?: boolean } = {},
): Promise<void> {
  await disposeBaseWorktree(ctx);
  await ctx.readOnlyCheckout.dispose();
  const env = scriptEnvironments.get(ctx);
  scriptEnvironments.delete(ctx);
  await (await env?.catch(() => null))?.dispose();
  await removeCheckout(ctx.git, scriptCheckoutsDir(ctx.state.id));
  // A run that ends removes its session logs on the review volume too, so
  // its review-user work is needed even when the verify stage never made it.
  const ending = options.final === true && ctx.state.isolation?.effective === "review-user";
  const work = await (ending ? reviewUser(ctx) : reviewUsers.get(ctx))?.catch(() => null);
  if (work) {
    if (options.final) {
      await work.removeRun();
      await work.removeLogs((error) =>
        ctx.deps.log?.warn("The review launcher couldn't remove the run's session logs", {
          runId: ctx.state.id,
          error,
        }),
      );
    } else await work.removeCheckouts();
  }
}

/** Pending findings that no disprover checks, because of the verification floor. */
export function belowFloorPending(ctx: RunContext): Finding[] {
  const floor = ctx.state.request.verifyFloor;
  return ctx.findings.filter((f) => f.verdict === "pending" && belowVerifyFloor(f, floor));
}

/**
 * Confirmed findings that would go to the fixer without the verification
 * floor. They stay confirmed. A fix that already exists still reaches the
 * confirmer, and a finding the fixer declined is already left to a person.
 */
export function heldByFloor(ctx: RunContext): Finding[] {
  if (ctx.state.request.readOnly) return [];
  const floor = ctx.state.request.verifyFloor;
  const declined = new Set(ctx.eng.declined);
  return ctx.findings.filter(
    (f) =>
      f.verdict === "confirmed" &&
      aboveNit(f) &&
      !f.fixCommit &&
      !declined.has(f.id) &&
      belowVerifyFloor(f, floor),
  );
}

/**
 * Makes each finding's floor labels match the run's floor, the finding's
 * verdict, and any triage decline (`triage_declined` in place of
 * `below_verify_floor`), and announces the findings that changed. A retry can move the
 * floor, and a person can waive a finding.
 */
export async function syncFloorLabels(ctx: RunContext): Promise<void> {
  const below = new Set(belowFloorPending(ctx));
  const held = new Set(heldByFloor(ctx));
  const changed: Finding[] = [];
  for (const f of ctx.findings) {
    const reason = below.has(f)
      ? f.triageDecline
        ? "triage_declined"
        : "below_verify_floor"
      : undefined;
    const unverified = reason !== f.unverifiedReason;
    const fixHeld = held.has(f) !== (f.fixHeldReason !== undefined);
    if (!unverified && !fixHeld) continue;
    if (reason) f.unverifiedReason = reason;
    else delete f.unverifiedReason;
    if (held.has(f)) f.fixHeldReason = "below_verify_floor";
    else delete f.fixHeldReason;
    changed.push(f);
  }
  if (changed.length === 0) return;
  await ctx.persist();
  for (const f of changed) {
    await ctx.emit({
      type: "finding.changed",
      runId: ctx.state.id,
      finding: structuredClone(f),
      previousVerdict: f.verdict,
    });
  }
}

/** Thrown when a refused call found no model or vendor that would answer. */
class RefusalFallbackFailed extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(reasons.join(" "));
    this.name = "RefusalFallbackFailed";
  }
}

/**
 * Makes a call, and moves it when a vendor's safety filter refuses: to Codex's
 * small model, then to Claude. Claude can be the finding's reporter or the
 * fixer, so its answer waives the cross-vendor rule for this call, and the run
 * gets a notice. Other failures of the first call stay as they are.
 */
async function callWithRefusalFallback<T>(
  ctx: RunContext,
  spec: AgentCallSpec,
  subject: string,
  /** Called with the key of the call that answered. */
  onAnswer?: (key: string) => Promise<void>,
): Promise<AgentOutcome<T>> {
  let refused: SafetyRefused;
  try {
    const out = await ctx.callAgent<T>(spec);
    await onAnswer?.(spec.key);
    return out;
  } catch (error) {
    if (!(error instanceof SafetyRefused)) throw error;
    refused = error;
  }
  const reasons = [refused.message];
  const pinned = { ...spec, allowFallback: false, pinVendor: true };
  const attempts: AgentCallSpec[] = [];
  if (refused.vendor === "codex") {
    attempts.push({
      ...pinned,
      key: `${spec.key}-small`,
      tier: { tier: "small", reason: "A larger model's call was refused", fixed: true },
    });
  }
  if (refused.vendor !== "claude" && ctx.usable("claude")) {
    const { avoid: _reporterOrFixer, ...rest } = pinned;
    attempts.push({
      ...rest,
      key: `${spec.key}-claude`,
      vendor: "claude",
      avoid: [refused.vendor],
    });
  }
  for (const attempt of attempts) {
    try {
      const out = await ctx.callAgent<T>(attempt);
      await onAnswer?.(attempt.key);
      if (out.vendor === "claude") {
        await addNotice(
          ctx,
          `Claude answered for ${subject} after a safety refusal, so that check isn't independent.`,
        );
      }
      return out;
    } catch (error) {
      if (!(error instanceof AgentFailed)) throw error;
      reasons.push(error.message);
    }
  }
  throw new RefusalFallbackFailed(reasons);
}

async function addNotice(ctx: RunContext, notice: string): Promise<void> {
  if (ctx.state.notices?.includes(notice)) return;
  ctx.state.notices = [...(ctx.state.notices ?? []), notice];
  await ctx.persist();
}

export interface VerifyBatchPlan {
  batches: VerifyBatch[];
  /** A cluster member's id to its representative's id, which a disprover reads. */
  duplicates: Record<string, string>;
  /**
   * The clusters of more than one finding, as the cluster step built them.
   * Absent in plans saved before the cluster step.
   */
  clusters?: VerifyCluster[];
  /** The ids the cluster step placed. Absent in plans saved before the cluster step. */
  clustered?: string[];
  /**
   * Members a disprover found to report another flaw, or couldn't judge, so
   * each is checked on its own. Absent when none.
   */
  split?: string[];
  /**
   * The key of the call that answered each representative, by its id, so a
   * resumed stage reads its members' verdicts from that call. Absent in plans
   * saved before it.
   */
  answeredBy?: Record<string, string>;
}

function planFile(stageFile: string): string {
  return stageFile.replace(/\.json$/, "-batches.json");
}

/**
 * The ids a plan already placed. A plan saved before the cluster step names
 * its duplicates, their primaries, and its batches' findings.
 */
function placedIds(plan: VerifyBatchPlan): Set<string> {
  return new Set([
    ...(plan.clustered ?? []),
    ...plan.batches.flatMap((b) => b.ids),
    ...Object.keys(plan.duplicates),
    ...Object.values(plan.duplicates),
  ]);
}

/** The reason a member below the floor is verified with its cluster. */
function clusterBypassReason(representative: string): string {
  return `It reports the same flaw as ${representative}, which is at or above the verification floor, so it takes that finding's verdict.`;
}

/**
 * Asks the cluster call which of `findings` report the same flaw, at most
 * `CLUSTER_CALL_LIMIT` findings in each call. A call that fails leaves its
 * findings to the keys and adds a notice; a budget stop still stops the run.
 */
async function clusterCallLinks(
  ctx: RunContext,
  findings: readonly Finding[],
  stageFile: string,
): Promise<ClusterLink[]> {
  const chunks = clusterChunks(findings, ctx.findings);
  const name = basename(stageFile, ".json");
  const vendor =
    ctx.state.roles.reviewer.find((v) => v !== "claude") ?? ctx.state.roles.reviewer[0] ?? "codex";
  let failed = false;
  const answers = await mapLimit(
    chunks.map((chunk, i) => ({ chunk, i })),
    ctx.state.request.concurrency ?? VERIFY_CONCURRENCY,
    async ({ chunk, i }): Promise<ClusterLink[]> => {
      const prompt = verifyClusterPrompt({ findings: chunk });
      try {
        const out = await ctx.callAgent<ClusterOutput>({
          key: `cluster-${name}-${i + 1}`,
          role: "sweeper",
          vendor,
          method: "cluster",
          request: {
            prompt,
            repoPath: ctx.state.request.repoPath,
            toolPolicy: "read-only",
            effort: "low",
          },
          groupId: null,
          estimateTokens: estimateTokens(prompt) + 40 * chunk.length + 1000,
          allowFallback: true,
          ...(ctx.state.request.modelTier
            ? { tier: { tier: "small" as const, reason: "The cluster step", fixed: true } }
            : {}),
        });
        return modelLinks(out.output, chunk);
      } catch (error) {
        if (
          !(error instanceof AgentFailed) &&
          !(error instanceof RoleDenied) &&
          !(error instanceof SafetyRefused)
        ) {
          throw error;
        }
        ctx.deps.log?.warn("A cluster call failed; its findings are clustered by their keys", {
          runId: ctx.state.id,
          error: (error as Error).message.slice(0, 500),
        });
        failed = true;
        return [];
      }
    },
  );
  if (failed) {
    await addNotice(
      ctx,
      "A cluster call failed, so the verify stage clustered some findings by their keys alone.",
    );
  }
  return answers.flat();
}

/**
 * The cluster step before verify, saved before any disprover call so a
 * resumed stage keeps the same clusters. It places the pending findings the
 * plan doesn't hold yet, the ones below the floor included: the keys link
 * close paraphrases, and with `CLUSTER_CALL_MIN_FINDINGS` or more, the
 * cluster call links the rest. Each member records its representative in
 * `duplicateOf`. A member below the floor whose representative is at or
 * above it is verified with its cluster.
 */
export async function planClusters(ctx: RunContext, stageFile: string): Promise<VerifyBatchPlan> {
  const file = planFile(stageFile);
  const plan = (await ctx.store.readJson<VerifyBatchPlan>(file)) ?? {
    batches: [],
    duplicates: {},
  };
  const placed = placedIds(plan);
  const fresh = ctx.findings.filter(
    (f) => f.verdict === "pending" && f.followUpReason === undefined && !placed.has(f.id),
  );
  if (fresh.length === 0) return plan;
  const freshIds = new Set(fresh.map((f) => f.id));
  // A member of an earlier stage's cluster whose representative is settled
  // or waits keeps following it.
  const carried = new Map<string, string>();
  for (const f of fresh) {
    if (f.duplicateOf && !freshIds.has(f.duplicateOf) && ctx.findingById(f.duplicateOf)) {
      carried.set(f.id, f.duplicateOf);
    }
  }
  const toCluster = fresh.filter((f) => !carried.has(f.id));
  const links: ClusterLink[] = [
    ...toCluster.flatMap((f): ClusterLink[] =>
      f.duplicateOf ? [{ a: f.duplicateOf, b: f.id, source: "keys" }] : [],
    ),
    ...keyLinks(toCluster, ctx.findings),
    ...[...rootCauseDuplicates(toCluster)].map(([id, primary]): ClusterLink => ({
      a: primary,
      b: id,
      source: "keys",
    })),
  ];
  if (toCluster.length >= CLUSTER_CALL_MIN_FINDINGS) {
    links.push(...(await clusterCallLinks(ctx, toCluster, stageFile)));
  }
  const clusters = buildClusters(toCluster, links);
  const duplicates = new Map(carried);
  const floor = ctx.state.request.verifyFloor;
  for (const c of clusters) {
    const rep = ctx.findingById(c.representative);
    for (const id of c.members) {
      duplicates.set(id, c.representative);
      const member = ctx.findingById(id);
      if (rep && member && !belowVerifyFloor(rep, floor) && belowVerifyFloor(member, floor)) {
        member.floorBypassReason = clusterBypassReason(rep.id);
      }
    }
  }
  plan.duplicates = { ...plan.duplicates, ...Object.fromEntries(duplicates) };
  plan.clusters = [...(plan.clusters ?? []), ...clusters.filter((c) => c.members.length > 0)];
  plan.clustered = [...(plan.clustered ?? []), ...fresh.map((f) => f.id)];
  await markDuplicates(ctx, duplicates);
  await ctx.store.writeJson(file, plan);
  await ctx.persist();
  return plan;
}

/** The reports each representative's members add, for the rank order. */
function memberReports(plan: VerifyBatchPlan, ctx: RunContext): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, rep] of Object.entries(plan.duplicates)) {
    const member = ctx.findingById(id);
    out.set(rep, (out.get(rep) ?? 0) + 1 + (member?.alsoReportedBy.length ?? 0));
  }
  return out;
}

/** The pending representatives, most important first (`rankRepresentatives`). */
function rankedRepresentatives(
  ctx: RunContext,
  pending: readonly Finding[],
  plan: VerifyBatchPlan,
): Finding[] {
  return rankRepresentatives(
    pending.filter((f) => plan.duplicates[f.id] === undefined),
    memberReports(plan, ctx),
  );
}

/**
 * The stage's batches of representatives, saved before any call, so a
 * resumed stage keeps the same batches and call keys. Representatives the
 * plan doesn't batch yet get new batches, which go in rank order of their
 * most important finding.
 */
async function planBatchesFor(
  ctx: RunContext,
  pending: readonly Finding[],
  stageFile: string,
  plan: VerifyBatchPlan,
  thorough = false,
): Promise<VerifyBatchPlan> {
  const batched = new Set(plan.batches.flatMap((b) => b.ids));
  // At the thorough depth only P3 and nit representatives share a call.
  const fresh = rankedRepresentatives(ctx, pending, plan).filter(
    (f) => !batched.has(f.id) && (!thorough || batchesAtThorough(f)),
  );
  if (fresh.length === 0) return plan;
  const position = new Map(fresh.map((f, i) => [f.id, i]));
  const first = (b: VerifyBatch) => Math.min(...b.ids.map((id) => position.get(id) ?? Infinity));
  const batches = planVerifyBatches(fresh, {
    vendorFor: (f) =>
      chooseDisprover(reporterVendor(f), ctx.state.roles, {
        crossVendor: ctx.state.request.crossVendor,
        available: ctx.availableVendors,
        profile: ctx.state.profile,
      }),
    reporterFor: reporterVendor,
    tokensFor: (f) => estimateTokens(batchFindingBlock(f)),
  })
    // A batch of one saves nothing at the thorough depth, so that finding
    // gets its own call with the full disprover prompt.
    .filter((b) => !thorough || b.ids.length >= 2)
    .sort((a, b) => first(a) - first(b));
  if (batches.length === 0) return plan;
  plan.batches.push(...batches);
  await ctx.store.writeJson(planFile(stageFile), plan);
  return plan;
}

/**
 * Records on each cluster member its representative, so screens and exports
 * can fold it under the finding that decided its verdict.
 */
async function markDuplicates(
  ctx: RunContext,
  duplicates: ReadonlyMap<string, string>,
): Promise<void> {
  if (duplicates.size === 0) return;
  for (const [id, primaryId] of duplicates) {
    const finding = ctx.findingById(id);
    if (!finding || finding.duplicateOf === primaryId) continue;
    finding.duplicateOf = primaryId;
    await ctx.emit({
      type: "finding.changed",
      runId: ctx.state.id,
      finding: structuredClone(finding),
      previousVerdict: finding.verdict,
    });
  }
  const pairs = [...duplicates].map(([id, primaryId]) => `${id} into ${primaryId}`).join(", ");
  const count = duplicates.size;
  await addNotice(
    ctx,
    `The cluster step folded ${count} ${count === 1 ? "finding" : "findings"} into the cluster of a finding that reports the same flaw, so one disprover call checks each cluster: ${pairs}.`,
  );
}

/**
 * Gives each cluster member that no disprover answered its representative's
 * outcome. A representative with no verdict leaves its member pending, or
 * flagged like itself, and the next round looks again.
 */
async function followPrimaries(
  ctx: RunContext,
  duplicates: Readonly<Record<string, string>>,
  answered: ReadonlySet<string> = new Set(),
): Promise<VerifyResult[]> {
  const out: VerifyResult[] = [];
  for (const [id, primaryId] of Object.entries(duplicates)) {
    if (answered.has(id)) continue;
    const finding = ctx.findingById(id);
    const primary = ctx.findingById(primaryId);
    if (!finding || !primary || finding.verdict !== "pending") continue;
    // A member with its own intent question waits for a person's answer.
    if (primary.verdict !== "pending" && finding.intentQuestion !== undefined) continue;
    if (primary.verdict === "pending") {
      const copy =
        (primary.followUpReason && !finding.followUpReason) ||
        (primary.intentQuestion && !finding.intentQuestion);
      if (copy) {
        if (primary.followUpReason) finding.followUpReason ??= primary.followUpReason;
        if (primary.intentQuestion) finding.intentQuestion ??= primary.intentQuestion;
        await ctx.emit({
          type: "finding.changed",
          runId: ctx.state.id,
          finding: structuredClone(finding),
          previousVerdict: finding.verdict,
        });
      }
      continue;
    }
    const last = [...primary.history].reverse().find((h) => h.verdict === primary.verdict);
    if (!last || last.actor.kind !== "agent" || last.actor.role !== "disprover") continue;
    const evidence = `The same root cause as ${primary.id}: the disprover call for that finding gave no verdict for this finding, so it takes that finding's verdict. ${primary.evidence}`;
    const verdict = primary.verdict as "confirmed" | "disproved";
    // A member that takes its representative's verdict rests on the same evidence.
    const evidenceKind = evidenceKindOf(primary) ?? "reading";
    await ctx.setVerdict(finding, verdict, last.actor, evidence, {
      ...(primary.verification ? { verification: primary.verification } : {}),
      evidenceKind,
      introduced: primary.introduced,
    });
    out.push(
      asApplied(
        {
          findingId: id,
          vendor: last.actor.vendor as Vendor,
          model: last.actor.model ?? "",
          decision: {
            verdict,
            verification: primary.verification === "script" ? "script" : "code-reading",
            evidenceKind,
            introduced: primary.introduced,
            evidence,
          },
          tipRun: null,
          baseRun: null,
        },
        finding,
      ),
    );
  }
  return out;
}

/**
 * Return the applied verdict so stage records match the finding.
 */
function asApplied(result: VerifyResult, finding: Finding): VerifyResult {
  const d = result.decision;
  if (finding.verdict === d.verdict || finding.verdict === "pending") return result;
  const verdict = finding.verdict as VerifyResult["decision"]["verdict"];
  return {
    ...result,
    decision: {
      ...d,
      verdict,
      introduced: finding.introduced ?? null,
      evidence: finding.evidence,
    },
  };
}

/** The keys a representative's disprover call can have saved its answer under. */
function verifyCallKeys(plan: VerifyBatchPlan, id: string): string[] {
  const batch = plan.batches.find((b) => b.ids.includes(id));
  const bases = [...(batch ? [`verify-batch-${batchKey(batch.ids)}`] : []), `verify-${id}`];
  return bases.flatMap((key) => [key, `${key}-small`, `${key}-claude`]);
}

/** A representative's saved answer, with the call that gave it. */
async function savedAnswer(
  ctx: RunContext,
  plan: VerifyBatchPlan,
  id: string,
): Promise<{ key: string; outcome: AgentOutcome<unknown>; answer: VerifyOutput } | null> {
  const recorded = plan.answeredBy?.[id];
  const keys = [...(recorded ? [recorded] : []), ...verifyCallKeys(plan, id)];
  for (const key of keys) {
    const outcome = await ctx.savedCall<VerifyOutput | VerifyBatchOutput>(key);
    if (!outcome) continue;
    const output = outcome.output;
    const answer =
      "verdicts" in output ? output.verdicts.find((v) => v.id === id) : (output as VerifyOutput);
    if (answer) return { key, outcome, answer };
  }
  return null;
}

type MemberEntry = NonNullable<VerifyOutput["members"]>[number];

/**
 * The decision a disprover's entry for a cluster member gives, read as code
 * reading with the representative's `presentAtBase`. `null` for `differs`,
 * which leaves the member to be checked on its own.
 */
function memberEntryDecision(
  entry: MemberEntry,
  representative: VerifyOutput,
  toolErrors: readonly string[],
  noBase: boolean,
): ReturnType<typeof decideVerdict> | null {
  if (entry.verdict === "differs") return null;
  return decideVerdict(
    {
      verdict: entry.verdict,
      verification: "code-reading",
      evidence: entry.evidence,
      presentAtBase: representative.presentAtBase,
      script: null,
      ...(entry.question !== undefined ? { question: entry.question } : {}),
      ...(entry.severityChanges ? { severityChanges: entry.severityChanges } : {}),
    },
    null,
    null,
    toolErrors,
    noBase,
  );
}

/** A batch finding that an answer settled as a member of another entry. */
interface MemberAnswer {
  representative: string;
  decision: ReturnType<typeof decideVerdict>;
}

/**
 * The member entry that settles `id` in a batch answer, under another
 * entry: the first whose decision isn't `differs` or `unverified`. `null`
 * when none does, so the finding counts as left out.
 */
function memberAnswer(
  output: VerifyBatchOutput,
  id: string,
  toolErrors: readonly string[],
  noBase: boolean,
): MemberAnswer | null {
  for (const v of output.verdicts) {
    if (v.id === id) continue;
    for (const entry of v.members ?? []) {
      if (entry.id !== id) continue;
      const decision = memberEntryDecision(entry, v, toolErrors, noBase);
      if (decision && decision.verdict !== "unverified") {
        return { representative: v.id, decision };
      }
    }
  }
  return null;
}

/**
 * Applies the verdicts a representative's disprover call gave its cluster's
 * members, from the saved call, so a resumed stage applies them too. Each
 * verdict names the call. A member the disprover found to describe another
 * flaw, or couldn't judge, leaves the cluster to be checked on its own, and a
 * floor bypass that came from the cluster goes with it. A member the answer
 * leaves out isn't answered here, and takes its representative's verdict.
 */
async function memberVerdicts(
  ctx: RunContext,
  plan: VerifyBatchPlan,
  stageFile: string,
  apply: (finding: Finding, result: VerifyResult) => Promise<VerifyResult>,
  noBase: boolean,
): Promise<{ results: VerifyResult[]; split: Finding[]; answered: Set<string> }> {
  const results: VerifyResult[] = [];
  const split: Finding[] = [];
  const answered = new Set<string>();
  const saved = new Map<string, Awaited<ReturnType<typeof savedAnswer>>>();
  for (const [id, repId] of Object.entries(plan.duplicates)) {
    const member = ctx.findingById(id);
    if (!member || member.verdict !== "pending") continue;
    if (!saved.has(repId)) saved.set(repId, await savedAnswer(ctx, plan, repId));
    const found = saved.get(repId);
    const entry = found?.answer.members?.find((m) => m.id === id);
    if (!found || !entry) continue;
    answered.add(id);
    const decision = memberEntryDecision(
      entry,
      found.answer,
      found.outcome.toolErrors ?? [],
      noBase,
    );
    if (!decision || decision.verdict === "unverified") {
      delete plan.duplicates[id];
      plan.split = [...(plan.split ?? []), id];
      for (const c of plan.clusters ?? []) c.members = c.members.filter((m) => m !== id);
      delete member.duplicateOf;
      if (member.floorBypassReason === clusterBypassReason(repId)) delete member.floorBypassReason;
      await ctx.emit({
        type: "finding.changed",
        runId: ctx.state.id,
        finding: structuredClone(member),
        previousVerdict: member.verdict,
      });
      split.push(member);
      continue;
    }
    const evidence = `The disprover call \`${found.key}\` for ${repId} checked this finding as another report in its cluster. ${decision.evidence}`;
    results.push(
      await apply(member, {
        findingId: id,
        vendor: found.outcome.vendor,
        model: found.outcome.model,
        decision: { ...decision, evidence },
        tipRun: null,
        baseRun: null,
      }),
    );
  }
  if (split.length > 0) {
    await ctx.store.writeJson(planFile(stageFile), plan);
    await ctx.persist();
    const ids = split.map((f) => f.id).join(", ");
    await addNotice(
      ctx,
      `A disprover found that ${ids} ${split.length === 1 ? "doesn't report" : "don't report"} the same flaw as ${split.length === 1 ? "its cluster" : "their clusters"}, or couldn't tell, so each is checked on its own.`,
    );
  }
  return { results, split, answered };
}

/**
 * Verifies every pending finding at or above the verification floor with a
 * disprover from another vendor. The rest stay pending and labeled.
 */
/**
 * The pending findings a verify stage sends to disprovers: at or above the
 * verification floor, and not waiting for a person.
 */
export async function verifyCandidates(ctx: RunContext): Promise<Finding[]> {
  await syncFloorLabels(ctx);
  return ctx.findings.filter(
    (f) => f.verdict === "pending" && f.unverifiedReason === undefined && !waitsForPerson(f),
  );
}

export async function verifyPending(ctx: RunContext, stageFile: string): Promise<VerifyResult[]> {
  const plan = await planClusters(ctx, stageFile);
  const pending = await verifyCandidates(ctx);
  /** The pending reports in a representative's cluster, which its disprover answers one by one. */
  const membersOf = (f: Finding): Finding[] =>
    Object.entries(plan.duplicates).flatMap(([id, rep]) => {
      const member = rep === f.id ? ctx.findingById(id) : undefined;
      return member?.verdict === "pending" ? [member] : [];
    });
  // Saves are chained, so parallel calls never write the plan at once.
  let saving = Promise.resolve();
  /** Records the key of the call that answered `ids`, before their verdicts apply. */
  const answeredBy = (ids: readonly string[]) => (key: string) => {
    plan.answeredBy = { ...plan.answeredBy, ...Object.fromEntries(ids.map((id) => [id, key])) };
    saving = saving.then(() => ctx.store.writeJson(planFile(stageFile), plan));
    return saving;
  };
  const reviewRange = await ctx.ensureReviewRange();
  const repoPath = pending.length > 0 ? await readOnlyRepo(ctx) : ctx.state.request.repoPath;
  const base = reviewRange.branchPointCheckout;
  const baseWorktree = base ? { ensure: () => ctx.verificationCheckout.ensure(base) } : null;
  const groups = await roundGroups(ctx);
  const verificationRange = {
    ...reviewRange.promptRange,
    repoPath,
    baseSha: base?.commit ?? "",
    wholeProject: !base,
  };
  // Resolved before any disprover call, so a launcher that can't run the
  // scripts fails the stage before anything runs as the engine's user.
  const work = pending.length > 0 ? await reviewUser(ctx) : null;
  const scratch = work?.scratchArea(
    (name) => ctx.store.scratchDir(name),
    (name, refused) =>
      ctx.deps.log?.warn("The engine left files of a scratch folder out of the run record", {
        runId: ctx.state.id,
        scratch: name,
        refused: refused
          .slice(0, 20)
          .map((r) => `${r.path || "."}: ${r.reason}`)
          .join("; ")
          .slice(0, 2000),
      }),
  );
  const environment =
    pending.length > 0
      ? await disproverEnvironment(ctx, repoPath, reviewRange.tipCheckout, base, baseWorktree)
      : undefined;
  const deps = (id: string) => ({
    runner: work ? work.commands : ctx.deps.runner,
    ...(scratch ? { scratch } : {}),
    range: verificationRange,
    intent: ctx.state.request.intent,
    policy: ctx.policy,
    baseWorktree,
    signal: ctx.signal,
    ...(environment ? { environment } : {}),
    inScriptCheckout: <T>(side: "tip" | "base", fn: (dir: string) => Promise<T>) => {
      const state = side === "tip" ? reviewRange.tipCheckout : base;
      if (!state) throw new Error("This review range has no branch point.");
      return inScriptCheckout(ctx, `${id}-${side}`, side, state, fn);
    },
  });
  /** Records why nothing can check this finding, so it waits for a person, and the run goes on. */
  const flag = async (finding: Finding, error: RefusalFallbackFailed): Promise<null> => {
    finding.followUpReason = error.reasons.join(" ").slice(0, 2000);
    await addNotice(ctx, `Finding ${finding.id} needs follow-up: no vendor would check it.`);
    await ctx.emit({
      type: "finding.changed",
      runId: ctx.state.id,
      finding: structuredClone(finding),
      previousVerdict: finding.verdict,
    });
    return null;
  };
  const apply = async (finding: Finding, result: VerifyResult): Promise<VerifyResult> => {
    // A saved verifier result can predate verdict retirement.
    if ((result.decision.verdict as string) === "pre-existing") {
      finding.history.push({
        time: ctx.nowIso(),
        verdict: "pre-existing",
        actor: { kind: "agent", vendor: result.vendor, role: "disprover" },
        evidence: result.decision.evidence,
      });
      result = {
        ...result,
        decision: { ...result.decision, verdict: "confirmed", introduced: false },
      };
    }
    const d = result.decision;
    const actor = {
      kind: "agent" as const,
      vendor: result.vendor,
      model: result.model,
      role: "disprover",
    };
    if (d.verdict === "unverified") {
      // The finding stays pending: the run can't stop clean, and the next
      // round verifies it again.
      ctx.deps.log?.warn("A disprover couldn't verify a finding; it stays pending", {
        runId: ctx.state.id,
        findingId: finding.id,
        vendor: result.vendor,
        evidence: d.evidence.slice(0, 500),
      });
    } else if (d.verdict === "intent_question") {
      // The code and its own tests agree, and a higher source of intent
      // says otherwise: a person decides, so the finding stays pending
      // without holding the run open, and no disprover checks it again.
      const severity = disproverSeverity(finding, d);
      const question = d.question ?? "";
      await ctx.setVerdict(
        finding,
        "pending",
        actor,
        [`Intent question: ${question}`, d.evidence, ...severity.notes].join("\n").trim(),
        { intentQuestion: question, ...severity.patch },
        severity.change ? { severityChange: severity.change } : {},
      );
    } else {
      const severity =
        d.verdict === "confirmed" ? disproverSeverity(finding, d) : { patch: {}, notes: [] };
      const change = "change" in severity ? severity.change : undefined;
      await ctx.setVerdict(
        finding,
        d.verdict,
        actor,
        [d.evidence, ...severity.notes].join("\n"),
        {
          verification: d.verification,
          evidenceKind: d.evidenceKind,
          introduced: d.introduced,
          ...severity.patch,
        },
        change ? { severityChange: change } : {},
      );
    }
    return asApplied(result, finding);
  };
  /** Checks one finding in its own call. */
  const verifyOne = async (finding: Finding): Promise<VerifyResult | null> => {
    const vendor = chooseDisprover(reporterVendor(finding), ctx.state.roles, {
      crossVendor: ctx.state.request.crossVendor,
      available: ctx.availableVendors,
      profile: ctx.state.profile,
    });
    let result: VerifyResult | null;
    try {
      result = await verifyFinding(finding, vendor, {
        ...deps(finding.id),
        related: relatedFindings([finding], ctx.findings),
        intent: ctx.state.request.intent,
        members: membersOf(finding),
        ...(runDepth(ctx.state.request) === "standard" ? { standard: true } : {}),
        scratchDirFor: (id) => ctx.store.scratchDir(id),
        timeoutMs: ctx.timeouts.disprover,
        callDisprover: async (v, f, request) => {
          const tier = callTier(ctx, "disprover", groups, f.file ? [f.file] : []);
          const out = await callWithRefusalFallback<VerifyOutput>(
            ctx,
            {
              key: `verify-${f.id}`,
              role: "disprover",
              vendor: v,
              method: "verify",
              request,
              groupId: f.groupId,
              estimateTokens: estimateTokens(request.prompt) + 6000,
              allowFallback: true,
              ...(tier ? { tier } : {}),
              ...(ctx.state.request.crossVendor ? { avoid: avoidFor(f) } : {}),
            },
            `finding ${f.id}`,
            answeredBy([f.id]),
          );
          return {
            vendor: out.vendor,
            model: out.model,
            output: out.output,
            sessionId: out.sessionId,
            ...(out.toolErrors ? { toolErrors: out.toolErrors } : {}),
          };
        },
        // The follow-up resumes the session with the vendor that holds it. A
        // follow-up that fails leaves the first answer, which already stands.
        continueDisprover: async (v, f, request) => {
          const tier = callTier(ctx, "disprover", groups, f.file ? [f.file] : []);
          try {
            const out = await ctx.callAgent<VerifyOutput>({
              key: `verify-${f.id}-script`,
              role: "disprover",
              vendor: v,
              method: "verify",
              request,
              groupId: f.groupId,
              estimateTokens: estimateTokens(request.prompt) + 4000,
              allowFallback: false,
              pinVendor: true,
              ...(tier ? { tier } : {}),
            });
            return {
              vendor: out.vendor,
              model: out.model,
              output: out.output,
              ...(out.toolErrors ? { toolErrors: out.toolErrors } : {}),
            };
          } catch (error) {
            if (!(error instanceof AgentFailed) && !(error instanceof SafetyRefused)) throw error;
            ctx.deps.log?.warn("A disprover's script follow-up failed; its first answer stands", {
              runId: ctx.state.id,
              findingId: f.id,
              error: (error as Error).message.slice(0, 500),
            });
            return null;
          }
        },
      });
    } catch (error) {
      if (!(error instanceof RefusalFallbackFailed)) throw error;
      return flag(finding, error);
    }
    return result ? apply(finding, result) : null;
  };
  /** Checks a batch's findings that are still open in one call, under a key that outlives a restart. */
  const verifyBatch = async (
    batch: VerifyBatch,
  ): Promise<{ results: Array<VerifyResult | null>; retryAlone: Finding[] }> => {
    const findings = batch.ids.flatMap((id) => {
      const f = ctx.findingById(id);
      return f && pending.includes(f) ? [f] : [];
    });
    const first = findings[0];
    if (!first) return { results: [], retryAlone: [] };
    // The key names the batch as planned, so a saved call still answers when
    // some of its verdicts were applied before a restart.
    const key = `verify-batch-${batchKey(batch.ids)}`;
    const scratchName = `batch-${batchKey(batch.ids)}`;
    let scratchDir: string;
    if (scratch) scratchDir = await scratch.prepare(scratchName);
    else {
      scratchDir = ctx.store.scratchDir(scratchName);
      await mkdir(scratchDir, { recursive: true });
    }
    const baseDir = (await baseWorktree?.ensure()) ?? null;
    const files = [...new Set(findings.flatMap((f) => (f.file ? [f.file] : [])))];
    const prompt = batchDisproverPrompt({
      range: verificationRange,
      intent: ctx.state.request.intent,
      ...(environment ? { environment } : {}),
      findings,
      related: relatedFindings(findings, ctx.findings),
      members: new Map(findings.map((f) => [f.id, membersOf(f)])),
      scratchDir,
      baseWorktree: baseDir,
      policySection: policyPromptSection(ctx.policy, files.length > 0 ? files : undefined),
    });
    const tier = callTier(ctx, "disprover", groups, files);
    const growth = Math.min(BATCH_TIMEOUT_FACTOR, 1 + (findings.length - 1) / 4);
    const request = {
      prompt,
      repoPath,
      ...(baseDir ? { extraDirs: [baseDir] } : {}),
      scratchDir,
      shellCommands: disproverShellCommands(scratchDir, environment),
      ...(environment?.readDirs?.length ? { readDirs: [...environment.readDirs] } : {}),
      toolPolicy: "read-only" as const,
      timeoutMs: Math.round(ctx.timeouts.disprover * growth),
      effort: batchEffort(findings.length),
    };
    let out: AgentOutcome<VerifyBatchOutput>;
    try {
      out = await callWithRefusalFallback<VerifyBatchOutput>(
        ctx,
        {
          key,
          role: "disprover",
          vendor: chooseDisprover(reporterVendor(first), ctx.state.roles, {
            crossVendor: ctx.state.request.crossVendor,
            available: ctx.availableVendors,
            profile: ctx.state.profile,
          }),
          method: "verifyBatch",
          request,
          groupId: batch.groupId,
          estimateTokens: estimateTokens(prompt) + 6000 * growth,
          allowFallback: true,
          ...(tier ? { tier } : {}),
          ...(ctx.state.request.crossVendor ? { avoid: avoidFor(first) } : {}),
        },
        `the findings ${findings.map((f) => f.id).join(", ")}`,
        answeredBy(findings.map((f) => f.id)),
      );
    } catch (error) {
      if (!(error instanceof RefusalFallbackFailed)) throw error;
      // One finding must not flag its whole group, so each one tries alone
      // before anything is flagged. The caller runs them after this batch
      // frees its slot, so they share the stage's concurrency.
      if (findings.length === 1) return { results: [await flag(first, error)], retryAlone: [] };
      return { results: [], retryAlone: findings };
    }
    type Answer =
      | { out: AgentOutcome<VerifyBatchOutput>; verdict: VerifyBatchOutput["verdicts"][number] }
      | { out: AgentOutcome<VerifyBatchOutput>; member: MemberAnswer };
    const answers = new Map<string, Answer>();
    /**
     * Keeps the first answer for each finding: its own entry, else a member
     * entry under another entry that settles it. Returns the findings still
     * without one.
     */
    const take = (from: AgentOutcome<VerifyBatchOutput>): Finding[] => {
      for (const finding of findings) {
        const verdict = from.output.verdicts.find((v) => v.id === finding.id);
        if (verdict && !answers.has(finding.id)) answers.set(finding.id, { out: from, verdict });
      }
      for (const finding of findings) {
        if (answers.has(finding.id)) continue;
        const member = memberAnswer(from.output, finding.id, from.toolErrors ?? [], base === null);
        if (member) answers.set(finding.id, { out: from, member });
      }
      return findings.filter((f) => !answers.has(f.id));
    };
    let missing = take(out);
    // An answer that leaves findings out is asked once more in its session,
    // which has read their code. What it still leaves out is checked alone.
    if (missing.length > 0 && out.sessionId) {
      const ids = missing.map((f) => f.id);
      const followUp = missingVerdictsPrompt(ids, "verify");
      const followKey = `${key}-missing`;
      try {
        const next = await ctx.callAgent<VerifyBatchOutput>({
          key: followKey,
          role: "disprover",
          vendor: out.vendor,
          method: "verifyBatch",
          request: {
            ...request,
            prompt: followUp,
            sessionId: out.sessionId,
            ...(out.accountFolder !== undefined ? { sessionFolder: out.accountFolder } : {}),
          },
          groupId: batch.groupId,
          estimateTokens: estimateTokens(followUp) + 4000,
          allowFallback: false,
          pinVendor: true,
          ...(tier ? { tier } : {}),
        });
        missing = take(next);
        const answered = ids.filter((id) => answers.get(id)?.out === next);
        if (answered.length > 0) await answeredBy(answered)(followKey);
      } catch (error) {
        if (!(error instanceof AgentFailed) && !(error instanceof SafetyRefused)) throw error;
        ctx.deps.log?.warn("A disprover's follow-up for left-out verdicts failed", {
          runId: ctx.state.id,
          findingIds: ids.join(", "),
          error: (error as Error).message.slice(0, 500),
        });
      }
    }
    for (const finding of missing) {
      ctx.deps.log?.warn("A disprover gave no verdict for a finding; it is checked alone", {
        runId: ctx.state.id,
        findingId: finding.id,
        vendor: out.vendor,
      });
    }
    const results: Array<VerifyResult | null> = [];
    for (const finding of findings) {
      const answer = answers.get(finding.id);
      if (!answer) continue;
      if ("member" in answer) {
        const { representative, decision } = answer.member;
        const callKey = plan.answeredBy?.[finding.id] ?? key;
        const evidence = `The disprover call \`${callKey}\` for ${representative} checked this finding as another report in its cluster. ${decision.evidence}`;
        results.push(
          await apply(finding, {
            findingId: finding.id,
            vendor: answer.out.vendor,
            model: answer.out.model,
            decision: { ...decision, evidence },
            tipRun: null,
            baseRun: null,
          }),
        );
        continue;
      }
      const { id: _id, ...output } = answer.verdict;
      const result = await judgeAnswer(
        finding,
        {
          vendor: answer.out.vendor,
          model: answer.out.model,
          output,
          ...(answer.out.toolErrors ? { toolErrors: answer.out.toolErrors } : {}),
        },
        scratchDir,
        deps(finding.id),
      );
      results.push(await apply(finding, result));
    }
    await scratch?.keep(scratchName);
    return { results, retryAlone: missing };
  };
  /**
   * Runs one batch, then alone each finding of the batch that every vendor
   * refused, or that the batch's answer and its follow-up left out.
   */
  const runBatch = async (
    batch: VerifyBatch,
    slot: <R>(task: () => Promise<R>) => Promise<R>,
  ): Promise<Array<VerifyResult | null>> => {
    const out = await slot(() => verifyBatch(batch));
    const alone = await Promise.all(out.retryAlone.map((f) => slot(() => verifyOne(f))));
    return [...out.results, ...alone];
  };
  /**
   * Verifies `candidates` that are representatives: at the standard depth in
   * the plan's batches, limited to batches that hold one of `only` when given.
   * At the thorough depth, with the `batchVerify` yield rule, a group's P3
   * and nit representatives share batches of two or more and the rest get a
   * call each; without it, each gets a call. Calls start most important first.
   */
  const pass = async (
    candidates: readonly Finding[],
    only?: ReadonlySet<string>,
  ): Promise<Array<VerifyResult | null>> => {
    if (runDepth(ctx.state.request) === "thorough" && yieldRules(ctx.state.request).batchVerify) {
      await planBatchesFor(ctx, candidates, stageFile, plan, true);
      const slot = slotLimiter(ctx.state.request.concurrency ?? VERIFY_CONCURRENCY);
      const batchOf = new Map(plan.batches.flatMap((b) => b.ids.map((id) => [id, b] as const)));
      const started = new Set<VerifyBatch>();
      const work: Array<Promise<Array<VerifyResult | null>>> = [];
      for (const f of rankedRepresentatives(ctx, candidates, plan)) {
        const batch = batchOf.get(f.id);
        if (!batch) work.push(slot(() => verifyOne(f)).then((r) => [r]));
        else if (!started.has(batch)) {
          started.add(batch);
          work.push(runBatch(batch, slot));
        }
      }
      return (await Promise.all(work)).flat();
    }
    if (runDepth(ctx.state.request) === "standard") {
      await planBatchesFor(ctx, candidates, stageFile, plan);
      const slot = slotLimiter(ctx.state.request.concurrency ?? VERIFY_CONCURRENCY);
      const batches = only
        ? plan.batches.filter((b) => b.ids.some((id) => only.has(id)))
        : plan.batches;
      const perBatch = await Promise.all(batches.map((batch) => runBatch(batch, slot)));
      return perBatch.flat();
    }
    return mapLimit(
      rankedRepresentatives(ctx, candidates, plan),
      ctx.state.request.concurrency ?? VERIFY_CONCURRENCY,
      verifyOne,
    );
  };
  const results: Array<VerifyResult | null> = await pass(pending);
  const members = await memberVerdicts(ctx, plan, stageFile, apply, base === null);
  results.push(...members.results);
  if (members.split.length > 0) {
    // A split member is a representative of its own now, checked in rank order.
    await syncFloorLabels(ctx);
    const again = members.split.filter(
      (f) =>
        f.verdict === "pending" &&
        f.unverifiedReason === undefined &&
        f.followUpReason === undefined,
    );
    results.push(...(await pass(again, new Set(again.map((f) => f.id)))));
  }
  results.push(...(await followPrimaries(ctx, plan.duplicates, members.answered)));
  const done = results.filter((r): r is VerifyResult => r !== null);
  // A resumed stage verifies only what is still pending, so the results
  // from before the restart are kept in the stage file.
  const earlier = (await ctx.store.readJson<VerifyResult[]>(stageFile)) ?? [];
  const redone = new Set(done.map((r) => r.findingId));
  await ctx.store.writeJson(stageFile, [
    ...earlier.filter((r) => !redone.has(r.findingId)),
    ...done,
  ]);
  const confirmed = done.filter((r) => r.decision.verdict === "confirmed").length;
  await ctx.handoff(
    { stage: "verify", role: "disprover" },
    { stage: "fix", vendor: ctx.state.roles.fixer, role: "fixer" },
    "findings",
    confirmed,
    stageFile,
  );
  return done;
}

/**
 * Gives each pending cluster member below the floor the verdict a triage
 * call gave its representative, naming the representative. A member whose
 * representative triage didn't select stays pending and labeled, like it.
 */
async function followTriage(ctx: RunContext): Promise<void> {
  for (const member of ctx.findings) {
    if (member.verdict !== "pending" || member.duplicateOf === undefined) continue;
    const rep = ctx.findingById(member.duplicateOf);
    if (!rep || rep.verdict !== "confirmed" || rep.floorBypassReason !== TRIAGE_REASON) continue;
    const last = [...rep.history].reverse().find((h) => h.verdict === "confirmed");
    if (!last) continue;
    member.floorBypassReason = `It reports the same flaw as ${rep.id}, which a triage call selected as real and worth fixing.`;
    await ctx.setVerdict(
      member,
      "confirmed",
      last.actor,
      `The triage call that selected ${rep.id}, which reports the same flaw, decided this finding. ${rep.evidence}`,
      { verification: "code-reading", introduced: member.introduced },
    );
  }
}

/** The recorded reason a selected finding passes the verification floor. */
const TRIAGE_REASON = "A triage call selected it as real and worth fixing.";

/**
 * The recorded reason a finding that triage confirmed as a nit passes the
 * verification floor. It differs from `TRIAGE_REASON`, so the finding doesn't
 * count as selected and its cluster members don't follow it to the fixer.
 */
const TRIAGE_NIT_REASON =
  "A triage call confirmed it as real but not worth fixing, so it lowered it to nit.";

/**
 * The recorded reason a finding reported as a nit, which triage confirmed,
 * passes the verification floor. Like `TRIAGE_NIT_REASON`, it differs from
 * `TRIAGE_REASON`, so the nit doesn't count as selected for the fixer and its
 * cluster members don't follow it there.
 */
const TRIAGE_NIT_KEPT_REASON = "A triage call confirmed it as a real nit.";

/**
 * A triage call of the sweep stage. `triage` reads the findings below the
 * floor before the sweep, so a P3 product bug it confirms can seed the
 * sweep; `triage-sweep` reads the ones the sweep created. The pass names the
 * plan file, the call keys, and the disprover stage file. Both keys start
 * with `triage-`, so the coverage statement counts both as triage calls.
 */
export type TriagePass = "triage" | "triage-sweep";

/** True for a finding that a triage call confirmed as a nit (`confirmAsNit()`). */
function triageConfirmedNit(f: Pick<Finding, "floorBypassReason">): boolean {
  return (
    f.floorBypassReason === TRIAGE_NIT_REASON || f.floorBypassReason === TRIAGE_NIT_KEPT_REASON
  );
}

/**
 * Confirms a finding at `nit` severity after a triage call read its code.
 * `not_worth_fixing`: the call declined it as `not_worth_fixing`, which
 * concedes that the failure occurs, so it is a confirmation with a severity
 * judgment, not a disproof: whether a real flaw is worth fixing is the
 * owner's call. `selected`: the call selected a finding reported as a nit.
 * Like a selected finding, it records `floorBypassReason`, but with a
 * different reason, so it doesn't count as sent to the fixer. As a nit, it
 * never goes to the fixer. A finding lowered from a higher severity records
 * the severity change in its history entry; a finding that was already a nit
 * records none. The evidence says why, followed by the call's own evidence.
 */
async function confirmAsNit(
  ctx: RunContext,
  finding: Finding,
  actor: Actor,
  evidence: string,
  how: "not_worth_fixing" | "selected",
): Promise<void> {
  const from = finding.severity;
  const reason =
    how === "selected"
      ? "A triage call selected it as real. As a nit, it is confirmed as a nit and doesn't go to the fixer."
      : from === "nit"
        ? "A triage call confirmed it as a nit: it conceded that the failure occurs, but judged that it costs too little to fix."
        : `A triage call lowered it from ${from} to nit: it conceded that the failure occurs, but judged that it costs too little to fix, so the engine confirms it as a nit.`;
  delete finding.triageDecline;
  await ctx.setVerdict(
    finding,
    "confirmed",
    actor,
    `${reason} ${evidence}`.trim(),
    {
      severity: "nit",
      floorBypassReason: from === "nit" ? TRIAGE_NIT_KEPT_REASON : TRIAGE_NIT_REASON,
      verification: "code-reading",
      introduced: finding.introduced,
    },
    from === "nit" ? {} : { severityChange: { from, to: "nit", fields: [] } },
  );
}

/** Why a disprover checks a finding that a triage call declined. */
const TRIAGE_ROUTED_REASON =
  "A triage call declined it as unable to happen, but its evidence says the failure can happen, so a disprover checks it.";

/**
 * Has a disprover check each decline that a triage call routed to one and
 * that no disprover checked yet, such as after a stop during the check:
 * the finding is triaged then, so no later triage call routes it again.
 */
async function verifyRouted(ctx: RunContext, pass: TriagePass): Promise<void> {
  const waiting = ctx.findings.some(
    (f) => f.verdict === "pending" && f.floorBypassReason === TRIAGE_ROUTED_REASON,
  );
  if (waiting) await verifyPending(ctx, ctx.store.roundFile(ctx.round, `${pass}-verify`));
}

/**
 * Asks one read-only call which unchecked P3 findings and nits below the
 * floor are real, and which P3 findings are worth fixing. A selected P3
 * finding becomes confirmed and goes to the fixer; a selected nit becomes a
 * confirmed nit (`confirmAsNit()`), which never goes to the fixer. A decline
 * that holds stays pending, labeled `triage_declined` with its basis; one
 * that wouldn't hold as a disproof goes to a disprover in the same stage. A
 * real failure that the call judges not worth fixing becomes a confirmed nit
 * (`confirmAsNit()`). The rest stay pending and labeled. `standard` runs do
 * this when they fix, and read-only `standard` runs under the checklist
 * finder template, whose reviewers report P3 findings. Every `lean` thorough
 * run does this too: its reviewers report every severity. A failed call
 * leaves the labels and the run as they were. Returns the number of P3
 * findings selected.
 *
 * The sweep stage calls it twice in one round (`TriagePass`). Each pass
 * reads only the findings that no triage call read yet (`triaged`), and
 * saves its own plan, call keys, disprover stage file, and notice, so the
 * second pass never reuses the first pass's plan or counts its findings.
 */
export async function triageBelowFloor(
  ctx: RunContext,
  pass: TriagePass = "triage",
): Promise<number> {
  const request = ctx.state.request;
  if (!isLeanThorough(request)) {
    if (runDepth(request) !== "standard") return 0;
    if (request.readOnly && finderTemplate(request) !== "checklist") return 0;
  }
  const triaged = new Set(ctx.eng.triaged);
  // A cluster member follows its representative's triage, so the call reads
  // only representatives.
  const candidates = belowFloorPending(ctx).filter(
    (f) =>
      (f.severity === "P3" || f.severity === "nit") &&
      !isExternal(f) &&
      !waitsForPerson(f) &&
      !triaged.has(f.id) &&
      (f.duplicateOf === undefined || !ctx.findingById(f.duplicateOf)),
  );
  if (candidates.length === 0) {
    await verifyRouted(ctx, pass);
    return 0;
  }
  // Saved before any call, so a resumed stage keeps the same call keys.
  const file = ctx.store.roundFile(ctx.round, pass);
  // `nits` keeps the findings reported as nits, since triage can lower a P3
  // finding to nit before the notice counts them.
  const plan = (await ctx.store.readJson<{ batches: string[][]; nits?: string[] }>(file)) ?? {
    batches: [],
  };
  const planned = new Set(plan.batches.flat());
  // The first pass leaves this round's sweep findings to the second pass,
  // even when a stage resumed after a crash in the second pass finds them
  // unasked. It keeps those that its saved plan holds: an older engine
  // triaged once, after the sweep, under the first pass's name.
  const unasked =
    pass === "triage"
      ? candidates.filter(
          (f) => planned.has(f.id) || !(f.origin === "sweep" && f.round === ctx.round),
        )
      : candidates;
  if (unasked.length === 0) return 0;
  const fresh = unasked.filter((f) => !planned.has(f.id));
  if (fresh.length > 0) {
    plan.batches.push(
      ...planTriageBatches(fresh, (f) => estimateTokens(triageLine(f))).map((part) =>
        part.map((f) => f.id),
      ),
    );
    plan.nits = [
      ...(plan.nits ?? []),
      ...fresh.filter((f) => f.severity === "nit").map((f) => f.id),
    ];
    await ctx.store.writeJson(file, plan);
  }
  const nitIds = new Set(plan.nits ?? []);
  const repoPath = await readOnlyRepo(ctx);
  const open = new Set(unasked.map((f) => f.id));
  const range = await ctx.range(repoPath);
  const tier = ctx.state.request.modelTier
    ? { tier: { tier: "medium" as const, reason: "A P3 triage call", fixed: true } }
    : {};
  /** A triage call for `findings` under `key`, moved on a safety refusal. */
  const ask = (key: string, findings: readonly Finding[]) => {
    const prompt = triagePrompt({ range, findings, intent: ctx.state.request.intent });
    return callWithRefusalFallback<VerifyBatchOutput>(
      ctx,
      {
        key,
        role: "disprover",
        vendor: chooseDisprover(null, ctx.state.roles, {
          crossVendor: true,
          available: ctx.availableVendors,
          profile: ctx.state.profile,
        }),
        method: "verifyBatch",
        request: {
          prompt,
          repoPath,
          toolPolicy: "read-only",
          timeoutMs: ctx.timeouts.disprover,
          effort: "medium",
        },
        groupId: null,
        estimateTokens: estimateTokens(prompt) + 6000,
        allowFallback: true,
        ...tier,
      },
      "the P3 triage",
    );
  };
  const answered = new Set<string>();
  const reviewRange = await ctx.ensureReviewRange();
  const base = reviewRange.branchPointCheckout;
  /**
   * The decision a decline or an intent question gets under the disprover's
   * rules: a disproof that rules the behavior intended needs a citation the
   * engine finds in its source, or it becomes an intent question. The base
   * checkout is made only for a citation that names code at the base or an ADR.
   */
  const judgeDecline = async (output: VerifyOutput) => {
    let design: { problem: string | null } | undefined;
    if (claimsByDesign(output)) {
      const needsBase =
        output.designCitation !== undefined && output.designCitation.source !== "intent";
      const baseDir =
        needsBase && base ? await ctx.verificationCheckout.ensure(base).catch(() => null) : null;
      design = {
        problem: await checkDesignCitation(output, {
          intent: ctx.state.request.intent,
          tipDir: repoPath,
          baseDir,
        }),
      };
    }
    return decideVerdict(output, null, null, [], base === null, design ? { design } : {});
  };
  /** The findings this call sent to a disprover. */
  /**
   * Applies an answer's selections, declines, and intent questions; returns
   * the findings it has no entry for. A finding the answer covers as a
   * member of another entry, selected, declined, or asked about, is answered
   * by that member entry. A decline that a disprover's answer couldn't make,
   * such as one that rules the behavior intended without a checked citation,
   * waits for a person as an intent question, as it would after a disprover.
   * A decline that holds stays pending, labeled with its basis
   * (`triageDecline`). A `not_worth_fixing` decline concedes that the
   * failure occurs, so it isn't a decline: with evidence, it confirms the
   * finding as a nit (`confirmAsNit()`). One that says the failure can't
   * happen while its evidence concedes it can (`concedesFailure()`) isn't a
   * disproof, so it goes to a disprover, as a finding above the floor does.
   */
  const apply = async (
    out: AgentOutcome<VerifyBatchOutput>,
    findings: readonly Finding[],
  ): Promise<Finding[]> => {
    const actor = {
      kind: "agent" as const,
      vendor: out.vendor,
      model: out.model,
      role: "disprover",
    };
    const memberOf = (id: string) => {
      for (const v of out.output.verdicts) {
        if (v.id === id) continue;
        const entry = (v.members ?? []).find(
          (m) =>
            m.id === id &&
            (m.verdict === "confirmed" ||
              m.verdict === "disproved" ||
              m.verdict === "intent_question"),
        );
        if (entry) return { entry, representative: v };
      }
      return undefined;
    };
    for (const finding of findings) {
      const own = out.output.verdicts.find((v) => v.id === finding.id);
      const member = own ? undefined : memberOf(finding.id);
      const answer = own ?? member?.entry;
      if (!answer) continue;
      answered.add(finding.id);
      if (answer.verdict === "confirmed") {
        if (answer.evidence.trim() === "") continue;
        if (finding.severity === "nit") {
          // A nit never goes to the fixer, so selecting one confirms it as a nit.
          await confirmAsNit(ctx, finding, actor, answer.evidence.trim(), "selected");
          continue;
        }
        finding.floorBypassReason = TRIAGE_REASON;
        await ctx.setVerdict(finding, "confirmed", actor, answer.evidence, {
          verification: "code-reading",
          introduced: finding.introduced,
        });
        continue;
      }
      if (answer.verdict === "unverified" || answer.verdict === "differs") continue;
      // A member entry's decline has no basis of its own; its words decide it.
      const declined: VerifyOutput =
        own ??
        ({
          verdict: answer.verdict,
          verification: "code-reading",
          evidence: answer.evidence,
          presentAtBase: false,
          script: null,
          ...(answer.question !== undefined ? { question: answer.question } : {}),
        } satisfies VerifyOutput);
      if (declined.verdict === "disproved" && declined.disproofBasis === "not_worth_fixing") {
        // A decline with no evidence, or one that admits it didn't check,
        // leaves the finding labeled as unread, as before.
        if (disproofProblem(declined, [])) continue;
        await confirmAsNit(ctx, finding, actor, declined.evidence.trim(), "not_worth_fixing");
        continue;
      }
      const decision = own
        ? await judgeDecline(own)
        : member
          ? memberEntryDecision(member.entry, member.representative, [], base === null)
          : null;
      if (decision?.verdict === "intent_question") {
        const question = decision.question ?? "";
        await ctx.setVerdict(
          finding,
          "pending",
          actor,
          [`Intent question: ${question}`, decision.evidence].join("\n").trim(),
          { intentQuestion: question },
        );
        continue;
      }
      if (declined.verdict !== "disproved") continue;
      const evidence = declined.evidence.trim();
      if (decision?.verdict === "disproved") {
        const basis =
          declined.disproofBasis ?? (claimsByDesign(declined) ? "by_design" : "cannot_happen");
        await ctx.setVerdict(
          finding,
          "pending",
          actor,
          `${triageDeclineText({ basis })}. ${evidence}`.trim(),
          { triageDecline: { basis, evidence } },
        );
        continue;
      }
      // A decline with no evidence, or one that admits it didn't check,
      // leaves the finding labeled as unread, as before.
      if (!concedesFailure(declined)) continue;
      const reason = TRIAGE_ROUTED_REASON;
      delete finding.triageDecline;
      await ctx.setVerdict(finding, "pending", actor, `${reason} ${evidence}`.trim(), {
        floorBypassReason: reason,
      });
    }
    return findings.filter((f) => !answered.has(f.id));
  };
  /** Logs a triage call that failed, and rethrows any other error. */
  const failed = (error: unknown): void => {
    if (
      !(error instanceof AgentFailed) &&
      !(error instanceof SafetyRefused) &&
      !(error instanceof RefusalFallbackFailed) &&
      !(error instanceof RoleDenied)
    ) {
      throw error;
    }
    ctx.deps.log?.warn("A P3 triage call failed; its findings stay labeled", {
      runId: ctx.state.id,
      error: (error as Error).message.slice(0, 500),
    });
  };
  const leftOut: Finding[] = [];
  for (const ids of plan.batches) {
    const findings = ids.flatMap((id) => {
      const f = ctx.findingById(id);
      return f && open.has(id) ? [f] : [];
    });
    if (findings.length === 0) continue;
    const key = `${pass}-${batchKey(ids)}`;
    let out: AgentOutcome<VerifyBatchOutput>;
    try {
      out = await ask(key, findings);
    } catch (error) {
      failed(error);
      continue;
    }
    let missing = await apply(out, findings);
    // An answer that leaves findings out is asked once more in its session,
    // which has read their code, and then once in a fresh call of its own.
    if (missing.length > 0 && out.sessionId) {
      const prompt = missingVerdictsPrompt(
        missing.map((f) => f.id),
        "triage",
      );
      try {
        const next = await ctx.callAgent<VerifyBatchOutput>({
          key: `${key}-missing`,
          role: "disprover",
          vendor: out.vendor,
          method: "verifyBatch",
          request: {
            prompt,
            repoPath,
            toolPolicy: "read-only",
            timeoutMs: ctx.timeouts.disprover,
            effort: "medium",
            sessionId: out.sessionId,
            ...(out.accountFolder !== undefined ? { sessionFolder: out.accountFolder } : {}),
          },
          groupId: null,
          estimateTokens: estimateTokens(prompt) + 4000,
          allowFallback: false,
          pinVendor: true,
          ...tier,
        });
        missing = await apply(next, missing);
      } catch (error) {
        failed(error);
      }
    }
    if (missing.length > 0) {
      try {
        missing = await apply(await ask(`${key}-retry`, missing), missing);
      } catch (error) {
        failed(error);
      }
    }
    leftOut.push(...missing);
  }
  ctx.eng.triaged = [...ctx.eng.triaged, ...unasked.map((f) => f.id)];
  await followTriage(ctx);
  await syncFloorLabels(ctx);
  // A disprover checks each decline that doesn't hold, as it checks a finding above the floor.
  await verifyRouted(ctx, pass);
  // The plan holds only this pass's batches, so the notice counts only them.
  const ids = plan.batches.flat();
  const read = ctx.findings.filter((f) => ids.includes(f.id));
  const selected = read.filter((f) => f.floorBypassReason === TRIAGE_REASON).length;
  const asNits = read.filter(triageConfirmedNit).length;
  const reportedNits = ids.filter((id) => nitIds.has(id)).length;
  const p3Count = ids.length - reportedNits;
  const kinds = [
    p3Count > 0 ? `${p3Count} P3 ${p3Count === 1 ? "finding" : "findings"}` : "",
    reportedNits > 0 ? `${reportedNits} ${reportedNits === 1 ? "nit" : "nits"}` : "",
  ]
    .filter((k) => k !== "")
    .join(" and ");
  await addNotice(
    ctx,
    `A triage call read ${kinds}${pass === "triage-sweep" ? " from the sweep" : ""} below the verification floor and ${request.readOnly ? `selected ${selected} as real` : `sent ${selected} to the fixer`}${asNits > 0 ? `; it confirmed ${asNits} as ${asNits === 1 ? "a nit" : "nits"}` : ""}.`,
  );
  if (leftOut.length > 0) {
    const named = leftOut.map((f) => f.id).join(", ");
    ctx.deps.log?.warn("Triage answers left out findings; they stay labeled", {
      runId: ctx.state.id,
      findingIds: named,
    });
    await addNotice(
      ctx,
      `The triage answers left out ${leftOut.length === 1 ? "1 finding" : `${leftOut.length} findings`} even after a follow-up in the same session and a fresh call: ${named}. ${leftOut.length === 1 ? "It stays" : "They stay"} pending and labeled, unchecked.`,
    );
  }
  return selected;
}

// ---------------------------------------------------------------------------
// Sweep

/** The vendor that runs the pattern sweep: the first reviewer other than Claude. */
export function chooseSweeper(reviewers: readonly Vendor[]): Vendor {
  return reviewers.find((v) => v !== "claude") ?? reviewers[0] ?? "codex";
}

/**
 * The pattern sweep: confirmed findings of this round become patterns, and
 * a sweeper call for each batch of at most `SWEEP_BATCH_SIZE` patterns
 * searches the change for their other instances. A diff too large for one
 * prompt is searched area by area (`sweepAreas`), each call with its area's
 * part of the diff. Every batch's findings merge at once, without nits.
 * Returns the merge, or `null` when the sweep had no pattern.
 */
export async function runSweep(
  ctx: RunContext,
  groups: readonly FileGroup[],
): Promise<MergeOutput | null> {
  const file = ctx.store.roundFile(ctx.round, "sweep");
  // A sweep with no patterns saves `{ "skipped": true }` with the reason,
  // since `readJson` can't tell a saved `null` from a missing file.
  const saved = await ctx.store.readJson<MergeOutput | { skipped: true }>(file);
  if (saved) return "skipped" in saved ? null : saved;
  const confirmed = ctx.findings.filter(
    (f) =>
      f.verdict === "confirmed" &&
      f.history.some((h) => h.verdict === "confirmed" && h.round === ctx.round),
  );
  // The sweep spends whole-diff calls on each pattern's other instances, so
  // under the yield rules it takes only the patterns worth that: product bugs
  // at P3 or above, whatever the verification floor. A P3 finding that triage
  // or a disprover confirmed this round counts, and a nit never does. With
  // the rule off, it takes every finding at or above the floor, which
  // includes a P3 finding that triage sent to the fixer. A nit that triage
  // confirmed passes the floor only to drop its label, so it stays out, as it
  // did when triage ran after the sweep.
  const patterns = yieldRules(ctx.state.request).sweep
    ? confirmed.filter(isSweepPattern)
    : confirmed.filter(
        (f) => !belowVerifyFloor(f, ctx.state.request.verifyFloor) && !triageConfirmedNit(f),
      );
  if (patterns.length === 0) {
    const n = confirmed.length;
    const reason =
      n === 0
        ? "This round confirmed no finding, so the sweep had no pattern."
        : yieldRules(ctx.state.request).sweep
          ? `This round confirmed ${n} ${n === 1 ? "finding" : "findings"}, ${n === 1 ? "not" : "none"} a product bug at P3 or above, so the sweep had no pattern (yield rules).`
          : `This round confirmed ${n} ${n === 1 ? "finding" : "findings"}, ${n === 1 ? "below" : "all below"} the verification floor, so the sweep had no pattern.`;
    await ctx.store.writeJson(file, { skipped: true, reason });
    return null;
  }
  // A cluster member reports its representative's flaw, so it is searched
  // for once, under the representative, and its location is a known instance.
  const { patterns: searched, known } = sweepPatternSet(patterns);
  const vendor = chooseSweeper(ctx.state.roles.reviewer);
  const reviewRange = await ctx.ensureReviewRange();
  const diffBase = reviewRange.changeBase;
  const tip = await diffTip(ctx);
  const changedFiles = [...new Set(groups.flatMap((g) => g.files))];
  // The whole project doesn't fit a prompt, so a sweep of it reads the checkout.
  // Otherwise, excluded files stay out of the diff the sweep reads.
  const diff = reviewRange.wholeProject
    ? ""
    : await ctx.git.diffForPrompt(
        diffBase,
        tip,
        hasExclusions(ctx.state.request, ctx.policy) ? changedFiles : [],
      );
  const repoPath = await readOnlyRepo(ctx);
  const promptInput = {
    standard: runDepth(ctx.state.request) === "standard",
    range: { ...reviewRange.promptRange, repoPath },
    policySection: policyPromptSection(ctx.policy),
    intent: ctx.state.request.intent,
    known,
  };
  // An engine before the batches sent every pattern in one call under
  // `sweep`, so a stage it started replays that call as its one batch.
  const legacy = await ctx.savedCall("sweep");
  const wholeFits =
    reviewRange.wholeProject ||
    sweepPromptFits(sweepPrompt({ ...promptInput, patterns: searched.slice(0, 1), diff }));
  // A diff too large for one prompt is swept area by area, each call with
  // its area's part of the diff inline.
  const areaDiffs = new Map<string, string>();
  const areaDiff = async (area: string): Promise<string> => {
    let text = areaDiffs.get(area);
    if (text === undefined) {
      const files = filesInArea(changedFiles, area);
      text =
        area === ""
          ? diff
          : files.length > 0
            ? await ctx.git.diffForPrompt(diffBase, tip, files)
            : "";
      areaDiffs.set(area, text);
    }
    return text;
  };
  const areas =
    legacy || wholeFits
      ? new Map([["", [...searched]]])
      : await sweepAreas(
          searched,
          async (area) => strictTokenCount(await areaDiff(area)) <= SWEEP_AREA_DIFF_TOKEN_LIMIT,
        );
  const planned = [...areas].flatMap(([area, list]) =>
    (legacy ? [list] : sweepBatches(list)).map((batch) => ({ area, batch })),
  );
  // One call keeps the key `sweep`. More take a key from their area and
  // patterns, so a resumed stage replays a saved answer only for the same
  // batch, even when the patterns changed.
  const keyOf = (area: string, batch: readonly Finding[]) =>
    planned.length === 1 ? "sweep" : sweepBatchKey(area, batch);
  const leftOut: Finding[] = [];
  const diffFiles = new Map<string, string>();
  // Area calls read instances outside their area from the whole diff.
  const wholeDiffPath = ctx.store.path(`rounds/${ctx.round}/sweep.diff`);
  const split = !(legacy || wholeFits);
  if (split) diffFiles.set(wholeDiffPath, diff);
  const calls: Array<{ key: string; batch: Finding[]; prompt: string; diffFile?: string }> = [];
  for (const { area, batch } of planned) {
    const key = keyOf(area, batch);
    const areaText = area === "" ? diff : await areaDiff(area);
    const scope = area === "" ? {} : { area, wholeDiffFile: wholeDiffPath };
    // A large diff can push the prompt past a model's context limit, so the
    // sweeper reads it from a file instead. The check measures the whole
    // prompt, since the patterns and the policy take room too.
    const inlinePrompt = sweepPrompt({ ...promptInput, ...scope, patterns: batch, diff: areaText });
    if (sweepPromptFits(inlinePrompt)) {
      calls.push({
        key,
        batch,
        prompt: inlinePrompt,
        ...(split ? { diffFile: wholeDiffPath } : {}),
      });
      continue;
    }
    // Without the diff, the patterns and the policy can still fill the
    // window, so the fallback prompt is measured too and cut to fit.
    const diffPath = ctx.store.path(
      area === "" ? `rounds/${ctx.round}/sweep.diff` : `rounds/${ctx.round}/${key}.diff`,
    );
    const fallback = fitSweepFallback({
      ...promptInput,
      ...scope,
      patterns: batch,
      diff: "",
      changedFiles: area === "" ? changedFiles : filesInArea(changedFiles, area),
      diffFile: diffPath,
    });
    leftOut.push(...batch.slice(fallback?.patterns ?? 0));
    if (!fallback) continue;
    diffFiles.set(diffPath, areaText);
    calls.push({
      key,
      batch: batch.slice(0, fallback.patterns),
      prompt: fallback.prompt,
      diffFile: diffPath,
    });
  }
  if (calls.length === 0) {
    await ctx.store.writeJson(file, {
      skipped: true,
      reason: "Not even one pattern fits a sweeper's context window.",
    });
    return null;
  }
  for (const [path, text] of diffFiles) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  const sweepTier = callTier(ctx, "sweeper", groups);
  const failed: Finding[] = [];
  let firstError: unknown = null;
  // The batches run side by side, at most the run's concurrency at once, as
  // the cluster calls do. A batch whose call fails, after the fallback to
  // another vendor, leaves its patterns unsearched, and the other batches'
  // findings stand. A budget stop still stops the stage.
  const outs = await mapLimit(
    calls,
    ctx.state.request.concurrency ?? VERIFY_CONCURRENCY,
    async (call): Promise<AgentOutcome<SweepOutput> | null> => {
      try {
        return await ctx.callAgent<SweepOutput>({
          key: call.key,
          role: "sweeper",
          vendor,
          method: "sweep",
          // The diff file sits outside the checkout, and a CLI reads only the
          // folders it's given.
          request: {
            prompt: call.prompt,
            repoPath,
            toolPolicy: "read-only",
            ...(call.diffFile ? { extraDirs: [dirname(call.diffFile)] } : {}),
          },
          groupId: null,
          estimateTokens: estimateTokens(call.prompt) + 3000,
          allowFallback: true,
          ...(sweepTier ? { tier: sweepTier } : {}),
        });
      } catch (error) {
        if (
          !(error instanceof AgentFailed) &&
          !(error instanceof RoleDenied) &&
          !(error instanceof SafetyRefused)
        ) {
          throw error;
        }
        ctx.deps.log?.warn("A sweep call failed; its patterns stay unsearched", {
          runId: ctx.state.id,
          key: call.key,
          error: (error as Error).message.slice(0, 500),
        });
        failed.push(...call.batch);
        firstError ??= error;
        return null;
      }
    },
  );
  const answered = outs.filter((o): o is AgentOutcome<SweepOutput> => o !== null);
  // With no batch answered, the stage fails, as the sweep's single call did
  // before the batches, and a resumed stage makes the calls again.
  if (answered.length === 0) throw firstError;
  if (leftOut.length > 0) {
    await addNotice(
      ctx,
      `The sweep left out ${patternList(leftOut)}, since ${leftOut.length === 1 ? "it doesn't" : "they don't"} fit a sweeper's context window.`,
    );
  }
  if (failed.length > 0) {
    await addNotice(
      ctx,
      `A sweep call failed, so the sweep didn't search for ${patternList(failed)}. The other sweep calls' findings stand.`,
    );
  }
  const raw = answered.flatMap((out) =>
    out.output.findings.map((finding) => ({
      finding,
      vendor: out.vendor,
      model: out.model,
      groupId: null,
    })),
  );
  const raisedByVendor: Partial<Record<Vendor, number>> = {};
  for (const out of answered) {
    raisedByVendor[out.vendor] = (raisedByVendor[out.vendor] ?? 0) + out.output.findings.length;
  }
  // One merge of every batch's findings, so an instance that two batches
  // report becomes one finding. A nit is left out: the sweep looks for more
  // instances of bugs worth fixing, and verifying nits costs more than they save.
  const result = await mergeInto(
    ctx,
    async () =>
      (await toCandidates(ctx, raw, "sweep", groups)).filter((c) => c.raw.severity !== "nit"),
    "sweep",
  );
  const output: MergeOutput = {
    round: ctx.round,
    created: result.created,
    duplicates: result.duplicates,
    known: result.known,
    oscillations: result.oscillations,
    overlapRate: result.overlapRate,
    raisedByVendor,
  };
  await ctx.store.writeJson(file, output);
  const vendors = [...new Set(answered.map((o) => o.vendor))];
  await ctx.handoff(
    { stage: "sweep", vendor: vendors.length === 1 ? vendors[0] : null, role: "sweeper" },
    { stage: "verify", role: "disprover" },
    "findings",
    result.created.length,
    file,
  );
  return output;
}

/** Names patterns in a notice: `the pattern F-0001`, or `2 patterns: F-0001, F-0002`. */
function patternList(patterns: readonly Pick<Finding, "id">[]): string {
  const ids = patterns.map((f) => f.id).join(", ");
  return patterns.length === 1 ? `the pattern ${ids}` : `${patterns.length} patterns: ${ids}`;
}

/**
 * The patterns a sweep searches for: every pattern except a cluster member
 * whose representative is a pattern too. Each such member's location goes
 * under its representative in `known`, so the sweeper doesn't report it
 * again.
 */
export function sweepPatternSet<T extends Pick<Finding, "id" | "duplicateOf">>(
  patterns: readonly T[],
): { patterns: T[]; known: Map<string, T[]> } {
  const ids = new Set(patterns.map((f) => f.id));
  const known = new Map<string, T[]>();
  const kept: T[] = [];
  for (const f of patterns) {
    if (f.duplicateOf !== undefined && ids.has(f.duplicateOf)) {
      known.set(f.duplicateOf, [...(known.get(f.duplicateOf) ?? []), f]);
    } else {
      kept.push(f);
    }
  }
  return { patterns: kept, known };
}

/** The changed files in folder `area`; every changed file when `area` is the root (`""`). */
export function filesInArea(files: readonly string[], area: string): string[] {
  return area === "" ? [...files] : files.filter((f) => f.startsWith(`${area}/`));
}

/** The parent folder of `path`, with `""` for the root. */
function parentFolder(path: string): string {
  const parent = dirname(path);
  return parent === "." || parent === "/" ? "" : parent;
}

/**
 * Splits sweep patterns by area: each pattern takes the largest folder
 * around its file for which `fits` holds, or its file's own folder when even
 * that doesn't fit. A pattern with no file takes the root (`""`). An area
 * inside another chosen area that fits joins it, so its patterns search the
 * wider area; an area inside one that doesn't fit stays apart, so its calls
 * still read their diff inline. `fits` answers for one folder; the root
 * never fits, since a sweep that fits whole doesn't split.
 */
export async function sweepAreas<T extends Pick<Finding, "id" | "file">>(
  patterns: readonly T[],
  fits: (area: string) => Promise<boolean>,
): Promise<Map<string, T[]>> {
  const answers = new Map<string, Promise<boolean>>();
  const check = (area: string): Promise<boolean> => {
    if (area === "") return Promise.resolve(false);
    let answer = answers.get(area);
    if (!answer) {
      answer = fits(area);
      answers.set(area, answer);
    }
    return answer;
  };
  const chosen = new Map<string, T[]>();
  const fitting = new Set<string>();
  for (const f of patterns) {
    let area = f.file ? parentFolder(f.file) : "";
    if (area !== "" && (await check(area))) {
      for (let parent = parentFolder(area); await check(parent); parent = parentFolder(area)) {
        area = parent;
      }
      fitting.add(area);
    }
    chosen.set(area, [...(chosen.get(area) ?? []), f]);
  }
  // Shallowest first, so a nested area finds the outermost area around it.
  const order = [...chosen.keys()].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const merged = new Map<string, T[]>();
  for (const area of order) {
    const outer = [...merged.keys()].find((o) => fitting.has(o) && area.startsWith(`${o}/`));
    const target = outer ?? area;
    merged.set(target, [...(merged.get(target) ?? []), ...(chosen.get(area) ?? [])]);
  }
  return merged;
}

/** The call key of a sweep batch: its area and pattern ids, hashed. */
export function sweepBatchKey(area: string, batch: readonly Pick<Finding, "id">[]): string {
  const digest = createHash("sha256")
    .update(`${area}\n${batch.map((f) => f.id).join(",")}`)
    .digest("hex");
  return `sweep-${digest.slice(0, 8)}`;
}

/**
 * Splits sweep patterns into batches of at most `SWEEP_BATCH_SIZE`, one
 * sweeper call each. The patterns go in order of severity, then finding id,
 * and the batches differ in size by one at most: 9 patterns make batches of
 * 3, 3, and 3, not 4, 4, and 1.
 */
export function sweepBatches<T extends Pick<Finding, "id" | "severity">>(
  patterns: readonly T[],
): T[][] {
  const ordered = [...patterns].sort(
    (a, b) =>
      SWEEP_SEVERITY_RANK[a.severity] - SWEEP_SEVERITY_RANK[b.severity] || a.id.localeCompare(b.id),
  );
  const count = Math.ceil(ordered.length / SWEEP_BATCH_SIZE);
  const batches: T[][] = [];
  let start = 0;
  for (let i = 0; i < count; i += 1) {
    // The first `ordered.length % count` batches take one pattern more.
    const size = Math.floor(ordered.length / count) + (i < ordered.length % count ? 1 : 0);
    batches.push(ordered.slice(start, start + size));
    start += size;
  }
  return batches;
}

// ---------------------------------------------------------------------------
// Fix, gate, confirm

export interface FixBatchRecord {
  findingIds: string[];
  before: string;
  after: string;
  commits: string[];
  output: FixOutput;
}

export interface FixRecord {
  attempt: number;
  preFixSha: string;
  batches: FixBatchRecord[];
}

/** Findings the fixer should work on: confirmed, above `nit`, at or above the floor, and not declined. */
export function fixTargets(ctx: RunContext): Finding[] {
  const declined = new Set(ctx.eng.declined);
  const floor = ctx.state.request.verifyFloor;
  return ctx.findings.filter(
    (f) =>
      f.verdict === "confirmed" &&
      aboveNit(f) &&
      !declined.has(f.id) &&
      !belowVerifyFloor(f, floor),
  );
}

/** The name of a fix or gate attempt's files: the decision epoch and the attempt. */
export function attemptName(ctx: RunContext, stage: "fix" | "gate"): string {
  return `${stage}-${ctx.eng.fixEpoch}-${ctx.eng.gateAttempts + 1}`;
}

/** A short, stable key for a batch: a hash of its sorted finding ids. */
export function batchKey(findingIds: readonly string[]): string {
  return createHash("sha1")
    .update([...findingIds].sort().join(","))
    .digest("hex")
    .slice(0, 12);
}

/** Splits the targets into batches: one per group, or one for a gate retry. */
function planBatches(targets: readonly Finding[], gateFailure?: string): string[][] {
  if (gateFailure) return [targets.map((f) => f.id)];
  const byGroup = new Map<string, string[]>();
  for (const f of targets) {
    const k = f.groupId ?? "none";
    byGroup.set(k, [...(byGroup.get(k) ?? []), f.id]);
  }
  return [...byGroup.keys()].sort().map((k) => byGroup.get(k) ?? []);
}

/**
 * Applies one batch's outcome to the findings. Idempotent, so a resumed run
 * can apply a saved batch again. The fixer may mark only the batch's own
 * findings. A declined finding keeps the fixer's reason, or a note that it
 * gave none, and is left to a person: asking again would only repeat the
 * decline in every round.
 */
async function applyBatch(ctx: RunContext, batch: FixBatchRecord): Promise<void> {
  const inBatch = new Set(batch.findingIds);
  const fixedIds = new Set(batch.output.fixed.filter((id) => inBatch.has(id)));
  for (const id of batch.findingIds) {
    const finding = ctx.findingById(id);
    if (finding && fixedIds.has(id) && batch.commits.length > 0) finding.fixCommit = batch.after;
  }
  for (const nf of batch.output.notFixed) {
    const reason = nf.reason.trim();
    if (!inBatch.has(nf.id) || fixedIds.has(nf.id)) continue;
    if (ctx.eng.declined.includes(nf.id)) continue;
    ctx.eng.declined = [...ctx.eng.declined, nf.id];
    const finding = ctx.findingById(nf.id);
    if (finding) {
      await ctx.setVerdict(
        finding,
        finding.verdict,
        { kind: "agent", vendor: ctx.state.roles.fixer, role: "fixer" },
        reason
          ? `The fixer declined to fix it: ${reason}`
          : "The fixer declined to fix it and gave no reason.",
      );
    }
  }
  ctx.state.tipSha = batch.after;
  await ctx.persist();
}

/**
 * The uncommitted changes in the checkout under review, as sorted
 * `git status` entries, without the run directory and Python bytecode.
 */
async function uncommittedStatus(ctx: RunContext): Promise<string[]> {
  return (await snapshotTree(ctx.deps.runner, ctx.state.request.repoPath, [ctx.store.dir])).status;
}

/**
 * The fix stage: the fixer fixes confirmed findings in batches per group and
 * commits. The batch plan and each batch's outcome are saved as they happen,
 * so a resumed stage keeps the same batches and the commits each one made.
 */
export async function runFix(
  ctx: RunContext,
  targets: readonly Finding[],
  gateFailure?: string,
): Promise<FixRecord> {
  const name = attemptName(ctx, "fix");
  const file = ctx.store.roundFile(ctx.round, name);
  const saved = await ctx.store.readJson<FixRecord>(file);
  if (saved) return saved;
  const branch = ctx.eng.tipRef;
  if (!branch) throw new Error("The run has no tip branch to fix on.");
  const current = await ctx.git.currentBranch();
  if (current !== branch)
    throw new Error(
      `The fixer commits to ${branch}, but ${current ?? "a detached HEAD"} is checked out.`,
    );
  const preFixSha = ctx.eng.preFixSha ?? (await ctx.git.head());
  ctx.eng.preFixSha = preFixSha;
  await ctx.persist();

  const planFile = ctx.store.roundFile(ctx.round, `${name}-plan`);
  let plan = await ctx.store.readJson<string[][]>(planFile);
  if (!plan) {
    plan = planBatches(targets, gateFailure);
    await ctx.store.writeJson(planFile, plan);
  }
  // A retry can raise the floor after the plan was saved. A batch the fixer
  // already finished stays, and the others lose what the floor now holds.
  const held = new Set(heldByFloor(ctx).map((f) => f.id));
  if (held.size > 0) {
    const kept: string[][] = [];
    for (const ids of plan) {
      const key = `${name}-${batchKey(ids)}`;
      const finished =
        (await ctx.store.readJson(ctx.store.roundFile(ctx.round, key))) ??
        (await ctx.store.readJson(ctx.store.roundFile(ctx.round, `calls/${key}`)));
      const rest = finished ? ids : ids.filter((id) => !held.has(id));
      if (rest.length > 0) kept.push(rest);
    }
    plan = kept;
  }

  await ctx.planTasks(
    plan.map((ids) => {
      const groupId = ctx.findingById(ids[0] ?? "")?.groupId ?? null;
      return {
        key: `${name}-${batchKey(ids)}`,
        role: "fixer" as const,
        groupId,
        label: `Fix ${ids.length === 1 ? ids[0] : `${ids.length} findings`}`,
        vendor: ctx.state.roles.fixer,
      };
    }),
    "fix",
  );
  const record: FixRecord = { attempt: ctx.eng.gateAttempts + 1, preFixSha, batches: [] };
  for (const ids of plan) {
    const key = `${name}-${batchKey(ids)}`;
    const batchFile = ctx.store.roundFile(ctx.round, key);
    let batch = await ctx.store.readJson<FixBatchRecord>(batchFile);
    if (!batch) {
      const findings = ids.flatMap((id) => ctx.findingById(id) ?? []);
      // HEAD before the fixer runs is saved first. An engine that stops after
      // the fixer commits, but before the batch file is saved, then still
      // counts those commits as the batch's when the stage resumes.
      const startFile = ctx.store.roundFile(ctx.round, `${key}-start`);
      let start = await ctx.store.readJson<{ before: string; status?: string[] }>(startFile);
      if (!start) {
        start = { before: await ctx.git.head(), status: await uncommittedStatus(ctx) };
        await ctx.store.writeJson(startFile, start);
      }
      const before = start.before;
      const prompt = fixerPrompt({
        taskContext: ctx.state.request.build?.fixer.context,
        standard: runDepth(ctx.state.request) === "standard",
        range: await ctx.range(),
        findings,
        gateFailure,
        policySection: policyPromptSection(
          ctx.policy,
          findings.flatMap((f) => (f.file ? [f.file] : [])),
        ),
      });
      // A gate failure can be anywhere in the change, so that call covers every group.
      const fixTier = callTier(
        ctx,
        "fixer",
        await roundGroups(ctx),
        gateFailure ? undefined : findings.flatMap((f) => (f.file ? [f.file] : [])),
      );
      const call = {
        key,
        role: "fixer" as const,
        method: "fix" as const,
        request: { prompt, repoPath: ctx.state.request.repoPath, toolPolicy: "write" as const },
        groupId: findings[0]?.groupId ?? null,
        estimateTokens: estimateTokens(prompt) + 8000,
      };
      const build = ctx.state.request.build;
      // A build's fixer is its seat's agent: the seat's vendor, tier, and
      // effort, and a fresh session for every batch, unless the build names
      // the seat's session for every batch to resume.
      const session = build?.fixer.session;
      const out = await ctx.callAgent<FixOutput>(
        build
          ? placeCall(
              {
                ...call,
                request: {
                  ...call.request,
                  ...(session
                    ? {
                        sessionId: session.id,
                        ...(session.folder !== undefined ? { sessionFolder: session.folder } : {}),
                      }
                    : {}),
                },
                seat: build.fixer.placement.seat,
                step: "review",
              },
              { ...build.fixer.placement, fresh: session === undefined },
            )
          : {
              ...call,
              vendor: ctx.state.roles.fixer,
              allowFallback: false,
              ...(fixTier ? { tier: fixTier } : {}),
            },
      );
      const after = await ctx.git.head();
      if (!(await ctx.git.ok(["merge-base", "--is-ancestor", before, after]))) {
        throw new Error(
          `The fixer rewrote history on ${branch}: ${before} is no longer an ancestor of ${after}.`,
        );
      }
      // Edits the fixer didn't commit would reach the gate, which tests the
      // checkout, but not the confirmer's diff or the push.
      const was = new Set(start.status ?? []);
      const leftover = (await uncommittedStatus(ctx)).filter((s) => !was.has(s));
      if (leftover.length > 0) {
        const shown = leftover.slice(0, 10).map((s) => s.slice(3));
        throw new Error(
          `The fixer left changes it didn't commit in ${ctx.state.request.repoPath}: ` +
            `${shown.join(", ")}${leftover.length > 10 ? ", ..." : ""}. ` +
            "Commit or discard them, then start the run again.",
        );
      }
      const commits = after === before ? [] : await ctx.git.commitsBetween(before, after);
      batch = { findingIds: ids, before, after, commits, output: out.output };
      await ctx.store.writeJson(batchFile, batch);
    }
    record.batches.push(batch);
    await applyBatch(ctx, batch);
  }
  await ctx.store.writeJson(file, record);
  const fixed = plan.flat().filter((id) => ctx.findingById(id)?.fixCommit).length;
  await ctx.handoff(
    { stage: "fix", vendor: ctx.state.roles.fixer, role: "fixer" },
    { stage: "gate" },
    "fixes",
    fixed,
    file,
  );
  return record;
}

/** Logs the untracked files a gate run left in the checkout under review. */
export function warnLeftovers(ctx: RunContext, run: GateRun): void {
  if (!run.leftovers?.length) return;
  ctx.deps.log?.warn(
    "Untracked files appeared in the checkout while the gate ran; the engine left them in place",
    { runId: ctx.state.id, files: run.leftovers.slice(0, 20) },
  );
}

export interface GateRecord {
  attempt: number;
  run: GateRun;
  regressed: boolean;
  report: string;
}

/**
 * The gate stage: reruns tests and lint and compares with the baseline.
 * Returns the failure report for the fixer when a regression appeared.
 */
export async function runGateStage(ctx: RunContext, nextStage: Stage): Promise<GateRecord> {
  const attempt = ctx.eng.gateAttempts + 1;
  const file = ctx.store.roundFile(ctx.round, attemptName(ctx, "gate"));
  const saved = await ctx.store.readJson<GateRecord>(file);
  if (saved) return saved;
  const baseline = (await ctx.store.readJson<{ baseline: GateRun }>("preflight.json"))
    ?.baseline ?? { passed: true, commands: [] };
  const run = await runGate(ctx.policy, {
    repoPath: ctx.state.request.repoPath,
    shell: ctx.shell,
    git: ctx.deps.runner,
    signal: ctx.signal,
  });
  warnLeftovers(ctx, run);
  const comparison = compareGate(baseline, run, ctx.state.request.build?.gate?.excused);
  const record: GateRecord = {
    attempt,
    run,
    regressed: comparison.regressed,
    report: formatRegressions(comparison),
  };
  await ctx.store.writeJson(file, record);
  await ctx.handoff(
    { stage: "gate" },
    { stage: comparison.regressed ? "fix" : nextStage },
    "gate_results",
    run.commands.length,
    file,
  );
  return record;
}

export interface ConfirmRecord {
  confirmer: Vendor | null;
  fixedIds: string[];
  incomplete: Array<{ id: string; reason: string }>;
  created: string[];
}

/**
 * The vendor that confirms fixes the `writers` wrote: the round's confirmer
 * when it wrote none of them, or the next available vendor in the fallback
 * order, preferring one that can take the role. `null` when every available
 * vendor wrote some.
 */
export function chooseConfirmer(
  confirmer: Vendor,
  writers: readonly Vendor[],
  available: readonly Vendor[],
): Vendor | null {
  if (!writers.includes(confirmer)) return confirmer;
  const others = FALLBACK_ORDER.filter((v) => available.includes(v) && !writers.includes(v));
  return others.find((v) => VENDOR_ROLES[v].includes("confirmer")) ?? others[0] ?? null;
}

/** The confirm stage: a reviewer from another vendor checks the fix diff. */
export async function runConfirm(
  ctx: RunContext,
  groups: readonly FileGroup[],
): Promise<ConfirmRecord> {
  const file = ctx.store.roundFile(ctx.round, "confirm");
  const saved = await ctx.store.readJson<ConfirmRecord>(file);
  if (saved) return saved;
  const reviewRange = await ctx.ensureReviewRange();
  const fixRange = reviewRange.fixRange;
  // The findings to confirm are chosen once and saved before any verdict
  // changes: a stage that resumes after some verdicts were set would
  // otherwise find nothing left to confirm and skip the confirmer's
  // findings.
  const targetsFile = ctx.store.roundFile(ctx.round, "confirm-targets");
  let targets = await ctx.store.readJson<{ ids: string[] }>(targetsFile);
  if (!targets) {
    const ids = fixRange
      ? ctx.findings.filter((f) => f.verdict === "confirmed" && f.fixCommit).map((f) => f.id)
      : [];
    targets = { ids };
    await ctx.store.writeJson(targetsFile, targets);
  }
  const fixed = targets.ids.flatMap((id) => ctx.findingById(id) ?? []);
  if (fixed.length === 0 || !fixRange) {
    const empty: ConfirmRecord = { confirmer: null, fixedIds: [], incomplete: [], created: [] };
    await ctx.store.writeJson(file, empty);
    return empty;
  }
  const fixDiff = await ctx.git.diffForPrompt(fixRange.baseSha, fixRange.tipSha);
  const repoPath = await readOnlyRepo(ctx);
  const prompt = confirmerPrompt({
    range: { ...reviewRange.promptRange, ...fixRange, repoPath },
    findings: fixed,
    fixDiff,
    policySection: policyPromptSection(ctx.policy),
    standard: runDepth(ctx.state.request) === "standard",
  });
  const crossVendor = ctx.state.request.crossVendor;
  const fixer = ctx.state.roles.fixer;
  // An assignment during the round can move the fixer role away from the
  // vendor that wrote the fixes, so the rule follows the vendors that wrote them.
  const writers = ctx.eng.roundFixers.length > 0 ? ctx.eng.roundFixers : [fixer];
  let vendor = fixer;
  if (crossVendor) {
    const chosen = chooseConfirmer(ctx.state.roles.confirmer, writers, ctx.availableVendors);
    if (!chosen && writers.length > 1) {
      throw new DecisionNeeded({
        kind: "ceiling",
        findingIds: [],
        options: ["resume", "cancel"],
        message: `${writers.join(" and ")} both wrote fixes this round, and no other vendor can confirm them: a fix is never checked by the vendor that wrote it. Resume to start the next round, where one vendor writes the fixes, or cancel.`,
      });
    }
    // A run with one vendor still gets its confirmer, as `assignRoles` allows.
    vendor = chosen ?? ctx.state.roles.confirmer;
  }
  // The confirmer reads the whole fix diff, which can reach past the findings' files.
  const confirmTier = callTier(ctx, "confirmer", groups, [
    ...new Set([
      ...fixed.flatMap((f) => (f.file ? [f.file] : [])),
      ...parseDiff(fixDiff).map((f) => f.path),
    ]),
  ]);
  let out: AgentOutcome<ConfirmOutput>;
  try {
    out = await callWithRefusalFallback<ConfirmOutput>(
      ctx,
      {
        key: "confirm",
        role: "confirmer",
        vendor,
        method: "confirm",
        request: { prompt, repoPath, toolPolicy: "read-only" },
        groupId: null,
        estimateTokens: estimateTokens(prompt) + 3000,
        allowFallback: true,
        // Without the rule, the fixer confirms, whoever holds the confirmer role.
        ...(crossVendor ? { avoid: writers } : { pinVendor: true }),
        ...(confirmTier ? { tier: confirmTier } : {}),
      },
      "the fix confirmation",
    );
  } catch (error) {
    if (!(error instanceof RefusalFallbackFailed)) throw error;
    throw new AgentFailed("confirmer", vendor, error.message);
  }
  const actor = { kind: "agent" as const, vendor: out.vendor, model: out.model, role: "confirmer" };
  const incomplete = new Map(out.output.incomplete.map((i) => [i.id, i.reason]));
  const fixedIds: string[] = [];
  for (const f of fixed) {
    // A finding whose verdict this stage already set before a restart.
    if (f.verdict === "fixed") {
      fixedIds.push(f.id);
      continue;
    }
    if (f.verdict !== "confirmed" || !f.fixCommit) continue;
    const reason = incomplete.get(f.id);
    if (reason !== undefined) {
      await ctx.setVerdict(
        f,
        "confirmed",
        actor,
        `The fix in ${f.fixCommit ?? "?"} is incomplete: ${reason}`,
        { fixCommit: undefined },
      );
    } else {
      await ctx.setVerdict(
        f,
        "fixed",
        actor,
        `Fixed in ${f.fixCommit ?? fixRange.tipSha}; the confirmer found the fix complete.`,
      );
      fixedIds.push(f.id);
    }
  }
  const raw = out.output.findings.map((finding) => ({
    finding,
    vendor: out.vendor,
    model: out.model,
    groupId: null,
  }));
  const merged = await mergeInto(ctx, () => toCandidates(ctx, raw, "confirmer", groups), "confirm");
  const record: ConfirmRecord = {
    confirmer: out.vendor,
    fixedIds,
    incomplete: out.output.incomplete,
    created: merged.created,
  };
  await ctx.store.writeJson(file, record);
  await ctx.handoff(
    { stage: "confirm", vendor: out.vendor, role: "confirmer" },
    { stage: "find" },
    "findings",
    merged.created.length,
    file,
  );
  if (merged.oscillations.length > 0) throw oscillationDecision(ctx, merged.oscillations);
  return record;
}

// ---------------------------------------------------------------------------
// Round summary

/** Builds the round's summary from the findings and the round's usage. */
export function buildRoundSummary(
  ctx: RunContext,
  raised: Partial<Record<Vendor, number>>,
  overlapRate: number,
): RoundSummary {
  const round = ctx.round;
  const perVendor: Partial<Record<Vendor, VendorRoundStats>> = {};
  const stats = (v: Vendor): VendorRoundStats => {
    let s = perVendor[v];
    if (!s) {
      const usage = ctx.eng.roundUsage[v];
      s = {
        raised: raised[v] ?? 0,
        confirmed: 0,
        disproved: 0,
        tokensIn: Math.round(usage?.tokensIn ?? 0),
        tokensOut: Math.round(usage?.tokensOut ?? 0),
        premiumRequests: usage?.premiumRequests ?? 0,
        ...(usage?.aiCredits !== undefined ? { aiCredits: usage.aiCredits } : {}),
        costUsd: usage?.costUsd ?? 0,
      };
      perVendor[v] = s;
    }
    return s;
  };
  for (const v of Object.keys(raised) as Vendor[]) stats(v);
  for (const v of Object.keys(ctx.eng.roundUsage) as Vendor[]) stats(v);
  let fixed = 0;
  for (const f of ctx.findings) {
    const reporter = reporterVendor(f);
    for (const h of f.history) {
      if (h.round !== round) continue;
      if (reporter && h.verdict === "confirmed" && h.actor.role === "disprover")
        stats(reporter).confirmed += 1;
      if (reporter && h.verdict === "disproved") stats(reporter).disproved += 1;
      if (h.verdict === "fixed") fixed += 1;
    }
  }
  const costUsd = Object.values(perVendor).reduce((n, s) => n + (s?.costUsd ?? 0), 0);
  return {
    runId: ctx.state.id,
    round,
    perVendor,
    fixed,
    overlapRate: Math.min(1, Math.max(0, overlapRate)),
    costUsd,
    startedAt: ctx.eng.roundStartedAt ?? ctx.nowIso(),
    finishedAt: ctx.nowIso(),
  };
}

/** Findings this round confirmed above `nit`. */
export function confirmedThisRound(ctx: RunContext): Finding[] {
  return ctx.findings.filter(
    (f) =>
      aboveNit(f) &&
      !belowVerifyFloor(f, ctx.state.request.verifyFloor) &&
      f.history.some(
        (h) => h.round === ctx.round && h.verdict === "confirmed" && h.actor.role === "disprover",
      ),
  );
}

export { computeGroups as regroup };

// ---------------------------------------------------------------------------
// Root causes

/**
 * The optional last step of a run (`request.rootCauses`): one read-only call
 * that clusters the confirmed and fixed findings by root cause, in a
 * suggested fix order, stored as `state.rootCauses`. It reads only the
 * findings' titles, failure cases, and locations. A duplicate goes under its
 * primary's cause. A failed call leaves a notice and never fails the run.
 */
export async function summarizeRootCauses(ctx: RunContext): Promise<void> {
  if (!ctx.state.request.rootCauses || ctx.state.rootCauses) return;
  const confirmed = ctx.findings.filter(
    (f) => (f.verdict === "confirmed" || f.verdict === "fixed") && f.duplicateOf === undefined,
  );
  if (confirmed.length === 0) return;
  const prompt = clusterPrompt({ findings: confirmed });
  let out: AgentOutcome<ClusterOutput>;
  try {
    out = await ctx.callAgent<ClusterOutput>({
      key: "root-causes",
      role: "sweeper",
      vendor:
        ctx.state.roles.reviewer.find((v) => v !== "claude") ??
        ctx.state.roles.reviewer[0] ??
        "codex",
      method: "cluster",
      request: {
        prompt,
        repoPath: ctx.state.request.repoPath,
        toolPolicy: "read-only",
        effort: "low",
      },
      groupId: null,
      estimateTokens: estimateTokens(prompt) + 40 * confirmed.length + 1000,
      allowFallback: true,
      ...(ctx.state.request.modelTier
        ? { tier: { tier: "small" as const, reason: "The root-cause summary", fixed: true } }
        : {}),
    });
  } catch (error) {
    if (
      !(error instanceof AgentFailed) &&
      !(error instanceof RoleDenied) &&
      !(error instanceof SafetyRefused)
    ) {
      throw error;
    }
    ctx.deps.log?.warn("The root-cause call failed; the run has no root-cause summary", {
      runId: ctx.state.id,
      error: (error as Error).message.slice(0, 500),
    });
    await addNotice(ctx, "The root-cause summary call failed, so the run has no summary.");
    return;
  }
  const causes = rootCausesFrom(out.output, confirmed, ctx.findings);
  ctx.state.rootCauses = {
    createdAt: ctx.nowIso(),
    round: Math.max(0, ctx.round),
    causes,
    rationale: out.output.rationale,
  };
  await ctx.persist();
}

/**
 * Checks a root-cause answer against the findings sent: drops unknown and
 * repeated ids and empty causes, puts each missed finding under a cause of
 * its own, adds duplicates under their primary's cause, and numbers the
 * causes 1 and up in the answer's order.
 */
export function rootCausesFrom(
  output: ClusterOutput,
  sent: readonly Finding[],
  all: readonly Finding[],
): RootCause[] {
  const known = new Set(sent.map((f) => f.id));
  const placed = new Set<string>();
  const causes: Array<Omit<RootCause, "fixOrder"> & { order: number }> = [];
  for (const c of [...output.causes].sort((a, b) => a.fixOrder - b.fixOrder)) {
    const ids = c.findingIds.filter((id) => known.has(id) && !placed.has(id));
    if (ids.length === 0) continue;
    for (const id of ids) placed.add(id);
    causes.push({ title: c.title, summary: c.summary, findingIds: ids, order: c.fixOrder });
  }
  for (const f of sent) {
    if (placed.has(f.id)) continue;
    causes.push({ title: f.title, summary: "", findingIds: [f.id], order: Infinity });
  }
  for (const f of all) {
    if (f.duplicateOf === undefined) continue;
    const cause = causes.find((c) => c.findingIds.includes(f.duplicateOf as string));
    if (cause && !cause.findingIds.includes(f.id)) cause.findingIds.push(f.id);
  }
  return causes.map(({ order: _order, ...c }, i) => ({ ...c, fixOrder: i + 1 }));
}
