// The Codex sign-in that an isolated call hands to the review user.
//
// The engine reads the account's `auth.json` as its own user. The launcher
// writes the review user's copy without the refresh token: refresh tokens
// rotate, so a copy that refreshed would sign the engine's user out. The
// copy can't refresh, so the engine refreshes the main copy on its own side
// when the access token nears expiry, and refuses the call when the token
// can't last it. The refusal is an `isolation` error, so the call moves to
// Claude (see "Credentials per vendor" in docs/architecture.md).
//
// No message here holds a token or any content of the file.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AdapterError } from "./types.js";

/** How long before the access token's expiry the engine refreshes the main copy. */
export const REFRESH_WITHIN_MS = 24 * 3_600_000;

/** How much longer than the call's time limit the token must last. */
export const CALL_MARGIN_MS = 10 * 60_000;

/** The largest `auth.json` the engine reads. */
const MAX_AUTH_BYTES = 1024 * 1024;

export type CodexAuthResult =
  { ok: true; auth: Record<string, unknown> } | { ok: false; reason: string };

export interface CodexAuthOptions {
  /** The account folder (`CODEX_HOME`) that holds the main `auth.json`. */
  folder: string;
  /** How long the token must still last, from now: the call's time limit and a margin. */
  mustLastMs: number;
  /** Refreshes the main copy in `folder` as the engine's user. A rejection counts as no refresh. */
  refresh: (folder: string) => Promise<void>;
  /** Refresh when the token expires within this long. Default 24 hours. */
  refreshWithinMs?: number;
  now?: () => number;
}

/** Refreshes under way, by account folder, so concurrent calls share one. */
const refreshing = new Map<string, Promise<void>>();

/**
 * The sign-in to hand to an isolated call, refreshed first when its access
 * token expires within `refreshWithinMs`, or a refusal with the reason when
 * the token can't last `mustLastMs`. Throws an `auth` error when the file is
 * missing or isn't a sign-in.
 */
export async function codexAuthForCall(options: CodexAuthOptions): Promise<CodexAuthResult> {
  const now = options.now ?? Date.now;
  const within = options.refreshWithinMs ?? REFRESH_WITHIN_MS;
  let auth = readAuth(options.folder);
  if (isApiKeySignIn(auth)) return { ok: true, auth };
  let expiry = accessTokenExpiry(auth);
  let refreshFailed = false;
  if (expiry === null || expiry - now() < within) {
    try {
      await refreshOnce(options.folder, options.refresh);
    } catch {
      refreshFailed = true;
    }
    auth = readAuth(options.folder);
    expiry = accessTokenExpiry(auth);
  }
  if (expiry === null) {
    return {
      ok: false,
      reason: `The Codex sign-in in ${options.folder} has an access token whose expiry the engine can't read, so it can't tell whether the token lasts the call.`,
    };
  }
  if (expiry - now() < options.mustLastMs) {
    return {
      ok: false,
      reason: `The Codex sign-in in ${options.folder} expires at ${new Date(expiry).toISOString()}, before the call's time limit ends, and the engine couldn't refresh it${refreshFailed ? "" : ": the refresh left the token as it was"}. The review user's copy has no refresh token, so it can't refresh it either. Sign in to Codex again, or run Codex once as the account's user, to renew the token.`,
    };
  }
  return { ok: true, auth };
}

function refreshOnce(folder: string, refresh: (folder: string) => Promise<void>): Promise<void> {
  let running = refreshing.get(folder);
  if (!running) {
    running = refresh(folder).finally(() => refreshing.delete(folder));
    refreshing.set(folder, running);
  }
  return running;
}

/** Reads and parses `auth.json` in `folder`. Errors name the file, never its content. */
function readAuth(folder: string): Record<string, unknown> {
  const file = join(folder, "auth.json");
  let text: string;
  try {
    const buf = readFileSync(file);
    if (buf.length > MAX_AUTH_BYTES) throw new Error("too large");
    text = buf.toString("utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
    throw new AdapterError(
      "codex",
      "auth",
      `The engine can't read the Codex sign-in ${file} (${code}). Sign in to Codex for the account.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AdapterError(
      "codex",
      "auth",
      `The Codex sign-in ${file} isn't a JSON object. Sign in to Codex for the account again.`,
    );
  }
  return parsed as Record<string, unknown>;
}

function tokensOf(auth: Record<string, unknown>): Record<string, unknown> | null {
  const tokens = auth.tokens;
  return tokens !== null && typeof tokens === "object" && !Array.isArray(tokens)
    ? (tokens as Record<string, unknown>)
    : null;
}

/** True for a sign-in by API key: a key and no access token. */
function isApiKeySignIn(auth: Record<string, unknown>): boolean {
  const key = auth.OPENAI_API_KEY;
  return typeof key === "string" && key !== "" && typeof tokensOf(auth)?.access_token !== "string";
}

/**
 * The access token's expiry in epoch milliseconds, from the `exp` claim of
 * the JWT in `tokens.access_token`, or `null` when there is none to read.
 */
export function accessTokenExpiry(auth: Record<string, unknown>): number | null {
  const token = tokensOf(auth)?.access_token;
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[1] === undefined) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}
