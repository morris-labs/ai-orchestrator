// The Claude credential that a call as the review user gets.
//
// The review user must never hold a refresh token: Claude refresh tokens
// rotate, so a copy that refreshed would sign the container user out, and a
// refresh token outlives the call. So the engine, as the container user,
// reads the account's `.credentials.json` and takes only the access token
// and its expiry. When the token would expire during the call, the engine
// refreshes the account's own sign-in first, as the container user, and
// reads the file again. The launcher hands the access token to the CLI on
// descriptor 3 (see `src/review-run/launcher.ts`).
//
// The fallback is a long-lived token that `claude setup-token` makes, one
// per account, which the secrets broker serves as
// `CLAUDE_CODE_OAUTH_TOKEN_NAME` (see `setupTokenName()`).
//
// Nothing here writes a file, logs, or puts a credential in an error.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VENDOR_ENV } from "./base.js";
import { runProcess } from "./process.js";
import { AdapterError } from "./types.js";

/** How much longer than the call the access token must last. */
export const TOKEN_MARGIN_MS = 10 * 60_000;

/** A token with less left than this is as good as expired. */
const MIN_LEFT_MS = 60_000;

/** How long after a refresh attempt the engine tries again for the same account. */
const RETRY_AFTER_MS = 5 * 60_000;

/** The time limit of the refresh call. */
const REFRESH_TIMEOUT_MS = 120_000;

/** An account's access token and when it expires, in epoch milliseconds. */
interface AccessToken {
  accessToken: string;
  /** `null` when the file gives no expiry. */
  expiresAt: number | null;
}

/**
 * The access token in an account folder's `.credentials.json`, or `null`.
 * The refresh token is never read into memory past the parse.
 */
export function readAccessToken(dir: string): AccessToken | null {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(join(dir, ".credentials.json"), "utf8"));
  } catch {
    return null;
  }
  const oauth = (data as { claudeAiOauth?: Record<string, unknown> } | null)?.claudeAiOauth;
  const token = oauth?.accessToken;
  if (typeof token !== "string" || token === "") return null;
  const expiresAt = oauth?.expiresAt;
  return {
    accessToken: token,
    expiresAt: typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : null,
  };
}

/**
 * The broker credential that holds an account's `claude setup-token` token:
 * `CLAUDE_CODE_OAUTH_TOKEN_` and the account name in capitals, with each
 * character other than a letter or digit as `_`.
 */
export function setupTokenName(account: string): string {
  return `CLAUDE_CODE_OAUTH_TOKEN_${account.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

export interface RefreshOptions {
  /** The Claude CLI. Default `claude`. */
  command?: string;
  /** Extra environment for the CLI. */
  env?: Record<string, string | undefined>;
}

/**
 * Has Claude Code refresh the sign-in in account folder `dir`, as the
 * container user: one small call on the cheapest model with no session
 * saved. Claude Code refreshes an expiring token before it calls the
 * model. No Claude Code command refreshes without a model call. Rejects
 * when the call fails; the error holds the exit code, never the output.
 */
export async function refreshClaudeAccount(dir: string, opts: RefreshOptions = {}): Promise<void> {
  const command = opts.command ?? "claude";
  const result = await runProcess({
    command,
    args: ["-p", "--model", "haiku", "--max-turns", "1", "--no-session-persistence"],
    cwd: tmpdir(),
    input: "Reply with OK.",
    // A broker API key would make the CLI skip the sign-in it must refresh.
    credentials: {},
    env: { ...VENDOR_ENV, ...opts.env, CLAUDE_CONFIG_DIR: dir, ANTHROPIC_API_KEY: undefined },
    envProfile: "vendor:claude",
    timeoutMs: REFRESH_TIMEOUT_MS,
  });
  if (result.spawnError) {
    throw new Error(`${command} couldn't start: ${result.spawnError.code ?? "unknown error"}`);
  }
  if (result.timedOut) throw new Error(`${command} ran past its time limit.`);
  if (result.exitCode !== 0) {
    throw new Error(`${command} exited with code ${String(result.exitCode)}.`);
  }
}

export interface ClaudeTokenSourceOptions {
  /** Refreshes an account folder's sign-in. Default `refreshClaudeAccount`. */
  refresh?: (dir: string) => Promise<void>;
  /** Clock, in epoch milliseconds, for tests. */
  now?: () => number;
}

export interface AccessTokenRequest {
  /** The account folder, which only the container user can read. */
  dir: string;
  /** The account name, such as `personal`, for messages. */
  account: string;
  /** The call's time limit. */
  callMs: number;
  /**
   * The account's `claude setup-token` token from the broker, if any, or a
   * function that reads it, so the broker is asked only when the sign-in
   * can't serve the call.
   */
  setupToken?: string | (() => Promise<string | undefined>);
}

/** Gives each isolated Claude call an access token, refreshing accounts as needed. */
export class ClaudeTokenSource {
  private readonly refresh: (dir: string) => Promise<void>;
  private readonly now: () => number;
  /** The tail of each account folder's queue, so one account refreshes once at a time. */
  private readonly locks = new Map<string, Promise<unknown>>();
  /** When each account folder's last refresh attempt ended. */
  private readonly attempts = new Map<string, number>();

  constructor(opts: ClaudeTokenSourceOptions = {}) {
    this.refresh = opts.refresh ?? ((dir) => refreshClaudeAccount(dir));
    this.now = opts.now ?? Date.now;
  }

  /**
   * The token for one call: the account's access token when it lasts the
   * call plus `TOKEN_MARGIN_MS`, refreshing the account first when it
   * doesn't; else the setup token; else an access token that is still
   * valid. Throws an `auth` `AdapterError` when there is none.
   */
  accessToken(req: AccessTokenRequest): Promise<string> {
    const previous = this.locks.get(req.dir) ?? Promise.resolve();
    const next = previous.then(
      () => this.choose(req),
      () => this.choose(req),
    );
    const tail = next.catch(() => undefined);
    this.locks.set(req.dir, tail);
    void tail.then(() => {
      if (this.locks.get(req.dir) === tail) this.locks.delete(req.dir);
    });
    return next;
  }

  private async choose(req: AccessTokenRequest): Promise<string> {
    /** The token when it lasts `ms` more, else `null`. */
    const lasting = (t: AccessToken | null, ms: number): string | null =>
      t !== null && (t.expiresAt === null || t.expiresAt - this.now() >= ms) ? t.accessToken : null;
    const needed = req.callMs + TOKEN_MARGIN_MS;
    let token = readAccessToken(req.dir);
    const current = lasting(token, needed);
    if (current !== null) return current;
    const last = this.attempts.get(req.dir);
    if (last === undefined || this.now() - last >= RETRY_AFTER_MS) {
      try {
        await this.refresh(req.dir);
      } catch {
        // The fallbacks below decide; the reason can quote the CLI.
      }
      this.attempts.set(req.dir, this.now());
      token = readAccessToken(req.dir);
      const refreshed = lasting(token, needed);
      if (refreshed !== null) return refreshed;
    }
    const setup =
      typeof req.setupToken === "function" ? await req.setupToken() : req.setupToken;
    if (setup) return setup;
    const left = lasting(token, MIN_LEFT_MS);
    if (left !== null) return left;
    throw new AdapterError(
      "claude",
      "auth",
      `The Claude account claude/${req.account} has no access token for a call as the review user: its sign-in is missing or expired, and refreshing it didn't help. Sign the account in again with "aio accounts login claude/${req.account}", or have the broker serve a "claude setup-token" token as ${setupTokenName(req.account)}.`,
    );
  }
}
