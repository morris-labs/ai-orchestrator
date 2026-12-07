// The engine's side of the Claude credential handoff: it reads an account's
// access token, refreshes the account as the container user when the token
// wouldn't last a call, and falls back to a long-lived setup token. Every
// credential here is a fake.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ClaudeTokenSource,
  refreshClaudeAccount,
  setupTokenName,
} from "../../src/adapters/claude-token.js";
import { AdapterError } from "../../src/adapters/types.js";
import { tempDir } from "../tmp.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const MINUTE = 60_000;
const ACCESS = "sk-ant-oat01-FAKE-access-0001";
const REFRESHED = "sk-ant-oat01-FAKE-access-0002";
const REFRESH = "sk-ant-ort01-FAKE-refresh-0001";
const SETUP = "sk-ant-oat01-FAKE-setup-0001";

function account(expiresAt: number | null, accessToken = ACCESS): string {
  const dir = join(tempDir("claude-token-"), "accounts", "claude", "personal");
  writeCredentials(dir, expiresAt, accessToken);
  return dir;
}

function writeCredentials(dir: string, expiresAt: number | null, accessToken: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken,
        refreshToken: REFRESH,
        ...(expiresAt === null ? {} : { expiresAt }),
        scopes: ["user:inference"],
      },
    }),
    { mode: 0o600 },
  );
}

function source(refresh: (dir: string) => Promise<void> = async () => undefined) {
  const calls: string[] = [];
  const tokens = new ClaudeTokenSource({
    now: () => NOW,
    refresh: async (dir) => {
      calls.push(dir);
      await refresh(dir);
    },
  });
  return { tokens, calls };
}

describe("ClaudeTokenSource.accessToken", () => {
  it("hands over the account's access token when it outlasts the call by ten minutes", async () => {
    const dir = account(NOW + 41 * MINUTE);
    const { tokens, calls } = source();
    const token = await tokens.accessToken({ dir, account: "personal", callMs: 30 * MINUTE });
    expect(token).toBe(ACCESS);
    expect(calls).toEqual([]);
  });

  it("refreshes the account first when the token would expire during the call", async () => {
    const dir = account(NOW + 39 * MINUTE);
    const { tokens, calls } = source(async (d) =>
      writeCredentials(d, NOW + 8 * 60 * MINUTE, REFRESHED),
    );
    const token = await tokens.accessToken({ dir, account: "personal", callMs: 30 * MINUTE });
    expect(token).toBe(REFRESHED);
    expect(calls).toEqual([dir]);
  });

  it("refreshes an account once for calls that ask at the same time", async () => {
    const dir = account(NOW + 1 * MINUTE);
    const { tokens, calls } = source(async (d) => {
      await new Promise((r) => setTimeout(r, 50));
      writeCredentials(d, NOW + 8 * 60 * MINUTE, REFRESHED);
    });
    const got = await Promise.all(
      [1, 2, 3].map(() => tokens.accessToken({ dir, account: "personal", callMs: 30 * MINUTE })),
    );
    expect(got).toEqual([REFRESHED, REFRESHED, REFRESHED]);
    expect(calls).toHaveLength(1);
  });

  it("falls back to the account's setup token when the refresh doesn't renew the token", async () => {
    const dir = account(NOW + 5 * MINUTE);
    const { tokens, calls } = source();
    const token = await tokens.accessToken({
      dir,
      account: "personal",
      callMs: 30 * MINUTE,
      setupToken: SETUP,
    });
    expect(token).toBe(SETUP);
    expect(calls).toHaveLength(1);
  });

  it("uses a token that is still valid when nothing better is available", async () => {
    const dir = account(NOW + 5 * MINUTE);
    const { tokens } = source(async () => {
      throw new Error("refresh failed");
    });
    expect(await tokens.accessToken({ dir, account: "personal", callMs: 30 * MINUTE })).toBe(
      ACCESS,
    );
  });

  it("refuses an expired token without a fallback, and the error names no credential", async () => {
    const dir = account(NOW - MINUTE);
    const { tokens } = source(async () => {
      throw new Error(`refresh failed for ${REFRESH}`);
    });
    const error = await tokens
      .accessToken({ dir, account: "personal", callMs: 30 * MINUTE })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).kind).toBe("auth");
    expect((error as AdapterError).message).toContain("claude/personal");
    for (const secret of [ACCESS, REFRESH]) {
      expect(String((error as Error).message)).not.toContain(secret);
      expect(JSON.stringify(error)).not.toContain(secret);
    }
  });

  it("takes the setup token for an account without a sign-in file", async () => {
    const dir = join(tempDir("claude-token-"), "accounts", "claude", "work");
    const { tokens, calls } = source();
    expect(
      await tokens.accessToken({ dir, account: "work", callMs: MINUTE, setupToken: SETUP }),
    ).toBe(SETUP);
    expect(calls).toHaveLength(1);
    const missing = await tokens
      .accessToken({ dir, account: "work", callMs: MINUTE })
      .catch((e: unknown) => e);
    expect((missing as AdapterError).kind).toBe("auth");
  });

  it("doesn't try a refresh that just failed again for every call", async () => {
    const dir = account(NOW + 5 * MINUTE);
    const { tokens, calls } = source(async () => {
      throw new Error("refresh failed");
    });
    for (let i = 0; i < 3; i++) {
      await tokens.accessToken({ dir, account: "personal", callMs: 30 * MINUTE });
    }
    expect(calls).toHaveLength(1);
  });

  it("writes nothing and leaves the sign-in file as it was", async () => {
    const dir = account(NOW + 60 * MINUTE);
    const before = readFileSync(join(dir, ".credentials.json"), "utf8");
    const { tokens } = source();
    await tokens.accessToken({ dir, account: "personal", callMs: MINUTE });
    expect(readdirSync(dir)).toEqual([".credentials.json"]);
    expect(readFileSync(join(dir, ".credentials.json"), "utf8")).toBe(before);
  });
});

