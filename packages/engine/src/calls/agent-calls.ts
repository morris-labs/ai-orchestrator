// The shared agent-call core (ADR 0007). It makes one agent call under a
// lease, with tier and model choice, the limit fallback, the call cache,
// events, the working tree guard, and the pause, resume, and cancel
// controls. Every state machine in the engine that calls agents builds on
// it; the review run context is the first. The caller's own state reaches
// the core only through `AgentCallHost`.
import {
  DEFAULT_CEILINGS,
  blockedModelMessage,
  isBlockedRequestedModel,
  isBlockedReviewModel,
  resolveReviewEffort,
  runAccountId,
  type AgentRole,
  type Effort,
  type UsageSample,
  type Vendor,
} from "@aio/contracts";
import {
  systemClock,
  type AdapterResult,
  type Clock,
  type LeaseActual,
  type LimitInfo,
  type RawUsageSample,
  type VendorAdapter,
} from "../core.js";
import { TreeGuard } from "../state/tree-guard.js";
import {
  AgentFailed,
  CallHeld,
  CallTimeout,
  RoleDenied,
  RunCancelled,
  SafetyRefused,
  ceilingDecision,
  describeError,
} from "./errors.js";
import { callCap, shortAnswerNote, type CallCap } from "./limits.js";
import type {
  AgentCallHost,
  AgentCallSpec,
  AgentOutcome,
  CallDeps,
  CallState,
  CallWork,
  FailedCallRecord,
  VendorLimit,
} from "./types.js";

/** A vendor's safety filter refused the request. Repeating the call gets the same answer. */
const SAFETY_REFUSAL = /flagged for possible cybersecurity risk|cyber permissive safeguards/i;

/** How often a caller waiting out a ceiling asks the server again. */
const LEASE_RECHECK_MS = 60_000;

/** How long a rate limit with no usable reset time keeps a vendor out. */
const RATE_LIMIT_BLOCK_MS = 15 * 60_000;

/** The shortest block after a limit, so a reset time in the past can't make a tight loop. */
const MIN_LIMIT_BLOCK_MS = 60_000;
/**
 * The shortest wait that counts as a wait for a usage-window reset, for the
 * host's `autoResume`. A shorter one, such as a rate limit's, doesn't count.
 */
export const RESET_WAIT_MIN_MS = RATE_LIMIT_BLOCK_MS + 60_000;

/** The longest single sleep: a longer timer fires at once. */
const MAX_SLEEP_MS = 2_000_000_000;

/** The vendors the engine knows, in a fixed order. */
const VENDORS = ["claude", "codex", "copilot"] as const;

/**
 * How long a stopped call waits for its adapter to end the CLI and report
 * what the call spent, before the call gives up on the report.
 */
const STOP_REPORT_MS = 5_000;

const ZERO_USE: LeaseActual = { tokens: { in: 0, out: 0 }, premiumRequests: 0, costEstimate: 0 };

/** True for a vendor's answer that didn't match the output schema. */
function isMalformedOutput(error: unknown): boolean {
  return (error as { kind?: unknown } | null)?.kind === "output";
}

/**
 * The reason of an adapter's refusal to run a call as the review user (an
 * `AdapterError` of kind `isolation`), or `null` for any other error.
 */
function isolationRefusal(error: unknown): string | null {
  if ((error as { kind?: unknown } | null)?.kind !== "isolation") return null;
  return (error as Error).message ?? String(error);
}

/** The usage samples an adapter attached to a failed call. */
function usageOfError(error: unknown): UsageSample[] {
  const usage = (error as { usage?: unknown } | null)?.usage;
  return Array.isArray(usage) ? (usage as UsageSample[]) : [];
}

/**
 * The tokens a failed call spent before it failed, from the adapter's
 * error, or none when the adapter couldn't tell.
 */
/** What a call whose CLI finished spent, from the adapter's result. */
function actualOf(result: AdapterResult<unknown>): LeaseActual {
  return {
    tokens: { ...result.tokens },
    premiumRequests: result.premiumRequests,
    ...(result.aiCredits !== undefined ? { aiCredits: result.aiCredits } : {}),
    costEstimate: result.costEstimate,
  };
}

function tokensOfError(error: unknown): LeaseActual["tokens"] {
  const tokens = (error as { tokens?: Record<string, unknown> } | null)?.tokens;
  if (!tokens || typeof tokens.input !== "number" || typeof tokens.output !== "number")
    return { in: 0, out: 0 };
  const extra = (key: "fresh" | "cacheWrite" | "cacheRead") =>
    typeof tokens[key] === "number" ? { [key]: tokens[key] } : {};
  return {
    in: tokens.input,
    out: tokens.output,
    ...extra("fresh"),
    ...extra("cacheWrite"),
    ...extra("cacheRead"),
  };
}

/**
 * Makes agent calls for one caller, such as a review run or a build. One
 * instance per caller: it holds the caller's abort signal, pause gate, and
 * calls in progress.
 */
/** A usage reading's identity: where it was taken and what it read. */
function usageSignature(sample: RawUsageSample): string {
  return JSON.stringify([
    sample.vendor,
    sample.account,
    sample.window,
    sample.utilization,
    sample.spendUsd,
    sample.resetAt,
  ]);
}

