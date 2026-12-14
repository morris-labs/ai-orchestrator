// Commits that land on the branch while a step waits for its seat. A seat
// call lets go of the worktree while it waits, and between a step's calls
// the drive doesn't change the branch, so other seats' message turns, or the
// Project manager while the build waits for a decision, can commit then. A
// step that counts its agent's changes from the step's start must leave
// those commits' paths be, or it reverts them in its own commit.
import type { BuildWorktree } from "./worktree.js";

/** A stretch of the branch's history that only other seats wrote. */
export interface SeatWait {
  /** The branch head when the step last had the worktree. */
  from: string;
  /** The branch head when the agent's turn began; unset when it never began. */
  turn?: string;
}

/** A step's call record, as far as its seat waits go. */
export interface WaitedCall {
  /** The worktree's `HEAD` when the record was made. */
  start: string;
  /** The worktree's `HEAD` when the agent's turn began. */
  turn?: string;
  /** The worktree's `HEAD` when the agent's turn ended. */
  end?: string;
  /**
   * The waits of the call's turns after an engine restart ran it again,
   * each from the head where the step took the call up again.
   */
  rewaits?: SeatWait[];
  /**
   * The branch head when a turn of the call last stopped with an error.
   * Commits after it are other seats', so the call's next turn waits from
   * it. The next turn's start clears it, so a restart during that turn,
   * which leaves the turn's end unknown, finds it unset.
   */
  stopped?: string;
}

/**
 * Where the wait before the next turn of `call` starts: where its last turn
 * stopped with an error, or `head`, the head where the step takes the call
 * up again.
 */
export function nextWaitFrom(call: WaitedCall, head: string): string {
  return call.stopped ?? head;
}

/**
 * Records `head`, the branch head where a turn of `call` began. The first
 * turn sets `turn`. A later one, after an error or an engine restart ran
 * the call again, adds a wait from `from` (see `nextWaitFrom()`) and keeps
 * `turn`: after a restart, the commits before `from` can be the
 * interrupted agent's own, which the step must check, not leave be. It
 * clears `stopped`, which belongs to the turn before.
 */
export function markTurn(call: WaitedCall, from: string, head: string): void {
  delete call.stopped;
  if (call.turn === undefined) {
    call.turn = head;
    return;
  }
  (call.rewaits ??= []).push({ from, turn: head });
}

/**
 * The seat waits of a step's calls, in order: each runs from the head where
 * the call before it ended, or from the call's own start for the first call
 * or a call saved before the engine recorded that, to its turn's start.
 */
export function seatWaits(calls: readonly WaitedCall[]): SeatWait[] {
  return calls.flatMap((call, i) => {
    const from = calls[i - 1]?.end ?? call.start;
    const first = call.turn === undefined ? { from } : { from, turn: call.turn };
    return [first, ...(call.rewaits ?? [])];
  });
}

/**
 * The paths that commits in `waits` changed: other seats' work, which the
 * step's agent didn't make. A wait whose turn doesn't descend from its start,
 * such as after a reset, adds nothing.
 */
export async function landedWhileWaiting(
  worktree: BuildWorktree,
  waits: readonly SeatWait[],
): Promise<string[]> {
  const paths = new Set<string>();
  for (const { from, turn } of waits) {
    if (turn === undefined || turn === from) continue;
    if (!(await worktree.git.ok(["merge-base", "--is-ancestor", from, turn]))) continue;
    for (const path of await worktree.changedBetween(from, turn)) paths.add(path);
  }
  return [...paths].sort();
}
