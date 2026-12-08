// The review launcher's request and argument checks. The launcher runs as
// the review user on a request from the container user, so every field it
// takes must match a strict shape before it acts on it.
import { describe, expect, it } from "vitest";
import {
  parseCallRequest,
  parseCleanupArgs,
  parseCloneArgs,
  parseKillArgs,
  parseSessionUsageArgs,
} from "../../src/review-run/request.js";
import type { ReviewPaths } from "../../src/review-run/paths.js";

const CALL_ID = "01JF0000000000000000000000";
const COMMIT = "a".repeat(40);
const HEAD = "b".repeat(40);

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

function claude(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    callId: CALL_ID,
    kind: "claude",
    argv: ["-p", "--output-format", "stream-json"],
    cwd: "/tmp/aio-1000/aio-tip-run1",
    account: "claude/personal",
    env: { PYTHONDONTWRITEBYTECODE: "1", ANTHROPIC_MODEL: "claude-example" },
    secrets: { oauthToken: "SYNTHETIC_token" },
    files: { "mcp.json": "{}" },
    timeoutMs: 1_800_000,
    nproc: 512,
    ...extra,
  };
}

function line(value: unknown): string {
  return JSON.stringify(value);
}

function refusal(header: string): string {
  const result = parseCallRequest(header);
  if (result.ok) throw new Error("expected a refusal");
  return result.error;
}

