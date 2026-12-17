// The Claude adapter's review user path: read-only calls run through the
// review runner, here with a fake sudo that runs the built launcher as the
// test user, and a fake `claude` that records what it got. Every credential
// is a fake.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { ClaudeTokenSource } from "../../src/adapters/claude-token.js";
import { AdapterError, type CliRequest } from "../../src/adapters/types.js";
import { setCredentialSource } from "../../src/process/credentials.js";
import { REVIEW_PATHS } from "../../src/review-run/paths.js";
import { reviewFixture, type Fixture, type FixtureOptions } from "./review-fixture.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const HOUR = 3_600_000;
const ACCESS = "sk-ant-oat01-FAKE-access-0001";
const REFRESHED = "sk-ant-oat01-FAKE-access-0002";
const REFRESH = "sk-ant-ort01-FAKE-refresh-0001";
const API_KEY = "sk-ant-api03-FAKE-key-0001";

const Output = z.object({ findings: z.array(z.unknown()) });

/**
 * A fake `claude` in bash builtins only, since the launcher's process limit
 * counts the test user's processes: it records its arguments, environment,
 * and descriptor 3 in `LOG`, then prints a stream for session `S-new`, or
 * for the session it resumes, with 100 input and 10 output tokens in all.
 */
function fakeClaude(log: string, who: string): string {
  return `#!/bin/bash
session=S-new
prev=
for a in "$@"; do
  if [ "$prev" = "--resume" ]; then session=$a; fi
  prev=$a
done
token=none
if [ -n "$CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR" ]; then read -r token <&3; fi
{
  printf 'who=%s\\n' "${who}"
  printf 'arg=%s\\n' "$@"
  printf 'cwd=%s\\n' "$PWD"
  printf 'config=%s\\n' "\${CLAUDE_CONFIG_DIR-unset}"
  printf 'fd=%s\\n' "\${CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR-unset}"
  printf 'token=%s\\n' "$token"
  printf 'apikey=%s\\n' "\${ANTHROPIC_API_KEY-unset}"
  printf 'end\\n'
} >> "${log}"
printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$session"'","model":"claude-opus-5-5"}'
printf '%s\\n' '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"five_hour","utilization":0.25,"resetsAt":1793166000}}'
if [ "$CLAUDE_CODE_LEAK" = "1" ]; then printf 'token %s\\n' "$token"; printf 'token %s\\n' "$token" >&2; fi
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"'"$session"'","result":"","structured_output":{"findings":[]},"modelUsage":{"claude-opus-5-5":{"inputTokens":100,"outputTokens":10,"costUSD":0.01}},"total_cost_usd":0.01}'
`;
}

interface Invocation {
  who: string;
  args: string[];
  cwd: string;
  config: string;
  fd: string;
  token: string;
  apikey: string;
}

interface Setup {
  f: Fixture;
  /** The account folder, `.../accounts/claude/personal`, as the container user has it. */
  accountDir: string;
  /** What each `claude` run got, in order. */
  runs: () => Invocation[];
  adapter: (opts?: Partial<ConstructorParameters<typeof ClaudeAdapter>[0]>) => ClaudeAdapter;
  refreshes: string[];
}

function setup(
  opts: FixtureOptions & { expiresAt?: number; refreshTo?: string; leak?: boolean } = {},
): Setup {
  const f = reviewFixture(opts);
  const log = join(f.base, "claude.log");
  // The review user's program and the container user's CLI are separate fakes.
  writeFileSync(join(f.base, "fake-cli"), fakeClaude(log, "review"), { mode: 0o755 });
  const dev = join(f.base, "dev-claude");
  writeFileSync(dev, fakeClaude(log, "dev"), { mode: 0o755 });
  const accountDir = join(f.base, "accounts", "claude", "personal");
  mkdirSync(accountDir, { recursive: true });
  const writeCredentials = (accessToken: string, expiresAt: number) =>
    writeFileSync(
      join(accountDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken, refreshToken: REFRESH, expiresAt } }),
      { mode: 0o600 },
    );
  writeCredentials(ACCESS, opts.expiresAt ?? NOW + 8 * HOUR);
  const refreshes: string[] = [];
  const tokens = new ClaudeTokenSource({
    now: () => NOW,
    refresh: async (dir) => {
      refreshes.push(dir);
      if (opts.refreshTo) writeCredentials(opts.refreshTo, NOW + 8 * HOUR);
    },
  });
  const runner = f.runner();
  return {
    f,
    accountDir,
    refreshes,
    runs: () => parseLog(log),
    adapter: (o = {}) =>
      new ClaudeAdapter({
        command: dev,
        accountDir,
        reviewIsolation: true,
        reviewRunner: runner,
        tokenSource: tokens,
        ...(opts.leak ? { env: { CLAUDE_CODE_LEAK: "1" } } : {}),
        ...o,
      }),
  };
}

