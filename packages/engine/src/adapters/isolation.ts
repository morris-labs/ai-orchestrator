// Whether one adapter call runs as the review user.
//
// A review role's call (every role but the fixer, read-only, and without
// the team chat bus) runs as the review user, `aio-review`, when its run
// chose the review user (`RunState.isolation`, which the core passes as
// `CliRequest.isolation`). A run chooses at its start, from the
// `reviewIsolation` setting and the launcher's probe
// (`decideRunIsolation()`), so every consumer follows one decision. A call
// without the run's choice, as in a test, runs as the review user when the
// adapter has the option and the launcher answers its probe.
//
// On an image whose launcher refuses or belongs to another engine build, a
// review role fails rather than run as the engine's user: a review role
// never falls back to the engine's user on an image that has the review
// user (owner decision 2026-12-07).
//
// The fixer and write calls stay the engine's user in phase 1: they write
// the checkout, which the review user can't. A call with the team chat bus
// stays too: the bus refuses connections from another uid.
//
// One rule holds whatever the run chose: a call whose scratch folder is on
// the review volume runs as the review user or not at all. The engine's
// user can't write the review user's folders there, so a disprover pinned
// to the engine's user would lose its reproduction script.
import { sep } from "node:path";
import type { AgentRole, ReviewIsolationMode, RunIsolation, Vendor } from "@aio/contracts";
import { REVIEW_PATHS, type ReviewPaths } from "../review-run/paths.js";
import { reviewRunner, type ReviewIsolationStatus, type ReviewRunner } from "./review-runner.js";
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

/** True when `path` is `dir` or lies inside it. */
function within(dir: string, path: string): boolean {
  const root = dir.replace(/\/+$/, "");
  return path === root || path.startsWith(`${root}${sep}`);
}

/**
 * Throws when a call that is about to run as the engine's user has its
 * scratch folder on the review volume: the engine's user can't write there.
 */
export function refuseScratchOnVolume(
  vendor: Vendor,
  req: CliRequest<unknown>,
  role: AgentRole,
  paths: ReviewPaths = REVIEW_PATHS,
): void {
  if (req.scratchDir === undefined || !within(paths.root, req.scratchDir)) return;
  throw new AdapterError(
    vendor,
    "unavailable",
    `The ${role} call's scratch folder ${req.scratchDir} is on the review volume, so the call must run as the review user, and it can't here.`,
  );
}

/**
 * How one call runs: isolated, with the runner and the review user's uid,
 * or as the engine's user. Throws an `unavailable` error when the call
 * must run as the review user and can't: its run chose the review user, the
 * image has a review launcher that can't run the call, or its scratch
 * folder is on the review volume.
 */
export async function planIsolation(
  vendor: Vendor,
  options: ReviewIsolationOptions | undefined,
  req: CliRequest<unknown>,
  role: AgentRole,
): Promise<IsolationPlan> {
  const paths = options?.paths ?? REVIEW_PATHS;
  const plain = (): IsolationPlan => {
    refuseScratchOnVolume(vendor, req, role, paths);
    return { isolated: false };
  };
  if (!isReviewCall(req, role) || req.isolation === "container-user") return plain();
  const required = req.isolation === "review-user";
  if (options === undefined) {
    if (!required) return plain();
    throw new AdapterError(
      vendor,
      "unavailable",
      `The ${role} call's run runs review roles as the review user, and this ${vendor} adapter has no review isolation.`,
    );
  }
  const runner = options.runner ?? reviewRunner();
  const status = await runner.probe();
  if (status.available) {
    return { isolated: true, runner, paths, reviewUid: status.reviewUid };
  }
  if (!required && (status.kind === "off" || status.kind === "missing")) return plain();
  throw new AdapterError(
    vendor,
    "unavailable",
    `The ${role} call must run as the review user, and the review launcher can't run it: ${status.reason}`,
  );
}

/** Thrown when a run can't start under the `reviewIsolation` setting. */
export class IsolationRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IsolationRefused";
  }
}

/** What fixes a launcher that can't run review roles. */
const LAUNCHER_FIX =
  'Rebuild the aio-agent image with scripts/build-image.sh and restart the project\'s container, or run "aio review isolation off" to run review roles as the container user.';

/**
 * What a run chooses at its start, from the `reviewIsolation` setting and
 * the launcher's probe. `off` never probes. In `auto`, a missing launcher,
 * as on an older image, runs review roles as the container user. In
 * `required`, anything but a working launcher refuses the run; in either,
 * a launcher that refuses or belongs to another engine build refuses it.
 * Throws `IsolationRefused` with the reason and the fix.
 */
export async function decideRunIsolation(
  mode: ReviewIsolationMode,
  probe: () => Promise<ReviewIsolationStatus>,
): Promise<RunIsolation> {
  if (mode === "off") {
    return { mode, effective: "container-user", reason: "The reviewIsolation setting is off." };
  }
  const status = await probe();
  if (status.available) {
    return {
      mode,
      effective: "review-user",
      reason: `The review launcher answered its probe; the review user's uid is ${status.reviewUid}.`,
    };
  }
  const absent = status.kind === "missing" || status.kind === "off";
  if (mode === "auto" && absent) {
    return { mode, effective: "container-user", reason: status.reason };
  }
  const lead =
    mode === "required" && absent
      ? "The reviewIsolation setting is required, and review roles can't run as the review user here"
      : "Review roles must run as the review user on an image that has the review launcher, and the launcher can't run them";
  throw new IsolationRefused(`${lead}: ${status.reason} ${LAUNCHER_FIX}`);
}
