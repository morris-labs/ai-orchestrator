// The limits of one agent call: how long it can run and how many model
// turns it can take, from the policy file's `calls` limits and the engine's
// defaults, and what a call that hit a limit tells the model when it runs
// again.
//
// A call stops at a limit in one of three ways: the engine stops it at its
// time limit, the vendor stops it at the model's output limit, such as
// Codex's `max_output_tokens`, or the CLI stops it at its turn cap, such as
// Claude Code's `--max-turns`. Each way, the call fails with a reason that
// names the limit, and the next call under the same key gets a note that
// asks for a short answer, so the retry doesn't repeat the same unbounded
// turn.
//
// A call with an input token cap (`AdapterRequest.maxInputTokens`) can stop
// there too. It isn't made again: the calls under one key share one budget.
import type { CallLimits, PolicyFile } from "@aio/contracts";
import {
  DEFAULT_TIMEOUTS,
  DEFAULT_TURN_CAPS,
  type RoleTimeouts,
  type RoleTurnCaps,
} from "../core.js";
import { CallTimeout } from "./errors.js";

/**
 * The engine's time limit, in minutes, for build calls of each kind that
 * need less time than their seat's turn. A test dispute asks for one
 * verdict about one test file.
 */
export const DEFAULT_CALL_KIND_MINUTES: Readonly<Record<string, number>> = {
  dispute: 15,
  "final-gate-fix": 30,
};

/**
 * The time limit, in minutes, of one call in a build seat: the policy's
 * entry for the call's kind, then its entry for the seat, then the engine's
 * default for the kind, then the role's `turnTimeoutMinutes`.
 */
export function seatTimeoutMinutes(
  limits: CallLimits | undefined,
  role: { name: string; turnTimeoutMinutes: number },
  kind?: string,
): number {
  const set = limits?.timeoutMinutes ?? {};
  return (
    (kind !== undefined ? set[kind] : undefined) ??
    set[role.name] ??
    (kind !== undefined ? DEFAULT_CALL_KIND_MINUTES[kind] : undefined) ??
    role.turnTimeoutMinutes
  );
}

/**
 * The time limit of each review run role: the policy's entry for the role,
 * then `base`, the engine's own setting, then `DEFAULT_TIMEOUTS`.
 */
export function reviewTimeouts(
  policy: Pick<PolicyFile, "calls">,
  base: Partial<RoleTimeouts> = {},
): RoleTimeouts {
  const timeouts: RoleTimeouts = { ...DEFAULT_TIMEOUTS, ...base };
  const set = policy.calls?.timeoutMinutes ?? {};
  for (const role of Object.keys(timeouts) as (keyof RoleTimeouts)[]) {
    const minutes = set[role];
    if (minutes !== undefined) timeouts[role] = minutes * 60_000;
  }
  return timeouts;
}

/**
 * The turn cap of each review run role: the policy's `calls.maxTurns`
 * entry for the role, then `base`, the engine's own setting, then
 * `DEFAULT_TURN_CAPS`.
 */
export function reviewTurnCaps(
  policy: Pick<PolicyFile, "calls">,
  base: Partial<RoleTurnCaps> = {},
): RoleTurnCaps {
  const caps: RoleTurnCaps = { ...DEFAULT_TURN_CAPS, ...base };
  const set = policy.calls?.maxTurns ?? {};
  for (const role of Object.keys(caps) as (keyof RoleTurnCaps)[]) {
    const turns = set[role];
    if (turns !== undefined) caps[role] = turns;
  }
  return caps;
}

/**
 * The limit a call stopped at: its time limit, the model's output limit, its
 * turn cap, or its input token cap.
 */
export type CallCap = "time" | "output" | "turns" | "tokens";

/** The limit that `error` reports the call stopped at, or `null` for any other failure. */
export function callCap(error: unknown): CallCap | null {
  if (error instanceof CallTimeout) return "time";
  const kind = (error as { kind?: unknown } | null)?.kind;
  if (kind === "timeout") return "time";
  if (kind === "output_limit") return "output";
  if (kind === "turn_limit") return "turns";
  if (kind === "token_limit") return "tokens";
  return null;
}

/** How the short-answer note starts, for callers and tests that look for it. */
export const SHORT_ANSWER_NOTE_START = "Keep this answer short.";

/** The note that the next call under a key gets after a call stopped at `cap`. */
export function shortAnswerNote(cap: CallCap): string {
  const limit =
    cap === "output"
      ? "the model's output limit, so its answer never ended"
      : cap === "turns"
        ? "its turn cap before it answered"
        : cap === "tokens"
          ? "its input token cap before it answered"
          : "its time limit before it answered";
  return [
    SHORT_ANSWER_NOTE_START,
    `An earlier run of this call stopped at ${limit}.`,
    "Do only what the task asks, read only the files you need, and don't repeat text.",
    "Write your final answer as soon as you have it: give every field of the answer once, keep each text field to a few sentences, and end the JSON object right after its last field, with nothing after it.",
  ].join(" ");
}
