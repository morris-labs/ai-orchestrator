// Build pipeline execution: the build plan the engine carries out, the build
// request, and the build's saved state. See `docs/build-pipeline/design.md`.
//
// The full build plan holds what planning produced: the Analyst's spec (the
// stories, edge cases, criteria with their verification methods, size, usage
// estimate, secrets, and services), the Architect's design (the
// architecture, shared files, milestones, and task graph with specialties),
// the setup, test, type check, and lint commands, the issue the plan starts from,
// and the owner's push answer. Execution reads the criteria, the tasks, and
// the commands, and runs the tasks in dependency order.
import { z } from "zod";
import {
  CommitShaSchema,
  CountSchema,
  EnvVarNameSchema,
  IsoDateTimeSchema,
  RunIdSchema,
  VendorSchema,
} from "./common.js";
import {
  BuildIdSchema,
  BuildSlugSchema,
  BuildStatusSchema,
  BuildStepSchema,
  BuildTaskStatusSchema,
  type BuildStatus,
} from "./build-events.js";
import { RoleNameSchema } from "./build-roles.js";
import { BuildReviewSettingsSchema } from "./build-review.js";
import { DecisionAnswerSchema } from "./runs.js";
import { BuildPlacementsSchema, PlacementOverrideSchema } from "./placements.js";
import { PolicyCommandSchema } from "./policy.js";
import { TaskSpecialtiesSchema } from "./specialties.js";
import { cycleMessage, dependencyCycle } from "./task-graph.js";

const PLAN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;

/** An ID in the build plan, such as `AC2` or `T1`. */
export const PlanIdSchema = z.string().regex(PLAN_ID, {
  message: "use letters, digits, `_`, `.`, and `-`, at most 32 characters",
});

/**
 * `raw` as a plan ID. An ID that `PlanIdSchema` accepts stays as it is. In
 * any other, each run of other characters, such as `#` or a space, becomes
 * `-`, the characters before the first letter or digit go, and the ID is cut
 * to 32 characters without a trailing `_`, `.`, or `-`: `#3-AC1` becomes
 * `3-AC1`. Returns `raw` when nothing usable is left, so the schema still
 * refuses it.
 */
export function normalizePlanId(raw: string): string {
  if (PLAN_ID.test(raw)) return raw;
  const id = raw
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 32)
    .replace(/[_.-]+$/, "");
  return id === "" ? raw : id;
}

/**
 * How a criterion gets proven: an automated test, a UI check, a manual owner
 * check, or a command that the engine runs in a fresh clone of the build
 * branch, before the review and again at release ready (`command`, with the
 * criterion's `proof`).
 */
export const VerificationMethodSchema = z.enum(["test", "ui", "owner", "command"]);
export type VerificationMethod = z.infer<typeof VerificationMethodSchema>;

/** The most seconds a ready probe waits. */
export const READY_PROBE_MAX_SECONDS = 600;

/**
 * How the engine tells that a started process is ready: an HTTP response
 * below status 500 from `url`, or a TCP connection to `port` on the local
 * host, within `timeoutSeconds` (default 60).
 */
export const ReadyProbeSchema = z
  .object({
    url: z.string().url().nullish(),
    port: z.number().int().min(1).max(65535).nullish(),
    timeoutSeconds: z.number().int().min(1).max(READY_PROBE_MAX_SECONDS).nullish(),
  })
  .strict()
  .refine((probe) => (probe.url == null) !== (probe.port == null), {
    message: "a ready probe needs a url or a port, and not both",
  });
export type ReadyProbe = z.infer<typeof ReadyProbeSchema>;

/**
 * What a `command` criterion's proof expects: an exit status (default 0),
 * with an optional regular expression that the output must match, or a
 * ready probe for a command that starts a process and keeps running, such
 * as a server. With `ready`, the exit status doesn't count: the proof
 * passes when the probe succeeds while the command runs.
 */
export const CommandExpectSchema = z
  .object({
    exitCode: z.number().int().min(0).max(255).nullish(),
    output: z.string().min(1).nullish(),
    ready: ReadyProbeSchema.nullish(),
  })
  .strict();
export type CommandExpect = z.infer<typeof CommandExpectSchema>;

/** The proof of a `command` criterion: the command line, its folder, and what it must do. */
export const CommandProofSchema = z
  .object({
    command: z.string().min(1),
    cwd: z.string().min(1).nullish(),
    expect: CommandExpectSchema.default({}),
  })
  .strict();
export type CommandProof = z.infer<typeof CommandProofSchema>;

export const BuildCriterionSchema = z
  .object({
    id: PlanIdSchema,
    text: z.string().min(1),
    verification: VerificationMethodSchema.default("test"),
    /**
     * True when the criterion holds before the build, such as a behavior
     * that the change must keep. Its tests can pass the red check.
     */
    alreadyHolds: z.boolean().default(false),
    /**
     * The command that proves a `command` criterion. A plan check refuses a
     * `command` criterion without one. Absent, not `null`, in a parsed plan,
     * so a plan from before proofs keeps its hash.
     */
    proof: CommandProofSchema.nullish().transform((proof) => proof ?? undefined),
  })
  .strict();
export type BuildCriterion = z.infer<typeof BuildCriterionSchema>;

const RepoPathSchema = z.string().min(1);

/**
 * The build size, which sets the steps that run: a small build skips the
 * coverage check, for example. See "Build size" in the design.
 */
export const BuildSizeSchema = z.enum(["small", "medium", "large"]);
export type BuildSize = z.infer<typeof BuildSizeSchema>;

/**
 * How a build runs: `pipeline` through the full build team, or
 * `single_session` as one Developer session plus one review run. See
 * "Flow" in the design.
 */
export const BuildFlowSchema = z.enum(["pipeline", "single_session"]);
export type BuildFlow = z.infer<typeof BuildFlowSchema>;

/** A flow as the owner reads it: `pipeline` or `single session`. */
export function buildFlowText(flow: BuildFlow): string {
  return flow === "single_session" ? "single session" : "pipeline";
}

/**
 * The Analyst's flow recommendation. A task is high-risk when it changes
 * stored data, runs a migration, or crosses an account or security boundary
 * across several packages.
 */
export const FlowRecommendationSchema = z
  .object({
    /** The flow the Analyst recommends. */
    flow: BuildFlowSchema,
    /** Whether the task is high-risk. */
    highRisk: z.boolean(),
    /** Why the task is or isn't high-risk, in one or two sentences. */
    reason: z.string().min(1),
  })
  .strict();
