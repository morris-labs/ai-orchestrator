// Review isolation: whether review roles run as the review user,
// `aio-review`, instead of the container user. One global setting,
// `reviewIsolation`, chooses it; each run records what it chose at its
// start (`RunState.isolation`), so a resumed run keeps its user. See
// "Review isolation" in the `docs/review-pipeline.md` file and ADR 0010.
import { z } from "zod";

/**
 * The `reviewIsolation` setting.
 *
 * - `auto`: review roles run as the review user when the review launcher
 *   answers its probe, and as the container user on an image without the
 *   launcher, with a warning in the coverage statement.
 * - `required`: a run refuses to start when review roles can't run as the
 *   review user.
 * - `off`: review roles always run as the container user.
 *
 * In `auto` and `required`, a launcher that refuses, fails, or belongs to
 * another engine build stops the run: review roles never fall back to the
 * container user on an image that has the review user.
 */
export type ReviewIsolationMode = "auto" | "required" | "off";
// The annotation keeps the inferred type of `serverRoutes`, which holds the
// settings and the run state several times, under the compiler's size limit.
export const ReviewIsolationModeSchema: z.ZodType<ReviewIsolationMode, z.ZodTypeDef, unknown> =
  z.enum(["auto", "required", "off"]);

/** The setting's value when the settings name none. */
export const DEFAULT_REVIEW_ISOLATION: ReviewIsolationMode = "auto";

/** The setting in force: the stored value, or `auto`. */
export function reviewIsolationMode(settings: {
  reviewIsolation?: ReviewIsolationMode | undefined;
}): ReviewIsolationMode {
  return settings.reviewIsolation ?? DEFAULT_REVIEW_ISOLATION;
}

/** The user that a run's review roles run as. */
export type IsolationUser = "review-user" | "container-user";
export const IsolationUserSchema: z.ZodType<IsolationUser, z.ZodTypeDef, unknown> = z.enum([
  "review-user",
  "container-user",
]);

/** What a run chose at its start; `RunState.isolation`. */
export interface RunIsolation {
  /** The setting in force when the run started. */
  mode: ReviewIsolationMode;
  /** The user that the run's review roles and its verify stage's scripts run as. */
  effective: IsolationUser;
  /** Why, for a person, such as the launcher probe's answer. */
  reason: string;
}
// The annotation keeps the inferred type of `serverRoutes`, which holds the
// run state several times, under the compiler's size limit.
export const RunIsolationSchema: z.ZodType<RunIsolation, z.ZodTypeDef, unknown> = z.object({
  mode: ReviewIsolationModeSchema,
  effective: IsolationUserSchema,
  reason: z.string().min(1),
});

/**
 * The review launcher's answer to the engine's probe at startup.
 *
 * - `available`: review roles can run as the review user, `reviewUid`.
 * - `off`: the engine runs without review isolation.
 * - `missing`: the image has no launcher, as an older image.
 * - `refused`: sudo or the launcher refused, or the launcher failed.
 * - `mismatch`: the launcher belongs to another engine build.
 */
export interface ReviewLauncherProbe {
  kind: "available" | "off" | "missing" | "refused" | "mismatch";
  reason: string;
  reviewUid?: number | undefined;
}
export const ReviewLauncherProbeSchema: z.ZodType<ReviewLauncherProbe, z.ZodTypeDef, unknown> =
  z.object({
    kind: z.enum(["available", "off", "missing", "refused", "mismatch"]),
    reason: z.string(),
    reviewUid: z.number().int().nonnegative().optional(),
  });

/** A short label for a run's isolation, such as `review user (auto)`. */
export function runIsolationText(isolation: RunIsolation | undefined): string {
  if (isolation === undefined) return "container user (run predates the setting)";
  const user = isolation.effective === "review-user" ? "review user" : "container user";
  return `${user} (${isolation.mode})`;
}

/** The coverage statement's warning for a run whose review roles ran as the container user. */
export const CONTAINER_USER_WARNING =
  "review roles ran as the container user, which can read the container's credentials";
