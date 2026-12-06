// The design's failure policy: a stage retries a failed call once, then stops
// the run with a report. `RunContext.callAgent` runs the retry; this file
// says which failures earn it.
import { AdapterError, type AdapterErrorKind } from "./types.js";

/**
 * Error kinds worth a second attempt. Limits, sign-in, and cancellation are
 * not. A call that stopped at its time, output, or turn limit gets a second attempt
 * that asks for a short answer (see `calls/limits.ts`).
 */
export const RETRYABLE_KINDS: readonly AdapterErrorKind[] = [
  "timeout",
  "output_limit",
  "turn_limit",
  "output",
  "process",
];

export function isRetryable(error: unknown): boolean {
  return error instanceof AdapterError && RETRYABLE_KINDS.includes(error.kind);
}
