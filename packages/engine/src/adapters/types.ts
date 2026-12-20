// The CLI adapter interface: one headless call to a vendor's CLI with any
// output schema. The engine core talks to vendors through its own
// `VendorAdapter` in `src/core.ts`; `bridge.ts` turns a `CliVendorAdapter`
// into one.
import type { AgentRole, Effort, IsolationUser, UsageSample, Vendor } from "@aio/contracts";
import type { z } from "zod";
import type { AdapterMethod, LimitInfo, TeamAttachment } from "../core.js";

/**
 * What the agent may do to the working tree: `read-only`, `write`, or
 * `confined`, which reads and writes only in `cwd`, runs no shell, and can't
 * read `hiddenDirs`. Only an adapter whose CLI enforces that takes it.
 */
export type ToolAccess = "read-only" | "write" | "confined";

/** The message of an adapter that refuses a `confined` call. */
export function unconfinedMessage(vendor: Vendor): string {
  return `The ${vendor} CLI can't confine an agent to its working folder: it can read any file in the container. Place the seat on a vendor that can, such as claude.`;
}

/** One model call. */
export interface CliRequest<T = unknown> {
  /** The user prompt. Adapters pass it on stdin where the CLI allows it. */
  prompt: string;
  /** Extra instructions; appended to the CLI's own system prompt where it has one. */
  systemPrompt?: string;
  /** The directory the CLI runs in, normally the run's worktree. */
  cwd: string;
  /**
   * Directories outside `cwd` the agent may use, such as the base worktree or
   * a scratch directory. Adapters whose CLI takes `--add-dir` pass each one.
   */
  addDirs?: string[];
  /**
   * A directory a read-only agent may write to, such as the disprover's
   * scratch directory. The repository stays read-only. Each adapter grants
   * it the way its CLI allows (see the vendor assumption docs).
   */
  scratchDir?: string;
  /**
   * Shell commands a read-only agent may run on top of its read-only ones,
   * as patterns in which `*` matches any text, such as a script interpreter
   * on the scratch directory or the repository's test command. Each adapter
   * grants them the way its CLI allows (see the vendor assumption docs).
   */
  shellCommands?: string[];
  /**
   * Folders outside `cwd` and `addDirs` that a read-only agent may read
   * through its shell, such as where a checkout's linked `node_modules`
   * folder points. Adapters whose CLI checks shell paths grant them.
   */
  readDirs?: string[];
  tools: ToolAccess;
  /**
   * Folders that a `confined` call must not read, such as the repository and
   * the build worktree. Adapters deny them on top of the confinement.
   */
  hiddenDirs?: string[];
  /** A model name or alias. Absent means the CLI's default (automatic for Copilot). */
  model?: string;
  effort?: Effort;
  /** The call is killed after this many milliseconds. */
  timeoutMs: number;
  /** A session to continue. `continueReview` requires it. */
  sessionId?: string;
  /**
   * The account folder that holds `sessionId`, as an earlier result's
   * `accountFolder` reported it; `null` for the CLI's home folder. Absent,
   * the adapter uses the folder it remembers for the session, else the
   * default.
   */
  sessionFolder?: string | null;
  /** Validates the structured output. */
  outputSchema: z.ZodType<T, z.ZodTypeDef, unknown>;
  /** A JSON Schema for the CLI. Absent means the adapter derives one from `outputSchema`. */
  jsonSchema?: Record<string, unknown>;
  /**
   * See `AdapterRequest.textAnswer`: the CLI gets no answer schema, and the
   * result's `output` is the text of the last message. `outputSchema` then
   * validates that text.
   */
  textAnswer?: boolean;
  /** Claude only: the most the call may spend, in US dollars. */
  maxBudgetUsd?: number;
  /**
   * The most model turns the call may take. Claude only: Codex and Copilot
   * have no such cap. A call that reaches it fails with `turn_limit`.
   */
  maxTurns?: number;
  /**
   * The most input tokens the call may read, cache reads included. The
   * adapter counts them while the call runs and stops the CLI, and the call
   * fails with `token_limit` (see `token-cap.ts`).
   */
  maxInputTokens?: number;
  /** Cancels the call; the process is killed. */
  signal?: AbortSignal;
  /** Called for each usage sample as it arrives, before the call ends. */
  onUsage?: (sample: UsageSample) => void;
  /**
   * The account a fresh call uses, as an account id (`VENDOR/NAME`), such as
   * a review run's own account (`runAccountId()`). Absent means the vendor's
   * default. The adapter takes the folder from the server's list and fails
   * the call when the list doesn't hold the account. A resumed session stays
   * in the folder that holds it.
   */
  account?: string;
  /** The account folder of this call, which the adapter's `dispatch` sets once. */
  accountFolder?: string | undefined;
  /**
   * The user that the call's run runs review roles as (`RunState.isolation`),
   * which the core sets on every call. `container-user` keeps the call as
   * the engine's user; `review-user` runs a review role as the review user
   * and fails rather than fall back. Absent, the adapter decides from its
   * own option and the launcher's probe. Fixers and write calls stay the
   * engine's user either way.
   */
  isolation?: IsolationUser;
  /**
   * The team chat bus to attach to this call only. Each adapter passes the
   * agent's token without putting it on the command line.
   */
  team?: TeamAttachment;
  /** The caller's key for the call. The child gets it as `AIO_CALL_KEY` (`CALL_KEY_ENV`). */
  callKey?: string;
}