export type FlowRecommendation = z.infer<typeof FlowRecommendationSchema>;

/**
 * A criterion the owner stated, in the owner's words. The planning team
 * derives the plan's acceptance criteria from these, and every seat hears
 * them with their precedence: where a derived criterion, a defaulted answer,
 * or the policy's wording conflicts with one, the owner's criterion wins.
 */
export const OwnerCriterionSchema = z
  .object({
    /** The owner's own number or label, such as `3`, or `O1`, `O2`, and so on for unlabeled ones. */
    id: PlanIdSchema,
    /** The criterion, word for word as the owner wrote it. */
    text: z.string().min(1),
  })
  .strict();
export type OwnerCriterion = z.infer<typeof OwnerCriterionSchema>;

/**
 * An open question in the Analyst's spec, with the answer the Analyst
 * recommends. The Project manager takes the recommended answer for a
 * question that changes no acceptance criterion, and asks the owner the
 * rest. A question whose honest answer departs from an owner's criterion
 * names it in `conflictsWith` and has no recommended answer: the owner
 * decides whether to keep the criterion or change it.
 */
export const BuildQuestionSchema = z
  .object({
    /** The question, in one sentence. */
    question: z.string().min(1),
    /**
     * The answer the Analyst recommends, in one or two sentences. `null` or
     * absent only for a question that departs from an owner's criterion.
     */
    recommendedAnswer: z.string().min(1).nullable().optional(),
    /** Whether an answer other than the recommended one would change an acceptance criterion. */
    changesCriterion: z.boolean(),
    /**
     * The owner's criterion that the question's honest answer departs from,
     * by its ID in `ownerCriteria`. `null` or absent for any other question.
     */
    conflictsWith: PlanIdSchema.nullable().optional(),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (q.conflictsWith == null) {
      if (q.recommendedAnswer == null) {
        ctx.addIssue({
          code: "custom",
          path: ["recommendedAnswer"],
          message: "give the question a recommended answer",
        });
      }
      return;
    }
    if (q.recommendedAnswer != null) {
      ctx.addIssue({
        code: "custom",
        path: ["recommendedAnswer"],
        message: `a question that departs from owner criterion ${q.conflictsWith} has no recommended answer: the owner keeps the criterion or changes it`,
      });
    }
    if (!q.changesCriterion) {
      ctx.addIssue({
        code: "custom",
        path: ["changesCriterion"],
        message: `a question that departs from owner criterion ${q.conflictsWith} changes a criterion`,
      });
    }
  });
export type BuildQuestion = z.infer<typeof BuildQuestionSchema>;

/**
 * The flow the size threshold gives: `single_session` for a small or medium
 * task that isn't high-risk, and `pipeline` for any other.
 */
export function thresholdFlow(size: BuildSize, highRisk: boolean): BuildFlow {
  return size !== "large" && !highRisk ? "single_session" : "pipeline";
}

/**
 * The most tasks a build plan of each size can have, or `null` for no limit.
 * Each task costs a cold Developer start, so a smaller build gets fewer. The
 * Contracts step doesn't count as a task.
 */
export const TASK_LIMITS: Readonly<Record<BuildSize, number | null>> = {
  small: 1,
  medium: 5,
  large: null,
};

/**
 * The task limit of `size` as a clause, such as "a medium build has at most 5
 * tasks", or `null` for a size without a limit.
 */
export function taskLimitText(size: BuildSize): string | null {
  const limit = TASK_LIMITS[size];
  if (limit === null) return null;
  return `a ${size} build has at most ${limit} ${limit === 1 ? "task" : "tasks"}`;
}

export const BuildTaskSchema = z
  .object({
    id: PlanIdSchema,
    title: z.string().min(1),
    description: z.string().min(1),
    /** The role whose seat works the task. */
    role: RoleNameSchema.default("developer"),
    /** Repository-relative paths or globs that the task may change. */
    ownedFiles: z.array(RepoPathSchema).min(1),
    /** Contract files that the task implements. */
    contracts: z.array(RepoPathSchema).default([]),
    /** IDs of the criteria that the task serves. */
    criteria: z.array(PlanIdSchema).min(1),
    /** The test files that must pass. */
    tests: z.array(RepoPathSchema).default([]),
    /** The specialties whose guidance every agent on the task gets. */
    specialties: TaskSpecialtiesSchema,
    /** The IDs of the tasks that must finish before this task starts. */
    dependsOn: z.array(PlanIdSchema).default([]),
  })
  .strict();
export type BuildTask = z.infer<typeof BuildTaskSchema>;

/** A command that starts the product and keeps running, with the probe that tells when it is ready. */
export const StartCommandSchema = PolicyCommandSchema.extend({ ready: ReadyProbeSchema }).strict();
export type StartCommand = z.infer<typeof StartCommandSchema>;

/**
 * The commands the task gate runs, which the draft plan takes from the
 * policy file and the Architect's design. Preflight runs the `setup` commands once, before every other
 * command, to make the fresh build worktree ready: to install its
 * dependencies, for example.
 */
export const BuildCommandsSchema = z
  .object({
    setup: z.array(PolicyCommandSchema).default([]),
    test: z.array(PolicyCommandSchema).min(1, "the plan needs at least one test command"),
    typecheck: z.array(PolicyCommandSchema).default([]),
    lint: z.array(PolicyCommandSchema).default([]),
    /**
     * The commands that build the product, which the fresh-clone check runs
     * after the start commands. Optional, without a default, so a plan from
     * before them keeps its hash.
     */
    build: z.array(PolicyCommandSchema).optional(),
    /**
     * The commands that start the product right after setup, as the owner
     * runs them in a fresh clone, each with its ready probe. The fresh-clone
     * check starts each one, waits for its probe, and stops it.
     */
    start: z.array(StartCommandSchema).optional(),
  })
  .strict();
export type BuildCommands = z.infer<typeof BuildCommandsSchema>;

/** A gate command as the Architect states it: the command line, or a command with its folder. */
const DesignCommandSchema = z.union([
  z
    .string()
    .min(1)
    .transform((command) => ({ command })),
  PolicyCommandSchema,
]);

/**
 * The project's gate commands as the Architect states them, by list. The
 * draft plan takes each list that the policy file leaves empty from here.
 * A format check, such as `prettier --check .`, goes in `lint`.
 */
