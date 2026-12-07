// The engine's isolated run path, through a fake sudo
// (`test/review-run/fake-sudo.mjs`) that runs the built review launcher as
// the current user. What needs the image (real sudo, the review uid, the
// volume) is listed in "The review launcher" in docs/architecture.md.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ReviewRunner, secretValues } from "../../src/adapters/review-runner.js";
import { tempDir } from "../tmp.js";
// The launcher runs as the test's user here, whose task count the process
// cap would see, so these tests run it with a pass-through `prlimit` (see
// `test/review-run/nproc.ts`).
import { passThroughPrlimit } from "../review-run/nproc.js";

const FAKE_SUDO = fileURLToPath(new URL("../review-run/fake-sudo.mjs", import.meta.url));

/** A fake vendor CLI: its first argument picks what it does. */
const FAKE_CLI = `#!/bin/bash
case "$1" in
  cat) cat ;;
  lines) printf 'one\\ntwo\\n'; printf 'err-text' >&2 ;;
  token) wc -c <&3 ;;
  exit) echo "out"; exit "$2" ;;
  stubborn) trap '' TERM; echo "pid $$"; while :; do sleep 0.05; done ;;
  leak) echo "key $ANTHROPIC_API_KEY"; echo "key $ANTHROPIC_API_KEY" >&2; exit 2 ;;
  slow) trap 'echo got-TERM; exit 3' TERM; echo "pid $$"; while :; do sleep 0.05; done ;;
  *) echo "unknown fake mode $1" >&2; exit 99 ;;
esac
`;

interface Fixture {
  root: string;
  base: string;
  cwd: string;
  sudoLog: string;
  killAllLog: string;
  runner: (opts?: Partial<ConstructorParameters<typeof ReviewRunner>[0]>) => ReviewRunner;
  invocations: () => Array<{ argv: string[]; envLeak: boolean; pid: number }>;
}

interface FixtureOptions {
  version?: string;
  refuse?: boolean;
  watch?: string;
  graceMs?: number;
}

function fixture(opts: FixtureOptions = {}): Fixture {
  const base = tempDir("review-runner-");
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
  const fakeCli = join(base, "fake-cli");
  writeFileSync(fakeCli, FAKE_CLI, { mode: 0o755 });
  const launcher = join(base, "aio-review-run");
  writeFileSync(launcher, "#!/bin/sh\nexit 69\n", { mode: 0o755 });
  const sudoLog = join(base, "sudo.log");
  const killAllLog = join(base, "kill-all.log");
  const config = join(base, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      paths: {
        root,
        gitConfig: join(base, "gitconfig"),
        programs: {
          claude: fakeCli,
          codex: fakeCli,
          git: "/usr/bin/git",
          prlimit: passThroughPrlimit(base),
          setpriv: "/usr/bin/setpriv",
        },
      },
      caller: { uid: 1000, user: "prime", home: "/home/prime" },
      graceMs: opts.graceMs ?? 300,
      killAllLog,
      sudoLog,
      launcher,
      version: opts.version ?? "9.9.9+test",
      refuse: opts.refuse ?? false,
      watch: opts.watch ?? "",
    }),
  );
  const sudo = join(base, "sudo");
  writeFileSync(sudo, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SUDO}" "${config}" "$@"\n`, {
    mode: 0o755,
  });
  return {
    root,
    base,
    cwd,
    sudoLog,
    killAllLog,
    runner: (o = {}) => new ReviewRunner({ sudo, launcher, engineVersion: "9.9.9+test", ...o }),
    invocations: () =>
      existsSync(sudoLog)
        ? readFileSync(sudoLog, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { argv: string[]; envLeak: boolean; pid: number })
        : [],
  };
}