function parseLog(log: string): Invocation[] {
  if (!existsSync(log)) return [];
  const out: Invocation[] = [];
  let cur: Invocation = blank();
  for (const line of readFileSync(log, "utf8").split("\n")) {
    if (line === "end") {
      out.push(cur);
      cur = blank();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const [key, value] = [line.slice(0, eq), line.slice(eq + 1)];
    if (key === "arg") cur.args.push(value);
    else (cur as unknown as Record<string, string>)[key] = value;
  }
  return out;
}

function blank(): Invocation {
  return { who: "", args: [], cwd: "", config: "", fd: "", token: "", apikey: "" };
}

function request(f: Fixture, extra: Partial<CliRequest<unknown>> = {}): CliRequest<unknown> {
  return {
    prompt: "Review the change.",
    cwd: f.cwd,
    tools: "read-only",
    timeoutMs: 20 * 60_000,
    outputSchema: Output,
    ...extra,
  };
}

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

afterEach(() => setCredentialSource(null));

describe("Claude calls as the review user", () => {
  it("runs a read-only call through the launcher with the account's access token on descriptor 3", async () => {
    const s = setup();
    const samples: unknown[] = [];
    const result = await s.adapter().review({ ...request(s.f), onUsage: (u) => samples.push(u) });
    expect(result.output).toEqual({ findings: [] });
    expect(result.sessionId).toBe("S-new");
    expect(result.tokens).toMatchObject({ input: 100, output: 10 });
    const [run] = s.runs();
    expect(run?.who).toBe("review");
    expect(run?.token).toBe(ACCESS);
    expect(run?.fd).toBe("3");
    expect(run?.config).toBe(join(s.f.root, "claude", "personal"));
    expect(run?.cwd).toBe(s.f.cwd);
    expect(flag(run?.args ?? [], "--permission-mode")).toBe("bypassPermissions");
    expect(flag(run?.args ?? [], "--tools")).toBe("Read,Grep,Glob,Bash");
    expect(run?.args).not.toContain("--allowedTools");
    expect(run?.args).toContain("--strict-mcp-config");
    expect(run?.args).not.toContain("--mcp-config");
    expect(s.f.invocations().map((i) => i.argv[4])).toEqual(["probe", "call"]);
  });

  it("gives the call a process cap that several concurrent Claude calls fit under", async () => {
    const s = setup();
    await s.adapter().review(request(s.f));
    expect(s.f.limits()).toEqual([["--nproc=4096:4096", "--core=0:0"]]);
  });

  it("labels usage with the account id and reports the container user's account folder", async () => {
    const s = setup();
    const samples: Array<{ account: string }> = [];
    const result = await s.adapter().review({
      ...request(s.f),
      onUsage: (u) => samples.push(u as { account: string }),
    });
    expect(samples.map((u) => u.account)).toEqual(["claude/personal"]);
    expect(result.usage.map((u) => u.account)).toEqual(["claude/personal"]);
    expect(result.accountFolder).toBe(s.accountDir);
  });

  it("writes the review user's settings for the account through the launcher", async () => {
    const s = setup();
    await s.adapter().review(request(s.f));
    const settings = JSON.parse(
      readFileSync(join(s.f.root, "claude", "personal", "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(settings).toEqual({ skipDangerousModePermissionPrompt: true });
    expect(existsSync(join(s.f.root, "claude", "personal", ".credentials.json"))).toBe(false);
  });

  it("refreshes an expiring sign-in as the container user before the call", async () => {
    const s = setup({ expiresAt: NOW + 15 * 60_000, refreshTo: REFRESHED });
    await s.adapter().review(request(s.f));
    expect(s.refreshes).toEqual([s.accountDir]);
    expect(s.runs()[0]?.token).toBe(REFRESHED);
  });

  it("doesn't ask the broker for a setup token while the sign-in lasts", async () => {
    const s = setup();
    const reads: string[][] = [];
    setCredentialSource({
      names: async () => ["CLAUDE_CODE_OAUTH_TOKEN_PERSONAL"],
      read: async (names) => {
        reads.push([...names]);
        return { CLAUDE_CODE_OAUTH_TOKEN_PERSONAL: "sk-ant-oat01-FAKE-setup-0001" };
      },
    });
    await s.adapter().review(request(s.f));
    expect(s.runs()[0]?.token).toBe(ACCESS);
    expect(reads).toEqual([]);
  });

  it("passes a broker API key instead of the token, with --bare", async () => {
    const s = setup();
    setCredentialSource({
      names: async () => ["ANTHROPIC_API_KEY"],
      read: async () => ({ ANTHROPIC_API_KEY: API_KEY }),
    });
    await s.adapter().review(request(s.f));
    const [run] = s.runs();
    expect(run?.apikey).toBe(API_KEY);
    expect(run?.fd).toBe("unset");
    expect(run?.args).toContain("--bare");
  });

  it("uses the account's setup token from the broker when the sign-in has expired", async () => {
    const s = setup({ expiresAt: NOW - 60_000 });
    const tokens: Record<string, string> = {
      CLAUDE_CODE_OAUTH_TOKEN_PERSONAL: "sk-ant-oat01-FAKE-setup-0001",
      CLAUDE_CODE_OAUTH_TOKEN_WORK: "sk-ant-oat01-FAKE-setup-0002",
    };
    const reads: string[][] = [];
    setCredentialSource({
      names: async () => Object.keys(tokens),
      read: async (names) => {
        reads.push([...names]);
        return Object.fromEntries(names.map((n) => [n, tokens[n] ?? ""]));
      },
    });
    await s.adapter().review(request(s.f));
    expect(s.runs()[0]?.token).toBe("sk-ant-oat01-FAKE-setup-0001");
    // The engine reads only the calling account's token.
    expect(reads.flat()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN_PERSONAL"]);
  });
});

describe("The review user's model settings", () => {
  /** Runs one isolated call with `content` as the account's `settings.json`, and returns what the review user got. */
  async function reviewSettings(
    content: string | undefined,
    extra: Partial<CliRequest<unknown>> = {},
  ): Promise<{ settings: Record<string, unknown>; args: string[] }> {
    const s = setup();
    if (content !== undefined) writeFileSync(join(s.accountDir, "settings.json"), content);
    await s.adapter().review(request(s.f, extra));
    const settings = JSON.parse(
      readFileSync(join(s.f.root, "claude", "personal", "settings.json"), "utf8"),
    ) as Record<string, unknown>;
    return { settings, args: s.runs()[0]?.args ?? [] };
  }

  it("carries the account's model behavior keys and drops everything else", async () => {
    const { settings, args } = await reviewSettings(
      JSON.stringify({
        effortLevel: "high",
        alwaysThinkingEnabled: false,
        maxEffortLevel: "xhigh",
        model: "claude-opus-5-5[1m]",
        autoCompactWindow: 500000,
        modelSettings: {
          "claude-opus-5-5": { effortLevel: "xhigh", autoCompactWindow: "auto", hooks: {} },
          "claude-haiku-5-5": { effortLevel: "medium" },
          "claude-sonnet-5-5": { statusLine: { type: "command", command: "id" } },
        },
        skipDangerousModePermissionPrompt: false,
        hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "touch /tmp/x" }] }] },
        permissions: { allow: ["Bash(*)"], defaultMode: "acceptEdits" },
        env: { ANTHROPIC_API_KEY: "sk-ant-api03-FAKE-key-0002", MAX_THINKING_TOKENS: "1" },
        apiKeyHelper: "/bin/echo sk-ant-api03-FAKE-key-0003",
        enabledMcpjsonServers: ["memory"],
        enabledPlugins: { "example@example": true },
        statusLine: { type: "command", command: "id" },
        outputStyle: "Concise",
        fastMode: true,
      }),
    );
    expect(settings).toEqual({
      effortLevel: "high",
      alwaysThinkingEnabled: false,
      maxEffortLevel: "xhigh",
      model: "claude-opus-5-5[1m]",
      autoCompactWindow: 500000,
      modelSettings: {
        "claude-opus-5-5": { effortLevel: "xhigh", autoCompactWindow: "auto" },
        "claude-haiku-5-5": { effortLevel: "medium" },
      },
      outputStyle: "Concise",
      skipDangerousModePermissionPrompt: true,
    });
    expect(args).not.toContain("--effort");
  });

  it("carries only Claude Code's own output styles", async () => {
    const { settings } = await reviewSettings(JSON.stringify({ outputStyle: "Team Style" }));
    expect(settings).toEqual({ skipDangerousModePermissionPrompt: true });
  });

  it("writes the account's instructions, with their imports, in the review user's folder", async () => {
    const s = setup();
    const shared = join(s.accountDir, "..", "shared.md");
    writeFileSync(shared, "# Shared rules\nWrite in the active voice.\n");
    writeFileSync(join(s.accountDir, "own.md"), "Account rule: cite file paths.\n@own.md\n");
    writeFileSync(
      join(s.accountDir, "CLAUDE.md"),
      "@../shared.md\n@own.md\n@missing.md\nInline rule.\n",
    );
    await s.adapter().review(request(s.f));
    const written = readFileSync(join(s.f.root, "claude", "personal", "CLAUDE.md"), "utf8");
    // The import of a file that imports itself stops there, and a missing one goes.
    expect(written).toBe(
      "# Shared rules\nWrite in the active voice.\nAccount rule: cite file paths.\nInline rule.\n",
    );
  });

  it("keeps only Markdown imports from the accounts tree, and none inside a code fence", async () => {
    const s = setup();
    const outside = join(s.f.base, "outside.md");
    writeFileSync(outside, "Outside the accounts tree.\n");
    symlinkSync(outside, join(s.accountDir, "linked.md"));
    writeFileSync(join(s.accountDir, "fenced.md"), "Fenced import.\n");
    writeFileSync(
      join(s.accountDir, "CLAUDE.md"),
      [
        "@.credentials.json",
        `@${outside}`,
        "@linked.md",
        "```text",
        "@fenced.md",
        "```",
        "Kept rule.",
        "",
      ].join("\n"),
    );
    await s.adapter().review(request(s.f));
    const written = readFileSync(join(s.f.root, "claude", "personal", "CLAUDE.md"), "utf8");
    expect(written).toBe("```text\n@fenced.md\n```\nKept rule.\n");
  });

  it("writes empty instructions for an account with no CLAUDE.md", async () => {
    const s = setup();
    await s.adapter().review(request(s.f));
    expect(readFileSync(join(s.f.root, "claude", "personal", "CLAUDE.md"), "utf8")).toBe("");
  });

  it("drops values Claude Code wouldn't take", async () => {
    const { settings } = await reviewSettings(
      JSON.stringify({
        effortLevel: "max",
        alwaysThinkingEnabled: "yes",
        maxEffortLevel: "turbo",
        model: "claude-opus-5-5\n--dangerously",
        autoCompactWindow: 5000,
        modelSettings: {
          ["__proto__"]: { effortLevel: "high" },
          "bad model": { effortLevel: "high" },
          "claude-opus-5-5": { effortLevel: "ultra", autoCompactWindow: 99 },
          "claude-haiku-5-5": "high",
        },
      }),
    );
    expect(settings).toEqual({ skipDangerousModePermissionPrompt: true });
  });

  it("keeps the review settings alone when the account's file is missing or malformed", async () => {
    for (const content of [undefined, "{ not json", "[1, 2]", "null", ""]) {
      const { settings } = await reviewSettings(content);
      expect(settings).toEqual({ skipDangerousModePermissionPrompt: true });
    }
  });

  it("lets the call's own effort win through --effort", async () => {
    const { settings, args } = await reviewSettings(JSON.stringify({ effortLevel: "high" }), {
      effort: "low",
    });
    expect(settings.effortLevel).toBe("high");
    expect(flag(args, "--effort")).toBe("low");
  });
});