export const DesignCommandsSchema = z
  .object({
    setup: z.array(DesignCommandSchema).default([]),
    test: z.array(DesignCommandSchema).default([]),
    typecheck: z.array(DesignCommandSchema).default([]),
    lint: z.array(DesignCommandSchema).default([]),
    /** The build commands. Absent in a design from before them. */
    build: z.array(DesignCommandSchema).nullish(),
    /** The start commands with their ready probes. Absent in a design from before them. */
    start: z.array(StartCommandSchema).nullish(),
  })
  .strict();
export type DesignCommands = z.infer<typeof DesignCommandsSchema>;

/** The GitHub issue a build plan starts from. `url` links back to it. */
export const BuildIssueSchema = z
  .object({
    /** The repository, as `owner/name`. */
    repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, {
      message: "name the repository as owner/name",
    }),
    number: z.number().int().positive(),
    /** The issue's page. Absent means the issue's page on github.com. */
    url: z.string().url().optional(),
  })
  .strict()
  .transform((issue) => ({
    ...issue,
    url: issue.url ?? `https://github.com/${issue.repository}/issues/${issue.number}`,
  }));
export type BuildIssue = z.infer<typeof BuildIssueSchema>;
export type BuildIssueInput = z.input<typeof BuildIssueSchema>;

/** The usage a build is expected to spend, in tokens. */
export const UsageEstimateSchema = z
  .object({ low: CountSchema, high: CountSchema })
  .strict()
  .refine((estimate) => estimate.low <= estimate.high, {
    message: "the low end of the usage estimate is over its high end",
    path: ["low"],
  });
export type UsageEstimate = z.infer<typeof UsageEstimateSchema>;

/** A secret the build needs, by the name `aio-secret` gives it. */
export const BuildSecretSchema = z
  .object({ name: EnvVarNameSchema, purpose: z.string().min(1) })
  .strict();
export type BuildSecret = z.infer<typeof BuildSecretSchema>;

/** An external service the build needs. */
export const BuildServiceSchema = z
  .object({ name: z.string().min(1), purpose: z.string().min(1) })
  .strict();
export type BuildService = z.infer<typeof BuildServiceSchema>;

/** The spec's prose: what the build delivers, as stories and edge cases. */
export const BuildSpecTextSchema = z
  .object({
    summary: z.string().min(1),
    stories: z.array(z.string().min(1)).min(1),
    edgeCases: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type BuildSpecText = z.infer<typeof BuildSpecTextSchema>;

/** A milestone: a working and tested increment, and the tasks that build it. */
export const BuildMilestoneSchema = z
  .object({
    id: PlanIdSchema,
    title: z.string().min(1),
    /** What works when the milestone is done. */
    goal: z.string().min(1),
    /** The IDs of the milestone's tasks. */
    tasks: z.array(PlanIdSchema).min(1),
  })
  .strict();
export type BuildMilestone = z.infer<typeof BuildMilestoneSchema>;

/** Adds an issue for each dependency on a task the list lacks, and for a dependency cycle. */
function checkTaskGraph(tasks: readonly BuildTask[], ctx: z.RefinementCtx): void {
  const ids = new Set(tasks.map((t) => t.id));
  tasks.forEach((task, i) => {
    for (const id of task.dependsOn.filter((d) => !ids.has(d))) {
      ctx.addIssue({
        code: "custom",
        path: ["tasks", i, "dependsOn"],
        message: `task ${task.id} depends on ${id}, which the plan doesn't have`,
      });
    }
  });
  const cycle = dependencyCycle(tasks);
  if (cycle) ctx.addIssue({ code: "custom", path: ["tasks"], message: cycleMessage(cycle) });
}

/** Adds an issue for each milestone task the task list lacks, and each task in two milestones. */
function checkMilestones(
  milestones: readonly BuildMilestone[],
  tasks: readonly { id: string }[],
  ctx: z.RefinementCtx,
): void {
  const known = new Set(tasks.map((t) => t.id));
  const placed = new Set<string>();
  milestones.forEach((milestone, i) => {
    for (const id of milestone.tasks) {
      if (!known.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["milestones", i, "tasks"],
          message: `milestone ${milestone.id} names task ${id}, which the plan doesn't have`,
        });
      } else if (placed.has(id)) {
        ctx.addIssue({
          code: "custom",
          path: ["milestones", i, "tasks"],
          message: `task ${id} is in more than one milestone`,
        });
      }
      placed.add(id);
    }
  });
}

/** The fields of the Analyst's spec that every version of it has. */
const BuildSpecFieldsSchema = BuildSpecTextSchema.extend({
  /** The build plan's title. */
  title: z.string().min(1),
  /** The criteria the owner stated, word for word. Empty when the owner stated none. */
  ownerCriteria: z.array(OwnerCriterionSchema).default([]),
  criteria: z.array(BuildCriterionSchema.extend({ verification: VerificationMethodSchema })).min(1),
  size: BuildSizeSchema,
  usageEstimate: UsageEstimateSchema,
  secrets: z.array(BuildSecretSchema).default([]),
  services: z.array(BuildServiceSchema).default([]),
  /** The open questions, each with a recommended answer and a criterion flag. */
  questions: z.array(BuildQuestionSchema).default([]),
});

/** Adds an issue for a recommendation that breaks the size threshold, and for each criterion listed twice. */
function checkSpec(
  spec: {
    size: BuildSize;
    criteria: readonly { id: string }[];
    ownerCriteria: readonly OwnerCriterion[];
    questions: readonly BuildQuestion[];
    recommendation: FlowRecommendation | null;
  },
  ctx: z.RefinementCtx,
): void {
  for (const id of duplicates(spec.ownerCriteria.map((c) => c.id))) {
    ctx.addIssue({
      code: "custom",
      path: ["ownerCriteria"],
      message: `owner criterion ${id} is listed twice`,
    });
  }
  const owned = new Set(spec.ownerCriteria.map((c) => c.id));
  spec.questions.forEach((q, i) => {
    if (q.conflictsWith != null && !owned.has(q.conflictsWith)) {
      ctx.addIssue({
        code: "custom",
        path: ["questions", i, "conflictsWith"],
        message: `ownerCriteria has no criterion ${q.conflictsWith}`,
      });
    }
  });
  if (spec.recommendation) {
    const { flow, highRisk } = spec.recommendation;
    const expected = thresholdFlow(spec.size, highRisk);
    if (flow !== expected) {
      ctx.addIssue({
        code: "custom",
        path: ["recommendation", "flow"],
        message: `a ${spec.size} task that is ${highRisk ? "" : "not "}high-risk gets the ${expected} flow, not ${flow}`,
      });
    }
  }
  for (const id of duplicates(spec.criteria.map((c) => c.id))) {
    ctx.addIssue({
      code: "custom",
      path: ["criteria"],
      message: `criterion ${id} is listed twice`,
    });
  }
}

