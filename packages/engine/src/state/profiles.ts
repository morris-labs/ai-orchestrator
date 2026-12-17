// Profiles and role assignment (design.md, "Profiles" and "Vendor roles").
import {
  BALANCED_CLAUDE_ROUNDS,
  VENDOR_ROLES,
  WHOLE_PROJECT_EXCLUDES,
  profileRoles,
} from "@aio/contracts";
import type {
  AgentRole,
  FileGroup,
  FlowReview,
  Profile,
  RoleAssignment,
  RunDepth,
  Vendor,
} from "@aio/contracts";
import { matchesAny, matchesGlob } from "../policy/glob.js";
import { FOCUS_AREAS } from "../prompts/templates.js";

// The profile defaults live in the contracts, so the Review app can show them.
export { BALANCED_CLAUDE_ROUNDS, profileRoles };

export interface RoleOptions {
  profile: Profile;
  round: number;
  /** Vendors with an adapter. */
  available: readonly Vendor[];
  /** Roles a person assigned by hand. */
  manual?: Partial<RoleAssignment>;
  /** High overlap switched reviewers to alternate across rounds. */
  alternating?: boolean;
  /** With `crossVendor`, the confirmer must differ from the fixer. */
  crossVendor: boolean;
}

/**
 * `preferred` when it can run, or the first vendor that can take the role. A
 * run with no such vendor still gets any available one, so it can start.
 */
function firstAvailable(
  role: AgentRole,
  preferred: Vendor,
  available: readonly Vendor[],
  avoid?: Vendor,
): Vendor {
  if (available.includes(preferred) && preferred !== avoid) return preferred;
  const order: Vendor[] = ["codex", "copilot", "claude"];
  return (
    order.find((v) => available.includes(v) && v !== avoid && VENDOR_ROLES[v].includes(role)) ??
    order.find((v) => available.includes(v) && v !== avoid) ??
    order.find((v) => available.includes(v)) ??
    preferred
  );
}

/** The role assignment for a round, after manual changes, availability, and alternation. */
export function assignRoles(options: RoleOptions): RoleAssignment {
  const base = profileRoles(options.profile, options.round);
  const manual = options.manual ?? {};
  let reviewer = (manual.reviewer ?? base.reviewer).filter((v) => options.available.includes(v));
  if (reviewer.length === 0)
    reviewer = [firstAvailable("reviewer", base.reviewer[0] as Vendor, options.available)];
  if (options.alternating && reviewer.length > 1) {
    reviewer = [reviewer[(options.round - 1) % reviewer.length] as Vendor];
  }
  const fixer = firstAvailable("fixer", manual.fixer ?? base.fixer, options.available);
  const disprover = firstAvailable(
    "disprover",
    manual.disprover ?? base.disprover,
    options.available,
  );
  const confirmer = firstAvailable(
    "confirmer",
    manual.confirmer ?? base.confirmer,
    options.available,
    options.crossVendor ? fixer : undefined,
  );
  return { reviewer, disprover, confirmer, fixer };
}

export interface ReviewTask {
  /** Stable key for the call cache, such as `G01-codex`. */
  key: string;
  vendor: Vendor;
  /** `null` for a whole-diff review. */
  groupId: string | null;
  focusAreas: readonly string[] | null;
  /**
   * A reviewer that reads by feature flow: the flow, and the changed files
   * it covers. Absent for a file group or whole-diff reviewer.
   */
  flow?: { review: FlowReview; changed: readonly string[] };
  /**
   * 2 for the second, independent finder pass of a file group reviewer
   * (`finderPasses`). Absent for the first pass.
   */
  pass?: 2;
  /**
   * The hunks of the group that this task reviews, when the group is split
   * across several calls (`splitLargeTasks`), with the part's place. Absent
   * when the task reviews the whole group.
   */
  part?: { hunkIds: readonly string[]; index: number; of: number };
}

/** The most hunks one Claude reviewer call takes. A larger group splits (`splitLargeTasks`). */
export const CLAUDE_REVIEW_HUNK_CAP = 15;

/**
 * Splits each Claude file group task whose group has more than `cap` hunks
 * into parts of nearly equal size, in the group's hunk order, each with its
 * own key (`G04-claude-part2`). A Claude reviewer given a large group
 * answers from the diff without reading the code around it, so each call
 * gets a share it can trace. Flow, whole-diff, and other vendors' tasks
 * stay whole, as does a task that `keepWhole` names.
 */
