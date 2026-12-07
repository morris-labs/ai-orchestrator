// The Codex sign-in that an isolated call hands to the review user: read as
// the engine's user, refreshed on the engine's side when it nears expiry,
// and refused when it can't last the call. Every token here is synthetic.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterError } from "../../src/adapters/types.js";
import { accessTokenExpiry, codexAuthForCall } from "../../src/adapters/codex-auth.js";
import { tempDir } from "../tmp.js";

const NOW = Date.parse("2026-12-07T12:00:00Z");
const HOUR = 3_600_000;

/** A synthetic unsigned JWT whose `exp` claim is `expMs`. */
function jwt(expMs: number, marker = "a"): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ exp: Math.floor(expMs / 1000), sub: `user-${marker}` })}.c2lnbmF0dXJlLXRlc3Q`;
}

function signIn(expMs: number, marker = "a") {
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt(expMs, `id-${marker}`),
      access_token: jwt(expMs, marker),
      refresh_token: `refresh-token-secret-${marker}`,
      account_id: "account-0000",
    },
    last_refresh: "2026-12-05T12:00:00Z",
  };
}

function folderWith(auth: unknown): string {
  const dir = tempDir("codex-auth-");
  writeFileSync(join(dir, "auth.json"), JSON.stringify(auth), { mode: 0o600 });
  return dir;
}

const noRefresh = () => Promise.reject(new Error("refresh must not run"));

describe("accessTokenExpiry", () => {
  it("reads the access token's exp claim", () => {
    expect(accessTokenExpiry(signIn(NOW + 5 * HOUR))).toBe(NOW + 5 * HOUR);
  });

  it("returns null for a token that isn't a JWT", () => {
    expect(accessTokenExpiry({ tokens: { access_token: "opaque" } })).toBeNull();
  });
});

describe("codexAuthForCall", () => {
  it("hands over the sign-in as it is when the token lasts well past the call", async () => {
    const auth = signIn(NOW + 200 * HOUR);
    const folder = folderWith(auth);

    const result = await codexAuthForCall({
      folder,
      now: () => NOW,
      mustLastMs: HOUR,
      refresh: noRefresh,
    });

    expect(result).toEqual({ ok: true, auth });
  });

  it("refreshes the main copy first when the token expires within a day, and hands over the new one", async () => {
    const folder = folderWith(signIn(NOW + 10 * HOUR, "old"));
    const fresh = signIn(NOW + 240 * HOUR, "new");
    const refreshed: string[] = [];

    const result = await codexAuthForCall({
      folder,
      now: () => NOW,
      mustLastMs: HOUR,
      refresh: (dir) => {
        refreshed.push(dir);
        writeFileSync(join(dir, "auth.json"), JSON.stringify(fresh));
        return Promise.resolve();
      },
    });

    expect(refreshed).toEqual([folder]);
    expect(result).toEqual({ ok: true, auth: fresh });
  });

  it("goes on with a token that still lasts the call when the refresh fails", async () => {
    const auth = signIn(NOW + 10 * HOUR);
    const folder = folderWith(auth);

    const result = await codexAuthForCall({
      folder,
      now: () => NOW,
      mustLastMs: HOUR,
      refresh: () => Promise.reject(new Error("no network")),
    });

    expect(result).toEqual({ ok: true, auth });
  });

  it("refuses, without any token in the reason, when the token can't last the call and no refresh helps", async () => {
    const auth = signIn(NOW + 20 * 60_000);
    const folder = folderWith(auth);

    const result = await codexAuthForCall({
      folder,
      now: () => NOW,
      mustLastMs: HOUR,
      refresh: () => Promise.resolve(),
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toMatch(/expires at 2026-12-07T12:20:00.000Z/);
    expect(result.reason).toMatch(/couldn't refresh/);
    for (const secret of Object.values(auth.tokens)) expect(result.reason).not.toContain(secret);
  });

  it("refuses a token whose expiry it can't read", async () => {
    const folder = folderWith({ tokens: { access_token: "opaque-access-token-value" } });

    const result = await codexAuthForCall({
      folder,
      now: () => NOW,
      mustLastMs: HOUR,
      refresh: () => Promise.resolve(),
    });

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.reason).not.toContain("opaque-access-token-value");
  });

  it("hands over an API key sign-in without an expiry check", async () => {
    const auth = { OPENAI_API_KEY: "sk-test-key-0000000000" };
    const folder = folderWith(auth);

    await expect(
      codexAuthForCall({ folder, now: () => NOW, mustLastMs: HOUR, refresh: noRefresh }),
    ).resolves.toEqual({ ok: true, auth });
  });

  it("throws a sign-in error that holds no content for an unreadable or broken file", async () => {
    const missing = tempDir("codex-auth-");
    await expect(
      codexAuthForCall({ folder: missing, now: () => NOW, mustLastMs: HOUR, refresh: noRefresh }),
    ).rejects.toMatchObject({ kind: "auth" });

    const broken = folderWith("x");
    writeFileSync(join(broken, "auth.json"), '{"tokens": {"access_token": "broken-secret-value"');
    const error = await codexAuthForCall({
      folder: broken,
      now: () => NOW,
      mustLastMs: HOUR,
      refresh: noRefresh,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).kind).toBe("auth");
    expect(String((error as Error).message)).not.toContain("broken-secret-value");
    expect(readFileSync(join(broken, "auth.json"), "utf8")).toContain("broken-secret-value");
  });

  it("runs one refresh for concurrent calls of the same account", async () => {
    const folder = folderWith(signIn(NOW + 2 * HOUR, "old"));
    let runs = 0;
    const refresh = async (dir: string) => {
      runs += 1;
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(dir, "auth.json"), JSON.stringify(signIn(NOW + 240 * HOUR, "new")));
    };

    const results = await Promise.all(
      [1, 2, 3].map(() => codexAuthForCall({ folder, now: () => NOW, mustLastMs: HOUR, refresh })),
    );

    expect(runs).toBe(1);
    expect(results.every((r) => r.ok)).toBe(true);
  });
});
