// The review launcher's modes, run as the current user through
// `harness.mjs` with the review paths under a temporary folder. The sudo
// check is the one part replaced: `identity.test.ts` covers it. What needs
// the image (sudo, the review uid, the volume) is listed in
// "The review launcher" in docs/architecture.md.
import { spawn, execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { tempDir } from "../tmp.js";
import { nprocCap, passThroughPrlimit } from "./nproc.js";

const HARNESS = fileURLToPath(new URL("./harness.mjs", import.meta.url));
const uid = process.getuid?.() ?? 0;

/** A fake vendor CLI and command: its first argument picks what it does. */
const FAKE = `#!/bin/bash
case "$1" in
  env) env ;;
  token) cat <&3 ;;
  cat) cat ;;
  big) head -c 3000000 /dev/zero; echo done-writing >&2 ;;
  exit) exit "$2" ;;
  selfkill) kill -USR1 $$; sleep 5 ;;
  limits) ulimit -u; ulimit -c; umask; pwd ;;
  trap) trap 'echo got-TERM; exit 3' TERM; echo ready; while :; do sleep 0.05; done ;;
  stubborn) trap '' TERM; sleep 300 & echo "child $!"; echo ready; while :; do sleep 0.05; done ;;
  leave) sleep 300 & echo "child $!"; exit 0 ;;
  file) stat -c '%a' "$(dirname "$2")" "$2"; cat "$2" ;;
  auth) stat -c '%a' "$CODEX_HOME/auth.json"; cat "$CODEX_HOME/auth.json" ;;
  *) echo "unknown fake mode $1" >&2; exit 99 ;;
esac
`;

interface Layout {
  root: string;
  config: string;
  fake: string;
  killAllLog: string;
}

/** Builds the review volume's tree, as the image does, and the harness configuration. */
/**
 * A launcher layout under a fresh folder. Only the test of the process cap
 * passes `realPrlimit`: under the real `prlimit`, the cap counts every task
 * of the test's uid (see `nproc.ts`).
 */
function layout(graceMs = 300, realPrlimit = false): Layout {
  const base = tempDir("review-run-");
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
  const fake = join(base, "fake-cli");
  writeFileSync(fake, FAKE, { mode: 0o755 });
  const gitConfig = join(base, "gitconfig");
  writeFileSync(gitConfig, "[safe]\n\tdirectory = *\n[core]\n\thooksPath = /dev/null\n");
  const killAllLog = join(base, "kill-all.log");
  const config = join(base, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      paths: {
        root,
        gitConfig,
        programs: {
          claude: fake,
          codex: fake,
          git: "/usr/bin/git",
          prlimit: realPrlimit ? "/usr/bin/prlimit" : passThroughPrlimit(base),
          setpriv: "/usr/bin/setpriv",
        },
      },
      caller: { uid: 1000, user: "dev", home: "/home/dev" },
      graceMs,
      killAllLog,
    }),
  );
  return { root, config, fake, killAllLog };
}

interface Run {
  pid: number;
  stdout: () => string;
  stderr: () => string;
  done: Promise<number>;
  waitFor: (text: string) => Promise<void>;
}

