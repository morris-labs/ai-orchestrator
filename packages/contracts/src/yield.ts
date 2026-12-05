// The yield rules of a review run: where the run spends less because the
// spend found little. A run with all of them on spends by yield; a request
// or a build plan turns any of them off. See "Yield rules" in the
// `docs/review-pipeline.md` file.
import { z } from "zod";

/**
 * The yield rules a request or a build plan turns off. Each rule is on
 * unless it's set to false.
 */
export const YieldRulesSchema = z
  .object({
    /**
     * A group whose files are all tests, config, or docs gets one medium-tier
     * reviewer with one focused question at the thorough depth, in place of
     * the full brief at the group's tier.
     */
    lowYieldGroups: z.boolean().optional(),
    /**
     * Continuations run only for a group or flow whose first pass found a
     * product bug at P3 or above.
     */
    continuations: z.boolean().optional(),
    /** The pattern sweep takes only confirmed product bugs at P3 or above as patterns. */
    sweep: z.boolean().optional(),
    /**
     * At the thorough depth, the disprover checks a group's P3 and nit
     * clusters in one batched call when the group has two or more of them.
     */
    batchVerify: z.boolean().optional(),
  })
  .strict();
export type YieldRulesInput = z.infer<typeof YieldRulesSchema>;

/** Every yield rule, with whether it's on. */
export type YieldRules = Required<{ [K in keyof YieldRulesInput]: boolean }>;

/** The names of the yield rules, in the order docs and options list them. */
export const YIELD_RULE_NAMES = [
  "lowYieldGroups",
  "continuations",
  "sweep",
  "batchVerify",
] as const;

/** The yield rules of a request: each one on unless the request turns it off. */
export function yieldRules(request: { yieldRules?: YieldRulesInput | undefined }): YieldRules {
  const named = request.yieldRules ?? {};
  return {
    lowYieldGroups: named.lowYieldGroups ?? true,
    continuations: named.continuations ?? true,
    sweep: named.sweep ?? true,
    batchVerify: named.batchVerify ?? true,
  };
}
