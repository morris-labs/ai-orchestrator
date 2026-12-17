// The interface between the agent-call core and the state machine that uses
// it. The core knows leases, tiers, limits, the call cache, events, and the
// working tree guard; everything about the caller's own state, such as a
// review run's roles and rounds, reaches it through `AgentCallHost`.
import type {
  AgentRole,
  BuildStep,
  IsolationUser,
  ModelTier,
  RunAccounts,
  Seat,
  SeatPlacement,
  SpecialtyName,
  Vendor,
} from "@aio/contracts";
import type {
  AdapterMethod,
  AdapterRequest,
  EngineDeps,
  EventDraft,
  LeaseActual,
} from "../core.js";

/** The tier a step chose for a call. */
export interface CallTier {
  tier: ModelTier;
  reason: string;
  /** The caller has a fixed tier, so nothing moves the call up. */
  fixed: boolean;
}

/** One agent call, as a step describes it. */
export interface AgentCallSpec {
  /** The call's tier. Absent when the caller doesn't use tiers. */
  tier?: CallTier;
  /** Cache key, unique in the round. A finished call with this key is not repeated on resume. */
  key: string;
  /**
   * The role the lease and the events name. The core attaches no meaning to
   * it; the caller's `CallRouting` decides what a role may do.
   */
  role: AgentRole;
  vendor: Vendor;
  method: AdapterMethod;
  request: Omit<AdapterRequest, "signal" | "model" | "timeoutMs"> & {
    sessionId?: string;
    timeoutMs?: number;
  };
  groupId: string | null;
  /** Rough size of the call for the lease, in tokens. */
  estimateTokens: number;
  /** Move to another vendor when this one hits its limit. */
  allowFallback?: boolean;
  /**
   * Stops this call alone, such as a meeting turn that the Project manager
   * ended. The call throws `RunCancelled`, as for the caller's cancel.
   */
  signal?: AbortSignal;
  /**
   * Vendors that must not take this call, such as the finding's reporter for
   * a disprover. A limit fallback skips them, and a server grant that
   * redirects to one stops the call for a decision instead.
   */
  avoid?: readonly Vendor[];
  /** Keep this vendor even when a person assigned the role to another one. */
  pinVendor?: boolean;
  /**
   * True for a call that no driver waits on, such as a build's message
   * turn. Instead of waiting at a person's pause, it throws `CallHeld`
   * before its vendor call, so it holds no seat or worktree while the
   * caller shows as held, and the caller makes it again after the resume.
   */
  background?: boolean;
  /**
   * The build seat's placement the call runs on. The core copies it onto the
   * call's agent and lease events; `placeCall()` in `build/placements` sets
   * the vendor, tier, and effort to match.
   */
  placement?: SeatPlacement;
  /** The seat a build call fills; the lease and the events name it. */
  seat?: Seat;
  /** The build step a call belongs to; the lease and the events name it. */
  step?: BuildStep;
  /**
   * The specialties of the task a build call works on; the lease and the
   * events name them. `specialtyCall()` in `build/specialties` sets them.
   */
  specialties?: readonly SpecialtyName[];
}

/** The seat, the step, the specialties, and the placement of one call, for its lease and its events, and whether it runs in the background. */
export type CallWork = Pick<
  AgentCallSpec,
  "seat" | "step" | "specialties" | "placement" | "background"
>;

/**
 * Who a call belongs to: a review run (`runId`), a build (`buildId` with
 * `runId: null`), or a review run that a build started (both).
 */
export interface CallOwner {
  runId: string | null;
  buildId?: string;
}

/** What a finished call returns, and what the call cache holds. */
export interface AgentOutcome<T> {
  vendor: Vendor;
  model: string;
  sessionId: string | null;
  /** The account folder that holds the session; `null` for the CLI's home folder; absent when unknown. */
  accountFolder?: string | null;
  output: T;
  tokens: { in: number; out: number; fresh?: number; cacheWrite?: number; cacheRead?: number };
  /** Tool calls that failed during the call, when the vendor reported any. */
  toolErrors?: string[];
  /** The tier the call ended up using, after any move. */
  tier?: { tier: ModelTier; reason: string };
}

/** A vendor's reported limit: `until` is `null` when only a person can lift it. */
export interface VendorLimit {
  until: string | null;
  message: string;
}

/**
 * The core's saved state. The caller keeps it in its own state file, so ids
 * and limits survive a restart.
 */