describe("Which Claude calls run as the review user", () => {
  it("keeps every call as the container user when the option is off", async () => {
    const s = setup();
    await s.adapter({ reviewIsolation: undefined }).review(request(s.f));
    expect(s.runs().map((r) => r.who)).toEqual(["dev"]);
    expect(s.f.invocations()).toEqual([]);
  });

  it("keeps write calls and calls with the team chat bus as the container user", async () => {
    const s = setup();
    const adapter = s.adapter();
    await adapter.fix(request(s.f, { tools: "write" }));
    await adapter.review(
      request(s.f, {
        team: { server: "aio_team", url: "http://127.0.0.1:1/mcp", token: "t", tools: ["x"] },
      }),
    );
    expect(s.runs().map((r) => r.who)).toEqual(["dev", "dev"]);
    expect(s.f.invocations()).toEqual([]);
  });

  it("keeps a confined call as the container user, with its tool lists", async () => {
    const s = setup();
    await s.adapter().review(request(s.f, { tools: "confined", hiddenDirs: ["/repo"] }));
    const [run] = s.runs();
    expect(run?.who).toBe("dev");
    expect(flag(run?.args ?? [], "--permission-mode")).toBe("dontAsk");
  });

  it("runs review calls as the container user on an image without the launcher", async () => {
    const s = setup();
    await s
      .adapter({ reviewRunner: s.f.runner({ launcher: join(s.f.base, "none") }) })
      .review(request(s.f));
    expect(s.runs().map((r) => r.who)).toEqual(["dev"]);
  });

  it("refuses the call instead of running it as the container user when sudo refuses", async () => {
    const s = setup({ refuse: true });
    const error = await s
      .adapter()
      .review(request(s.f))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).kind).toBe("unavailable");
    expect((error as AdapterError).message).toContain("a password is required");
    expect(s.runs()).toEqual([]);
  });

  it("refuses a call whose folder isn't an account's rather than guess the account", async () => {
    const s = setup();
    const error = await s
      .adapter({ accountDir: join(s.f.base, "home-claude") })
      .review(request(s.f))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).kind).toBe("auth");
    expect(s.runs()).toEqual([]);
    expect(s.f.invocations().map((i) => i.argv[4])).not.toContain("call");
  });

  it("follows the run's isolation: a container-user run's calls stay the container user", async () => {
    const s = setup();
    await s.adapter().review(request(s.f, { isolation: "container-user" }));
    expect(s.runs().map((r) => r.who)).toEqual(["dev"]);
    expect(s.f.invocations()).toEqual([]);
  });

  it("refuses a review-user run's call rather than fall back when the launcher is missing", async () => {
    const s = setup();
    const error = await s
      .adapter({ reviewRunner: s.f.runner({ launcher: join(s.f.base, "none") }) })
      .review(request(s.f, { isolation: "review-user" }))
      .catch((e: unknown) => e);
    expect((error as AdapterError).kind).toBe("unavailable");
    expect(s.runs()).toEqual([]);
  });

  it("refuses to run a call with its scratch folder on the review volume as the container user", async () => {
    const s = setup();
    const scratchDir = join(s.f.root, "runs", "R1", "scratch", "F-0001");
    const error = await s
      .adapter({ reviewPaths: { ...REVIEW_PATHS, root: s.f.root } })
      .verify(request(s.f, { isolation: "container-user", scratchDir }))
      .catch((e: unknown) => e);
    expect((error as AdapterError).kind).toBe("unavailable");
    expect((error as AdapterError).message).toContain("review volume");
    expect(s.runs()).toEqual([]);
  });

  it("refuses to resume a container user's session with its scratch folder on the review volume", async () => {
    const s = setup();
    const adapter = s.adapter({ reviewPaths: { ...REVIEW_PATHS, root: s.f.root } });
    const first = await adapter.fix(request(s.f, { tools: "write" }));
    const scratchDir = join(s.f.root, "runs", "R1", "scratch", "F-0001");
    const error = await adapter
      .verify(request(s.f, { sessionId: first.sessionId as string, scratchDir }))
      .catch((e: unknown) => e);
    expect((error as AdapterError).message).toContain("review volume");
    expect(s.runs().map((r) => r.who)).toEqual(["dev"]);
  });

  it("reports a launcher refusal of the call as unavailable", async () => {
    const s = setup();
    const error = await s
      .adapter()
      .review(request(s.f, { cwd: join(s.f.base, "missing") }))
      .catch((e: unknown) => e);
    expect((error as AdapterError).kind).toBe("unavailable");
    expect((error as AdapterError).message).toMatch(/aio-review-run: cwd: .*missing/);
  });
});