/** The variable that carries an agent's team chat token to a CLI that reads it from its environment. */
export const TEAM_TOKEN_ENV = "AIO_TEAM_TOKEN";

/** The names a CLI gives the bus tools, as `mcp__SERVER__TOOL`, for Claude Code's tool lists. */
export function teamToolNames(team: TeamAttachment): string[] {
  return team.tools.map((tool) => `mcp__${team.server}__${tool}`);
}

/**
 * A call's tokens. `input` counts every input token, cache reads and writes
 * included. The breakdown splits `input` into fresh input, cache writes, and
 * cache reads, when the CLI reports them.
 */
export interface TokenCounts {
  input: number;
  output: number;
  fresh?: number;
  cacheWrite?: number;
  cacheRead?: number;
}

/** The breakdown fields of `tokens`, for a result that keeps `in` and `out`. */
export function tokenBreakdown(tokens: TokenCounts): {
  fresh?: number;
  cacheWrite?: number;
  cacheRead?: number;
} {
  return {
    ...(tokens.fresh !== undefined ? { fresh: tokens.fresh } : {}),
    ...(tokens.cacheWrite !== undefined ? { cacheWrite: tokens.cacheWrite } : {}),
    ...(tokens.cacheRead !== undefined ? { cacheRead: tokens.cacheRead } : {}),
  };
}

/** The result of a successful call. */
export interface CliResult<T = unknown> {
  output: T;
  /** The session to pass back for a continuation; `null` when the CLI reported none. */
  sessionId: string | null;
  /**
   * The account folder the call ran in, which holds its session; `null` for
   * the CLI's home folder. The adapter's `dispatch` sets it.
   */
  accountFolder?: string | null;
  /** The model that answered, when the CLI says; otherwise the requested model or `null`. */
  model: string | null;
  usage: UsageSample[];
  tokens: TokenCounts;
  /** The CLI's own cost figure in US dollars, when it reports one. */
  costUsd?: number;
  /** Copilot premium requests; 0 for other vendors. */
  premiumRequests: number;
  /** Copilot AI credits, when the CLI reports them. */
  aiCredits?: number;
  /** The CLI's stdout, for the run directory. */
  raw: string;
  durationMs: number;
  /**
   * Tool calls that failed during the call, as the CLI's event stream
   * reported them: a command that exited nonzero, one the sandbox refused, or
   * a tool that returned an error. Absent when the CLI reports none.
   */
  toolErrors?: string[];
}

/** A usage or rate limit a vendor reported: the core's `LimitInfo` plus its kind. */
export interface CliLimitInfo extends LimitInfo {
  /** `usage_limit` is a plan window or budget running out; `rate_limit` is a short throttle. */
  kind: "usage_limit" | "rate_limit";
}