/**
 * The Analyst's answer: the spec. Each criterion names its verification
 * method; the size and the usage estimate are the Analyst's estimates, which
 * the owner can change. A new answer must carry a recommendation that keeps
 * to the size threshold; `SavedBuildSpecSchema` reads saved answers.
 */
export const BuildSpecSchema = BuildSpecFieldsSchema.extend({
  /** The flow the Analyst recommends, which the owner can override either way. */
  recommendation: FlowRecommendationSchema,
})
  .strict()
  .superRefine(checkSpec);
export type BuildSpec = z.infer<typeof BuildSpecSchema>;

/**
 * A saved Analyst spec, which can come from a version before the flow
 * recommendation: such a spec has a `null` recommendation, and its plan
 * asks the owner for the flow without one.
 */
export const SavedBuildSpecSchema = BuildSpecFieldsSchema.extend({
  /** The flow the Analyst recommends, or `null` for a spec from before recommendations. */
  recommendation: FlowRecommendationSchema.nullable().default(null),
})
  .strict()
  .superRefine(checkSpec);
export type SavedBuildSpec = z.infer<typeof SavedBuildSpecSchema>;

/** The Architect's answer: the architecture, the shared files, the milestones, and the task graph. */
export const BuildDesignSchema = z
  .object({
    /** The architecture, in Markdown. */
    architecture: z.string().min(1),
    /** Files that several tasks read or change, such as shared types. */
    sharedFiles: z.array(RepoPathSchema).default([]),
    milestones: z.array(BuildMilestoneSchema).min(1),
    tasks: z.array(BuildTaskSchema).min(1),
    /**
     * The project's gate commands: setup, test, type check, and lint.
     * Absent in a design saved before the Architect stated them.
     */
    commands: DesignCommandsSchema.nullish(),
  })
  .strict()
  .superRefine((design, ctx) => {
    for (const id of duplicates(design.tasks.map((t) => t.id))) {
      ctx.addIssue({ code: "custom", path: ["tasks"], message: `task ${id} is listed twice` });
    }
    checkTaskGraph(design.tasks, ctx);
    checkMilestones(design.milestones, design.tasks, ctx);
  });
export type BuildDesign = z.infer<typeof BuildDesignSchema>;

function duplicates(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  return [...new Set(ids.filter((id) => seen.size === seen.add(id).size))];
}

/** A planning question that the Project manager answered with the Analyst's recommended answer. */
export const BuildDefaultedAnswerSchema = z
  .object({
    question: z.string().min(1),
    answer: z.string().min(1),
  })
  .strict();
export type BuildDefaultedAnswer = z.infer<typeof BuildDefaultedAnswerSchema>;

export const BuildPlanSchema = z
  .object({
    /** The plan's version; a revised plan gets the next one. */
    version: z.number().int().positive().default(1),
    title: z.string().min(1),
    /** The build size, which the Analyst estimates and the owner can change. */
    size: BuildSizeSchema.default("medium"),
    /** The GitHub issue the plan starts from, or `null` for a request in the owner's words. */
    issue: BuildIssueSchema.nullable().default(null),
    /** The Analyst's stories and edge cases. */
    spec: BuildSpecTextSchema.nullable().default(null),
    usageEstimate: UsageEstimateSchema.nullable().default(null),
    /** The secrets the build needs, which the owner ticks for the project before approval. */
    secrets: z.array(BuildSecretSchema).default([]),
    services: z.array(BuildServiceSchema).default([]),
    // Both flow fields are optional rather than defaulted, so that a plan
    // frozen before them keeps its hash.
    /** The Analyst's flow recommendation. Absent or `null` for a plan without one. */
    recommendation: FlowRecommendationSchema.nullable().optional(),
    /**
     * The owner's flow choice, which can override the recommendation either
     * way. Absent or `null` means nobody asked the owner yet, and a freeze
     * needs it. A frozen plan without it runs as a pipeline build.
     */
    flow: BuildFlowSchema.nullable().optional(),
    /**
     * The criteria the owner stated, word for word. They rank above the
     * derived `criteria`, the defaulted answers, and the policy's wording.
     * Absent rather than empty, so that a plan without them keeps its hash.
     */
    ownerCriteria: z.array(OwnerCriterionSchema).optional(),
    /**
     * The owner's brief, word for word: the request as the owner wrote it,
     * given at planning. The Brief tester reads it beside the owner's
     * criteria. Absent rather than empty, so that a plan without it keeps
     * its hash.
     */
    ownerBrief: z.string().min(1).optional(),
    criteria: z.array(BuildCriterionSchema).min(1),
    /** The Architect's architecture, in Markdown. */
    architecture: z.string().min(1).nullable().default(null),
    sharedFiles: z.array(RepoPathSchema).default([]),
    milestones: z.array(BuildMilestoneSchema).default([]),
    tasks: z.array(BuildTaskSchema).min(1),
    commands: BuildCommandsSchema,
    /** Places every seat on this vendor. `null` leaves each seat on its own placement. */
    singleVendor: VendorSchema.nullable().default(null),
    /**
     * Gives the build's Codex calls, its review run included, the models of
     * `CODEX_ASTRA_TIER_MODELS`: Astra at the large tier and Sol at the
     * medium tier. Absent rather than false, so that a plan without it keeps
     * its hash.
     */
    codexAstra: z.boolean().optional(),
    /** Placement overrides by seat, over the role defaults and the single-vendor setting. */
    placements: z.record(RoleNameSchema, PlacementOverrideSchema).default({}),
    /**
     * Review run settings in place of the build size's defaults
     * (`buildReviewSettings`). Absent rather than empty, so that a plan
     * without them keeps its hash.
     */
    review: BuildReviewSettingsSchema.optional(),
    /**
     * The owner's push answer: `true` lets the build push its branch and open
     * its pull request, and `false` keeps the branch local. `null` means
     * nobody asked the owner yet, and the build stops at an escalation before
     * the push. A freeze needs it.
     */
    push: z.boolean().nullable().default(null),
    /**
     * How many direct messages each agent can send the owner in one
     * milestone. Absent means `DIRECT_MESSAGE_LIMIT`.
     */
    directMessagesPerMilestone: z.number().int().min(0).max(100).optional(),
    /**
     * How many questions each agent can ask about one task before a further
     * question goes to the Project manager as an escalation. Absent means
     * `QUESTION_CAP`.
     */
    questionsPerTask: z.number().int().min(0).max(100).optional(),
    /**
     * `false` skips the brief tests step: no agent writes behavior tests from
     * the owner's criteria before the review. Absent means the step runs for
     * a plan with owner's criteria.
     */
    briefTests: z.boolean().optional(),
    /**
     * The planning questions that the Project manager answered with the
     * Analyst's recommended answer instead of asking the owner. Absent
     * means none.
     */
    defaultedAnswers: z.array(BuildDefaultedAnswerSchema).optional(),
  })
  .strict()
  .superRefine((plan, ctx) => {
    for (const id of duplicates(plan.criteria.map((c) => c.id))) {
      ctx.addIssue({
        code: "custom",
        path: ["criteria"],
        message: `criterion ${id} is listed twice`,
      });
    }
    for (const id of duplicates(plan.tasks.map((t) => t.id))) {
      ctx.addIssue({ code: "custom", path: ["tasks"], message: `task ${id} is listed twice` });
    }
    const known = new Set(plan.criteria.map((c) => c.id));
    plan.tasks.forEach((task, i) => {
      for (const id of task.criteria.filter((c) => !known.has(c))) {
        ctx.addIssue({
          code: "custom",
          path: ["tasks", i, "criteria"],
          message: `task ${task.id} names criterion ${id}, which the plan doesn't have`,
        });
      }
    });
    checkTaskGraph(plan.tasks, ctx);
    checkMilestones(plan.milestones, plan.tasks, ctx);
  });