export interface CallLedger {
  /** Counters for lease and agent ids, which must stay unique across a resume. */
  counters: { lease: number; agent: number };
  /** Vendors that reported a usage or rate limit; no call goes to them until `until`. */
  limitedVendors: Partial<Record<Vendor, VendorLimit>>;
}

/** An empty ledger for a caller that starts fresh. */
export function newCallLedger(): CallLedger {
  return { counters: { lease: 0, agent: 0 }, limitedVendors: {} };
}

/**
 * The record of one call that failed, ran out of time, hit a limit, or was
 * stopped: what it spent, and where, so the usage by seat and step counts it.
 */
export interface FailedCallRecord {
  key: string;
  agentId: string;
  vendor: Vendor;
  model: string;
  seat?: string;
  step?: string;
  outcome: "error" | "timeout" | "limited" | "cancelled";
  /**
   * The limit the call stopped at: its time limit, the model's output
   * limit, or its turn cap. The next call under the same key asks for a
   * short answer.
   */
  cap?: "time" | "output" | "turns";
  error: string;
  tokens: { in: number; out: number; fresh?: number; cacheWrite?: number; cacheRead?: number };
  elapsedMs: number;
}

/** Finished calls by key, so a resumed caller doesn't repeat one. */
export interface CallCache {
  read<T>(key: string): Promise<AgentOutcome<T> | null>;
  write<T>(key: string, outcome: AgentOutcome<T>): Promise<void>;
  /**
   * Keeps the record of a call that didn't finish. A resume never reads it,
   * so the call runs again. Optional: a caller without one keeps no record.
   */
  failed?(record: FailedCallRecord): Promise<void>;
  /**
   * The records `failed()` kept for `key`, so a call made again after a
   * restart or an escalation's retry knows that an earlier one hit a limit.
   * Optional: without it, only a retry within the same call knows.
   */
  failures?(key: string): Promise<FailedCallRecord[]>;
  /**
   * Keeps the rendered prompt that a call under `key` sends, just before the
   * call starts, so that a person can read what was sent. A retry replaces
   * it. Optional: a caller without one keeps no prompt. A failure to keep it
   * never fails the call. A call with its own system prompt keeps it first,
   * then `PROMPT_AFTER_SYSTEM`, then the prompt.
   */
  prompt?(key: string, text: string): Promise<void>;
}

/** How the caller shows a wait for a limit, a ceiling, or a person's pause. */
export interface PauseStatus {
  /** True while the caller shows as paused. */
  paused(): boolean;
  /** The end of the timed pause the caller shows, if any. */
  pausedUntil(): string | undefined;
  /** Shows the caller as paused, until `until` or, with none, until a person resumes it. */
  pause(until: string | undefined): Promise<void>;
  /** Shows the caller as running again. */
  resume(): Promise<void>;
  /**
   * Shows whether a person's pause holds: a caller waits at a checkpoint,
   * and no agent call runs. Called when that changes.
   */
  held?(held: boolean): Promise<void>;
}

/**
 * Why a call moved to another vendor. `isolation`: the call had to run as
 * the review user, and its vendor couldn't run it so.
 */
export type MoveReason = "ceiling" | "limit" | "isolation";

/** The caller's rules for which vendor and model take a call. */
export interface CallRouting {
  /** The order the core tries vendors in when one hits a limit. */
  readonly fallbackOrder: readonly Vendor[];
  /** True when `vendor` may take a call in `role`. */
  canTake(vendor: Vendor, role: AgentRole): boolean;
  /** True when `limit`, the limit the call's vendor reported, may move the call to another vendor. */
  movable(spec: AgentCallSpec, limit: VendorLimit): boolean;
  /**
   * The vendor a pending call uses after a person's assignment, given the
   * vendor it would use. `limitOf` reports the vendors that hit a limit.
   */
  assigned(spec: AgentCallSpec, vendor: Vendor, limitOf: (v: Vendor) => VendorLimit | null): Vendor;
  /**
   * Records that a call in `role` moved from one vendor to another. With
   * `announce` false, the server already announced the move.
   */
  moved(
    role: AgentRole,
    from: Vendor,
    to: Vendor,
    reason: MoveReason,
    announce: boolean,
  ): Promise<void>;
  /** The model for a call, and a note when the tier has no mapping. */
  model(
    vendor: Vendor,
    tier: ModelTier | undefined,
    role: AgentRole,
  ): { model: string | undefined; note: string | null };
  /** The timeout for a call in `role` that names none. */
  timeoutMs(role: AgentRole): number;
  /**
   * The turn cap for a call in `role` that names none, or `undefined` for
   * no cap. Absent means no call gets a cap.
   */
  maxTurns?(role: AgentRole): number | undefined;
}

