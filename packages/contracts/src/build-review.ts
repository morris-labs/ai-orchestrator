// The settings of a build's review run: what the build size gives, and what
// the build plan's `review` field changes. See "Build review" in the
// `docs/build-pipeline/design.md` file.
import { z } from "zod";
import { ProfileSchema, RunDepthSchema, type Profile, type RunDepth } from "./runs.js";
import { ModelTierChoiceSchema, type ModelTierChoice } from "./tiers.js";
import { YieldRulesSchema, type YieldRulesInput } from "./yield.js";

/**
 * The review settings a build plan names in place of its size's. Each one
 * it leaves out comes from `BUILD_REVIEW_BY_SIZE`.
 */
export const BuildReviewSettingsSchema = z
  .object({
    /** The review profile, which chooses the reviewers of a run on more than one vendor. */
    profile: ProfileSchema.optional(),
    /** `standard` for one pass per group, or `thorough` for the full pipeline. */
    depth: RunDepthSchema.optional(),
    /** `auto` chooses a tier per group and role; a tier fixes it for every call. */
    modelTier: ModelTierChoiceSchema.optional(),
    /** The most review rounds before the run stops for a decision. */
    roundCap: z.number().int().min(1).max(25).optional(),
    /** One reviewer per milestone that reads the milestone's files as one feature flow. */
    flowReviews: z.boolean().optional(),
    /** The yield rules the review run turns off. Absent keeps every rule on. */
    yieldRules: YieldRulesSchema.optional(),
  })
  .strict();
export type BuildReviewSettingsInput = z.infer<typeof BuildReviewSettingsSchema>;

/** A build review run's settings, with the size's defaults filled in. */
export interface BuildReviewSettings {
  profile: Profile;
  depth: RunDepth;
  modelTier: ModelTierChoice;
  /** Absent means the depth's own round cap. */
  roundCap?: number;
  flowReviews: boolean;
  /** The yield rules the plan turns off. Absent keeps every rule on. */
  yieldRules?: YieldRulesInput;
}

/**
 * The review settings of each build size. A small build keeps a standalone
 * run's defaults. A medium build gets the full pipeline. A large build also
 * gets large-tier models for every call and a flow reviewer per milestone.
 * The round cap bounds how many fix rounds the deeper review can add.
 */
export const BUILD_REVIEW_BY_SIZE: Record<"small" | "medium" | "large", BuildReviewSettings> = {
  small: { profile: "offload", depth: "standard", modelTier: "auto", flowReviews: false },
  medium: {
    profile: "balanced",
    depth: "thorough",
    modelTier: "auto",
    roundCap: 5,
    flowReviews: false,
  },
  large: {
    profile: "balanced",
    depth: "thorough",
    modelTier: "large",
    roundCap: 5,
    flowReviews: true,
  },
};

/**
 * The review settings of a build of `size`, with each setting that the
 * plan's `review` field names in place of the size's. A plan that lowers the
 * depth to `standard` without a round cap gets that depth's own cap.
 */
export function buildReviewSettings(
  size: keyof typeof BUILD_REVIEW_BY_SIZE,
  plan: BuildReviewSettingsInput = {},
): BuildReviewSettings {
  const base = BUILD_REVIEW_BY_SIZE[size];
  const depth = plan.depth ?? base.depth;
  const roundCap = plan.roundCap ?? (depth === base.depth ? base.roundCap : undefined);
  return {
    profile: plan.profile ?? base.profile,
    depth,
    modelTier: plan.modelTier ?? base.modelTier,
    ...(roundCap !== undefined ? { roundCap } : {}),
    flowReviews: plan.flowReviews ?? base.flowReviews,
    ...(plan.yieldRules !== undefined ? { yieldRules: plan.yieldRules } : {}),
  };
}