export function splitLargeTasks(
  tasks: readonly ReviewTask[],
  groups: readonly FileGroup[],
  cap = CLAUDE_REVIEW_HUNK_CAP,
  keepWhole: (group: FileGroup) => boolean = () => false,
): ReviewTask[] {
  return tasks.flatMap((t) => {
    const group = t.groupId && !t.flow ? groups.find((g) => g.id === t.groupId) : undefined;
    if (t.vendor !== "claude" || !group || group.hunks.length <= cap || keepWhole(group)) {
      return [t];
    }
    const of = Math.ceil(group.hunks.length / cap);
    const size = Math.ceil(group.hunks.length / of);
    return Array.from({ length: of }, (_, i) => ({
      ...t,
      key: `${t.key}-part${i + 1}`,
      part: {
        hunkIds: group.hunks.slice(i * size, (i + 1) * size).map((h) => h.id),
        index: i + 1,
        of,
      },
    }));
  });
}

/**
 * The flow reviewers of a run's first round: one call per flow that covers a
 * changed file, on the first reviewer that takes groups, or the first
 * reviewer when none does. A flow file is a path or a glob. Lockfiles and
 * generated, vendored, and minified files (`WHOLE_PROJECT_EXCLUDES`) stay
 * out of a flow: the file group reviewers read them.
 */
export function planFlowReviews(
  reviewers: readonly Vendor[],
  groups: readonly FileGroup[],
  flows: readonly FlowReview[],
): ReviewTask[] {
  const vendor = reviewers.find((v) => v !== "copilot") ?? reviewers[0];
  if (!vendor) return [];
  const changed = [...new Set(groups.flatMap((g) => g.files))];
  return flows.flatMap((review) => {
    const covered = changed.filter(
      (file) =>
        review.files.some((p) => p === file || matchesGlob(file, p)) &&
        !matchesAny(file, WHOLE_PROJECT_EXCLUDES),
    );
    if (covered.length === 0) return [];
    return [
      {
        key: `flow-${review.id}-${vendor}`,
        vendor,
        groupId: null,
        focusAreas: null,
        flow: { review, changed: covered },
      },
    ];
  });
}

/**
 * The reviewer calls of a round. Copilot reviews the whole diff. The other
 * reviewers take the groups: a major group gets two of them with split focus
 * areas, and a minor group gets one, in turn. In the `fast` profile every
 * group gets two.
 *
 * At the `standard` depth each group gets one reviewer, in turn among the
 * reviewers that take groups. Copilot reviews the whole diff only when it's
 * the only reviewer or a person named it, in `named`.
 */
export function planReviews(
  reviewers: readonly Vendor[],
  groups: readonly FileGroup[],
  profile: Profile,
  options: {
    depth?: RunDepth;
    named?: readonly Vendor[] | undefined;
    /** Every reviewer takes groups, because the diff is too large for one call to read. */
    groupsOnly?: boolean;
    /** True for a group that gets one reviewer, such as a low-yield group (`lowYieldKinds`). */
    oneReviewer?: (group: FileGroup) => boolean;
  } = {},
): ReviewTask[] {
  const tasks: ReviewTask[] = [];
  const perGroup = options.groupsOnly ? [...reviewers] : reviewers.filter((v) => v !== "copilot");
  const standard = options.depth === "standard";
  const wholeDiff =
    !options.groupsOnly &&
    reviewers.includes("copilot") &&
    (!standard || perGroup.length === 0 || options.named?.includes("copilot") === true);
  // With no groups the diff is empty, and a whole-diff review has nothing to read.
  if (wholeDiff && groups.length > 0) {
    tasks.push({ key: "all-copilot", vendor: "copilot", groupId: null, focusAreas: null });
  }
  groups.forEach((group, index) => {
    if (perGroup.length === 0) return;
    const two =
      !standard &&
      perGroup.length >= 2 &&
      (group.kind === "major" || profile === "fast") &&
      options.oneReviewer?.(group) !== true;
    if (two) {
      for (let i = 0; i < 2; i++) {
        const vendor = perGroup[i] as Vendor;
        tasks.push({
          key: `${group.id}-${vendor}`,
          vendor,
          groupId: group.id,
          focusAreas: FOCUS_AREAS[i] ?? null,
        });
      }
    } else {
      const vendor = perGroup[index % perGroup.length] as Vendor;
      tasks.push({ key: `${group.id}-${vendor}`, vendor, groupId: group.id, focusAreas: null });
    }
  });
  return tasks;
}