describe("parseCallRequest", () => {
  it("accepts a well-formed Claude request", () => {
    const result = parseCallRequest(line(claude()));
    expect(result).toEqual({
      ok: true,
      request: {
        callId: CALL_ID,
        kind: "claude",
        argv: ["-p", "--output-format", "stream-json"],
        cwd: "/tmp/aio-1000/aio-tip-run1",
        account: "personal",
        env: { PYTHONDONTWRITEBYTECODE: "1", ANTHROPIC_MODEL: "claude-example" },
        secrets: { oauthToken: "SYNTHETIC_token" },
        files: { "mcp.json": "{}" },
        vendorFiles: {},
        timeoutMs: 1_800_000,
        nproc: 512,
      },
    });
  });

  it("fills the defaults for a minimal command request", () => {
    const result = parseCallRequest(
      line({ v: 1, callId: CALL_ID, kind: "command", argv: ["node", "repro.mjs"], cwd: "/srv" }),
    );
    expect(result).toEqual({
      ok: true,
      request: {
        callId: CALL_ID,
        kind: "command",
        argv: ["node", "repro.mjs"],
        cwd: "/srv",
        env: {},
        secrets: {},
        files: {},
        vendorFiles: {},
        timeoutMs: 1_800_000,
        nproc: 512,
      },
    });
  });

  it("refuses text that isn't one JSON object", () => {
    expect(refusal("not json")).toMatch(/JSON/);
    expect(refusal("[]")).toMatch(/object/);
  });

  it("refuses an unknown version, field, or kind", () => {
    expect(refusal(line(claude({ v: 2 })))).toMatch(/v/);
    expect(refusal(line(claude({ program: "/bin/sh" })))).toMatch(/program/);
    expect(refusal(line(claude({ kind: "copilot", account: "copilot/a" })))).toMatch(/kind/);
  });

  it("refuses a call ID that isn't a ULID", () => {
    for (const callId of ["../x", "01jf0000000000000000000000", "01JF000000000000000000000U", ""]) {
      expect(refusal(line(claude({ callId })))).toMatch(/callId/);
    }
  });

  it("refuses a relative, unnormalized, or NUL-bearing working folder", () => {
    for (const cwd of ["tmp/x", "/tmp/../etc", "/tmp/./x", "/tmp//x", "/tmp/x/", "/tmp/\0x"]) {
      expect(refusal(line(claude({ cwd })))).toMatch(/cwd/);
    }
  });

  it("refuses an account of another vendor or with a path in its name", () => {
    expect(refusal(line(claude({ account: "codex/personal" })))).toMatch(/account/);
    for (const account of ["claude/../x", "claude/.hidden", "claude/a/b", "claude/", "personal"]) {
      expect(refusal(line(claude({ account })))).toMatch(/account/);
    }
  });

  it("requires an account for a vendor call and refuses one for a command", () => {
    const noAccount = claude();
    delete noAccount.account;
    expect(refusal(line(noAccount))).toMatch(/account/);
    expect(
      refusal(
        line({
          v: 1,
          callId: CALL_ID,
          kind: "command",
          argv: ["true"],
          cwd: "/",
          account: "claude/personal",
        }),
      ),
    ).toMatch(/account/);
  });

  it("refuses an argument with a NUL byte and a command without a program", () => {
    expect(refusal(line(claude({ argv: ["-p", "a\0b"] })))).toMatch(/argv/);
    expect(refusal(line({ v: 1, callId: CALL_ID, kind: "command", argv: [], cwd: "/" }))).toMatch(
      /argv/,
    );
  });

  it("refuses a relative program path for a command, and takes a bare name or an absolute path", () => {
    const command = (program: string) =>
      parseCallRequest(line({ v: 1, callId: CALL_ID, kind: "command", argv: [program], cwd: "/" }));
    expect(command("bash").ok).toBe(true);
    expect(command("/usr/bin/bash").ok).toBe(true);
    expect(command("./run.sh").ok).toBe(false);
    expect(command("bin/run").ok).toBe(false);
  });

  it("refuses variables outside the allowlist", () => {
    for (const name of [
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "NODE_OPTIONS",
      "BASH_ENV",
      "ENV",
      "GIT_DIR",
      "GIT_CONFIG_GLOBAL",
      "PATH",
      "HOME",
      "TMPDIR",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "OPENAI_MODEL",
      "CODEX_HOME",
      "AIO_ENGINE_TOKEN_FILE",
      "lower",
    ]) {
      expect(refusal(line(claude({ env: { [name]: "x" } }))), name).toMatch(new RegExp(name));
    }
  });

  it("takes each vendor's own model settings and the shared names", () => {
    const codex = parseCallRequest(
      line({
        v: 1,
        callId: CALL_ID,
        kind: "codex",
        argv: ["exec"],
        cwd: "/",
        account: "codex/work",
        env: { OPENAI_BASE_URL: "https://api.example.com", CODEX_SANDBOX: "x", LANG: "C.UTF-8" },
        secrets: { codexAuth: { tokens: { access_token: "SYNTHETIC" } } },
      }),
    );
    expect(codex.ok).toBe(true);
    const command = parseCallRequest(
      line({
        v: 1,
        callId: CALL_ID,
        kind: "command",
        argv: ["true"],
        cwd: "/",
        env: { ANTHROPIC_MODEL: "x" },
      }),
    );
    expect(command.ok).toBe(false);
  });

  it("refuses secrets that don't belong to the call's kind", () => {
    expect(refusal(line(claude({ secrets: {} })))).toMatch(/secrets/);
    expect(
      refusal(line(claude({ secrets: { oauthToken: "SYNTHETIC", apiKey: "SYNTHETIC" } }))),
    ).toMatch(/secrets/);
    expect(refusal(line(claude({ secrets: { codexAuth: {} } })))).toMatch(/secrets/);
    expect(refusal(line(claude({ secrets: { oauthToken: "a\nb" } })))).toMatch(/secrets/);
    expect(
      refusal(
        line({
          v: 1,
          callId: CALL_ID,
          kind: "command",
          argv: ["true"],
          cwd: "/",
          secrets: { apiKey: "SYNTHETIC" },
        }),
      ),
    ).toMatch(/secrets/);
  });

  it("refuses file names that aren't plain names", () => {
    for (const name of ["../x", ".hidden", "a/b", "", "x".repeat(65)]) {
      expect(refusal(line(claude({ files: { [name]: "" } })))).toMatch(/files/);
    }
  });

  it("takes only the vendor's own configuration file", () => {
    expect(parseCallRequest(line(claude({ vendorFiles: { "settings.json": "{}" } }))).ok).toBe(
      true,
    );
    expect(refusal(line(claude({ vendorFiles: { "config.toml": "" } })))).toMatch(/vendorFiles/);
    expect(refusal(line(claude({ vendorFiles: { ".credentials.json": "{}" } })))).toMatch(
      /vendorFiles/,
    );
  });

  it("refuses a time limit or process limit out of range", () => {
    expect(refusal(line(claude({ timeoutMs: 10 })))).toMatch(/timeoutMs/);
    expect(refusal(line(claude({ timeoutMs: 1.5e9 })))).toMatch(/timeoutMs/);
    expect(refusal(line(claude({ nproc: 1 })))).toMatch(/nproc/);
    expect(refusal(line(claude({ nproc: 1e6 })))).toMatch(/nproc/);
    expect(refusal(line(claude({ nproc: 64.5 })))).toMatch(/nproc/);
  });
});

describe("parseKillArgs", () => {
  it("takes one call ID", () => {
    expect(parseKillArgs([CALL_ID])).toEqual({ ok: true, value: { callId: CALL_ID } });
    expect(parseKillArgs([]).ok).toBe(false);
    expect(parseKillArgs([CALL_ID, CALL_ID]).ok).toBe(false);
    expect(parseKillArgs(["../../etc/passwd"]).ok).toBe(false);
  });
});

describe("parseSessionUsageArgs", () => {
  const id = "0f8e2a6c-1234-4abc-9def-0123456789ab";

  it("takes a Claude account name and a session ID", () => {
    expect(parseSessionUsageArgs(["claude", "personal", id])).toEqual({
      ok: true,
      value: { vendor: "claude", account: "personal", sessionId: id },
    });
  });

  it("refuses Codex, whose rollouts the engine reads itself, and malformed names", () => {
    expect(parseSessionUsageArgs(["codex", "personal", id]).ok).toBe(false);
    expect(parseSessionUsageArgs(["claude", "../x", id]).ok).toBe(false);
    expect(parseSessionUsageArgs(["claude", "personal", "../x"]).ok).toBe(false);
    expect(parseSessionUsageArgs(["claude", "personal"]).ok).toBe(false);
  });
});