describe("ReviewRunner.probe", () => {
  it("reports isolation available when the launcher runs this engine", async () => {
    const f = fixture();
    const status = await f.runner().probe();
    expect(status).toMatchObject({ available: true, engine: "9.9.9+test" });
    expect(f.invocations()[0]?.argv.slice(2)).toEqual([
      "aio-review",
      expect.stringContaining("aio-review-run"),
      "probe",
    ]);
    expect(f.invocations()[0]?.argv.slice(0, 2)).toEqual(["-n", "-u"]);
  });

  it("refuses a launcher from another engine build", async () => {
    const f = fixture({ version: "9.9.9+other" });
    const status = await f.runner().probe();
    expect(status.available).toBe(false);
    if (status.available) return;
    expect(status.kind).toBe("mismatch");
    expect(status.reason).toContain("9.9.9+other");
    expect(status.reason).toContain("9.9.9+test");
  });

  it("runs the probe once and caches the answer", async () => {
    const f = fixture();
    const runner = f.runner();
    const [a, b] = await Promise.all([runner.probe(), runner.probe()]);
    await runner.probe();
    expect(a).toEqual(b);
    expect(f.invocations()).toHaveLength(1);
  });

  it("reports sudo's refusal as unavailable", async () => {
    const f = fixture({ refuse: true });
    const status = await f.runner().probe();
    expect(status).toMatchObject({ available: false, kind: "refused" });
    if (status.available) return;
    expect(status.reason).toContain("a password is required");
  });

  it("reports a missing launcher without running sudo", async () => {
    const f = fixture();
    const status = await f.runner({ launcher: join(f.base, "missing") }).probe();
    expect(status).toMatchObject({ available: false, kind: "missing" });
    expect(f.invocations()).toHaveLength(0);
  });

  it("reports isolation off without running sudo", async () => {
    const f = fixture();
    const status = await f.runner({ enabled: false }).probe();
    expect(status).toMatchObject({ available: false, kind: "off" });
    expect(f.invocations()).toHaveLength(0);
  });
});