export type BuildPlan = z.infer<typeof BuildPlanSchema>;
export type BuildPlanInput = z.input<typeof BuildPlanSchema>;

/** What a draft plan takes beyond the planning seats' answers. */
export interface BuildPlanExtras {
  /**
   * The policy file's commands. Each list that holds a command wins over
   * the Architect's list; the draft takes each empty or absent one from
   * the design.
   */
  commands: Partial<z.input<typeof BuildCommandsSchema>>;
  issue?: BuildIssueInput | null;
  /** The owner's brief, word for word, or absent. */
  ownerBrief?: string;
  push?: boolean | null;
}

/**
 * Drafts the full build plan from the Analyst's spec and the Architect's
 * design. The draft is input for `BuildPlanSchema`, which the freeze
 * applies, so the owner and the Project manager can still change it.
 */
export function draftBuildPlan(
  spec: SavedBuildSpec,
  design: BuildDesign,
  extras: BuildPlanExtras,
): BuildPlanInput {
  const defaulted = defaultedAnswers(spec.questions);
  return {
    title: spec.title,
    issue: extras.issue ?? null,
    spec: { summary: spec.summary, stories: spec.stories, edgeCases: spec.edgeCases },
    size: spec.size,
    usageEstimate: spec.usageEstimate,
    secrets: spec.secrets,
    services: spec.services,
    recommendation: spec.recommendation,
    flow: null,
    ...(spec.ownerCriteria.length > 0 ? { ownerCriteria: spec.ownerCriteria } : {}),
    ...(extras.ownerBrief ? { ownerBrief: extras.ownerBrief } : {}),
    criteria: spec.criteria,
    architecture: design.architecture,
    sharedFiles: design.sharedFiles,
    milestones: design.milestones,
    tasks: design.tasks,
    commands: draftCommands(extras.commands, design.commands),
    push: extras.push ?? null,
    // Absent rather than empty, so that a plan without questions keeps its hash.
    ...(defaulted.length > 0 ? { defaultedAnswers: defaulted } : {}),
  };
}

/** Each command list of the policy that holds a command, and the Architect's for the rest. */
function draftCommands(
  policy: BuildPlanExtras["commands"],
  design: DesignCommands | null | undefined,
): z.input<typeof BuildCommandsSchema> {
  const pick = (list: keyof DesignCommands) => {
    const own = policy[list] ?? [];
    return own.length > 0 ? own : (design?.[list] ?? []);
  };
  // The policy file has no build or start commands. A plan without them
  // leaves them out, so it keeps the shape of a plan from before them.
  const build = design?.build ?? [];
  const start = design?.start ?? [];
  return {
    setup: pick("setup"),
    test: pick("test"),
    typecheck: pick("typecheck"),
    lint: pick("lint"),
    ...(build.length > 0 ? { build } : {}),
    ...(start.length > 0 ? { start } : {}),
  };
}

/**
 * The answers that the Project manager takes by default: the recommended
 * answer of each question that changes no acceptance criterion. A question
 * that departs from an owner's criterion is never one of them, whatever the
 * owner said about recommended answers.
 */
export function defaultedAnswers(questions: readonly BuildQuestion[]): BuildDefaultedAnswer[] {
  return questions.flatMap((q) =>
    !q.changesCriterion && q.conflictsWith == null && q.recommendedAnswer != null
      ? [{ question: q.question, answer: q.recommendedAnswer }]
      : [],
  );
}

/** The questions that depart from an owner's criterion, which only the owner answers. */
export function departingQuestions(
  questions: readonly BuildQuestion[],
): Array<BuildQuestion & { conflictsWith: string }> {
  return questions.filter(
    (q): q is BuildQuestion & { conflictsWith: string } => q.conflictsWith != null,
  );
}

/** How the owner hears a departing question: the criterion, the departure, and the choice. */
export function departingQuestionText(question: {
  question: string;
  conflictsWith: string;
}): string {
  return `This departs from owner criterion ${question.conflictsWith}: ${question.question} Keep the criterion or change it?`;
}

/** A request to start a build. */
export const BuildCreateSchema = z
  .object({
    /** The project the build belongs to, as the server knows it. */
    projectId: z.string().min(1),
    /** The box whose session plans and watches the build, when one does. */
    boxId: z.string().min(1).optional(),
    slug: BuildSlugSchema,
    /** The build plan. Absent means the build's latest frozen plan. */
    plan: BuildPlanSchema.optional(),
    /** The repository as the container sees it. Absent means the project root. */
    repoPath: z.string().min(1).optional(),
    /** The branch, tag, or commit the build branch starts from. Absent means `HEAD`. */
    base: z.string().min(1).optional(),
  })
  .strict();
export type BuildCreate = z.infer<typeof BuildCreateSchema>;
export type BuildCreateInput = z.input<typeof BuildCreateSchema>;