function start(l: Layout, args: string[], stdin: string | Buffer = ""): Run {
  const child = spawn(process.execPath, [HARNESS, l.config, ...args], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  const waiters: Array<() => void> = [];
  child.stdout.on("data", (d: Buffer) => {
    out += d.toString("latin1");
    for (const w of waiters) w();
  });
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  child.stdin.on("error", () => {});
  child.stdin.end(stdin);
  const done = new Promise<number>((resolve) =>
    child.on("close", (code, signal) => resolve(code ?? 128 + (signal === "SIGKILL" ? 9 : 15))),
  );
  return {
    pid: child.pid as number,
    stdout: () => out,
    stderr: () => err,
    done,
    waitFor: (text) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no "${text}" in ${out} ${err}`)), 10_000);
        const check = () => {
          if (out.includes(text)) {
            clearTimeout(timer);
            resolve();
          }
        };
        waiters.push(check);
        check();
      }),
  };
}

async function run(l: Layout, args: string[], stdin: string | Buffer = "") {
  const r = start(l, args, stdin);
  const code = await r.done;
  return { code, stdout: r.stdout(), stderr: r.stderr() };
}

let next = 0;
/** A fresh ULID-shaped call ID. */
function callId(): string {
  next += 1;
  return `01JF${String(next).padStart(22, "0")}`;
}

function header(extra: Record<string, unknown>): string {
  return `${JSON.stringify({
    v: 1,
    kind: "claude",
    account: "claude/personal",
    cwd: "/",
    secrets: { oauthToken: "SYNTHETIC_token" },
    nproc: 512,
    ...extra,
  })}\n`;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 50; i += 1) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

function childPid(stdout: string): number {
  const m = /child (\d+)/.exec(stdout);
  if (!m) throw new Error(`no child pid in ${stdout}`);
  return Number(m[1]);
}

describe("probe", () => {
  it("prints one JSON version line", async () => {
    const r = await run(layout(), ["probe"]);
    expect(r.code).toBe(0);
    const lines = r.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      v: 1,
      launcher: "aio-review-run",
      engine: "0.0.0-test",
      uid,
      modes: ["probe", "call", "kill", "reap", "cleanup", "session-usage", "session-logs", "clone"],
    });
  });

  it("refuses a review volume that is a link", async () => {
    const l = layout();
    const linked = `${l.root}-link`;
    symlinkSync(l.root, linked);
    const config = JSON.parse(readFileSync(l.config, "utf8"));
    config.paths.root = linked;
    writeFileSync(l.config, JSON.stringify(config));
    const r = await run(l, ["probe"]);
    expect(r.code).toBe(125);
    expect(r.stderr).toMatch(/^aio-review-run: .*symbolic link/);
  });
});

describe("usage", () => {
  it("refuses an unknown mode and extra arguments", async () => {
    const l = layout();
    expect((await run(l, ["shell"])).code).toBe(125);
    expect((await run(l, ["probe", "x"])).code).toBe(125);
    expect((await run(l, [])).code).toBe(125);
  });
});

describe("call", () => {
  it("relays the prompt after the header byte for byte", async () => {
    const prompt = Buffer.from([0x68, 0x69, 0x0a, 0x00, 0xff, 0x0a, 0x7b, 0x7d]);
    const id = callId();
    const r = await run(
      layout(),
      ["call"],
      Buffer.concat([Buffer.from(header({ callId: id, argv: ["cat"] })), prompt]),
    );
    expect(r.code).toBe(0);
    expect(Buffer.from(r.stdout, "latin1")).toEqual(prompt);
  });

  it("relays all output to a caller that reads slowly", async () => {
    // The launcher's own standard output is nonblocking once Node has used
    // it, so a program that inherited it would get EAGAIN and lose output.
    const l = layout();
    const child = spawn(process.execPath, [HARNESS, l.config, "call"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
    let size = 0;
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.stdin.end(header({ callId: callId(), argv: ["big"] }));
    await new Promise((r) => setTimeout(r, 1000));
    child.stdout.on("data", (d: Buffer) => (size += d.length));
    const code = await closed;
    expect(err).toBe("done-writing\n");
    expect(size).toBe(3_000_000);
    expect(code).toBe(0);
  });

  it("hands the Claude token on descriptor 3 and keeps it out of the environment", async () => {
    const l = layout();
    const token = await run(l, ["call"], header({ callId: callId(), argv: ["token"] }));
    expect(token.code).toBe(0);
    expect(token.stdout).toBe("SYNTHETIC_token");
    const env = await run(l, ["call"], header({ callId: callId(), argv: ["env"] }));
    expect(env.stdout).not.toContain("SYNTHETIC_token");
    const vars = Object.fromEntries(
      env.stdout
        .trim()
        .split("\n")
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
    expect(vars).toMatchObject({
      HOME: join(l.root, "home"),
      USER: "aio-review",
      CLAUDE_CONFIG_DIR: join(l.root, "claude/personal"),
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
    });
    expect(vars.TMPDIR).toMatch(new RegExp(`^${l.root}/tmp/01JF`));
    // NODE_PATH is the launcher's own fixed value, the image's root-owned
    // Playwright folder; no other NODE_ variable, such as NODE_OPTIONS, passes.
    expect(vars.NODE_PATH).toBe("/opt/playwright/node_modules");
    for (const name of Object.keys(vars)) {
      if (name !== "NODE_PATH") expect(name).not.toMatch(/^(SUDO_|AIO_|VITEST|NODE_)/);
    }
  });

  it("starts the program with umask 022, the process limit, no core files, in the cwd", async (ctx) => {
    // The real prlimit, with a cap of the uid's tasks plus a margin, so the
    // program can start under it however busy the user is.
    const cap = nprocCap();
    if (cap === null) {
      ctx.skip("The test's uid runs too many tasks for a cap under the launcher's largest.");
      return;
    }
    const l = layout(300, true);
    const cwd = tempDir("review-cwd-");
    const r = await run(
      l,
      ["call"],
      header({ callId: callId(), argv: ["limits"], cwd, nproc: cap }),
    );
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split("\n")).toEqual([String(cap), "0", "0022", cwd]);
  });

  it("exits with the program's code, or 128 plus the signal that ended it", async () => {
    const l = layout();
    expect((await run(l, ["call"], header({ callId: callId(), argv: ["exit", "7"] }))).code).toBe(
      7,
    );
    expect((await run(l, ["call"], header({ callId: callId(), argv: ["selfkill"] }))).code).toBe(
      138,
    );
  });

  it("refuses a bad request with 125 and starts nothing", async () => {
    const l = layout();
    const r = await run(
      l,
      ["call"],
      header({ callId: callId(), argv: ["exit", "0"], env: { LD_PRELOAD: "/x.so" } }),
    );
    expect(r.code).toBe(125);
    expect(r.stderr).toMatch(/^aio-review-run: env: LD_PRELOAD isn't allowed/);
    expect(readdirSync(join(l.root, "calls"))).toEqual([]);
    const none = await run(l, ["call"], "");
    expect(none.code).toBe(125);
    expect(none.stderr).toMatch(/request/);
  });

  it("refuses a working folder reached through a link", async () => {
    const l = layout();
    const real = tempDir("review-cwd-");
    const link = `${real}-link`;
    symlinkSync(real, link);
    const r = await run(l, ["call"], header({ callId: callId(), argv: ["exit", "0"], cwd: link }));
    expect(r.code).toBe(125);
    expect(r.stderr).toMatch(/cwd/);
  });

  it("refuses a call ID that is already in use", async () => {
    const l = layout();
    const id = callId();
    mkdirSync(join(l.root, "calls", id));
    const r = await run(l, ["call"], header({ callId: id, argv: ["exit", "0"] }));
    expect(r.code).toBe(125);
    expect(r.stderr).toMatch(/in use/);
  });

  it("writes the call's files into a 0700 folder and removes it when the call ends", async () => {
    const l = layout();
    const id = callId();
    const file = join(l.root, "calls", id, "mcp.json");
    const r = await run(
      l,
      ["call"],
      header({ callId: id, argv: ["file", file], files: { "mcp.json": '{"mcpServers":{}}' } }),
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('700\n600\n{"mcpServers":{}}');
    expect(readdirSync(join(l.root, "calls"))).toEqual([]);
    expect(readdirSync(join(l.root, "tmp"))).toEqual([]);
  });

  it("writes the vendor configuration without following a planted link", async () => {
    const l = layout();
    const target = join(tempDir("review-target-"), "victim");
    writeFileSync(target, "keep");
    mkdirSync(join(l.root, "claude/personal"), { mode: 0o700 });
    symlinkSync(target, join(l.root, "claude/personal/settings.json"));
    const r = await run(
      l,
      ["call"],
      header({ callId: callId(), argv: ["exit", "0"], vendorFiles: { "settings.json": "{}" } }),
    );
    expect(r.code).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("keep");
    expect(lstatSync(join(l.root, "claude/personal/settings.json")).isFile()).toBe(true);
  });

  it("gives Codex a 0600 sign-in copy without the refresh token and deletes it afterward", async () => {
    const l = layout();
    const auth = {
      auth_mode: "chatgpt",
      last_refresh: "2026-12-05T00:00:00Z",
      tokens: {
        access_token: "SYNTHETIC_access",
        refresh_token: "SYNTHETIC_refresh",
        account_id: "a",
      },
    };
    const r = await run(
      l,
      ["call"],
      header({
        callId: callId(),
        kind: "codex",
        account: "codex/work",
        argv: ["auth"],
        secrets: { codexAuth: auth },
      }),
    );
    expect(r.code).toBe(0);
    const [mode, ...json] = r.stdout.split("\n");
    expect(mode).toBe("600");
    expect(JSON.parse(json.join("\n"))).toEqual({
      ...auth,
      tokens: { ...auth.tokens, refresh_token: "" },
    });
    expect(r.stdout).not.toContain("SYNTHETIC_refresh");
    expect(existsSync(join(l.root, "codex/work/auth.json"))).toBe(false);
    expect(statSync(join(l.root, "codex/work")).mode & 0o777).toBe(0o755);
  });

  it("relays SIGTERM to the program's group", async () => {
    const r = start(layout(), ["call"], header({ callId: callId(), argv: ["trap"] }));
    await r.waitFor("ready");
    process.kill(r.pid, "SIGTERM");
    expect(await r.done).toBe(3);
    expect(r.stdout()).toContain("got-TERM");
  });

  it("kills the whole group after the grace period when the program ignores SIGTERM", async () => {
    const l = layout();
    const r = start(l, ["call"], header({ callId: callId(), argv: ["stubborn"] }));
    await r.waitFor("ready");
    const orphan = childPid(r.stdout());
    process.kill(r.pid, "SIGTERM");
    expect(await r.done).toBe(137);
    expect(await gone(orphan)).toBe(true);
    expect(readdirSync(join(l.root, "calls"))).toEqual([]);
  });

  it("kills what the program left running when it exits", async () => {
    const r = await run(layout(), ["call"], header({ callId: callId(), argv: ["leave"] }));
    expect(r.code).toBe(0);
    expect(await gone(childPid(r.stdout))).toBe(true);
  });

  it("stops the program at the time limit", async () => {
    const r = await run(
      layout(),
      ["call"],
      header({ callId: callId(), argv: ["trap"], timeoutMs: 1000 }),
    );
    expect(r.code).toBe(3);
    expect(r.stdout).toContain("got-TERM");
  });
});

describe("kill", () => {
  it("kills the recorded group of a running call", async () => {
    const l = layout();
    const id = callId();
    const r = start(l, ["call"], header({ callId: id, argv: ["stubborn"] }));
    await r.waitFor("ready");
    const orphan = childPid(r.stdout());
    expect(readFileSync(join(l.root, "calls", `${id}.pgid`), "utf8")).toMatch(/^\d+ \d+\n$/);
    const k = await run(l, ["kill", id]);
    expect(k.code).toBe(0);
    expect(await r.done).toBe(137);
    expect(await gone(orphan)).toBe(true);
    expect(existsSync(join(l.root, "calls", `${id}.pgid`))).toBe(false);
  });

  it("does nothing for an unknown call, and drops a record whose group was reused", async () => {
    const l = layout();
    expect((await run(l, ["kill", callId()])).code).toBe(0);
    const id = callId();
    const victim = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    writeFileSync(join(l.root, "calls", `${id}.pgid`), `${victim.pid} 1\n`);
    expect((await run(l, ["kill", id])).code).toBe(0);
    expect(alive(victim.pid as number)).toBe(true);
    expect(existsSync(join(l.root, "calls", `${id}.pgid`))).toBe(false);
    victim.kill("SIGKILL");
  });

  it("kills what is left of a group whose leader already exited", async () => {
    const l = layout();
    const id = callId();
    const leader = spawn("sh", ["-c", "sleep 300 & echo $!"], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    leader.stdout.on("data", (d: Buffer) => (out += d.toString()));
    await new Promise((resolve) => leader.on("exit", resolve));
    for (let i = 0; i < 50 && !out.includes("\n"); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    leader.stdout.destroy();
    const member = Number(out.trim());
    expect(alive(member)).toBe(true);
    writeFileSync(join(l.root, "calls", `${id}.pgid`), `${leader.pid} 12345\n`);
    expect((await run(l, ["kill", id])).code).toBe(0);
    expect(await gone(member)).toBe(true);
  });

  it("refuses a record that is a link", async () => {
    const l = layout();
    const id = callId();
    const elsewhere = join(tempDir("review-target-"), "pgid");
    writeFileSync(elsewhere, "1 1\n");
    symlinkSync(elsewhere, join(l.root, "calls", `${id}.pgid`));
    const r = await run(l, ["kill", id]);
    expect(r.code).toBe(125);
    expect(readFileSync(elsewhere, "utf8")).toBe("1 1\n");
  });
});

describe("reap", () => {
  it("kills every review process and clears call records, temporary folders, and sign-in copies", async () => {
    const l = layout();
    writeFileSync(join(l.root, "calls", "01JF0000000000000000000001.pgid"), "1 1\n");
    mkdirSync(join(l.root, "calls", "01JF0000000000000000000001"));
    mkdirSync(join(l.root, "tmp", "01JF0000000000000000000001"));
    mkdirSync(join(l.root, "codex/work/.auth-leases"), { recursive: true });
    writeFileSync(join(l.root, "codex/work/auth.json"), "{}");
    writeFileSync(join(l.root, "codex/work/config.toml"), "");
    const r = await run(l, ["reap"]);
    expect(r.code).toBe(0);
    expect(readFileSync(l.killAllLog, "utf8")).toBe("kill -1 SIGKILL\n");
    expect(readdirSync(join(l.root, "calls"))).toEqual([]);
    expect(readdirSync(join(l.root, "tmp"))).toEqual([]);
    expect(readdirSync(join(l.root, "codex/work"))).toEqual(["config.toml"]);
  });

  it("trims a Claude account's entries for gone folders, its write leftovers, and shell snapshots", async () => {
    const l = layout();
    const account = join(l.root, "claude/work");
    mkdirSync(join(account, "shell-snapshots"), { recursive: true });
    mkdirSync(join(account, "backups"));
    writeFileSync(join(account, "shell-snapshots/snapshot-bash-1.sh"), "");
    writeFileSync(join(account, "backups/.claude.json.backup.1"), "{}");
    writeFileSync(join(account, ".claude.json.tmp.7.abc"), "{}");
    const kept = tempDir("review-kept-");
    const gone = join(tempDir("review-gone-"), "aio-tip-01JF0000000000000000000001");
    writeFileSync(
      join(account, ".claude.json"),
      JSON.stringify({
        hasCompletedOnboarding: true,
        projects: { [kept]: { allowedTools: [] }, [gone]: { allowedTools: [] } },
      }),
    );
    const r = await run(l, ["reap"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(join(account, ".claude.json"), "utf8"))).toEqual({
      hasCompletedOnboarding: true,
      projects: { [kept]: { allowedTools: [] } },
    });
    expect(readdirSync(account).sort()).toEqual([".claude.json", "backups", "shell-snapshots"]);
    expect(readdirSync(join(account, "shell-snapshots"))).toEqual([]);
    expect(readdirSync(join(account, "backups"))).toEqual([".claude.json.backup.1"]);
  });

  it("leaves a Claude account's .claude.json that it can't parse as it is", async () => {
    const l = layout();
    const account = join(l.root, "claude/work");
    mkdirSync(account, { recursive: true });
    writeFileSync(join(account, ".claude.json"), "{not json");
    expect((await run(l, ["reap"])).code).toBe(0);
    expect(readFileSync(join(account, ".claude.json"), "utf8")).toBe("{not json");
  });
});

describe("cleanup", () => {
  it("removes a run folder without following links inside it", async () => {
    const l = layout();
    const run1 = join(l.root, "runs/run1");
    mkdirSync(join(run1, "scratch/F1"), { recursive: true });
    const keep = tempDir("review-keep-");
    writeFileSync(join(keep, "file"), "keep");
    symlinkSync(keep, join(run1, "scratch/F1/link"));
    const r = await run(l, ["cleanup", run1]);
    expect(r.code).toBe(0);
    expect(existsSync(run1)).toBe(false);
    expect(readFileSync(join(keep, "file"), "utf8")).toBe("keep");
  });

  it("refuses a path through a link and accepts one that is already gone", async () => {
    const l = layout();
    const outside = tempDir("review-outside-");
    mkdirSync(join(outside, "x"));
    symlinkSync(outside, join(l.root, "runs/run2"));
    const r = await run(l, ["cleanup", join(l.root, "runs/run2/x")]);
    expect(r.code).toBe(125);
    expect(existsSync(join(outside, "x"))).toBe(true);
    expect((await run(l, ["cleanup", join(l.root, "runs/none")])).code).toBe(0);
    expect((await run(l, ["cleanup", "/etc"])).code).toBe(125);
  });

  const S1 = "0f8e2a6c-1234-4abc-9def-0123456789a1";
  const S2 = "0f8e2a6c-1234-4abc-9def-0123456789a2";
  const S3 = "0f8e2a6c-1234-4abc-9def-0123456789a3";

  /** A Claude account folder with two project folders, as Claude Code leaves them. */
  function claudeAccount(l: Layout) {
    const account = join(l.root, "claude/personal");
    const run = join(account, "projects/-tmp-aio-1000-aio-tip-01JREVIEWRUN00000000000001");
    const shared = join(account, "projects/-home-u-p");
    mkdirSync(join(run, S1, "subagents"), { recursive: true });
    writeFileSync(join(run, `${S1}.jsonl`), "{}\n");
    writeFileSync(join(run, S1, "subagents", "agent-1.jsonl"), "{}\n");
    writeFileSync(join(run, `${S2}.jsonl`), "{}\n");
    mkdirSync(join(shared, "memory"), { recursive: true });
    writeFileSync(join(shared, `${S3}.jsonl`), "{}\n");
    for (const s of [S1, S2, S3]) {
      mkdirSync(join(account, "session-env", s), { recursive: true });
      mkdirSync(join(account, "file-history", s), { recursive: true });
    }
    writeFileSync(join(account, "settings.json"), "{}\n");
    return { account, run, shared };
  }

  it("removes a Claude project folder with its sessions' leftovers, and one session log", async () => {
    const l = layout();
    const { account, run: folder, shared } = claudeAccount(l);
    const r = await run(l, ["cleanup", folder, join(shared, `${S3}.jsonl`)]);
    expect([r.code, r.stderr]).toEqual([0, ""]);
    expect(existsSync(folder)).toBe(false);
    expect(readdirSync(shared)).toEqual(["memory"]);
    expect(readdirSync(join(account, "session-env"))).toEqual([]);
    expect(readdirSync(join(account, "file-history"))).toEqual([]);
    expect(existsSync(join(account, "settings.json"))).toBe(true);
  });

  it("removes a session log's subagent folder with it, and leaves the folder's other sessions", async () => {
    const l = layout();
    const { account, run: folder } = claudeAccount(l);
    const r = await run(l, ["cleanup", join(folder, `${S1}.jsonl`)]);
    expect(r.code).toBe(0);
    expect(readdirSync(folder)).toEqual([`${S2}.jsonl`]);
    expect(readdirSync(join(account, "session-env")).sort()).toEqual([S2, S3]);
  });

  it("removes a Codex rollout", async () => {
    const l = layout();
    const day = join(l.root, "codex/work/sessions/2026/12/07");
    mkdirSync(day, { recursive: true });
    const rollout = join(day, "rollout-2026-12-07T10-00-00-0f8e2a6c.jsonl");
    writeFileSync(rollout, "{}\n");
    writeFileSync(join(day, "rollout-2026-12-07T11-00-00-0f8e2a6d.jsonl"), "{}\n");
    const r = await run(l, ["cleanup", rollout]);
    expect(r.code).toBe(0);
    expect(readdirSync(day)).toEqual(["rollout-2026-12-07T11-00-00-0f8e2a6d.jsonl"]);
  });

  it("refuses log paths through a link, and removes nothing when one path is refused", async () => {
    const l = layout();
    const { account, run: folder } = claudeAccount(l);
    const outside = tempDir("review-outside-");
    mkdirSync(join(outside, "-x"));
    writeFileSync(join(outside, "-x", `${S1}.jsonl`), "keep");
    mkdirSync(join(l.root, "claude/linked"));
    symlinkSync(outside, join(l.root, "claude/linked/projects"));
    symlinkSync(join(outside, "-x"), join(account, "projects/-y"));
    symlinkSync(
      join(outside, "-x", `${S1}.jsonl`),
      join(account, "projects/-home-u-p", `${S2}.jsonl`),
    );
    for (const p of [
      join(l.root, "claude/linked/projects/-x"),
      join(l.root, "claude/linked/projects/-x", `${S1}.jsonl`),
      join(account, "projects/-y"),
      join(account, "projects/-y", `${S1}.jsonl`),
      join(account, "projects/-home-u-p", `${S2}.jsonl`),
    ]) {
      const r = await run(l, ["cleanup", folder, p]);
      expect([p, r.code]).toEqual([p, 125]);
      expect(r.stderr).toMatch(/^aio-review-run: cleanup: /);
    }
    expect(readFileSync(join(outside, "-x", `${S1}.jsonl`), "utf8")).toBe("keep");
    expect(existsSync(folder)).toBe(true);
    // A link at a session's leftover folder goes, never what it points at.
    mkdirSync(join(outside, "env"));
    rmSync(join(account, "session-env", S1), { recursive: true });
    symlinkSync(join(outside, "env"), join(account, "session-env", S1));
    expect((await run(l, ["cleanup", folder])).code).toBe(0);
    expect(existsSync(join(outside, "env"))).toBe(true);
    expect(existsSync(join(account, "session-env", S1))).toBe(false);
  });
});

describe("session-logs", () => {
  const S1 = "0f8e2a6c-1234-4abc-9def-0123456789a1";
  const S2 = "0f8e2a6c-1234-4abc-9def-0123456789a2";
  const T1 = Date.parse("2026-12-01T10:00:00Z");
  const T2 = Date.parse("2026-12-03T10:00:00Z");
  const T3 = Date.parse("2026-12-05T10:00:00Z");

  function touch(path: string, ms: number): void {
    utimesSync(path, new Date(ms), new Date(ms));
  }

  async function list(l: Layout): Promise<Array<Record<string, unknown>>> {
    const r = await run(l, ["session-logs"]);
    expect([r.code, r.stderr]).toEqual([0, ""]);
    return r.stdout
      .split("\n")
      .filter(Boolean)
      .map((s) => JSON.parse(s) as Record<string, unknown>);
  }

  it("lists each Claude project folder with its sessions, and when each last changed", async () => {
    const l = layout();
    const folder = join(l.root, "claude/personal/projects/-tmp-aio-1000-aio-tip-run1");
    mkdirSync(join(folder, S1, "subagents"), { recursive: true });
    writeFileSync(join(folder, `${S1}.jsonl`), "{}\n");
    writeFileSync(join(folder, `${S2}.jsonl`), "{}\n");
    touch(join(folder, `${S1}.jsonl`), T1);
    touch(join(folder, S1), T2);
    touch(join(folder, `${S2}.jsonl`), T3);
    touch(folder, T1);
    const empty = join(l.root, "claude/work/projects/-home-u-p");
    mkdirSync(join(empty, "memory"), { recursive: true });
    touch(join(empty, "memory"), T1);
    touch(empty, T1);
    const entries = await list(l);
    expect(entries).toEqual([
      {
        vendor: "claude",
        account: "personal",
        folder: "-tmp-aio-1000-aio-tip-run1",
        mtimeMs: T3,
        sessions: [
          { id: S1, mtimeMs: T2 },
          { id: S2, mtimeMs: T3 },
        ],
      },
      { vendor: "claude", account: "work", folder: "-home-u-p", mtimeMs: T1, sessions: [] },
    ]);
  });

  it("lists each Codex rollout with the working folder its first line names", async () => {
    const l = layout();
    const day = join(l.root, "codex/work/sessions/2026/12/07");
    mkdirSync(day, { recursive: true });
    const meta = (cwd: string) =>
      `${JSON.stringify({ type: "session_meta", payload: { id: S1, cwd, instructions: "x".repeat(200_000) } })}\n{"type":"event"}\n`;
    writeFileSync(join(day, "rollout-a.jsonl"), meta("/tmp/aio-1000/aio-tip-run1"));
    writeFileSync(join(day, "rollout-b.jsonl"), "not json\n");
    touch(join(day, "rollout-a.jsonl"), T1);
    touch(join(day, "rollout-b.jsonl"), T2);
    expect(await list(l)).toEqual([
      {
        vendor: "codex",
        account: "work",
        file: "2026/12/07/rollout-a.jsonl",
        cwd: "/tmp/aio-1000/aio-tip-run1",
        mtimeMs: T1,
      },
      {
        vendor: "codex",
        account: "work",
        file: "2026/12/07/rollout-b.jsonl",
        cwd: null,
        mtimeMs: T2,
      },
    ]);
  });

  it("leaves out links, odd names, and what isn't a log", async () => {
    const l = layout();
    const outside = tempDir("review-outside-");
    mkdirSync(join(outside, "-x"));
    writeFileSync(join(outside, "-x", `${S1}.jsonl`), "{}\n");
    writeFileSync(join(outside, "rollout-z.jsonl"), "{}\n");
    const projects = join(l.root, "claude/personal/projects");
    mkdirSync(join(projects, "-real"), { recursive: true });
    symlinkSync(join(outside, "-x"), join(projects, "-linked"));
    symlinkSync(join(outside, "-x", `${S1}.jsonl`), join(projects, "-real", `${S1}.jsonl`));
    writeFileSync(join(projects, "-real", "notes.txt"), "x");
    mkdirSync(join(projects, "not-encoded"));
    mkdirSync(join(l.root, "claude/linked"));
    symlinkSync(outside, join(l.root, "claude/linked/projects"));
    symlinkSync(join(l.root, "claude/personal"), join(l.root, "claude/alias"));
    const day = join(l.root, "codex/work/sessions/2026/12/07");
    mkdirSync(day, { recursive: true });
    symlinkSync(join(outside, "rollout-z.jsonl"), join(day, "rollout-z.jsonl"));
    writeFileSync(join(day, "other.jsonl"), "{}\n");
    symlinkSync(join(l.root, "codex/work/sessions/2026"), join(l.root, "codex/work/sessions/2027"));
    const entries = await list(l);
    expect(entries.map((e) => [e.account, e.folder ?? e.file, e.sessions])).toEqual([
      ["personal", "-real", []],
    ]);
  });
});

describe("session-usage", () => {
  const SESSION = "0f8e2a6c-1234-4abc-9def-0123456789ab";

  function transcriptLine(id: string, output: number, text = "secret words"): string {
    return JSON.stringify({
      type: "assistant",
      message: {
        id,
        model: "claude-example",
        content: [{ type: "text", text }],
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 2,
          cache_read_input_tokens: 3,
          output_tokens: output,
          service_tier: "standard",
        },
      },
    });
  }

  it("prints only the usage of the session's transcripts and its subagents", async () => {
    const l = layout();
    const folder = join(l.root, "claude/personal/projects/-tmp-aio-1000-aio-tip-run1");
    mkdirSync(join(folder, SESSION, "subagents"), { recursive: true });
    writeFileSync(
      join(folder, `${SESSION}.jsonl`),
      [JSON.stringify({ type: "user", message: { content: "hi" } }), transcriptLine("m1", 5)].join(
        "\n",
      ),
    );
    writeFileSync(join(folder, SESSION, "subagents", "agent-1.jsonl"), transcriptLine("m2", 7));
    const r = await run(l, ["session-usage", "claude", "personal", SESSION]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("secret words");
    const lines = r.stdout
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    expect(lines).toEqual([
      {
        type: "assistant",
        message: {
          id: "m1",
          model: "claude-example",
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 2,
            cache_read_input_tokens: 3,
            output_tokens: 5,
          },
        },
      },
      {
        type: "assistant",
        message: {
          id: "m2",
          model: "claude-example",
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 2,
            cache_read_input_tokens: 3,
            output_tokens: 7,
          },
        },
      },
    ]);
  });

  it("skips a transcript that is a link and prints nothing for an unknown account", async () => {
    const l = layout();
    const folder = join(l.root, "claude/personal/projects/-x");
    mkdirSync(folder, { recursive: true });
    const elsewhere = join(tempDir("review-target-"), "t.jsonl");
    writeFileSync(elsewhere, transcriptLine("m9", 1));
    symlinkSync(elsewhere, join(folder, `${SESSION}.jsonl`));
    const r = await run(l, ["session-usage", "claude", "personal", SESSION]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect((await run(l, ["session-usage", "claude", "nobody", SESSION])).stdout).toBe("");
  });
});

describe("clone", () => {
  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).trim();
  }

  it("makes a checkout of the snapshot with its head as HEAD", async () => {
    const l = layout();
    const repo = tempDir("review-repo-");
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a.txt"), "one\n");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "one");
    const head = git(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, "a.txt"), "two\n");
    git(repo, "commit", "-q", "-am", "snapshot");
    const snapshot = git(repo, "rev-parse", "HEAD");
    const dest = join(l.root, "runs/run1/checkouts/script-F1");
    const r = await run(l, ["clone", join(repo, ".git"), snapshot, head, dest]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("two\n");
    expect(git(dest, "rev-parse", "HEAD")).toBe(head);
    expect(git(dest, "status", "--porcelain")).toBe("M a.txt");
    expect(statSync(join(l.root, "runs/run1")).mode & 0o777).toBe(0o755);
  });

  it("refuses a destination that exists and a source reached through a link", async () => {
    const l = layout();
    const repo = tempDir("review-repo-");
    git(repo, "init", "-q");
    const c = "a".repeat(40);
    const dest = join(l.root, "runs/run1/checkouts/x");
    mkdirSync(dest, { recursive: true });
    expect((await run(l, ["clone", join(repo, ".git"), c, c, dest])).code).toBe(125);
    symlinkSync(repo, `${repo}-link`);
    const other = join(l.root, "runs/run1/checkouts/y");
    expect((await run(l, ["clone", `${repo}-link/.git`, c, c, other])).code).toBe(125);
  });

  it("removes a partial checkout when git fails", async () => {
    const l = layout();
    const repo = tempDir("review-repo-");
    git(repo, "init", "-q");
    const dest = join(l.root, "runs/run1/checkouts/z");
    const r = await run(l, ["clone", join(repo, ".git"), "c".repeat(40), "c".repeat(40), dest]);
    expect(r.code).not.toBe(0);
    expect(r.code).not.toBe(125);
    expect(existsSync(dest)).toBe(false);
  });
});

describe("the image build's call check", () => {
  it("passes the Dockerfile's request through the launcher and leaves nothing behind", async () => {
    const dockerfile = readFileSync(
      fileURLToPath(new URL("../../../../image/Dockerfile", import.meta.url)),
      "utf8",
    );
    const m = /printf '%s\\n%s' '(\{"v":1,[^']*\})' 'review-call-ok'/.exec(dockerfile);
    if (!m) throw new Error("the Dockerfile has no launcher call check");
    const l = layout();
    // The image runs it in /var/lib/aio-review; here the volume is a temporary folder.
    const request = { ...JSON.parse(m[1] as string), cwd: l.root };
    const r = await run(l, ["call"], `${JSON.stringify(request)}\nreview-call-ok`);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("review-call-ok");
    expect(readdirSync(join(l.root, "calls"))).toEqual([]);
    expect(readdirSync(join(l.root, "tmp"))).toEqual([]);
  });
});

describe("the production entry point", () => {
  const MAIN = fileURLToPath(new URL("../../dist/review-run-main.js", import.meta.url));

  it("refuses to run as a user that isn't the review user, whatever its environment says", async () => {
    const child = spawn(process.execPath, [MAIN, "probe"], {
      env: { ...process.env, SUDO_UID: "1000", SUDO_USER: "dev" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(code).toBe(125);
    expect(out).toBe("");
    expect(err).toBe(`aio-review-run: The launcher runs only as aio-review, not as uid ${uid}.\n`);
  });
});