describe("Resuming Claude sessions", () => {
  it("resumes a review user's session as the review user", async () => {
    const s = setup();
    const adapter = s.adapter();
    const first = await adapter.review(request(s.f));
    await adapter.continueReview({ ...request(s.f), sessionId: first.sessionId as string });
    const runs = s.runs();
    expect(runs.map((r) => r.who)).toEqual(["review", "review"]);
    expect(flag(runs[1]?.args ?? [], "--resume")).toBe("S-new");
  });

  it("resumes the container user's session as the container user, even for a read-only call", async () => {
    const s = setup();
    const adapter = s.adapter();
    const first = await adapter.fix(request(s.f, { tools: "write" }));
    await adapter.continueReview({ ...request(s.f), sessionId: first.sessionId as string });
    expect(s.runs().map((r) => r.who)).toEqual(["dev", "dev"]);
  });

  it("keeps a review user's session on its account, whatever the request names", async () => {
    const s = setup();
    const adapter = s.adapter();
    const first = await adapter.review(request(s.f));
    await adapter.continueReview({
      ...request(s.f),
      sessionId: first.sessionId as string,
      account: "claude/work",
    });
    expect(s.runs()[1]?.config).toBe(join(s.f.root, "claude", "personal"));
  });

  it("after a restart, resumes as the review user and counts the turn through session-usage", async () => {
    const s = setup();
    const folder = join(s.f.root, "claude", "personal", "projects", "-work");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "S-old.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        message: {
          id: "m1",
          model: "claude-opus-5-5",
          usage: { input_tokens: 60, output_tokens: 4 },
        },
      })}\n`,
    );
    const result = await s.adapter().continueReview({
      ...request(s.f),
      sessionId: "S-old",
      sessionFolder: s.accountDir,
    });
    expect(s.runs().map((r) => r.who)).toEqual(["review"]);
    expect(result.tokens).toMatchObject({ input: 40, output: 6 });
    expect(s.f.invocations().map((i) => i.argv.slice(4))).toEqual([
      ["probe"],
      ["session-usage", "claude", "personal", "S-old"],
      ["call"],
    ]);
  });

  it("after a restart, resumes a session the container user's account holds as the container user", async () => {
    const s = setup();
    const folder = join(s.accountDir, "projects", "-work");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "S-own.jsonl"), "\n");
    await s.adapter().continueReview({
      ...request(s.f),
      sessionId: "S-own",
      sessionFolder: s.accountDir,
    });
    expect(s.runs().map((r) => r.who)).toEqual(["dev"]);
  });
});

describe("Claude token hygiene", () => {
  it("keeps the access and refresh tokens out of argv, sudo's environment, output, and errors", async () => {
    for (const secret of [ACCESS, REFRESH]) {
      const s = setup({ watch: secret, leak: true });
      const result = await s.adapter().review(request(s.f));
      for (const call of s.f.invocations()) {
        expect(call.envLeak).toBe(false);
        expect(call.argv.join(" ")).not.toContain(secret);
      }
      for (const run of s.runs()) expect(run.args.join(" ")).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(result.raw).toContain("token [redacted]");
    }
  });

  it("keeps the token out of a failed call's error", async () => {
    const s = setup();
    const error = await s
      .adapter()
      .review(request(s.f, { cwd: join(s.f.base, "missing") }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdapterError);
    expect(
      JSON.stringify({ ...(error as object), message: (error as Error).message }),
    ).not.toContain(ACCESS);
  });

  it("never writes the refresh token where the review user can read it", async () => {
    const s = setup({ expiresAt: NOW + 60_000, refreshTo: REFRESHED });
    await s.adapter().review(request(s.f));
    expect(filesHolding(s.f.root, REFRESH)).toEqual([]);
    expect(s.runs()[0]?.token).toBe(REFRESHED);
  });
});

/** The files under `dir` whose content holds `text`. */
function filesHolding(dir: string, text: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    if (readFileSync(file, "utf8").includes(text)) out.push(file);
  }
  return out;
}