/** Build statuses that keep the container alive: the engine works on the build. */
export const ACTIVE_BUILD_STATUSES: readonly BuildStatus[] = ["running"];

/**
 * Build statuses that hold a box: a box runs at most one build in one of
 * these, so a second build in the box is refused. A finished, failed, or
 * cancelled build frees its box.
 */
export const BOX_BUILD_STATUSES: readonly BuildStatus[] = [
  "planning",
  "running",
  "paused",
  "waiting_escalation",
];

/**
 * Who paused a build: `owner` for a request, such as from the owner or the
 * Project manager, and `box` when the build's box stopped. A box start
 * resumes only a build that its box's stop paused.
 */
export const BuildPauseReasonSchema = z.enum(["owner", "box"]);
export type BuildPauseReason = z.infer<typeof BuildPauseReasonSchema>;

/**
 * What paused a build: a request (`owner`), a box stop (`box`), or a
 * resolution that names an engine defect (`engine_defect`). Only the owner's
 * resume ends an engine defect pause, once a separate session fixed the
 * engine.
 */
export const BuildPausedBySchema = z.enum(["owner", "box", "engine_defect"]);
export type BuildPausedBy = z.infer<typeof BuildPausedBySchema>;

/** The body of a pause or resume request to the engine. */
export const BuildControlSchema = z
  .object({ reason: BuildPauseReasonSchema.default("owner") })
  .strict();
export type BuildControl = z.infer<typeof BuildControlSchema>;
export type BuildControlInput = z.input<typeof BuildControlSchema>;

/** The closing record that the Scribe writes when a build is cancelled, relative to the build directory. */
export const BUILD_CLOSING_RECORD = "closing-record.md";

export const BuildTaskProgressSchema = z.object({
  id: PlanIdSchema,
  status: BuildTaskStatusSchema,
  /** Attempts started so far. */
  attempts: z.number().int().nonnegative(),
  /** The commit the task started from; the permission check covers every change since. */
  base: CommitShaSchema.optional(),
  /** The build branch's commit after the task passed. */
  commit: CommitShaSchema.nullable(),
  /** Why the last attempt failed, in one line. */
  lastFailure: z.string().optional(),
  /**
   * The last attempt the task gets. Absent means the engine's attempt cap;
   * a retry after an escalation raises it.
   */
  attemptCap: z.number().int().positive().optional(),
  /** The attempt the task goes on with after a resolved escalation. */
  resumeAt: z.number().int().positive().optional(),
  /**
   * The patch of the task's work that the engine set aside while the task
   * waited for an escalation and other tasks ran, relative to the build
   * directory. The task's next attempt starts with it.
   */
  setAside: z.string().min(1).optional(),
});
export type BuildTaskProgress = z.infer<typeof BuildTaskProgressSchema>;

/**
 * The Contracts step's progress. A small build, and a plan whose tasks list
 * no contract files, skip the step.
 */
export const BuildContractsProgressSchema = z.object({
  status: z.enum(["running", "done", "failed", "skipped"]),
  /** The attempts that started. */
  attempts: z.number().int().nonnegative(),
  /** The commit that holds the contracts and their stubs, once the step is done. */
  commit: CommitShaSchema.optional(),
  /** The last gate failure, in one line. */
  lastFailure: z.string().optional(),
  /** The last attempt the step gets; absent means `ATTEMPT_CAP` in the engine. */
  attemptCap: z.number().int().positive().optional(),
  /** The attempt the step goes on with after a resolved escalation. */
  resumeAt: z.number().int().positive().optional(),
});
export type BuildContractsProgress = z.infer<typeof BuildContractsProgressSchema>;

/** What raised an escalation. */
export const EscalationKindSchema = z.enum([
  /** A task failed the task gate on every attempt it has. */
  "attempt_cap",
  /** The Contracts step's Developer failed the task gate on every attempt it has. */
  "contracts",
  /** An agent call failed, was refused, or needs a person, such as a limit with no reset. */
  "agent_call",
  /** A seat's placement breaks a rule, such as a vendor that the single-vendor setting excludes. */
  "placement",
  /** A task's specialty can't be loaded, such as one whose skill was removed. */
  "specialty",
  /**
   * The build's review run needs a decision, or ended without reporting the
   * diff clean, such as at its round cap or with findings left for a person.
   */
  "review",
  /** A test, type check, or lint command of the build plan can't run at preflight. */
  "preflight",
  /**
   * Tests first can't lock the tests, such as tests that fail the red check
   * in every round, or revised tests that fail it after the coverage check.
   */
  "tests_first",
  /**
   * The brief tests can't make the build review ready: the test author's
   * suite fails the engine's checks, the build still fails a brief test
   * after the Developer's fix calls, or the Developer disputes a brief test,
   * which the owner decides.
   */
  "brief_tests",
  /**
   * The build doesn't work as a product before its review: the branch still
   * fails from a fresh clone after the Developer's fix calls, the
   * environment blocks a check, a UI check criterion has no passing test, a
   * bug found in use is still open after its fix calls, or the Developer
   * disputes a bug's test, which the owner decides.
   */
  "harden",
  /**
   * The build can't become release ready: a criterion without a passing
   * test, no recorded push answer, or a pull request whose checks don't pass.
   */
  "release_ready",
  /** A task broke a test that an earlier task made pass, on a second attempt after the first. */
  "oscillation",
  /** The build needs a secret that the project doesn't give it. */
  "missing_secret",
  /** The build needs an external service that it can't reach. */
  "missing_service",
  /**
   * An agent asked more questions about a task than the build plan's
   * question cap allows. The question past the cap goes to the Project
   * manager with the escalation.
   */
  "question_cap",
  /**
   * A test dispute that the Test engineer doesn't settle: a second dispute
   * about one test or a third in one task, which the Project manager rules
   * on, or an amendment that changes what a criterion means, which the
   * owner decides.
   */
  "test_dispute",
  /**
   * A contract dispute that the Contracts step doesn't settle: a second
   * dispute about one contract file or a third in one task, which the
   * Project manager rules on.
   */
  "contract_dispute",
  /**
   * The work that a waiting task set aside no longer applies on top of the
   * tasks that ran since. The patch stays in the task's directory.
   */
  "set_aside",
  /**
   * A task's attempt passed every other gate check but changed files outside
   * its owned files, which the plan left out of the task. The Project manager
   * can give the task the files with `own`.
   */
  "unowned_files",
]);
export type EscalationKind = z.infer<typeof EscalationKindSchema>;