describe("parseCleanupArgs", () => {
  const SESSION = "0f8e2a6c-1234-4abc-9def-0123456789ab";
  const folder = "-tmp-aio-1000-aio-tip-01JREVIEWRUN00000000000001";

  it("takes a run folder or a path inside one", () => {
    for (const p of ["/var/lib/aio-review/runs/run1", "/var/lib/aio-review/runs/run1/scratch/F1"]) {
      expect(parseCleanupArgs([p], paths)).toEqual({
        ok: true,
        value: { targets: [{ kind: "run", path: p }] },
      });
    }
  });

  it("takes Claude project folders, Claude session logs, and Codex rollouts, several at once", () => {
    const projects = "/var/lib/aio-review/claude/personal/projects";
    const rollout =
      "/var/lib/aio-review/codex/work/sessions/2026/12/07/rollout-2026-12-07T10-00-00-0f8e2a6c.jsonl";
    expect(
      parseCleanupArgs(
        [`${projects}/${folder}`, `${projects}/-home-u-p/${SESSION}.jsonl`, rollout],
        paths,
      ),
    ).toEqual({
      ok: true,
      value: {
        targets: [
          { kind: "claude-folder", path: `${projects}/${folder}`, account: "personal", folder },
          {
            kind: "claude-session",
            path: `${projects}/-home-u-p/${SESSION}.jsonl`,
            account: "personal",
            folder: "-home-u-p",
            sessionId: SESSION,
          },
          { kind: "codex-rollout", path: rollout, account: "work" },
        ],
      },
    });
  });

  it("refuses any other path under the vendor folders", () => {
    const claude = "/var/lib/aio-review/claude/personal";
    for (const p of [
      `${claude}/projects`,
      `${claude}/settings.json`,
      `${claude}/.credentials.json`,
      `${claude}/projects/..`,
      `${claude}/projects/-x/../../settings.json`,
      `${claude}/projects/x`,
      `${claude}/projects/-x/memory`,
      `${claude}/projects/-x/${SESSION}`,
      `${claude}/projects/-x/../${SESSION}.jsonl`,
      `/var/lib/aio-review/claude/.hidden/projects/-x`,
      "/var/lib/aio-review/codex/work/auth.json",
      "/var/lib/aio-review/codex/work/config.toml",
      "/var/lib/aio-review/codex/work/sessions/2026/12/07",
      "/var/lib/aio-review/codex/work/sessions/2026/12/07/other.jsonl",
      "/var/lib/aio-review/codex/work/sessions/26/12/07/rollout-x.jsonl",
      "/var/lib/aio-review/codex/claude/sessions/2026/12/07/rollout-x.jsonl/x",
    ]) {
      expect(parseCleanupArgs([p], paths).ok, p).toBe(false);
    }
  });

  it("refuses the whole list when one path is wrong, and an empty list", () => {
    expect(parseCleanupArgs(["/var/lib/aio-review/runs/run1", "/etc"], paths).ok).toBe(false);
    expect(parseCleanupArgs([], paths).ok).toBe(false);
  });

  it("refuses the runs folder itself and anything outside it", () => {
    for (const p of [
      "/var/lib/aio-review/runs",
      "/var/lib/aio-review/runs/",
      "/var/lib/aio-review/home",
      "/var/lib/aio-review/runs/../home",
      "/var/lib/aio-review/runs/run1/..",
      "/var/lib/aio-review/runs/./run1",
      "/var/lib/aio-review/runsx/run1",
      "runs/run1",
      "/",
    ]) {
      expect(parseCleanupArgs([p], paths).ok, p).toBe(false);
    }
  });
});

describe("parseCloneArgs", () => {
  const dest = "/var/lib/aio-review/runs/run1/checkouts/script-F1";

  it("takes a source, two commits, and a checkout path under a run", () => {
    expect(parseCloneArgs(["/home/u/Bin/p/.git", COMMIT, HEAD, dest], paths)).toEqual({
      ok: true,
      value: { source: "/home/u/Bin/p/.git", commit: COMMIT, head: HEAD, dest, run: "run1" },
    });
  });

  it("refuses short or uppercase commits", () => {
    expect(parseCloneArgs(["/p/.git", "abc123", HEAD, dest], paths).ok).toBe(false);
    expect(parseCloneArgs(["/p/.git", COMMIT, HEAD.toUpperCase(), dest], paths).ok).toBe(false);
  });

  it("refuses a relative source and a destination outside a run's checkouts", () => {
    expect(parseCloneArgs(["p/.git", COMMIT, HEAD, dest], paths).ok).toBe(false);
    expect(parseCloneArgs(["/p/../q/.git", COMMIT, HEAD, dest], paths).ok).toBe(false);
    for (const bad of [
      "/var/lib/aio-review/runs/run1/scratch/x",
      "/var/lib/aio-review/runs/run1/checkouts",
      "/var/lib/aio-review/runs/run1/checkouts/a/b",
      "/var/lib/aio-review/runs/../checkouts/x",
      "/tmp/x",
    ]) {
      expect(parseCloneArgs(["/p/.git", COMMIT, HEAD, bad], paths).ok, bad).toBe(false);
    }
  });
});
