// Whether one adapter call runs as the review user.
//
// A review role's call (every role but the fixer, read-only, and without
// the team chat bus) runs as the review user, `aio-review`, when the
// adapter has the option and the review launcher answers its probe. On an
// image without the launcher, the call runs as the engine's user, as before
// review isolation. On an image whose launcher refuses or belongs to
// another engine build, the call fails: a review role never falls back to
// the engine's user on an image that has the review user (owner decision
// 2026-12-07).
//
// The fixer and write calls stay the engine's user in phase 1: they write
// the checkout, which the review user can't. A call with the team chat bus
// stays too: the bus refuses connections from another uid.
import type { AgentRole, Vendor } from "@aio/contracts";
import { REVIEW_PATHS, type ReviewPaths } from "../review-run/paths.js";
import { reviewRunner, type ReviewRunner } from "./review-runner.js";
import { AdapterError, type CliRequest } from "./types.js";

/** An adapter's review isolation option. Absent means off: every call runs as the engine's user. */
export interface ReviewIsolationOptions {
  /** The review runner. Default: the engine's, from `reviewRunner()`. */
  runner?: ReviewRunner;
  /** The review volume and programs. Default: the image's. */
  paths?: ReviewPaths;
}

export type IsolationPlan =
  | { isolated: false }
  | { isolated: true; runner: ReviewRunner; paths: ReviewPaths; reviewUid: number };

/** True for a call that runs as the review user when isolation is on. */
export function isReviewCall(req: CliRequest<unknown>, role: AgentRole): boolean {
  return role !== "fixer" && req.tools !== "write" && req.team === undefined;
}

/**
 * How one call runs: isolated, with the runner and the review user's uid,
 * or as the engine's user. Throws an `unavailable` error when the image has
 * a review launcher that can't run the call.
 */
export async function planIsolation(
  vendor: Vendor,
  options: ReviewIsolationOptions | undefined,
  req: CliRequest<unknown>,
  role: AgentRole,
): Promise<IsolationPlan> {
  if (options === undefined || !isReviewCall(req, role)) return { isolated: false };
  const runner = options.runner ?? reviewRunner();
  const status = await runner.probe();
  if (status.available) {
    return {
      isolated: true,
      runner,
      paths: options.paths ?? REVIEW_PATHS,
      reviewUid: status.reviewUid,
    };
  }
  if (status.kind === "off" || status.kind === "missing") return { isolated: false };
  throw new AdapterError(
    vendor,
    "unavailable",
    `The ${role} call must run as the review user, and the review launcher can't run it: ${status.reason}`,
  );
}