describe("setupTokenName", () => {
  it("names the broker credential that holds an account's setup token", () => {
    expect(setupTokenName("personal")).toBe("CLAUDE_CODE_OAUTH_TOKEN_PERSONAL");
    expect(setupTokenName("work.team-2")).toBe("CLAUDE_CODE_OAUTH_TOKEN_WORK_TEAM_2");
  });
});

describe("refreshClaudeAccount", () => {
  it("runs one small call on the cheapest model in the account's folder, without an API key", async () => {
    const base = tempDir("claude-refresh-");
    const log = join(base, "log");
    const cli = join(base, "claude");
    writeFileSync(
      cli,
      `#!/bin/bash\nprintf '%s\\n' "$*" "dir=$CLAUDE_CONFIG_DIR" "key=\${ANTHROPIC_API_KEY-unset}" > "${log}"\n`,
      { mode: 0o755 },
    );
    await refreshClaudeAccount(join(base, "acct"), {
      command: cli,
      env: { ANTHROPIC_API_KEY: "SYNTHETIC_key" },
    });
    const [args, dir, key] = readFileSync(log, "utf8").trim().split("\n");
    expect(args).toContain("-p");
    expect(args).toContain("--model haiku");
    expect(args).toContain("--max-turns 1");
    expect(args).toContain("--no-session-persistence");
    expect(dir).toBe(`dir=${join(base, "acct")}`);
    expect(key).toBe("key=unset");
  });

  it("rejects when the call fails, without the CLI's output", async () => {
    const base = tempDir("claude-refresh-");
    const cli = join(base, "claude");
    writeFileSync(cli, `#!/bin/bash\necho "${ACCESS}"; echo "${REFRESH}" >&2; exit 1\n`, {
      mode: 0o755,
    });
    const error = await refreshClaudeAccount(base, { command: cli }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/exited with code 1/);
    expect((error as Error).message).not.toContain(ACCESS);
    expect((error as Error).message).not.toContain(REFRESH);
  });
});
