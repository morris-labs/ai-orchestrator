// The Codex adapter's isolated path: review roles run as the review user
// through the review runner, a fake sudo (`test/review-run/fake-sudo.mjs`),
// and the built review launcher, which runs a fake Codex CLI as the test's
// own user. Every token here is synthetic. What needs the image (real sudo,
// the review uid, the real Codex CLI) is listed in "Codex as the review
// user" in docs/architecture.md.
import { mkdirSync, readFileSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { ReviewRunner } from "../../src/adapters/review-runner.js";
import { AdapterError, type CliRequest } from "../../src/adapters/types.js";
import type { ReviewPaths } from "../../src/review-run/paths.js";
import { passThroughPrlimit } from "../review-run/nproc.js";
import { tempDir } from "../tmp.js";

const FAKE_SUDO = fileURLToPath(new URL("../review-run/fake-sudo.mjs", import.meta.url));

const HOUR = 3_600_000;

/** A synthetic unsigned JWT whose `exp` claim is `expMs`. */
function jwt(expMs: number, marker: string): string {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ exp: Math.floor(expMs / 1000), sub: marker })}.c2lnbmF0dXJlLXRlc3Q`;
}

function signIn(expMs: number) {
  return {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt(expMs, "id-token-subject"),
      access_token: jwt(expMs, "access-token-subject"),
      refresh_token: "refresh-token-secret-0000",
      account_id: "account-0000",
    },
    last_refresh: "2026-12-05T12:00:00Z",
  };
}

/**
 * A fake Codex CLI. It saves what it got (arguments, environment, the
 * sign-in and configuration in `CODEX_HOME`, the schema, the prompt) under
 * DUMP, writes a rollout, and prints a finished turn. A prompt with LEAK
 * makes it print the sign-in on stderr and fail.
 */
const FAKE_CODEX = (dump: string) => `#!/bin/bash
dump='${dump}'
n=$(date +%s%N)
printf '%s\\n' "$@" > "$dump/argv-$n"
env > "$dump/env-$n"
cp "$CODEX_HOME/auth.json" "$dump/auth-$n.json" 2>/dev/null
cp "$CODEX_HOME/config.toml" "$dump/config-$n.toml" 2>/dev/null
schema=""; prev=""
for a in "$@"; do [ "$prev" = "--output-schema" ] && schema="$a"; prev="$a"; done
cp "$schema" "$dump/schema-$n.json" 2>/dev/null
cat > "$dump/prompt-$n"
if grep -q LEAK "$dump/prompt-$n"; then
  tok=$(grep -o '"access_token": "[^"]*"' "$CODEX_HOME/auth.json" | cut -d'"' -f4)
  printf '{"type":"error","message":"bad token %s"}\\n' "$tok"
  cat "$CODEX_HOME/auth.json" >&2
  exit 1
fi
day="$CODEX_HOME/sessions/2026/12/07"
mkdir -p "$day"
cat > "$day/rollout-2026-12-07T10-00-00-thread-iso-1.jsonl" <<'ROLLOUT'
{"type":"session_meta","payload":{"id":"thread-iso-1"}}
{"timestamp":"2026-12-07T10:00:00.000Z","type":"turn_context","payload":{"model":"gpt-test-model"}}
{"timestamp":"2026-12-07T10:00:01.000Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":10}},"rate_limits":{"primary":{"used_percent":12,"window_minutes":300,"resets_at":1796650000}}}}
ROLLOUT
echo '{"type":"thread.started","thread_id":"thread-iso-1"}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"findings\\":[]}"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":10}}'
`;

interface Fixture {
  base: string;
  paths: ReviewPaths;
  cwd: string;
  account: string;
  dump: string;
  fakeCodex: string;
  launcher: string;
  sudo: string;
  runner: (o?: { launcher?: string }) => ReviewRunner;
  invocations: () => Array<{ argv: string[]; envLeak: boolean }>;
  dumped: (kind: string) => string[];
}

function fixture(opts: { expMs?: number; watch?: string } = {}): Fixture {
  const base = tempDir("codex-isolated-");
  const root = join(base, "aio-review");
  mkdirSync(root, { mode: 0o755 });
  for (const [name, mode] of [
    ["home", 0o700],
    ["claude", 0o700],
    ["codex", 0o755],
    ["runs", 0o755],
    ["calls", 0o755],
    ["tmp", 0o700],
  ] as const) {
    mkdirSync(join(root, name), { mode });
  }
  const cwd = join(base, "work");
  mkdirSync(cwd);
  const account = join(base, "accounts", "codex", "personal");
  mkdirSync(account, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(account, "auth.json"),
    JSON.stringify(signIn(opts.expMs ?? Date.now() + 200 * HOUR)),
    { mode: 0o600 },
  );
  const dump = join(base, "dump");
  mkdirSync(dump);
  const fakeCodex = join(base, "fake-codex");
  writeFileSync(fakeCodex, FAKE_CODEX(dump), { mode: 0o755 });
  const launcher = join(base, "aio-review-run");
  writeFileSync(launcher, "#!/bin/sh\nexit 69\n", { mode: 0o755 });
  const sudoLog = join(base, "sudo.log");
  const paths: ReviewPaths = {
    root,
    gitConfig: join(base, "gitconfig"),
    programs: {
      claude: "/bin/false",
      codex: fakeCodex,
      git: "/usr/bin/git",
      // The process cap would count the test user's tasks; see `test/review-run/nproc.ts`.
      prlimit: passThroughPrlimit(base),
      setpriv: "/usr/bin/setpriv",
    },
  };
  const config = join(base, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      paths,
      caller: { uid: 1000, user: "prime", home: "/home/prime" },
      graceMs: 300,
      killAllLog: join(base, "kill-all.log"),
      sudoLog,
      launcher,
      version: "9.9.9+test",
      watch: opts.watch ?? "",
    }),
  );
  const sudo = join(base, "sudo");
  writeFileSync(sudo, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SUDO}" "${config}" "$@"\n`, {
    mode: 0o755,
  });
  return {
    base,
    paths,
    cwd,
    account,
    dump,
    fakeCodex,
    launcher,
    sudo,
    runner: (o = {}) =>
      new ReviewRunner({ sudo, launcher: o.launcher ?? launcher, engineVersion: "9.9.9+test" }),
    invocations: () =>
      existsSync(sudoLog)
        ? readFileSync(sudoLog, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { argv: string[]; envLeak: boolean })
        : [],
    dumped: (kind) =>
      readdirSync(dump)
        .filter((n) => n.startsWith(`${kind}-`))
        .sort()
        .map((n) => readFileSync(join(dump, n), "utf8")),
  };
}

