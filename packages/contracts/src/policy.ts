// The repository policy file, `<project>/.aio/policy.yaml` by default
// (see `ProjectSettings.policyPath`). The file is git-excluded and the review
// app edits it. Keys use the same camelCase as the schema, and unknown keys
// are rejected so a misspelled key fails loudly.
import { z } from "zod";
import { TierModelsSchema, TierPathRuleSchema } from "./tiers.js";

export const PolicyRuleSchema = z.object({
  id: z.string().min(1),
  /** The rule as reviewers and verifiers read it in their prompts. */
  text: z.string().min(1),
  /** Globs that limit the rule to some files. Absent means every file. */
  appliesTo: z.array(z.string().min(1)).optional(),
});
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

/** A command the gate runs, from `cwd` (relative to the repository) or the repository root. */
export const PolicyCommandSchema = z.object({
  command: z.string().min(1),
  cwd: z.string().min(1).optional(),
});
export type PolicyCommand = z.infer<typeof PolicyCommandSchema>;

export const DEFAULT_GROUP_SIZE_LIMIT = 400;

/**
 * When a build resumes an agent's session for a message, and when it starts
 * a fresh agent instead (the design's "Session resume"). A session larger
 * than `freshAboveTokens` whose vendor's prompt cache expired gets a fresh
 * agent, because a resume would reread its whole history at full price.
 */
export const BuildSessionSettingsSchema = z
  .object({
    /** The session size, in input tokens of its last turn, above which a cold session isn't resumed. */
    freshAboveTokens: z.number().int().nonnegative().default(100_000),
    /** How long each vendor's prompt cache lasts after a turn, in minutes. */
    cacheWindowMinutes: z
      .object({
        claude: z.number().nonnegative().default(60),
        codex: z.number().nonnegative().default(30),
        copilot: z.number().nonnegative().default(5),
      })
      .strict()
      .default({}),
  })
  .strict();
export type BuildSessionSettings = z.infer<typeof BuildSessionSettingsSchema>;

/** The most model turns that one call can take. */
const TurnCapSchema = z.number().int().positive().max(10_000);

/**
 * Limits on each agent call. `timeoutMinutes` sets how long one call can run
 * before the engine stops it, keyed by a build seat (`developer`), a build
 * call kind (`dispute`, `final-gate-fix`), or a review run role
 * (`reviewer`, `disprover`, `confirmer`, `fixer`, `sweeper`). For a build
 * call, the entry for its kind wins over the entry for its seat.
 * `maxTurns` sets the most model turns that one call of a review run role
 * can take, where the vendor's CLI has such a cap (Claude Code's
 * `--max-turns`).
 */
export const CallLimitsSchema = z
  .object({
    timeoutMinutes: z
      .record(
        z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/, {
          message: "use a seat, call kind, or role name in lowercase letters, digits, and hyphens",
        }),
        z
          .number()
          .int()
          .positive()
          .max(24 * 60),
      )
      .default({}),
    maxTurns: z
      .object({
        reviewer: TurnCapSchema.optional(),
        disprover: TurnCapSchema.optional(),
        confirmer: TurnCapSchema.optional(),
        fixer: TurnCapSchema.optional(),
        sweeper: TurnCapSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type CallLimits = z.infer<typeof CallLimitsSchema>;

export const PolicyFileSchema = z
  .object({
    version: z.literal(1),
    /** Globs whose files always count as major. */
    riskPaths: z.array(z.string().min(1)).default([]),
    rules: z.array(PolicyRuleSchema).default([]),
    /**
     * Commands that make a fresh checkout ready to build and test, such as a
     * dependency install. A build plan's setup list starts from this one.
     */
    setup: z.array(PolicyCommandSchema).optional(),
    tests: z.array(PolicyCommandSchema).default([]),
    /** Type check commands. A build plan's type check list starts from this one. */
    typecheck: z.array(PolicyCommandSchema).optional(),
    lint: z.array(PolicyCommandSchema).default([]),
    /** Facts about where the code runs, such as "Windows-only code paths under win/". */
    environmentLimits: z.array(z.string().min(1)).default([]),
    /** A group with more changed lines than this splits into smaller groups. */
    groupSizeLimit: z.number().int().positive().default(DEFAULT_GROUP_SIZE_LIMIT),
    /**
     * GitHub logins whose pull request comments the post-push loop imports.
     * The loop always imports Copilot's comments. When set, this list
     * replaces the repository's collaborators; absent means the
     * collaborators. Logins are case-insensitive.
     */
    commentAuthors: z.array(z.string().min(1)).optional(),
    /** Models per vendor and tier, over the built-in mappings. Refuses a blocked model. */
    tierModels: TierModelsSchema.optional(),
    /** Globs of files that no run groups or reviews, at every scope. */
    excludePaths: z.array(z.string().min(1)).optional(),
    /** Tiers for paths; the first rule that matches a file wins. */
    tierPaths: z.array(TierPathRuleSchema).optional(),
    /** When a build resumes an agent's session and when it starts a fresh one. */
    sessions: BuildSessionSettingsSchema.optional(),
    /** How long each agent call can run, and how many turns it can take. */
    calls: CallLimitsSchema.optional(),
  })
  .strict();
export type PolicyFile = z.infer<typeof PolicyFileSchema>;

/** The policy a repository gets when it has no policy file. */
export const DEFAULT_POLICY: PolicyFile = PolicyFileSchema.parse({ version: 1 });