export class AgentCalls {
  readonly clock: Clock;
  private abort = new AbortController();
  /** Ends the waits of pauses for a usage limit early; parallel calls wait separately. */
  private readonly pauseWakes = new Set<AbortController>();
  /** Agent calls in progress, including ones that outlive a stopped driver. */
  private readonly inFlight = new Set<Promise<unknown>>();
  /** True from when the driver stops until the next one starts: leftover calls start nothing. */
  private stopped = false;
  private pauseRequested = false;
  private cancelRequested = false;
  /** Every parallel call waits on the same gate while the caller is paused. */
  private pauseGate: { promise: Promise<void>; open: () => void } | null = null;
  /** Callers that wait at a checkpoint for a person's pause to end. */
  private parked = 0;
  /** True from `beginDrive()` to `endDrive()`. */
  private driving = false;
  /** What `host.status.held()` last reported. */
  private reportedHeld = false;
  /** Checks that read-only calls leave their worktree as they found it, one guard per worktree. */
  private readonly treeGuards = new Map<string, TreeGuard>();
  /** The last usage reading emitted, per `vendor|account|window`, to drop repeats. */
  private readonly lastUsage = new Map<string, string>();

  constructor(
    private readonly host: AgentCallHost,
    private readonly deps: CallDeps,
  ) {
    this.clock = deps.clock ?? systemClock;
  }

  /** Aborts when the caller is cancelled or a new driver replaces the last one. */
  get signal(): AbortSignal {
    return this.abort.signal;
  }

  /** True once `requestCancel` ran. */
  get cancelled(): boolean {
    return this.cancelRequested;
  }

  /**
   * Vendors this engine has an adapter for, a CLI that answered or a mock,
   * that the caller lets its calls use.
   */
  get availableVendors(): Vendor[] {
    return VENDORS.filter((v) => this.usable(v));
  }

  /** True when this engine has an adapter for `vendor` and the caller allows it. */
  usable(vendor: Vendor): boolean {
    return this.deps.adapters[vendor] !== undefined && this.allowed(vendor);
  }

  /**
   * The account id that the caller's calls on `vendor` use, or `undefined`
   * for the vendor's default. Every call and lease asks here, so they agree.
   */
  accountOf(vendor: Vendor): string | undefined {
    return runAccountId({ accounts: this.host.accounts?.() ?? undefined }, vendor);
  }

  /** True unless the caller limits its calls to other vendors, as a single-vendor run does. */
  allowed(vendor: Vendor): boolean {
    const only = this.host.vendors?.();
    return !only || only.includes(vendor);
  }

  // -------------------------------------------------------------------------
  // Controls

  /** Holds new calls at their next checkpoint until `requestResume`. */
  requestPause(): void {
    this.pauseRequested = true;
  }

  /** Lets held calls go on. */
  requestResume(): void {
    this.pauseRequested = false;
    // The host clears what it shows when it resumes.
    this.reportedHeld = false;
    const gate = this.pauseGate;
    this.pauseGate = null;
    gate?.open();
  }

  /** Aborts every call and makes every later checkpoint throw `RunCancelled`. */
  requestCancel(): void {
    this.cancelRequested = true;
    this.abort.abort(new RunCancelled());
    this.requestResume();
  }

  /** True while a person's pause is requested, until the resume. */
  get pausing(): boolean {
    return this.pauseRequested;
  }

  /**
   * Resolves when no person's pause holds the caller: at once without one,
   * otherwise at the resume, a cancel, or a stopped driver. It changes no
   * status, so work that no driver waits on can wait here.
   */
  untilResumed(): Promise<void> {
    if (!this.pauseRequested) return Promise.resolve();
    return this.gate().promise;
  }

  /** The gate that held callers wait on, made on first use. */
  private gate(): { promise: Promise<void>; open: () => void } {
    if (this.pauseGate) return this.pauseGate;
    let open = () => undefined as void;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    this.pauseGate = { promise, open };
    return this.pauseGate;
  }

  /** Called between agent calls: honors a pause or a cancel. */
  async checkpoint(): Promise<void> {
    this.throwIfStopped();
    if (this.cancelRequested) throw new RunCancelled();
    if (!this.pauseRequested) return;
    const fresh = this.pauseGate === null;
    const gate = this.gate();
    if (fresh) {
      // A person's pause has no end time, even when it follows a timed wait.
      await this.host.status.pause(undefined);
    }
    this.parked += 1;
    try {
      await this.reportHeld();
      await gate.promise;
    } finally {
      this.parked -= 1;
    }
    this.throwIfStopped();
    if (this.cancelRequested) throw new RunCancelled();
    if (this.host.status.paused()) await this.host.status.resume();
  }

  /** A call's checkpoint: a background call throws `CallHeld` where another call would wait. */
  private async callCheckpoint(work: CallWork): Promise<void> {
    if (work.background && this.pauseRequested && !this.stopped && !this.cancelRequested) {
      throw new CallHeld();
    }
    await this.checkpoint();
  }

  /**
   * Whether a person's pause holds the caller: its driver waits at a
   * checkpoint for it or has ended, and no agent call runs.
   */
  get held(): boolean {
    return this.pauseRequested && (this.parked > 0 || !this.driving) && this.inFlight.size === 0;
  }

  /** Tells the host when `held` changed since the last report. */
  async reportHeld(): Promise<void> {
    const held = this.held;
    if (held === this.reportedHeld) return;
    this.reportedHeld = held;
    try {
      await this.host.status.held?.(held);
    } catch (error) {
      this.deps.log?.warn("Could not show whether a pause holds", { error: String(error) });
    }
  }

  /** Pauses the caller until `until` (ISO time), as a ceiling or a limit asks. */
  async pauseUntil(until: string): Promise<void> {
    this.throwIfStopped();
    await this.waitOut(Date.parse(until) - this.clock.now(), () => this.host.status.pause(until));
    await this.endPause();
  }

  /**
   * Returns the caller to running after a timed wait. It stays paused while
   * another call still waits, so a person can still resume it, or while a
   * person's pause holds it, so a closed gate never sits under running.
   */
  private async endPause(): Promise<void> {
    this.throwIfStopped();
    if (this.cancelRequested) throw new RunCancelled();
    if (this.pauseWakes.size > 0 || this.pauseRequested) return;
    await this.host.status.resume();
  }

