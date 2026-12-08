// The environment a review call gets: built from scratch, never inherited.
import { describe, expect, it } from "vitest";
import { buildCallEnv, buildBaseEnv } from "../../src/review-run/environment.js";
import type { ReviewPaths } from "../../src/review-run/paths.js";
import type { CallRequest } from "../../src/review-run/request.js";

const CALL_ID = "01JF0000000000000000000000";

const paths: ReviewPaths = {
  root: "/var/lib/aio-review",
  gitConfig: "/etc/aio-review/gitconfig",
  programs: {
    claude: "/usr/bin/claude",
    codex: "/usr/bin/codex",
    git: "/usr/bin/git",
    prlimit: "/usr/bin/prlimit",
    setpriv: "/usr/bin/setpriv",
  },
};
const caller = { uid: 1000, user: "prime", home: "/home/prime" };

const BASE = {
  HOME: "/var/lib/aio-review/home",
  USER: "aio-review",
  LOGNAME: "aio-review",
  SHELL: "/bin/bash",
  LANG: "C.UTF-8",
  PATH:
    "/home/prime/.nvm/current/bin:/home/prime/.sdkman/candidates/gradle/current/bin:" +
    "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  NVM_DIR: "/home/prime/.nvm",
  SDKMAN_DIR: "/home/prime/.sdkman",
  GIT_CONFIG_GLOBAL: "/etc/aio-review/gitconfig",
  GIT_TERMINAL_PROMPT: "0",
  PLAYWRIGHT_BROWSERS_PATH: "/opt/ms-playwright",
  NODE_PATH: "/opt/playwright/node_modules",
};

function request(extra: Partial<CallRequest>): CallRequest {
  return {
    callId: CALL_ID,
    kind: "command",
    argv: ["true"],
    cwd: "/",
    env: {},
    secrets: {},
    files: {},
    vendorFiles: {},
    timeoutMs: 60_000,
    nproc: 512,
    ...extra,
  };
}

describe("buildBaseEnv", () => {
  it("names the review user's home, the caller's toolchains, the image's Playwright, and the review git config", () => {
    expect(buildBaseEnv(paths, caller)).toEqual(BASE);
  });
});

describe("buildCallEnv", () => {
  it("gives a Claude call its config folder and the token descriptor, never the token", () => {
    const env = buildCallEnv(
      request({
        kind: "claude",
        account: "personal",
        env: { ANTHROPIC_MODEL: "claude-example", LANG: "en_US.UTF-8" },
        secrets: { oauthToken: "SYNTHETIC_token" },
      }),
      paths,
      caller,
    );
    expect(env).toEqual({
      ...BASE,
      LANG: "en_US.UTF-8",
      TMPDIR: `/var/lib/aio-review/tmp/${CALL_ID}`,
      CLAUDE_CONFIG_DIR: "/var/lib/aio-review/claude/personal",
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
      ANTHROPIC_MODEL: "claude-example",
    });
    expect(JSON.stringify(env)).not.toContain("SYNTHETIC_token");
  });

  it("passes a Claude API key as ANTHROPIC_API_KEY, without a descriptor", () => {
    const env = buildCallEnv(
      request({ kind: "claude", account: "work", secrets: { apiKey: "SYNTHETIC_key" } }),
      paths,
      caller,
    );
    expect(env.ANTHROPIC_API_KEY).toBe("SYNTHETIC_key");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBeUndefined();
  });

  it("gives a Codex call its home and no credential variable for a sign-in copy", () => {
    const env = buildCallEnv(
      request({ kind: "codex", account: "work", secrets: { codexAuth: { tokens: {} } } }),
      paths,
      caller,
    );
    expect(env).toEqual({
      ...BASE,
      TMPDIR: `/var/lib/aio-review/tmp/${CALL_ID}`,
      CODEX_HOME: "/var/lib/aio-review/codex/work",
    });
  });

  it("gives a command only the base and its allowed variables", () => {
    const env = buildCallEnv(request({ env: { PYTHONDONTWRITEBYTECODE: "1" } }), paths, caller);
    expect(env).toEqual({
      ...BASE,
      TMPDIR: `/var/lib/aio-review/tmp/${CALL_ID}`,
      PYTHONDONTWRITEBYTECODE: "1",
    });
  });

  it("never lets a request variable replace one the launcher sets", () => {
    // The request checks refuse these names; the builder holds the line too.
    const env = buildCallEnv(
      request({ env: { HOME: "/home/prime", PATH: "/evil", LD_PRELOAD: "/x.so" } }),
      paths,
      caller,
    );
    expect(env.HOME).toBe(BASE.HOME);
    expect(env.PATH).toBe(BASE.PATH);
    expect(env.LD_PRELOAD).toBeUndefined();
  });

  it("never lets a request move the image's Playwright browsers or modules", () => {
    // A call can't point Playwright at browsers or modules it wrote itself.
    const env = buildCallEnv(
      request({
        env: { PLAYWRIGHT_BROWSERS_PATH: "/var/lib/aio-review/tmp/x", NODE_PATH: "/tmp/x" },
      }),
      paths,
      caller,
    );
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe("/opt/ms-playwright");
    expect(env.NODE_PATH).toBe("/opt/playwright/node_modules");
  });
});