/** Who resolves an escalation. */
export const EscalationLevelSchema = z.enum(["project_manager", "owner"]);
export type EscalationLevel = z.infer<typeof EscalationLevelSchema>;

/** Whether an escalation still waits for a decision. */
export const EscalationStatusSchema = z.enum(["open", "resolved"]);
export type EscalationStatus = z.infer<typeof EscalationStatusSchema>;

/**
 * What a resolution does:
 *
 * - `retry`: runs the paused work again. A task gets a new set of attempts.
 * - `reorder`: sets a new order for the tasks that aren't done, then retries.
 * - `clarify`: adds a clarification that the plan already implies to the
 *   task's context, then retries.
 * - `decide`: answers the decision that the build's review run waits for,
 *   then retries.
 * - `escalate`: hands the escalation to the owner, with a note that says why.
 * - `park`: for an escalation of a proof step, tests first, harden, or
 *   release ready, whose work is done but whose proof the engine can't
 *   trace or lock because of an engine defect: marks the criteria in
 *   `criteria` parked and goes on without a pause. The push waits until the
 *   owner accepts each parked criterion.
 */
export const EscalationActionSchema = z.enum([
  "retry",
  "reorder",
  "clarify",
  "decide",
  "escalate",
  "park",
]);
export type EscalationAction = z.infer<typeof EscalationActionSchema>;

/**
 * Why an escalation happened, when the resolver knows it isn't the task's
 * own problem. `engine_defect`: a defect in the engine raised it, so the
 * build pauses and a separate session fixes the engine.
 */
export const EscalationCauseSchema = z.enum(["engine_defect"]);
export type EscalationCause = z.infer<typeof EscalationCauseSchema>;

/** A part of the build plan that a resolution changes. */
export const PlanChangeSchema = z.enum([
  "criteria",
  "scope",
  "milestones",
  "contracts",
  "architecture",
]);
export type PlanChange = z.infer<typeof PlanChangeSchema>;

/**
 * The plan changes that only the owner decides. The Project manager can
 * approve a change to contracts or architecture after a planning meeting.
 */
export const OWNER_PLAN_CHANGES: readonly PlanChange[] = ["criteria", "scope", "milestones"];

/**
 * The ID of a bug that the harden step found by using the product, such as
 * `BUG:2`. A plan ID can't hold a colon, so no bug ID names a criterion.
 */
export const BugIdSchema = z.string().regex(/^BUG:[1-9][0-9]*$/);

const resolutionFields = {
  action: EscalationActionSchema,
  /** Who decided: the Project manager, or the owner, whose answer the Project manager relays. */
  by: EscalationLevelSchema.default("project_manager"),
  /** Why, or the clarification itself for `clarify`. */
  note: z.string().min(1).optional(),
  /** With `reorder`: the task IDs in the order they run. */
  order: z.array(PlanIdSchema).min(1).optional(),
  /** With `decide`: the answer to the review run's decision. */
  decision: DecisionAnswerSchema.optional(),
  /** For a release ready escalation: the owner's push answer, which the build plan records. */
  push: z.boolean().optional(),
  /** The parts of the build plan that the decision changes. */
  changes: z.array(PlanChangeSchema).default([]),
  /**
   * With `retry` or `clarify` for an escalation with a task: files or globs
   * that the task may change from now on, added to its owned files in the
   * build plan, such as a file that the plan left out of every task. For a
   * `contracts`, `tests_first`, `brief_tests`, `harden`, `review`, or
   * `release_ready` escalation: files that the step's seat may change from
   * its next run on, such as an existing catalog test that a contract change
   * breaks.
   */
  own: z.array(RepoPathSchema).min(1).optional(),
  /**
   * With `retry` or `clarify` for a `preflight` escalation: the shell
   * command of a hand repair of the build's environment, such as a link that
   * a setup command needs. The engine adds it to the plan's setup commands,
   * after the repairs that earlier resolutions added and before the plan's
   * own, so that every later setup run, such as the one after a container
   * restart, replays it.
   */
  setup: z.string().trim().min(1).optional(),
  /**
   * What caused the escalation. With `engine_defect`, the engine writes the
   * note to an engine defect note and pauses the build until the owner
   * resumes it, except with `park`, after which the build goes on. Needs
   * `note`, and an action other than `escalate`.
   */
  cause: EscalationCauseSchema.optional(),
  /**
   * With `park`: the criteria to park, each one that the escalation's
   * `criteria` names. With the owner's `retry` that changes the scope, for
   * the escalation that holds the push: the parked criteria that the owner
   * accepts. Absent there means every criterion that the escalation names.
   */
  criteria: z.array(PlanIdSchema).min(1).optional(),
  /**
   * With the owner's `retry` that changes the scope, for an escalation whose
   * `bugs` names bugs that are still open: the bugs that the owner accepts
   * as known. Absent on a `harden` escalation means every bug that it names.
   * A `release_ready` escalation accepts only the bugs that this names.
   */
  bugs: z.array(BugIdSchema).min(1).optional(),
};

/** Adds an issue for each field that a resolution's action needs and lacks. */
export function checkEscalationResolve(
  r: {
    action: EscalationAction;
    note?: string;
    order?: string[];
    decision?: unknown;
    cause?: EscalationCause;
    criteria?: string[];
    bugs?: string[];
  },
  ctx: z.RefinementCtx,
): void {
  if (r.action === "park" && r.cause !== "engine_defect") {
    ctx.addIssue({
      code: "custom",
      path: ["cause"],
      message: "park is for an engine defect: add the engine_defect cause",
    });
  }
  if (r.criteria !== undefined && r.action !== "park" && r.action !== "retry") {
    ctx.addIssue({
      code: "custom",
      path: ["criteria"],
      message: `${r.action} takes no criteria: they go with park, or with the owner's retry that accepts parked criteria`,
    });
  }
  if (r.bugs !== undefined && r.action !== "retry") {
    ctx.addIssue({
      code: "custom",
      path: ["bugs"],
      message: `${r.action} takes no bugs: they go with the owner's retry that accepts them as known`,
    });
  }
  if (r.cause === "engine_defect" && r.note === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["note"],
      message: "an engine defect needs note, which describes the defect",
    });
  }
  if (r.cause === "engine_defect" && r.action === "escalate") {
    ctx.addIssue({
      code: "custom",
      path: ["cause"],
      message: "an engine defect pauses the build for the owner already: use another action",
    });
  }
  const needs: Partial<Record<EscalationAction, "note" | "order" | "decision" | "criteria">> = {
    reorder: "order",
    clarify: "note",
    decide: "decision",
    escalate: "note",
    park: "criteria",
  };
  const field = needs[r.action];
  if (field && r[field] === undefined) {
    ctx.addIssue({ code: "custom", path: [field], message: `${r.action} needs ${field}` });
  }
}