/** The state of one call, for a caller that keeps a task list. */
export type CallState = "running" | "done" | "failed" | "skipped";

/** Optional hooks into a call's life, for the caller's own records. */
export interface CallObserver {
  /** A call started, finished, failed, or was skipped. */
  task?(
    spec: AgentCallSpec,
    state: CallState,
    extra: { vendor?: Vendor; effort?: string | undefined },
  ): Promise<void>;
  /** A call is about to request a lease on `vendor`, after routing around limits. */
  leasing?(spec: AgentCallSpec, vendor: Vendor): void;
  /** A call is about to start on `vendor`; the caller's state is saved right after. */
  starting?(spec: AgentCallSpec, vendor: Vendor): void;
  /** A lease of a call in `role` was settled with `actual` use. */
  settled?(vendor: Vendor, actual: LeaseActual, role: AgentRole): void;
}

/** The repository commands the core needs to undo a blocked model's commits. */
export interface CommitUndo {
  head(): Promise<string>;
  resetKeep(sha: string): Promise<void>;
}

/** What the caller gives the core. */
export interface AgentCallHost {
  /**
   * The caller's id: it prefixes lease and agent ids, and it fills `runId` on
   * leases and events unless `owner` says otherwise.
   */
  readonly id: string;
  /**
   * Who the calls belong to, on leases and events. Absent means the review
   * run `id`. A build sets `{ runId: null, buildId }`; the server exempts
   * its calls from the usage ceilings while it knows the build as live.
   */
  readonly owner?: CallOwner;
  /**
   * True when the caller's read-only calls run with the project's settings
   * only (`AdapterRequest.projectSettingsOnly`), as a review run's do. A
   * build's calls keep the account's settings.
   */
  readonly projectSettingsOnly?: boolean;
  /** The caller's round, for events; a caller without rounds returns 1. */
  round(): number;
  /** The caller's saved ledger. Read on every use, so the caller can swap it. */
  ledger(): CallLedger;
  /** Saves the caller's state, ledger included. */
  persist(): Promise<void>;
  /** Sends an event and records it. */
  emit(draft: EventDraft): Promise<void>;
  status: PauseStatus;
  cache: CallCache;
  routing: CallRouting;
  /**
   * The only vendors the caller's calls may use, such as the one vendor of a
   * single-vendor run or build: no fallback, server redirect, or call that
   * names another vendor reaches one outside the list. Absent, or `null`,
   * means every vendor with an adapter.
   */
  vendors?(): readonly Vendor[] | null;
  /**
   * The account each vendor's calls use, as a review run's request names it
   * (`RunRequest.accounts`). Read at every call and lease, through
   * `runAccountId()`. Absent, or a vendor it leaves out, means the vendor's
   * default account.
   */
  accounts?(): RunAccounts | null | undefined;
  /**
   * True when the caller's run or build allows Codex Astra models
   * (`codexAstra`). Every call's request carries it, and the model checks
   * before and after a call read it. Absent means the models stay blocked.
   */
  codexAstra?(): boolean;
  /**
   * The user the caller's review roles run as (`RunState.isolation`), which
   * every call's request carries (`AdapterRequest.isolation`). Absent means
   * the container user, as for a build's own calls.
   */
  isolation?(): IsolationUser;
  /**
   * The read-only call guard: `ignore` lists paths calls may write, and
   * `restore` returns a way to reset a worktree that holds only the
   * engine's own files.
   */
  treeGuard: {
    ignore: readonly string[];
    restore?(repoPath: string): (() => Promise<boolean>) | undefined;
  };
  /**
   * Called before each attempt of a call that the cache doesn't answer.
   * Throws, such as a `DecisionNeeded`, to stop the call before it starts,
   * as at the end of a budget. Absent admits every call.
   */
  admit?(spec: AgentCallSpec): Promise<void>;
  /**
   * Called before a wait for a usage-window reset that ends at `until`.
   * Returns false when the caller must wait for a person instead, and the
   * core then stops the call for a `ceiling` decision. Absent allows every
   * wait.
   */
  autoResume?(until: string): Promise<boolean>;
  /** Undoes a write call's commits when the call turns out to use a blocked model. */
  commits?: CommitUndo;
  observer?: CallObserver;
}

/** The engine services the core uses. */
export type CallDeps = Pick<
  EngineDeps,
  "adapters" | "broker" | "runner" | "clock" | "ceilings" | "models" | "log"
>;
