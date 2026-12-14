// Rebuilds each call's changes from the branch history, for a build recorded
// before the per-call patch recorder (W6). The records give each call's
// start commit and the branch head when it ended; the branch gives the
// commits.
//
// A commit between a call's start and its end is the call's own: the agent
// committed it. A commit outside every call is the engine's, made from the
// changes a call left uncommitted, such as the tests first commit after the
// Test engineer's rounds or the amendment after a test dispute. Those
// changes belong to the call that left them, uncommitted, and the replayed
// engine commits them again itself. When several calls started and ended at
// the commit's parent, the export can't tell their changes apart: the first
// of them gets the commit, and the others are marked as not isolated.
import type { Commit } from "./git.js";

/** A call's span on the branch. */
export interface CallSpan {
  key: string;
  /** The branch head when the call started, or `null` when no record says. */
  start: string | null;
  /** The branch head when the call ended, or `null` when no record says. */
  end: string | null;
  /** When the call ended, in ISO 8601. */
  at: string | null;
}

/** A review run's span in time: its fixer's commits land between `from` and `to`. */
export interface ReviewSpan {
  id: string;
  from: string;
  to: string | null;
}

/** A commit that holds a call's changes. */
export interface CallCommit {
  commit: Commit;
  /** True when the call committed it; false for changes the call left and the engine committed. */
  committed: boolean;
}

/** What `attribute` found for one call. */
export interface CallChanges {
  commits: CallCommit[];
  isolated: boolean;
  notes: string[];
}

/** Each commit of the branch, given to a call, to a review run, or to neither. */
export interface Attribution {
  calls: Map<string, CallChanges>;
  reviews: Map<string, Commit[]>;
  /** Engine commits that the replayed engine makes again on its own, such as setting a task aside. */
  engineOwn: Commit[];
  /** Commits that no call or run explains. A replay doesn't make them. */
  unattributed: Commit[];
}

/**
 * Commits that the engine makes from its own state, not from a call's
 * changes: the replayed engine makes them again.
 */
const ENGINE_OWN: readonly RegExp[] = [/^chore\(build\): set task \S+ aside/];

/**
 * Commits that the engine makes from a call's uncommitted changes, such as
 * the tests first commit or a task's finish commit. A review run's fixer
 * never makes one, so a review run's time window doesn't claim them: commit
 * dates have whole seconds, and a fast build ends calls and starts its
 * review within one.
 */
const ENGINE_MADE: readonly RegExp[] = [
  /^(?:test|feat|chore)\(build\): /,
  /^docs: record /,
  /^fix: make the build work from a fresh clone/,
];

/** Commit dates have whole seconds and record times have milliseconds, so times compare within this. */
const CLOCK_SLACK_MS = 1000;

/**
 * Gives each commit after `base` to the call or review run that made it. The
 * calls must be in the order they ended.
 */
export function attribute(
  base: string,
  commits: readonly Commit[],
  calls: readonly CallSpan[],
  reviews: readonly ReviewSpan[] = [],
): Attribution {
  const position = new Map<string, number>([[base, 0]]);
  commits.forEach((c, i) => position.set(c.sha, i + 1));
  const result: Attribution = {
    calls: new Map(calls.map((c) => [c.key, { commits: [], isolated: true, notes: [] }])),
    reviews: new Map(reviews.map((r) => [r.id, []])),
    engineOwn: [],
    unattributed: [],
  };
  const changes = (key: string) => result.calls.get(key)!;
  const owner = new Map<string, string>();
  // The call's own commits: those after its start, up to its end.
  for (const call of calls) {
    const from = call.start === null ? undefined : position.get(call.start);
    const to = call.end === null ? undefined : position.get(call.end);
    if (from === undefined || to === undefined) {
      const missing = [
        call.start === null
          ? "its start"
          : from === undefined
            ? `its start ${call.start.slice(0, 7)}`
            : null,
        call.end === null ? "its end" : to === undefined ? `its end ${call.end.slice(0, 7)}` : null,
      ].filter(Boolean);
      changes(call.key).isolated = false;
      changes(call.key).notes.push(
        `The records don't place ${missing.join(" or ")} on the branch, so the export can't tell which commits are the call's.`,
      );
      continue;
    }
    for (let p = from + 1; p <= to; p += 1) {
      const commit = commits[p - 1]!;
      const earlier = owner.get(commit.sha);
      if (earlier) {
        changes(call.key).isolated = false;
        changes(call.key).notes.push(
          `Commit ${commit.sha.slice(0, 7)} also falls in call ${earlier}'s span; it stays with ${earlier}.`,
        );
        continue;
      }
      owner.set(commit.sha, call.key);
      changes(call.key).commits.push({ commit, committed: true });
    }
  }
  const spanOf = (call: CallSpan) => ({
    from: call.start === null ? undefined : position.get(call.start),
    to: call.end === null ? undefined : position.get(call.end),
  });
  for (const [i, commit] of commits.entries()) {
    if (owner.has(commit.sha)) continue;
    if (ENGINE_OWN.some((pattern) => pattern.test(commit.message))) {
      result.engineOwn.push(commit);
      continue;
    }
    const time = Date.parse(commit.at);
    const review = reviews.find(
      (r) =>
        time + CLOCK_SLACK_MS >= Date.parse(r.from) &&
        (r.to === null || time <= Date.parse(r.to) + CLOCK_SLACK_MS),
    );
    const parent = i;
    const ended = calls.filter(
      (call) =>
        spanOf(call).to === parent &&
        (call.at === null || Date.parse(call.at) <= time + CLOCK_SLACK_MS),
    );
    const started = ended.filter((call) => spanOf(call).from === parent);
    const candidates = started.length > 0 ? started : ended;
    const engineMade = ENGINE_MADE.some((pattern) => pattern.test(commit.message));
    if (review && !(engineMade && candidates.length > 0)) {
      result.reviews.get(review.id)!.push(commit);
      continue;
    }
    const [chosen, ...others] = candidates;
    if (!chosen) {
      result.unattributed.push(commit);
      continue;
    }
    owner.set(commit.sha, chosen.key);
    changes(chosen.key).commits.push({ commit, committed: false });
    if (others.length > 0) {
      const names = others.map((c) => c.key).join(", ");
      changes(chosen.key).isolated = false;
      changes(chosen.key).notes.push(
        `The engine committed the changes of this call and of ${names} together as ${commit.sha.slice(0, 7)} ("${firstLine(commit.message)}"). This call's patch holds all of them.`,
      );
      for (const other of others) {
        changes(other.key).isolated = false;
        changes(other.key).notes.push(
          `Any changes of this call are in call ${chosen.key}'s patch: the engine committed them together as ${commit.sha.slice(0, 7)}.`,
        );
      }
    }
  }
  return result;
}

function firstLine(text: string): string {
  return text.split("\n")[0] ?? "";
}