  /**
   * Runs `announce`, then waits for `ms`, or until a person wakes the pause.
   * The wait registers before `announce` starts, so a cancel or a wake that
   * lands during `announce` ends the wait at once.
   */
  private async waitOut(ms: number, announce?: () => Promise<void>): Promise<void> {
    if (this.signal.aborted) throw new RunCancelled();
    const wake = new AbortController();
    this.pauseWakes.add(wake);
    const onCancel = () => wake.abort();
    this.signal.addEventListener("abort", onCancel, { once: true });
    try {
      await announce?.();
      if (ms <= 0) return;
      try {
        await this.clock.sleep(Math.min(ms, MAX_SLEEP_MS), wake.signal);
      } catch {
        if (this.signal.aborted) throw new RunCancelled();
      }
    } finally {
      this.signal.removeEventListener("abort", onCancel);
      this.pauseWakes.delete(wake);
    }
  }

  /** Ends every wait for a usage limit now, such as after a person resumes the caller. */
  wakePause(): void {
    for (const wake of this.pauseWakes) wake.abort();
  }

  /**
   * Marks the driver as stopped. Parallel calls that outlive it can finish a
   * CLI call that is under way, since its answer is paid for, but they start
   * nothing, wait for nothing, and change no status or role.
   */
  stopCalls(): void {
    this.stopped = true;
    this.requestResume();
    this.wakePause();
  }

  /** Stops what is left of the last driver's calls, then lets calls start again. */
  async beginDrive(): Promise<void> {
    if (this.inFlight.size > 0) {
      this.stopped = true;
      this.abort.abort(new RunCancelled());
      await Promise.allSettled([...this.inFlight]);
    }
    if (this.abort.signal.aborted && !this.cancelRequested) this.abort = new AbortController();
    this.stopped = false;
    this.driving = true;
  }

  /** Marks the driver as ended, so a person's pause holds once no call runs. */
  async endDrive(): Promise<void> {
    this.driving = false;
    await this.reportHeld();
  }

  private throwIfStopped(): void {
    if (this.stopped) throw new RunCancelled();
  }

  // -------------------------------------------------------------------------
  // Limits

  /** Forgets the limits vendors reported. A person acted, so the next call finds out afresh. */
  clearLimits(): void {
    this.host.ledger().limitedVendors = {};
  }

  /** The vendor's recorded limit, or `null` when it has none or it passed. */
  limitOf(vendor: Vendor): VendorLimit | null {
    const limits = this.host.ledger().limitedVendors;
    const limit = limits[vendor];
    if (!limit) return null;
    if (limit.until !== null && Date.parse(limit.until) <= this.clock.now()) {
      delete limits[vendor];
      return null;
    }
    return limit;
  }

  /** Records a limit. A quota with no reset time blocks the vendor until a person acts. */
  private noteLimit(vendor: Vendor, limit: LimitInfo): void {
    const now = this.clock.now();
    const reset = limit.resetAt ? Date.parse(limit.resetAt) : Number.NaN;
    let until: number | null;
    if (!Number.isNaN(reset) && reset > now) until = Math.max(reset, now + MIN_LIMIT_BLOCK_MS);
    else if (limit.kind === "rate_limit" || !Number.isNaN(reset)) until = now + RATE_LIMIT_BLOCK_MS;
    else until = null;
    this.host.ledger().limitedVendors[vendor] = {
      until: until === null ? null : new Date(until).toISOString(),
      message: limit.message,
    };
  }

  private assigned(spec: AgentCallSpec, vendor: Vendor): Vendor {
    return this.host.routing.assigned(spec, vendor, (v) => this.limitOf(v));
  }