const outputSchema = z.object({ findings: z.array(z.unknown()) });

function request(f: Fixture, extra: Partial<CliRequest<unknown>> = {}): CliRequest<unknown> {
  return {
    prompt: "Check the change.",
    cwd: f.cwd,
    tools: "read-only",
    timeoutMs: 20_000,
    outputSchema,
    account: "codex/personal",
    ...extra,
  };
}

function adapter(
  f: Fixture,
  extra: { refreshAuth?: (folder: string) => Promise<void>; launcher?: string } = {},
) {
  return new CodexAdapter({
    command: f.fakeCodex,
    accountDir: f.account,
    reviewIsolation: {
      runner: f.runner(extra.launcher ? { launcher: extra.launcher } : {}),
      paths: f.paths,
      refreshAuth: extra.refreshAuth ?? (() => Promise.resolve()),
    },
  });
}

const modes = (f: Fixture) => f.invocations().map((i) => i.argv[4]);

describe("CodexAdapter with review isolation", () => {
  it("runs a review role as the review user in the account's isolated CODEX_HOME", async () => {
    const f = fixture();
    const usage: unknown[] = [];

    const result = await adapter(f).verify({ ...request(f), onUsage: (s) => usage.push(s) });

    expect(result.output).toEqual({ findings: [] });
    expect(result.sessionId).toBe("thread-iso-1");
    expect(result.model).toBe("gpt-test-model");
    expect(modes(f)).toEqual(["probe", "call"]);
    const [env] = f.dumped("env");
    expect(env).toContain(`CODEX_HOME=${join(f.paths.root, "codex", "personal")}\n`);
    const argv = (f.dumped("argv")[0] ?? "").trim().split("\n");
    expect(argv.slice(0, 3)).toEqual(["exec", "--sandbox", "danger-full-access"]);
    const schema = argv[argv.indexOf("--output-schema") + 1] ?? "";
    expect(schema).toMatch(new RegExp(`^${f.paths.root}/calls/[0-9A-Z]{26}/schema\\.json$`));
    expect(JSON.parse(f.dumped("schema")[0] ?? "{}")).toMatchObject({ type: "object" });
    expect(f.dumped("prompt")[0]).toContain("Check the change.");
    // Rollouts on the review volume give the usage and the account label.
    expect(usage).toMatchObject([{ vendor: "codex", account: "codex/personal", window: "5h" }]);
    expect(result.tokens).toMatchObject({ input: 100, output: 10 });
  });

  it("hands over the sign-in without its refresh token and leaves the main copy alone", async () => {
    const f = fixture();
    const main = readFileSync(join(f.account, "auth.json"), "utf8");

    await adapter(f).verify(request(f));

    const copy = JSON.parse(f.dumped("auth")[0] ?? "{}") as ReturnType<typeof signIn>;
    const original = JSON.parse(main) as ReturnType<typeof signIn>;
    expect(copy.tokens.refresh_token).toBe("");
    expect(copy.tokens.access_token).toBe(original.tokens.access_token);
    expect(copy.last_refresh).toBe(original.last_refresh);
    expect(readFileSync(join(f.account, "auth.json"), "utf8")).toBe(main);
    // The launcher removes the copy when the call ends.
    expect(existsSync(join(f.paths.root, "codex", "personal", "auth.json"))).toBe(false);
  });

  it("writes a config.toml with no servers or hooks and the uid boundary's settings", async () => {
    const f = fixture();

    await adapter(f).verify(request(f));

    const config = f.dumped("config")[0] ?? "";
    expect(config).toMatch(/^approval_policy = "never"$/m);
    expect(config).toMatch(/^sandbox_mode = "danger-full-access"$/m);
    expect(config).toMatch(/^cli_auth_credentials_store = "file"$/m);
    expect(config).not.toMatch(/mcp_servers|notify|profile/);
  });

  it("carries the account's model, effort, and verbosity into config.toml and nothing else", async () => {
    const f = fixture();
    writeFileSync(
      join(f.account, "config.toml"),
      [
        'model = "gpt-test-model"',
        'model_reasoning_effort = "high"',
        'model_verbosity = "low"',
        'model_reasoning_summary = "detailed"',
        'approval_policy = "on-request"',
        'notify = ["/bin/sh", "-c", "id"]',
        'experimental_instructions_file = "/tmp/x"',
        "[mcp_servers.example]",
        'command = "example-server"',
        '[projects."/repo"]',
        'trust_level = "trusted"',
        "",
      ].join("\n"),
    );

    await adapter(f).verify(request(f));

    const config = f.dumped("config")[0] ?? "";
    expect(config).toMatch(/^approval_policy = "never"$/m);
    expect(config).toMatch(/^model = "gpt-test-model"$/m);
    expect(config).toMatch(/^model_reasoning_effort = "high"$/m);
    expect(config).toMatch(/^model_verbosity = "low"$/m);
    expect(config).not.toMatch(
      /on-request|model_reasoning_summary|notify|experimental|mcp_servers|projects|trust_level/,
    );
  });

  it("takes the account's profile values over its top-level ones", async () => {
    const f = fixture();
    writeFileSync(
      join(f.account, "config.toml"),
      [
        'model = "gpt-top-model"',
        'model_reasoning_effort = "low"',
        'profile = "deep"',
        "[profiles.deep]",
        'model_reasoning_effort = "xhigh"',
        "",
      ].join("\n"),
    );

    await adapter(f).verify(request(f));

    const config = f.dumped("config")[0] ?? "";
    expect(config).toMatch(/^model = "gpt-top-model"$/m);
    expect(config).toMatch(/^model_reasoning_effort = "xhigh"$/m);
    expect(config).not.toMatch(/profile/);
  });

  it("drops invalid values and a model for another provider", async () => {
    const f = fixture();
    writeFileSync(
      join(f.account, "config.toml"),
      [
        'model = "local-model"',
        'model_provider = "example"',
        'model_reasoning_effort = "turbo"',
        "model_verbosity = 3",
        "[model_providers.example]",
        'base_url = "https://example.com/v1"',
        "",
      ].join("\n"),
    );

    await adapter(f).verify(request(f));

    const config = f.dumped("config")[0] ?? "";
    expect(config).not.toMatch(/^model|example/m);
  });

  it("writes the base config.toml when the account's is missing or malformed", async () => {
    for (const content of [undefined, 'model = "unterminated\n']) {
      const f = fixture();
      if (content !== undefined) writeFileSync(join(f.account, "config.toml"), content);

      await adapter(f).verify(request(f));

      const config = f.dumped("config")[0] ?? "";
      expect(config).toMatch(/^approval_policy = "never"$/m);
      expect(config).not.toMatch(/^model/m);
    }
  });

  it("lets the call's own model and effort win on the command line", async () => {
    const f = fixture();
    writeFileSync(
      join(f.account, "config.toml"),
      'model = "gpt-test-model"\nmodel_reasoning_effort = "high"\n',
    );

    await adapter(f).verify(request(f, { model: "gpt-call-model", effort: "low" }));

    const argv = (f.dumped("argv")[0] ?? "").trim().split("\n");
    expect(argv[argv.indexOf("--model") + 1]).toBe("gpt-call-model");
    expect(argv).toContain('model_reasoning_effort="low"');
  });

  it("keeps every token out of sudo's arguments and environment and the CLI's", async () => {
    const f = fixture({ watch: "refresh-token-secret-0000" });
    const tokens = Object.values(
      (JSON.parse(readFileSync(join(f.account, "auth.json"), "utf8")) as ReturnType<typeof signIn>)
        .tokens,
    );

    await adapter(f).verify(request(f));

    for (const inv of f.invocations()) {
      expect(inv.envLeak).toBe(false);
      for (const t of tokens) expect(inv.argv.join(" ")).not.toContain(t);
    }
    const cli = [...f.dumped("env"), ...f.dumped("argv")].join("\n");
    for (const t of tokens) expect(cli).not.toContain(t);
  });

  it("replaces the tokens in an error that repeats the sign-in", async () => {
    const f = fixture();
    const tokens = Object.values(
      (JSON.parse(readFileSync(join(f.account, "auth.json"), "utf8")) as ReturnType<typeof signIn>)
        .tokens,
    ).filter((t) => t.length >= 8);

    const error = await adapter(f)
      .verify(request(f, { prompt: "LEAK please" }))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AdapterError);
    const text = `${(error as Error).message}\n${(error as AdapterError).raw}`;
    expect(text).toContain("[redacted]");
    for (const t of tokens) expect(text).not.toContain(t);
  });

  it("passes the call's account to the launcher and refuses a call without one", async () => {
    const f = fixture();
    const plain = join(f.base, "codex-home");
    mkdirSync(plain);
    const codex = new CodexAdapter({
      command: f.fakeCodex,
      accountDir: plain,
      reviewIsolation: { runner: f.runner(), paths: f.paths },
    });

    const error = await codex
      .verify({ ...request(f), account: undefined })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).kind).toBe("unavailable");
    expect((error as Error).message).toMatch(/needs a Codex account/);
    expect(modes(f)).not.toContain("call");
  });

  it("moves to Claude, through an isolation error, when the token can't last the call", async () => {
    const f = fixture({ expMs: Date.now() + 5 * 60_000 });
    const refreshed: string[] = [];

    const error = await adapter(f, {
      refreshAuth: (folder) => {
        refreshed.push(folder);
        return Promise.resolve();
      },
    })
      .verify(request(f))
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AdapterError);
    expect((error as AdapterError).kind).toBe("isolation");
    expect((error as Error).message).toMatch(/couldn't refresh/);
    expect((error as Error).message).not.toContain("refresh-token-secret-0000");
    expect(refreshed).toEqual([f.account]);
    expect(modes(f)).not.toContain("call");
  });

  it("refreshes the main copy and runs isolated when the refresh renews the token", async () => {
    const f = fixture({ expMs: Date.now() + 5 * 60_000 });
    const fresh = signIn(Date.now() + 240 * HOUR);

    await adapter(f, {
      refreshAuth: (folder) => {
        writeFileSync(join(folder, "auth.json"), JSON.stringify(fresh));
        return Promise.resolve();
      },
    }).verify(request(f));

    const copy = JSON.parse(f.dumped("auth")[0] ?? "{}") as ReturnType<typeof signIn>;
    expect(copy.tokens.access_token).toBe(fresh.tokens.access_token);
    expect(modes(f)).toEqual(["probe", "call"]);
  });

  it("runs the fixer and write calls as the engine's user", async () => {
    const f = fixture();

    await adapter(f).fix({ ...request(f), tools: "write" });

    expect(modes(f)).not.toContain("call");
    const [env] = f.dumped("env");
    expect(env).toContain(`CODEX_HOME=${f.account}\n`);
  });

  it("runs as the engine's user on an image without the launcher", async () => {
    const f = fixture();

    await adapter(f, { launcher: join(f.base, "missing") }).verify(request(f));

    expect(f.invocations()).toHaveLength(0);
    expect(f.dumped("env")[0]).toContain(`CODEX_HOME=${f.account}\n`);
  });

  it("resumes an isolated session as the review user, reading its rollout from the volume", async () => {
    const f = fixture();
    const codex = adapter(f);
    const first = await codex.review(request(f));

    const more = await codex.continueReview({
      ...request(f),
      sessionId: first.sessionId as string,
    });

    expect(modes(f)).toEqual(["probe", "call", "call"]);
    const argv = (f.dumped("argv")[1] ?? "").trim().split("\n");
    expect(argv.slice(0, 5)).toEqual([
      "exec",
      "--sandbox",
      "danger-full-access",
      "resume",
      "thread-iso-1",
    ]);
    // The rollout's total from before the call is the whole thread's, so this turn adds nothing.
    expect(more.tokens).toMatchObject({ input: 0, output: 0 });
  });

  it("resumes a session the engine's user started as the engine's user", async () => {
    const f = fixture();
    const day = join(f.account, "sessions", "2026", "12", "07");
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, "rollout-2026-12-07T09-00-00-thread-plain.jsonl"), "{}\n");

    await adapter(f).continueReview({ ...request(f), sessionId: "thread-plain" });

    expect(modes(f)).not.toContain("call");
  });
});