/** The fields of a resolve request, before the check that each action has what it needs. */
export const EscalationResolveFieldsSchema = z
  .object({ escalation: PlanIdSchema, ...resolutionFields })
  .strict();

/** A resolve request: how to resolve one escalation of a build. */
export const EscalationResolveSchema =
  EscalationResolveFieldsSchema.superRefine(checkEscalationResolve);
export type EscalationResolve = z.infer<typeof EscalationResolveSchema>;
export type EscalationResolveInput = z.input<typeof EscalationResolveSchema>;

/** How an escalation was resolved. */
export const EscalationResolutionSchema = z.object({
  ...resolutionFields,
  resolvedAt: IsoDateTimeSchema,
});
export type EscalationResolution = z.infer<typeof EscalationResolutionSchema>;

export const EscalationSchema = z.object({
  id: PlanIdSchema,
  kind: EscalationKindSchema,
  level: EscalationLevelSchema,
  taskId: PlanIdSchema.nullable(),
  /**
   * The tasks the escalation pauses: its task and every task that depends
   * on it. Empty for an escalation without a task, which pauses the build.
   */
  tasks: z.array(PlanIdSchema).default([]),
  /** The review run that the escalation is about, when one is. */
  runId: RunIdSchema.optional(),
  /**
   * The step that raised the escalation. The step's later seat calls hear a
   * `clarify` resolution's note. Absent for an escalation saved before the
   * state kept it; its escalation file has it.
   */
  step: BuildStepSchema.optional(),
  /** One line that says what happened. */
  summary: z.string().min(1),
  /** The escalation file, relative to the build directory. */
  file: z.string().min(1),
  status: EscalationStatusSchema.default("open"),
  /** Why the escalation went to the owner after it was raised. */
  ownerReason: z.string().min(1).optional(),
  /** How the escalation was resolved, once it was. */
  resolution: EscalationResolutionSchema.optional(),
  /**
   * The engine defect note, relative to the build directory, when the
   * resolution named an engine defect as the cause.
   */
  defectNote: z.string().min(1).optional(),
  /**
   * For an escalation of a proof step, tests first, harden, or release
   * ready: the criteria that the step can't prove, which a `park` resolution
   * can name. Absent for any other escalation, and for one that an engine from before
   * parking raised.
   */
  criteria: z.array(PlanIdSchema).optional(),
  /**
   * For the release ready escalation that holds the push: the parked
   * criteria that wait for the owner's acceptance.
   */
  parkedCriteria: z.array(PlanIdSchema).optional(),
  /**
   * For a harden or release ready escalation: the bugs found in use whose
   * tests still fail, or whose test the Developer disputes. Only the owner
   * can accept one as known, with the resolution's `bugs`.
   */
  bugs: z.array(BugIdSchema).optional(),
  createdAt: IsoDateTimeSchema,
});
export type Escalation = z.infer<typeof EscalationSchema>;

/** Whether an escalation is open and what it pauses, or how it was resolved, in a few words. */
export function escalationState(e: Escalation): string {
  if (e.resolution) {
    return `resolved by the ${e.resolution.by.replace("_", " ")}: ${e.resolution.action}`;
  }
  return `open, pauses ${e.tasks.length > 0 ? e.tasks.join(", ") : "the build"}`;
}

/**
 * The engine defect note that holds a build paused for an engine defect:
 * the note of the latest escalation that names one. `undefined` for a
 * build that isn't paused for an engine defect.
 */
export function engineDefectNote(state: {
  pausedBy?: BuildPausedBy;
  escalations: readonly Pick<Escalation, "defectNote">[];
}): string | undefined {
  if (state.pausedBy !== "engine_defect") return undefined;
  return [...state.escalations].reverse().find((e) => e.defectNote)?.defectNote;
}

/** A build's saved state, in `.aio/builds/SLUG/state.json`. */
export const BuildStateSchema = z.object({
  /** The state file's format version. */
  version: z.literal(1),
  /** Names the build on leases and agent events. */
  id: BuildIdSchema,
  slug: BuildSlugSchema,
  projectId: z.string().min(1),
  /** The box whose session plans and watches the build, or `null`. */
  boxId: z.string().min(1).nullable(),
  /** The project container whose engine runs the build. */
  container: z.string().min(1),
  title: z.string(),
  /** The project's repository, which the build never changes. */
  repoPath: z.string().min(1),
  /** The commit the build branch started from. */
  base: CommitShaSchema,
  branch: z.string().min(1),
  /** The build worktree, where every agent and the task gate work. */
  worktree: z.string().min(1),
  status: BuildStatusSchema,
  step: BuildStepSchema,
  tasks: z.array(BuildTaskProgressSchema),
  /** The Contracts step's progress, once the step started. */
  contracts: BuildContractsProgressSchema.optional(),
  escalations: z.array(EscalationSchema),
  /** The order the tasks run in, which a resolution set. Absent means plan order. */
  taskOrder: z.array(PlanIdSchema).optional(),
  /** The placement levels above the role defaults; see `SeatPlacements` in the engine. */
  placements: BuildPlacementsSchema,
  /** The end of a timed pause, such as a vendor's limit reset. */
  pausedUntil: IsoDateTimeSchema.optional(),
  /** Who paused the build, while it is paused by a request, a box stop, or an engine defect. */
  pausedBy: BuildPausedBySchema.optional(),
  /**
   * `true` while the build is paused and the pause holds: no agent call or
   * gate runs, so the worktree stays as it is until a resume. Absent while
   * the build runs, and while a paused build finishes its current agent
   * call or gate.
   */
  idle: z.literal(true).optional(),
  /** The closing record of a cancelled build, relative to the build directory. */
  closingRecord: z.string().min(1).optional(),
  /**
   * When the owner deleted the build: its branch and worktree are gone, and
   * its directory keeps the record. A deleted build never resumes.
   */
  deletedAt: IsoDateTimeSchema.optional(),
  /** Why the build waits or failed, in one or two sentences. */
  note: z.string().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type BuildState = z.infer<typeof BuildStateSchema>;