  /**
   * The vendor a call may use given the recorded limits. It moves the call to
   * another vendor that can take the role. With none, it pauses until the
   * first known reset, or asks a person when no reset time is known, so no
   * call goes to a vendor that just reported a limit.
   */
  private async routeAroundLimits(spec: AgentCallSpec, start: Vendor): Promise<Vendor> {
    const routing = this.host.routing;
    let vendor = start;
    for (;;) {
      await this.callCheckpoint(spec);
      vendor = this.assigned(spec, vendor);
      const limit = this.limitOf(vendor);
      if (!limit) return vendor;
      const movable = routing.movable(spec, limit);
      if (movable) {
        const next = this.fallbackVendor(spec.role, spec.avoid);
        if (next) {
          await routing.moved(spec.role, vendor, next, "limit", true);
          return next;
        }
      }
      const others = movable
        ? routing.fallbackOrder.filter(
            (v) =>
              v !== vendor &&
              routing.canTake(v, spec.role) &&
              !spec.avoid?.includes(v) &&
              this.usable(v),
          )
        : [];
      const resets = [vendor, ...others].flatMap((v) => this.limitOf(v)?.until ?? []);
      if (resets.length === 0) {
        throw ceilingDecision(
          `${vendor} reported a limit with no reset time: ${limit.message}. No other usable vendor can take the ${spec.role} call. Assign the role to another vendor, or resume when ${vendor} has room again.`,
        );
      }
      const earliest = resets.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b));
      await this.admitResetWait(earliest);
      await this.pauseUntil(earliest);
    }
  }

  /**
   * Asks the host whether the caller may wait for a usage-window reset at
   * `until` and go on by itself. Throws a `ceiling` decision when it may not.
   */
  private async admitResetWait(until: string): Promise<void> {
    if (!this.host.autoResume) return;
    if (Date.parse(until) - this.clock.now() < RESET_WAIT_MIN_MS) return;
    if (await this.host.autoResume(until)) return;
    throw ceilingDecision(
      `A vendor's usage window resets at ${until}. This run has no live owner, such as a live box session or build, and it already resumed once on its own after a usage reset, so it waits for a person. Resume to let it wait for the reset and go on, or cancel.`,
    );
  }

  private fallbackVendor(role: AgentRole, avoid: readonly Vendor[] = []): Vendor | null {
    const routing = this.host.routing;
    return (
      routing.fallbackOrder.find(
        (v) => routing.canTake(v, role) && !this.limitOf(v) && !avoid.includes(v) && this.usable(v),
      ) ?? null
    );
  }

  // -------------------------------------------------------------------------
  // Leases

  /**
   * Requests a lease, waiting through `pause` answers. Returns the vendor to
   * call and the lease id to settle, which is the server's. `current` gives
   * the vendor to ask for again after a wait, such as after a person
   * assigned the role elsewhere.
   */
  async acquireLease(
    vendor: Vendor,
    role: AgentRole,
    estimateTokens: number,
    avoid: readonly Vendor[] = [],
    current?: (vendor: Vendor) => Vendor,
    work: CallWork = {},
  ): Promise<{ vendor: Vendor; leaseId: string }> {
    const host = this.host;
    let waiting = false;
    for (;;) {
      await this.callCheckpoint(work);
      // A redirect to one of these would only stop the call, so the server
      // leaves them out and pauses when nothing is left.
      const exclude = host.routing.fallbackOrder.filter(
        (v) => v !== vendor && (avoid.includes(v) || !this.usable(v) || this.limitOf(v) !== null),
      );
      const ledger = host.ledger();
      ledger.counters.lease += 1;
      const requested = `${host.id}-L${ledger.counters.lease}`;
      const accounts = host.accounts?.() ?? undefined;
      // Saved before the request: the server answers a repeated lease id
      // with its first response, so an engine that stops while this request
      // is out must not send the same id for its next call.
      await host.persist();
      let response;
      try {
        response = await this.deps.broker.acquire(
          {
            leaseId: requested,
            ...this.ownerFields(work),
            vendor,
            role,
            estimate: { tokens: Math.max(0, Math.round(estimateTokens)) },
            ...(exclude.length > 0 ? { exclude } : {}),
            ...(accounts !== undefined ? { accounts } : {}),
          },
          this.signal,
        );
      } catch (error) {
        if (this.cancelRequested) throw new RunCancelled();
        throw error;
      }
      if (this.stopped) {
        if (response.decision === "granted") {
          await this.settle(response.leaseId, response.vendor, role, ZERO_USE, work);
        }
        throw new RunCancelled();
      }
      if (response.decision === "granted") {
        const leaseId = response.leaseId;
        if (waiting) {
          try {
            await this.endPause();
          } catch (error) {
            await this.settle(leaseId, response.vendor, role, ZERO_USE, work);
            throw error;
          }
        }
        if (response.vendor !== vendor) {
          if (!this.usable(response.vendor)) {
            // The server doesn't know which CLIs this engine has; taking the
            // grant would call a vendor that can't answer, and calling the
            // requested vendor instead would ignore its ceiling.
            await this.settle(leaseId, response.vendor, role, ZERO_USE, work);
            const why = `this engine has no working ${response.vendor} CLI`;
            throw ceilingDecision(
              `The server moved the ${role} call from ${vendor}, which is over its ceiling, to ${response.vendor}, but ${why}. No usable vendor can take the call. Resume when ${vendor} has room again, raise its ceiling, or fix ${response.vendor}'s setup.`,
            );
          }
          const limited = this.limitOf(response.vendor);
          if (limited) {
            // Only a server that ignores `exclude` does this.
            await this.settle(leaseId, response.vendor, role, ZERO_USE, work);
            throw ceilingDecision(
              `The server moved the ${role} call from ${vendor} to ${response.vendor}, but ${response.vendor} reported a limit: ${limited.message}. Resume when ${vendor} has room again, or assign the role to another vendor.`,
            );
          }
          if (avoid.includes(response.vendor)) {
            // Taking the grant would break the cross-vendor rule; hand the
            // lease back unused and ask a person.
            await this.settle(leaseId, response.vendor, role, ZERO_USE, work);
            throw ceilingDecision(
              `The server moved the ${role} call from ${vendor} to ${response.vendor}, but ${response.vendor} may not take it: a finding is never checked by the vendor that reported or fixed it. Resume when ${vendor} has room again, or assign the role to another vendor.`,
            );
          }
          try {
            await host.routing.moved(role, vendor, response.vendor, "ceiling", false);
          } catch (error) {
            await this.settle(leaseId, response.vendor, role, ZERO_USE, work);
            throw error;
          }
          return { vendor: response.vendor, leaseId };
        }
        return { vendor, leaseId };
      }
      if (response.decision === "pause") {
        if (!waiting) await this.admitResetWait(response.resumeAt);
        // Ask again before the old reset time: a person can clear a stale
        // sample, or a raised ceiling can make room, and only a new lease
        // sees that.
        const until = Date.parse(response.resumeAt) - this.clock.now();
        const announce =
          !waiting || host.status.pausedUntil() !== response.resumeAt
            ? () => host.status.pause(response.resumeAt)
            : undefined;
        await this.waitOut(Math.min(until, LEASE_RECHECK_MS), announce);
        if (this.cancelRequested) throw new RunCancelled();
        waiting = true;
        vendor = current?.(vendor) ?? vendor;
        continue;
      }
      if (response.action === "fail_role") throw new RoleDenied(role, vendor, response.reason);
      throw ceilingDecision(`The server paused the run: ${response.reason}`);
    }
  }

  /** The owner, seat, step, and specialty fields of a lease and of a call's events. */
  private ownerFields(work: CallWork) {
    const owner = this.host.owner ?? { runId: this.host.id };
    return {
      runId: owner.runId,
      ...(owner.buildId !== undefined ? { buildId: owner.buildId } : {}),
      ...(work.seat !== undefined ? { seat: work.seat } : {}),
      ...(work.step !== undefined ? { step: work.step } : {}),
      ...(work.specialties?.length ? { specialties: [...work.specialties] } : {}),
    };
  }

  private async settle(
    leaseId: string,
    vendor: Vendor,
    role: AgentRole,
    actual: LeaseActual,
    work: CallWork,
  ): Promise<void> {
    this.deps.broker.settle(leaseId, actual);
    this.host.observer?.settled?.(vendor, actual, role);
    await this.host.emit({
      type: "lease.settled",
      leaseId,
      ...this.ownerFields(work),
      vendor,
      role,
      tokens: actual.tokens,
      premiumRequests: actual.premiumRequests,
      costEstimate: actual.costEstimate,
      ...(work.placement ? { placement: work.placement } : {}),
    });
  }

  // -------------------------------------------------------------------------
  // Agent calls

  /**
   * Makes one agent call under a lease, with events, usage, one retry, and
   * limit handling. A call already finished under the same key returns its
   * cached result instead.
   */
  call<T>(spec: AgentCallSpec): Promise<AgentOutcome<T>> {
    const call = this.runCall<T>(spec).then(
      async (outcome) => {
        await this.track(spec, "done", { vendor: outcome.vendor });
        return outcome;
      },
      async (error: unknown) => {
        const skipped = error instanceof RunCancelled || error instanceof CallHeld;
        await this.track(spec, skipped ? "skipped" : "failed");
        throw error;
      },
    );
    this.inFlight.add(call);
    void this.reportHeld();
    const done = () => {
      this.inFlight.delete(call);
      void this.reportHeld();
    };
    call.then(done, done);
    return call;
  }

  private async track(
    spec: AgentCallSpec,
    state: CallState,
    extra: { vendor?: Vendor; effort?: string | undefined } = {},
  ): Promise<void> {
    await this.host.observer?.task?.(spec, state, extra);
  }

  /**
   * The guard for read-only calls in `repoPath`. Only a worktree the caller
   * can restore gets restored after a call changed it; any other worktree,
   * such as the checkout under review, is only reported.
   */
  private treeGuardFor(repoPath: string): TreeGuard {
    let guard = this.treeGuards.get(repoPath);
    if (!guard) {
      const restore = this.host.treeGuard.restore?.(repoPath);
      guard = new TreeGuard({
        runner: this.deps.runner,
        repoPath,
        ignore: this.host.treeGuard.ignore,
        ...(restore ? { restore } : {}),
      });
      this.treeGuards.set(repoPath, guard);
    }
    return guard;
  }

  /** True when the caller's run or build allows Codex Astra models. */
  private codexAstra(): boolean {
    return this.host.codexAstra?.() ?? false;
  }

  /** True when a call must not have run on `model`. */
  private blockedModel(vendor: Vendor, model: string): boolean {
    return isBlockedReviewModel(vendor, model, this.codexAstra());
  }

  private async runCall<T>(spec: AgentCallSpec): Promise<AgentOutcome<T>> {
    const host = this.host;
    const log = this.deps.log;
    const cached = await host.cache.read<T>(spec.key);
    if (cached) {
      if (!cached.model || !this.blockedModel(cached.vendor, cached.model)) return cached;
      // A call saved before the rule. A read-only call can run again, but a
      // write call's commits are already part of the caller's history.
      if (spec.request.toolPolicy === "write") {
        throw new AgentFailed(
          spec.role,
          cached.vendor,
          blockedModelMessage(cached.vendor, cached.model),
        );
      }
    }

    let vendor = spec.vendor;
    // The spec that routing sees: a vendor that refused the call because it
    // couldn't run it as the review user joins `avoid`, so neither a
    // person's assignment nor a server redirect sends the call back to it.
    let route: AgentCallSpec = spec;
    let failures = 0;
    let malformed = false;
    // The limit an earlier call under this key stopped at, such as before an
    // escalation's retry, or this call's last attempt: the next one asks for
    // a short answer instead of repeating the same unbounded turn.
    const earlier = await this.earlierFailures(spec.key);
    let capped: CallCap | null =
      [...earlier].reverse().find((r) => r.cap !== undefined)?.cap ?? null;
    // Every attempt under this key shares the call's input token cap, the
    // ones before a restart included.
    let tokensRead = earlier.reduce((sum, r) => sum + r.tokens.in, 0);
    for (;;) {
      await this.callCheckpoint(spec);
      const budget = spec.request.maxInputTokens;
      if (budget !== undefined && tokensRead >= budget) {
        throw new AgentFailed(
          spec.role,
          vendor,
          `The ${spec.role} call read ${tokensRead} input tokens in earlier attempts, which reaches its cap of ${budget}.`,
          "tokens",
        );
      }
      await host.admit?.(spec);
      vendor = await this.routeAroundLimits(route, vendor);
      if (!this.allowed(vendor)) {
        const only = (host.vendors?.() ?? []).join(", ");
        throw new AgentFailed(
          spec.role,
          vendor,
          `The ${spec.role} call names ${vendor}, but this caller calls only ${only}.`,
        );
      }
      host.observer?.leasing?.(spec, vendor);
      const lease = await this.acquireLease(
        vendor,
        spec.role,
        spec.estimateTokens,
        route.avoid,
        (v) => this.assigned(route, v),
        spec,
      );
      vendor = lease.vendor;
      // The usage to settle the lease with if the call ends before it settles
      // the lease itself, such as when an event or a save fails; `null` once
      // the lease is settled. Settling in `finally` keeps a lease from staying
      // open against the vendor's ceiling, whatever throws.
      let unsettled: LeaseActual | null = ZERO_USE;
      const leaseVendor = vendor;
      const settleLease = async (actual: LeaseActual): Promise<void> => {
        unsettled = null;
        await this.settle(lease.leaseId, leaseVendor, spec.role, actual, spec);
      };
      try {
        const adapter: VendorAdapter | undefined = this.deps.adapters[vendor];
        if (!adapter)
          throw new AgentFailed(spec.role, vendor, `No adapter is configured for ${vendor}.`);
        const ledger = host.ledger();
        ledger.counters.agent += 1;
        const agentId = `${host.id}-A${ledger.counters.agent}`;
        let tier = spec.tier?.tier;
        let tierReason = spec.tier?.reason;
        if (tier && malformed && !spec.tier?.fixed && tier !== "large") {
          tier = tier === "small" ? "medium" : "large";
          tierReason = `${tierReason}; the last answer was malformed, so one tier up`;
        }
        const choice = host.routing.model(vendor, tier, spec.role);
        if (
          choice.model !== undefined &&
          isBlockedRequestedModel(vendor, choice.model, this.codexAstra())
        ) {
          await settleLease(ZERO_USE);
          throw new AgentFailed(spec.role, vendor, blockedModelMessage(vendor, choice.model));
        }
        const requestModel = choice.model;
        const { effort, note } = resolveReviewEffort(spec.request.effort, vendor, requestModel);
        tierReason =
          [tierReason, choice.note, note ?? (effort && tierReason ? `${effort} effort` : null)]
            .filter(Boolean)
            .join("; ") || undefined;
        const model = requestModel ?? vendor;
        const common = {
          ...this.ownerFields(spec),
          agentId,
          leaseId: lease.leaseId,
          vendor,
          model,
          role: spec.role,
          groupId: spec.groupId,
          round: host.round(),
          ...(tier ? { tier } : {}),
          ...(tierReason ? { tierReason } : {}),
          ...(effort ? { effort } : {}),
          ...(spec.placement ? { placement: spec.placement } : {}),
        };
        if (tier || effort || note) {
          log?.info?.("Chose a call's model", {
            runId: host.id,
            agentId,
            key: spec.key,
            vendor,
            role: spec.role,
            tier,
            model,
            ...(effort ? { effort } : {}),
            reason: tierReason,
          });
        }
        // Saved before the call: a writer can commit and then fail or stop.
        host.observer?.starting?.(spec, vendor);
        await host.persist();
        await host.emit({ type: "agent.started", ...common });
        await this.track(spec, "running", { vendor, effort });
        const started = this.clock.now();
        const timeoutMs = spec.request.timeoutMs ?? host.routing.timeoutMs(spec.role);
        // A write call that turns out to have used a blocked model loses its commits.
        const headBefore =
          spec.request.toolPolicy === "write" && host.commits ? await host.commits.head() : null;
        let result: AdapterResult<T>;
        // The adapter's result when the CLI finished, though a check after it,
        // such as the read-only guard's, can still fail the call.
        let produced: AdapterResult<T> | undefined;
        // Readings go out as the CLI reports them, one at a time and in order,
        // so the scheduler sees usage climb during a long call, not after it.
        // The result repeats those readings, so the end of the call emits only
        // the ones the CLI didn't report while it ran.
        let live: Promise<void> = Promise.resolve();
        const seenLive = new Set<string>();
        const onUsage = (sample: RawUsageSample) => {
          seenLive.add(usageSignature(sample));
          live = live.then(() => this.emitUsage(sample, agentId)).catch(() => undefined);
        };
        const unseen = (samples: readonly RawUsageSample[]) =>
          samples.filter((sample) => !seenLive.has(usageSignature(sample)));
        const invoke = async (): Promise<AdapterResult<T>> => {
          produced = await this.invoke<T>(
            adapter,
            spec,
            timeoutMs,
            requestModel,
            effort,
            capped,
            onUsage,
            budget === undefined ? undefined : budget - tokensRead,
          );
          return produced;
        };
        try {
          result =
            spec.request.toolPolicy === "read-only"
              ? await this.treeGuardFor(spec.request.repoPath).run(invoke, (message) =>
                  log?.warn("A failed read-only call changed the worktree", {
                    runId: host.id,
                    agentId,
                    vendor,
                    error: message,
                  }),
                )
              : await invoke();
        } catch (error) {
          const finished = produced as AdapterResult<T> | undefined;
          const elapsedMs = Math.max(0, this.clock.now() - started);
          // The caller's cancel, or this call's own stop.
          const stopped = this.signal.aborted || spec.signal?.aborted === true;
          const limit = stopped ? null : adapter.detectLimit(error);
          // A failed or limited call can still hold the vendor's freshest reading.
          const samples: RawUsageSample[] = finished
            ? finished.usage
            : usageOfError(error).map(({ ceiling: _ignored, ...sample }) => sample);
          await live;
          for (const sample of unseen(samples)) await this.emitUsage(sample, agentId);
          const outcome = stopped
            ? "cancelled"
            : limit
              ? "limited"
              : error instanceof CallTimeout
                ? "timeout"
                : "error";
          // A failed call still spent what it used before it failed. A call
          // whose CLI finished spent all of its result's usage.
          const spent: LeaseActual = finished
            ? actualOf(finished)
            : { ...ZERO_USE, tokens: tokensOfError(error) };
          await host.emit({
            type: "agent.finished",
            ...common,
            outcome,
            elapsedMs,
            tokens: spent.tokens,
            premiumRequests: spent.premiumRequests,
            ...(spent.aiCredits !== undefined ? { aiCredits: spent.aiCredits } : {}),
            costEstimate: spent.costEstimate,
          });
          await settleLease(spent);
          tokensRead += spent.tokens.in;
          const cap = stopped ? null : callCap(error);
          await this.recordFailed({
            key: spec.key,
            agentId,
            vendor,
            model,
            ...(spec.seat !== undefined ? { seat: spec.seat } : {}),
            ...(spec.step !== undefined ? { step: spec.step } : {}),
            outcome,
            ...(cap ? { cap } : {}),
            error: describeError(error),
            tokens: spent.tokens,
            elapsedMs,
          });
          if (outcome === "cancelled") throw new RunCancelled();
          const refusal = isolationRefusal(error);
          if (refusal !== null) {
            route = { ...route, avoid: [...(route.avoid ?? []), vendor] };
            vendor = await this.isolationFallback(route, vendor, refusal);
            continue;
          }
          log?.warn("An agent call failed", {
            runId: host.id,
            agentId,
            key: spec.key,
            vendor,
            role: spec.role,
            outcome,
            elapsedMs,
            error: describeError(error),
          });
          if (limit) {
            // The next pass of this loop moves the call, pauses, or asks a person.
            this.noteLimit(vendor, limit);
            await host.persist();
            continue;
          }
          const text = (error as Error).message ?? String(error);
          if (SAFETY_REFUSAL.test(text)) {
            throw new SafetyRefused(
              spec.role,
              vendor,
              `The ${spec.role} call on ${vendor} was refused by the vendor's safety filter: ${text}`,
            );
          }
          failures += 1;
          malformed = isMalformedOutput(error);
          if (cap) capped = cap;
          // One retry per call, unless the adapter knows a retry fails the
          // same way, or the caller keeps what a capped call left behind.
          if (
            failures >= 2 ||
            adapter.isRetryable?.(error) === false ||
            (cap !== null && spec.keepCapped)
          ) {
            const reason = (error as Error).message ?? String(error);
            throw new AgentFailed(
              spec.role,
              vendor,
              failures >= 2
                ? `The ${spec.role} call on ${vendor} failed twice: ${reason}`
                : `The ${spec.role} call on ${vendor} failed: ${reason}`,
              cap,
            );
          }
          continue;
        }
        const elapsedMs = Math.max(0, this.clock.now() - started);
        const actual = actualOf(result);
        unsettled = actual;
        // A CLI default or an alias can resolve to a blocked model; the call
        // stops here, before anything uses the answer.
        const blocked = Boolean(result.model && this.blockedModel(vendor, result.model));
        await host.emit({
          type: "agent.finished",
          ...common,
          model: result.model || model,
          outcome: blocked ? "error" : "ok",
          elapsedMs,
          tokens: actual.tokens,
          premiumRequests: actual.premiumRequests,
          ...(actual.aiCredits !== undefined ? { aiCredits: actual.aiCredits } : {}),
          costEstimate: actual.costEstimate,
        });
        await settleLease(actual);
        await live;
        for (const sample of unseen(result.usage)) await this.emitUsage(sample, agentId);
        if (blocked) {
          const message = blockedModelMessage(vendor, result.model);
          const undone = headBefore ? await this.undoCommits(headBefore) : "";
          await this.recordFailed({
            key: spec.key,
            agentId,
            vendor,
            model: result.model,
            ...(spec.seat !== undefined ? { seat: spec.seat } : {}),
            ...(spec.step !== undefined ? { step: spec.step } : {}),
            outcome: "error",
            error: `${message}${undone}`,
            tokens: actual.tokens,
            elapsedMs,
          });
          throw new AgentFailed(spec.role, vendor, `${message}${undone}`);
        }
        const outcome: AgentOutcome<T> = {
          vendor,
          model: result.model || model,
          sessionId: result.sessionId,
          ...(result.accountFolder !== undefined ? { accountFolder: result.accountFolder } : {}),
          output: result.output,
          tokens: actual.tokens,
          ...(result.toolErrors?.length ? { toolErrors: result.toolErrors } : {}),
          ...(tier ? { tier: { tier, reason: tierReason ?? "" } } : {}),
        };
        await host.cache.write(spec.key, outcome);
        return outcome;
      } finally {
        if (unsettled !== null) {
          try {
            await settleLease(unsettled);
          } catch (error) {
            // The error under way says more than this one.
            log?.warn("Could not settle a call's lease", {
              runId: host.id,
              leaseId: lease.leaseId,
              error: describeError(error),
            });
          }
        }
      }
    }
  }

  /**
   * The vendor a call moves to when `from` couldn't run it as the review
   * user: Claude, which runs every review role isolated. Records the move.
   * Throws `AgentFailed` for a continuation, whose session belongs to
   * `from`, and when Claude can't take the call.
   */
  private async isolationFallback(
    route: AgentCallSpec,
    from: Vendor,
    reason: string,
  ): Promise<Vendor> {
    const role = route.role;
    const to: Vendor = "claude";
    const lead = `The ${role} call on ${from} can't run as the review user`;
    if (route.method === "continueReview") {
      throw new AgentFailed(
        role,
        from,
        `${lead}, and a continuation can't move to another vendor: ${reason}`,
      );
    }
    if (
      from === to ||
      !this.usable(to) ||
      route.avoid?.includes(to) ||
      !this.host.routing.canTake(to, role)
    ) {
      throw new AgentFailed(role, from, `${lead}, and Claude can't take it: ${reason}`);
    }
    this.deps.log?.warn("Moved a call to Claude: its vendor can't run it as the review user", {
      runId: this.host.id,
      key: route.key,
      role,
      from,
      reason,
    });
    await this.host.routing.moved(role, from, to, "isolation", true);
    return to;
  }

  /** The records of the earlier calls under `key` that didn't finish. */
  private async earlierFailures(key: string): Promise<FailedCallRecord[]> {
    try {
      return (await this.host.cache.failures?.(key)) ?? [];
    } catch (error) {
      this.deps.log?.warn("Could not read a call's failed records", {
        runId: this.host.id,
        key,
        error: describeError(error),
      });
      return [];
    }
  }

  /** Saves the record of a call that didn't finish, with what it spent. */
  private async recordFailed(record: FailedCallRecord): Promise<void> {
    try {
      await this.host.cache.failed?.(record);
    } catch (error) {
      // The call's own failure says more than this one.
      this.deps.log?.warn("Could not save a failed call's record", {
        runId: this.host.id,
        agentId: record.agentId,
        error: describeError(error),
      });
    }
  }

  /**
   * Moves the branch back to `head` and says so in a sentence for the error,
   * so no commit from a blocked model stays on the branch. The commits stay
   * reachable through the reflog.
   */
  private async undoCommits(head: string): Promise<string> {
    const commits = this.host.commits;
    if (!commits) return "";
    try {
      const now = await commits.head();
      if (now === head) return "";
      await commits.resetKeep(head);
      return ` The engine moved the branch back to ${head}; the call's commits end at ${now}.`;
    } catch (error) {
      return ` The engine couldn't remove the call's commits: ${describeError(error)}`;
    }
  }

  /**
   * Emits a usage reading, unless it repeats the last one emitted for its
   * vendor, account, and window. A CLI reports the same reading many times in
   * one call, and concurrent calls report the same window.
   */
  private async emitUsage(sample: RawUsageSample, agentId: string): Promise<void> {
    const key = `${sample.vendor}|${sample.account}|${sample.window}`;
    const value = usageSignature(sample);
    if (this.lastUsage.get(key) === value) return;
    this.lastUsage.set(key, value);
    const ceiling = (this.deps.ceilings ?? DEFAULT_CEILINGS)[sample.vendor];
    await this.host.emit({ type: "usage.sample", ...sample, ceiling, agentId });
  }

  private async invoke<T>(
    adapter: VendorAdapter,
    spec: AgentCallSpec,
    timeoutMs: number,
    model: string | undefined,
    effort: Effort | undefined,
    capped: CallCap | null = null,
    onUsage?: (sample: RawUsageSample) => void,
    maxInputTokens?: number,
  ): Promise<AdapterResult<T>> {
    const controller = new AbortController();
    let rejectAborted: (error: Error) => void = () => undefined;
    const aborted = new Promise<never>((_, reject) => {
      rejectAborted = reject;
    });
    aborted.catch(() => undefined);
    // One listener per call, removed in `finally`, so a long caller doesn't
    // pile listeners onto its signal.
    const signal = this.signal;
    const own = spec.signal;
    let call: Promise<unknown> | undefined;
    let stopping = false;
    const onAbort = () => {
      stopping = true;
      controller.abort(signal.aborted ? signal.reason : own?.reason);
      const cancelled = new RunCancelled();
      if (!call) {
        rejectAborted(cancelled);
        return;
      }
      // A stopped call spent tokens too: the adapter ends the CLI and puts
      // what the call spent on its error, so wait a little for it.
      const giveUp = setTimeout(() => rejectAborted(cancelled), STOP_REPORT_MS);
      giveUp.unref?.();
      call
        .catch((error: unknown) => {
          cancelled.tokens = (error as { tokens?: unknown } | null)?.tokens;
        })
        .finally(() => {
          clearTimeout(giveUp);
          rejectAborted(cancelled);
        });
    };
    if (signal.aborted || own?.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      own?.addEventListener("abort", onAbort, { once: true });
    }
    let timer: NodeJS.Timeout | undefined;
    const guard = new Promise<never>((_, reject) => {
      // The adapter enforces the timeout; this guard catches an adapter that doesn't.
      timer = setTimeout(() => {
        const err = new CallTimeout(timeoutMs);
        controller.abort(err);
        reject(err);
      }, timeoutMs + 30_000);
      timer.unref?.();
    });
    const { sessionId, timeoutMs: _t, effort: _e, ...rest } = spec.request;
    const maxTurns = rest.maxTurns ?? this.host.routing.maxTurns?.(spec.role);
    const account = this.accountOf(adapter.vendor);
    const request = {
      ...rest,
      ...(account !== undefined ? { account } : {}),
      isolation: this.host.isolation?.() ?? ("container-user" as const),
      callKey: spec.key,
      ...(this.codexAstra() ? { codexAstra: true } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
      // A call after one that stopped at a limit asks for a short answer.
      ...(capped ? { prompt: `${rest.prompt}\n\n${shortAnswerNote(capped)}` } : {}),
      ...(effort ? { effort } : {}),
      timeoutMs,
      model,
      signal: controller.signal,
      ...(onUsage ? { onUsage } : {}),
    };
    if (this.host.cache.prompt) {
      await this.host.cache.prompt(spec.key, request.prompt).catch((error: unknown) => {
        this.deps.log?.warn("Couldn't keep a call's prompt", {
          key: spec.key,
          error: describeError(error),
        });
      });
    }
    try {
      // A named session is resumed whatever the method; a continuation needs one.
      call =
        spec.method === "continueReview"
          ? adapter.continueReview({ ...request, sessionId: sessionId ?? "" })
          : adapter[spec.method](sessionId !== undefined ? { ...request, sessionId } : request);
      // A call that ends after its stop still counts as stopped.
      const ended = call.then((result) => (stopping ? aborted : result));
      return (await Promise.race([ended, guard, aborted])) as AdapterResult<T>;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      own?.removeEventListener("abort", onAbort);
    }
  }
}