export type AdapterErrorKind =
  | "limit"
  | "auth"
  | "timeout"
  /** The vendor stopped the answer at the model's output limit, such as Codex's `max_output_tokens`. */
  | "output_limit"
  /** The CLI stopped the call at its turn cap (`maxTurns`), such as Claude Code's `error_max_turns`. */
  | "turn_limit"
  /** The adapter stopped the call at its input token cap (`maxInputTokens`). */
  | "token_limit"
  | "cancelled"
  | "output"
  | "process"
  | "unavailable"
  | "blocked_model"
  /**
   * The call must run as the review user, and this vendor can't run it so,
   * such as Codex with a sign-in that expires before the call can end, or
   * Copilot, which has no isolated path. The core moves the call to Claude.
   */
  | "isolation";

/** The one error type adapters throw. */
export class AdapterError extends Error {
  readonly kind: AdapterErrorKind;
  readonly vendor: Vendor;
  readonly limit: CliLimitInfo | null;
  readonly exitCode: number | null;
  readonly raw: string;
  readonly sessionId: string | null;
  /** Usage samples the call reported before it failed. The bridge fills this in. */
  usage: UsageSample[] = [];
  /** The tokens the call spent before it failed, when the adapter can tell. */
  tokens: TokenCounts | undefined = undefined;

  constructor(
    vendor: Vendor,
    kind: AdapterErrorKind,
    message: string,
    extra: {
      limit?: CliLimitInfo | null;
      exitCode?: number | null;
      raw?: string;
      sessionId?: string | null;
      cause?: unknown;
    } = {},
  ) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.name = "AdapterError";
    this.vendor = vendor;
    this.kind = kind;
    this.limit = extra.limit ?? null;
    this.exitCode = extra.exitCode ?? null;
    this.raw = extra.raw ?? "";
    this.sessionId = extra.sessionId ?? null;
  }
}

/** The result of `health()`. */
export interface AdapterHealth {
  vendor: Vendor;
  /** True when the CLI runs and prints a version. It doesn't prove the CLI is signed in. */
  available: boolean;
  version: string | null;
  error: string | null;
}

/** The calls the pipeline makes. Each method maps to an `AgentRole`. */
export interface CliVendorAdapter {
  readonly vendor: Vendor;
  /** A fresh finder. */
  review<T>(req: CliRequest<T>): Promise<CliResult<T>>;
  /** Resumes a finder's session and asks for more findings. Needs `sessionId`. */
  continueReview<T>(req: CliRequest<T> & { sessionId: string }): Promise<CliResult<T>>;
  /** The disprover. */
  verify<T>(req: CliRequest<T>): Promise<CliResult<T>>;
  /** The disprover for several findings in one call. */
  verifyBatch<T>(req: CliRequest<T>): Promise<CliResult<T>>;
  /** The fixer; normally with `tools: "write"`. */
  fix<T>(req: CliRequest<T>): Promise<CliResult<T>>;
  /** The fix confirmer. */
  confirm<T>(req: CliRequest<T>): Promise<CliResult<T>>;
  /** The pattern sweep's cheap agent. */
  sweep<T>(req: CliRequest<T>): Promise<CliResult<T>>;
  /** The root-cause step: clusters confirmed findings, read-only and cheap. */
  cluster<T>(req: CliRequest<T>): Promise<CliResult<T>>;
  /** Returns the limit an error reports, or `null` when it isn't a limit. */
  detectLimit(error: unknown): CliLimitInfo | null;
  health(): Promise<AdapterHealth>;
}

/** The agent role behind each adapter method, for leases and events. */
export const METHOD_ROLES = {
  review: "reviewer",
  continueReview: "reviewer",
  verify: "disprover",
  verifyBatch: "disprover",
  fix: "fixer",
  confirm: "confirmer",
  sweep: "sweeper",
  cluster: "sweeper",
} as const satisfies Record<AdapterMethod, AgentRole>;

export type { AdapterMethod, TeamAttachment };