describe("ReviewRunner.call", () => {
  it("sends the request line, then relays the program's input and output", async () => {
    const f = fixture();
    const big = `${"x".repeat(200_000)}\nend\n`;
    const result = await f.runner().call({
      kind: "command",
      argv: [join(f.base, "fake-cli"), "cat"],
      cwd: f.cwd,
      input: big,
      timeoutMs: 20_000,
    });
    expect(result.stderr).toBe("");
    expect(result.launcherError).toBeNull();
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(big);
    expect(result.callId).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    expect(f.invocations()[0]?.argv.slice(2)).toEqual(["aio-review", expect.any(String), "call"]);
  });

  it("streams stdout lines and collects stderr as runProcess does", async () => {
    const f = fixture();
    const lines: string[] = [];
    const result = await f.runner().call({
      kind: "claude",
      account: "personal",
      argv: ["lines"],
      cwd: f.cwd,
      secrets: { oauthToken: "tok-0123456789" },
      onLine: (l) => lines.push(l),
      timeoutMs: 20_000,
    });
    expect(result.exitCode).toBe(0);
    expect(lines).toEqual(["one", "two"]);
    expect(result.stderr).toBe("err-text");
  });

  it("hands a Claude token to the program on descriptor 3", async () => {
    const f = fixture();
    const result = await f.runner().call({
      kind: "claude",
      account: "personal",
      argv: ["token"],
      cwd: f.cwd,
      secrets: { oauthToken: "tok-0123456789" },
      timeoutMs: 20_000,
    });
    expect(result.stdout.trim()).toBe("14");
  });

  it("keeps the program's own exit code apart from a launcher failure", async () => {
    const f = fixture();
    const cli = join(f.base, "fake-cli");
    const program = await f.runner().call({
      kind: "command",
      argv: [cli, "exit", "125"],
      cwd: f.cwd,
      timeoutMs: 20_000,
    });
    expect(program.exitCode).toBe(125);
    expect(program.launcherError).toBeNull();

    const failed = await f.runner().call({
      kind: "command",
      argv: [cli, "exit", "0"],
      cwd: join(f.base, "missing"),
      timeoutMs: 20_000,
    });
    expect(failed.exitCode).toBe(125);
    expect(failed.launcherError).toMatch(/^aio-review-run: cwd: .*missing doesn't exist/);
  });

  it("reports sudo's refusal of a call as a launcher failure", async () => {
    const f = fixture({ refuse: true });
    const result = await f.runner().call({
      kind: "command",
      argv: ["true"],
      cwd: f.cwd,
      timeoutMs: 20_000,
    });
    expect(result.exitCode).toBe(1);
    expect(result.launcherError).toContain("sudo: a password is required");
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The pid that a fake program printed as `pid N`. */
function programPid(lines: string[]): number {
  const line = lines.find((l) => l.startsWith("pid "));
  if (!line) throw new Error(`no pid in ${lines.join("|")}`);
  return Number(line.slice(4));
}

describe("ReviewRunner.call stops", () => {
  it("relays a cancel to the launcher as SIGTERM through sudo", async () => {
    const f = fixture({ graceMs: 30_000 });
    const lines: string[] = [];
    const controller = new AbortController();
    const result = await f.runner().call({
      kind: "command",
      argv: [join(f.base, "fake-cli"), "slow"],
      cwd: f.cwd,
      timeoutMs: 20_000,
      killGraceMs: 5000,
      signal: controller.signal,
      onLine: (l) => {
        lines.push(l);
        if (l.startsWith("pid ")) controller.abort();
      },
    });
    expect(result.cancelled).toBe(true);
    expect(lines).toContain("got-TERM");
    expect(result.exitCode).toBe(3);
    expect(f.invocations().map((i) => i.argv[4])).toEqual(["call"]);
  });

  it("kills a program that ignores SIGTERM with the launcher's kill mode", async () => {
    const f = fixture({ graceMs: 30_000 });
    const lines: string[] = [];
    const controller = new AbortController();
    const started = Date.now();
    const result = await f.runner().call({
      kind: "command",
      argv: [join(f.base, "fake-cli"), "stubborn"],
      cwd: f.cwd,
      timeoutMs: 20_000,
      killGraceMs: 300,
      signal: controller.signal,
      onLine: (l) => {
        lines.push(l);
        if (l.startsWith("pid ")) controller.abort();
      },
    });
    expect(result.cancelled).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(alive(programPid(lines))).toBe(false);
    const modes = f.invocations().map((i) => i.argv.slice(4));
    expect(modes).toEqual([["call"], ["kill", result.callId]]);
    expect(result.exitCode).toBe(137);
  });

  it("stops a call at its time limit the same way", async () => {
    const f = fixture({ graceMs: 30_000 });
    const lines: string[] = [];
    const result = await f.runner().call({
      kind: "command",
      argv: [join(f.base, "fake-cli"), "stubborn"],
      cwd: f.cwd,
      timeoutMs: 1500,
      killGraceMs: 300,
      onLine: (l) => lines.push(l),
    });
    expect(result.timedOut).toBe(true);
    expect(alive(programPid(lines))).toBe(false);
    expect(f.invocations().map((i) => i.argv[4])).toEqual(["call", "kill"]);
  });

  it("returns at once for a call cancelled before it starts, without sudo", async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    const result = await f.runner().call({
      kind: "command",
      argv: ["true"],
      cwd: f.cwd,
      signal: controller.signal,
    });
    expect(result.cancelled).toBe(true);
    expect(f.invocations()).toHaveLength(0);
  });
});

describe("ReviewRunner.start", () => {
  it("probes, then reaps the review user's leftover processes", async () => {
    const f = fixture();
    const { isolation, reap } = await f.runner().start();
    expect(isolation.available).toBe(true);
    expect(reap).toEqual({ ok: true });
    expect(f.invocations().map((i) => i.argv[4])).toEqual(["probe", "reap"]);
    expect(readFileSync(f.killAllLog, "utf8")).toBe("kill -1 SIGKILL\n");
  });

  it("doesn't reap through a launcher from another engine build", async () => {
    const f = fixture({ version: "1.0.0+other" });
    const { isolation, reap } = await f.runner().start();
    expect(isolation.available).toBe(false);
    expect(reap).toBeNull();
    expect(existsSync(f.killAllLog)).toBe(false);
  });
});

describe("ReviewRunner.cleanup", () => {
  it("removes a run folder through the launcher", async () => {
    const f = fixture();
    const run = join(f.root, "runs", "RUN1");
    mkdirSync(join(run, "scratch"), { recursive: true });
    expect(await f.runner().cleanup(run)).toEqual({ ok: true });
    expect(existsSync(run)).toBe(false);
  });

  it("reports the launcher's refusal of a path outside the runs folder", async () => {
    const f = fixture();
    const result = await f.runner().cleanup(f.cwd);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/^aio-review-run: Usage: cleanup PATH/);
    expect(existsSync(f.cwd)).toBe(true);
  });
});

describe("secret hygiene", () => {
  const SECRET = "SYNTHETIC-secret-value-0123456789";

  it("keeps a secret out of sudo's command line and environment", async () => {
    const f = fixture({ watch: SECRET });
    await f.runner().call({
      kind: "claude",
      account: "personal",
      argv: ["token"],
      cwd: f.cwd,
      secrets: { oauthToken: SECRET },
      timeoutMs: 20_000,
    });
    const calls = f.invocations();
    expect(calls).toHaveLength(1);
    for (const call of calls) {
      expect(call.envLeak).toBe(false);
      expect(call.argv.join(" ")).not.toContain(SECRET);
    }
  });

  it("keeps a secret out of a launcher refusal and the result", async () => {
    const f = fixture();
    const result = await f.runner().call({
      kind: "claude",
      account: "personal",
      argv: ["token"],
      cwd: join(f.base, "missing"),
      secrets: { oauthToken: SECRET },
      timeoutMs: 20_000,
    });
    expect(result.launcherError).not.toBeNull();
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("keeps a secret out of a request the launcher can't parse", async () => {
    const f = fixture();
    const result = await f.runner().call({
      kind: "claude",
      account: "personal",
      argv: ["token"],
      cwd: f.cwd,
      secrets: { oauthToken: `${SECRET} with spaces` },
      timeoutMs: 20_000,
    });
    expect(result.launcherError).toMatch(/^aio-review-run: secrets\.oauthToken/);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("replaces a secret that the program prints in output, lines, and errors", async () => {
    const f = fixture();
    const lines: string[] = [];
    const result = await f.runner().call({
      kind: "claude",
      account: "personal",
      argv: ["leak"],
      cwd: f.cwd,
      secrets: { apiKey: SECRET },
      onLine: (l) => lines.push(l),
      timeoutMs: 20_000,
    });
    expect(result.exitCode).toBe(2);
    expect(lines).toEqual(["key [redacted]"]);
    expect(result.stdout).toBe("key [redacted]\n");
    expect(result.stderr).toBe("key [redacted]\n");
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("replaces the tokens of a Codex sign-in, not its other fields", () => {
    const values = secretValues({
      codexAuth: {
        auth_mode: "chatgpt",
        last_refresh: "2026-12-05T10:00:00Z",
        tokens: { access_token: SECRET, refresh_token: `${SECRET}-refresh` },
      },
    });
    expect(values.sort()).toEqual([SECRET, `${SECRET}-refresh`].sort());
  });
});

describe("ReviewRunner.sessionUsage", () => {
  it("returns the usage lines of a Claude session the review user keeps", async () => {
    const f = fixture();
    const folder = join(f.root, "claude", "personal", "projects", "-work");
    mkdirSync(folder, { recursive: true });
    const assistant = JSON.stringify({
      type: "assistant",
      message: {
        id: "m1",
        model: "claude-opus-5-5",
        content: [{ type: "text", text: "private text" }],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });
    writeFileSync(
      join(folder, "S-1.jsonl"),
      `${JSON.stringify({ type: "user", message: { content: "prompt" } })}\n${assistant}\n`,
    );
    const usage = await f.runner().sessionUsage("personal", "S-1");
    expect(usage.ok).toBe(true);
    if (!usage.ok) return;
    expect(usage.lines).toHaveLength(1);
    expect(usage.lines[0]).not.toContain("private text");
    expect(JSON.parse(usage.lines[0] as string)).toMatchObject({
      type: "assistant",
      message: { id: "m1", usage: { input_tokens: 10, output_tokens: 5 } },
    });
    expect(f.invocations()[0]?.argv.slice(4)).toEqual([
      "session-usage",
      "claude",
      "personal",
      "S-1",
    ]);
  });

  it("reports the launcher's refusal", async () => {
    const f = fixture();
    const usage = await f.runner().sessionUsage("../other", "S-1");
    expect(usage).toMatchObject({ ok: false, error: expect.stringContaining("session-usage") });
  });
});
