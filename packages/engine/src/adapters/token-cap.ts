// The input token cap of one call (`CliRequest.maxInputTokens`). No vendor
// CLI takes such a cap, so the adapter counts what the call reports while it
// runs, and stops the CLI.
//
// A CLI reports a model response's tokens when the response arrives, so the
// cap looks one response ahead: it stops the call when the tokens spent so
// far, plus as many as the last response read, would pass the cap. The count
// covers every input token, cache reads included. It can pass the cap by the
// response that was in flight when the engine stopped the CLI, and by more
// when the agent runs subagents in parallel.
export class InputTokenCap {
  private readonly stop = new AbortController();
  /** True once the cap stopped the call. */
  reached = false;
  /** Aborts when the caller stops the call or the cap does. */
  readonly signal: AbortSignal | undefined;

  constructor(
    /** The most input tokens, or `undefined` for a call without a cap. */
    readonly limit: number | undefined,
    caller?: AbortSignal,
  ) {
    this.signal =
      limit === undefined
        ? caller
        : caller
          ? AbortSignal.any([caller, this.stop.signal])
          : this.stop.signal;
  }

  /** Counts `spent` input tokens so far, of which the last response read `last`. */
  note(spent: number, last: number): void {
    if (this.limit === undefined || this.reached || spent + last <= this.limit) return;
    this.reached = true;
    this.stop.abort();
  }
}
