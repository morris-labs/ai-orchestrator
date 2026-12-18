import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CEILINGS, UsageSampleSchema } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CodexAdapter,
  CodexStreamParser,
  codexRateLimitSamples,
  codexSubagentTokens,
  findRolloutFile,
  reviewRolloutReader,
} from "../../src/adapters/codex.js";
import { parseStructuredText, VendorFindingsOutputSchema } from "../../src/adapters/output.js";
import type { CliRequest } from "../../src/adapters/types.js";
import { fixture, lines } from "./helpers.js";
import { tempDir } from "../tmp.js";

function parse(name: string) {
  const parser = new CodexStreamParser();
  for (const line of lines(fixture(name))) parser.push(line);
  return parser.summary();
}

const base: CliRequest<unknown> = {
  prompt: "p",
  cwd: "/w",
  tools: "read-only",
  timeoutMs: 1,
  outputSchema: z.object({}),
};

describe("CodexStreamParser", () => {
  it("reads the thread, tokens, and last agent message", () => {
    const s = parse("codex-review.jsonl");
    expect(s.threadId).toBe("0199a213-81c0-7800-8aa1-bbab2a035a53");
    expect(s.tokens).toEqual({
      input: 24763,
      output: 122,
      fresh: 315,
      cacheWrite: 0,
      cacheRead: 24448,
    });
    expect(s.errors).toEqual([]);
    expect(s.turnsCompleted).toBe(1);
    const output = parseStructuredText("codex", VendorFindingsOutputSchema, s.lastMessage!, "");
    expect(output.findings[0]).toMatchObject({
      severity: "P1",
      lines: [120, 134],
      verdict: "pending",
    });
  });

  it("reports only the change since the totals from before the call", () => {
    const parser = new CodexStreamParser({ input: 5000, output: 300, cached: 1000 });
    parser.push(
      JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 6200, cached_input_tokens: 1500, output_tokens: 380 },
      }),
    );
    expect(parser.summary().tokens).toEqual({
      input: 1200,
      output: 80,
      fresh: 700,
      cacheWrite: 0,
      cacheRead: 500,
    });
  });

  it("leaves out the token breakdown when a turn omits cached_input_tokens", () => {
    const parser = new CodexStreamParser();
    parser.push(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1000, output_tokens: 10 } }),
    );
    expect(parser.summary().tokens).toEqual({ input: 1000, output: 10 });
  });

  it("collects turn.failed messages", () => {
    const s = parse("codex-usage-limit.jsonl");
    expect(s.errors).toEqual(["You’ve hit your usage limit. Try again at 3:15 PM."]);
    expect(s.lastMessage).toBeNull();
  });

  it("collects failed and declined commands as tool errors", () => {
    const parser = new CodexStreamParser();
    const item = (status: string, output: string) =>
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "i",
          type: "command_execution",
          command: "bash -lc 'python3 -c 1'",
          aggregated_output: output,
          exit_code: 1,
          status,
        },
      });
    parser.push(item("failed", "bwrap: No permissions to create a new namespace"));
    parser.push(item("completed", "ok"));
    parser.push(item("declined", ""));
    expect(parser.summary().toolErrors).toEqual([
      "bash -lc 'python3 -c 1': bwrap: No permissions to create a new namespace",
      "bash -lc 'python3 -c 1': declined",
    ]);
  });
});

describe("CodexStreamParser MCP tool calls", () => {
  it("collects failed MCP tool calls, such as a refused bus call, as tool errors", () => {
    const parser = new CodexStreamParser();
    const item = (status: string, extra: Record<string, unknown>) =>
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "i",
          type: "mcp_tool_call",
          server: "aio_team",
          tool: "send_message",
          status,
          ...extra,
        },
      });
    parser.push(
      item("failed", {
        error: { message: "MCP tool call requires approval, but approval policy is never" },
      }),
    );
    parser.push(item("completed", { result: { content: [] } }));
    expect(parser.summary().toolErrors).toEqual([
      "aio_team.send_message: MCP tool call requires approval, but approval policy is never",
    ]);
  });
});

describe("codexRateLimitSamples", () => {
  it("reads the newest token_count rate limits", () => {
    const samples = codexRateLimitSamples(
      fixture("codex-rollout.jsonl"),
      "user@example.com",
      DEFAULT_CEILINGS.codex,
    );
    expect(samples).toEqual([
      expect.objectContaining({
        window: "5h",
        utilization: 0.145,
        resetAt: "2026-10-28T07:00:00.000Z",
        sampleSource: "codex_session",
      }),
      expect.objectContaining({ window: "7d", utilization: 0.41 }),
    ]);
    for (const s of samples) UsageSampleSchema.parse(s);
  });

  it("returns nothing without rate limits", () => {
    expect(
      codexRateLimitSamples(
        '{"payload":{"type":"token_count","rate_limits":null}}',
        "a",
        DEFAULT_CEILINGS.codex,
      ),
    ).toEqual([]);
  });
});

describe("findRolloutFile", () => {
  it("finds the thread's rollout in the newest day directories", () => {
    const sessions = tempDir("aio-codex-sessions-");
    const day = join(sessions, "2026", "10", "28");
    mkdirSync(day, { recursive: true });
    mkdirSync(join(sessions, "2026", "10", "27"), { recursive: true });
    writeFileSync(join(day, "rollout-2026-10-28T09-00-00-abc.jsonl"), "");
    expect(findRolloutFile(sessions, "abc")).toBe(
      join(day, "rollout-2026-10-28T09-00-00-abc.jsonl"),
    );
    expect(findRolloutFile(sessions, "zzz")).toBeNull();
    expect(findRolloutFile(join(sessions, "missing"), "abc")).toBeNull();
  });
});

describe("CodexAdapter.buildArgs", () => {
  const adapter = new CodexAdapter();
  const ownSandbox = new CodexAdapter({ sandbox: "codex" });

  it("gives a prose answer no output schema", () => {
    const args = adapter.buildArgs({ ...base, textAnswer: true }, "/s.json");
    expect(args).not.toContain("--output-schema");
    expect(args).toContain("--json");
  });

  it("builds an exec with the prompt on stdin and the container as the sandbox", () => {
    const args = adapter.buildArgs({ ...base, model: "gpt-5.3-codex", effort: "high" }, "/s.json");
    expect(args).toEqual([
      "exec",
      "--sandbox",
      "danger-full-access",
      "--json",
      "--skip-git-repo-check",
      "--output-schema",
      "/s.json",
      "--model",
      "gpt-5.3-codex",
      "-c",
      'model_reasoning_effort="high"',
      "-",
    ]);
    expect(adapter.buildArgs({ ...base, tools: "write" }, "/s")).toContain("danger-full-access");
    expect(adapter.buildArgs({ ...base, tools: "write" }, "/s")).not.toContain(
      "--dangerously-bypass-approvals-and-sandbox",
    );
  });

  it("attaches the team chat bus on a first call and on a resume, with approval and a token variable", () => {
    const team = {
      server: "aio_team",
      url: "http://127.0.0.1:41000/mcp",
      token: "secret-token-value",
      tools: ["send_message"],
    };
    const overrides = [
      "-c",
      'mcp_servers.aio_team.url="http://127.0.0.1:41000/mcp"',
      "-c",
      'mcp_servers.aio_team.bearer_token_env_var="AIO_TEAM_TOKEN"',
      "-c",
      'mcp_servers.aio_team.default_tools_approval_mode="approve"',
    ];
    const first = adapter.buildArgs({ ...base, team }, "/s.json");
    const resumed = adapter.buildArgs({ ...base, team, sessionId: "thread-1" }, "/s.json");
    for (const args of [first, resumed]) {
      expect(args.join(" ")).toContain(overrides.join(" "));
      expect(args.at(-1)).toBe("-");
      expect(args.join(" ")).not.toContain("secret-token-value");
    }
    expect(resumed.slice(0, 5)).toEqual([
      "exec",
      "--sandbox",
      "danger-full-access",
      "resume",
      "thread-1",
    ]);
    expect(adapter.buildArgs(base, "/s.json").join(" ")).not.toContain("mcp_servers");
  });

  it("runs a read-only call with a scratch directory in that directory", () => {
    const request = { ...base, scratchDir: "/runs/r1/scratch/F-1" };
    expect(adapter.buildArgs(request, "/s.json").slice(0, 3)).toEqual([
      "exec",
      "--sandbox",
      "danger-full-access",
    ]);
    expect(adapter.buildArgs(request, "/s.json")).not.toContain(
      "sandbox_workspace_write.exclude_slash_tmp=true",
    );
    expect(adapter.workingDir(request)).toBe("/runs/r1/scratch/F-1");
    expect(adapter.workingDir(base)).toBe("/w");
    expect(adapter.workingDir({ ...base, tools: "write", scratchDir: "/x" })).toBe("/w");
  });

  it("uses Codex's own sandbox when asked", () => {
    expect(ownSandbox.buildArgs(base, "/s").slice(0, 3)).toEqual([
      "exec",
      "--sandbox",
      "read-only",
    ]);
    expect(ownSandbox.buildArgs({ ...base, tools: "write" }, "/s")).toContain("workspace-write");
    const scratch = ownSandbox.buildArgs({ ...base, scratchDir: "/runs/r1/scratch/F-1" }, "/s");
    expect(scratch.slice(0, 3)).toEqual(["exec", "--sandbox", "workspace-write"]);
    expect(scratch).toContain("sandbox_workspace_write.exclude_slash_tmp=true");
  });

  it("puts --sandbox before resume", () => {
    const args = adapter.buildArgs({ ...base, sessionId: "t1" }, "/s.json");
    expect(args.slice(0, 5)).toEqual(["exec", "--sandbox", "danger-full-access", "resume", "t1"]);
    expect(args.at(-1)).toBe("-");
    expect(args).not.toContain("--full-auto");
  });
});

describe("codexSubagentTokens", () => {
  const meta = (id: string, parent: string) =>
    JSON.stringify({
      timestamp: "2026-11-27T17:00:00.000Z",
      type: "session_meta",
      payload: { id, parent_thread_id: parent, thread_source: "subagent" },
    });
  const count = (at: string, input: number, cached: number, output: number) =>
    JSON.stringify({
      timestamp: at,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: output,
          },
        },
      },
    });

  it("adds the parent's subagents and theirs, only for the part after the call started", () => {
    const sessions = tempDir("aio-codex-sessions-");
    const day = join(sessions, "2026", "11", "27");
    mkdirSync(day, { recursive: true });
    const since = Date.parse("2026-11-27T17:10:00.000Z");
    const file = (id: string, body: string[]) =>
      writeFileSync(join(day, `rollout-2026-11-27T17-00-00-${id}.jsonl`), `${body.join("\n")}\n`);
    // A subagent that an earlier call spawned and this call used again.
    file("sub-a", [
      meta("sub-a", "parent"),
      count("2026-11-27T17:05:00.000Z", 1000, 800, 10),
      count("2026-11-27T17:11:00.000Z", 3000, 2000, 30),
    ]);
    // Its own subagent, spawned during this call.
    file("sub-b", [meta("sub-b", "sub-a"), count("2026-11-27T17:12:00.000Z", 500, 100, 5)]);
    // Another thread's subagent.
    file("sub-c", [meta("sub-c", "other"), count("2026-11-27T17:12:00.000Z", 9000, 0, 9)]);

    expect(codexSubagentTokens(sessions, "parent", since)).toEqual({
      input: 2500,
      output: 25,
      fresh: 2500 - 1300,
      cacheWrite: 0,
      cacheRead: 1300,
    });
    expect(codexSubagentTokens(sessions, "nobody", since)).toBeUndefined();
  });
});

describe("reviewRolloutReader", () => {
  /** A fake review volume with one Codex account's sessions folder. */
  function reviewVolume() {
    const root = tempDir("aio-review-rollouts-");
    const sessions = join(root, "codex", "personal", "sessions");
    const day = join(sessions, "2026", "12", "07");
    mkdirSync(day, { recursive: true });
    return { root, sessions, day };
  }
  const uid = process.getuid?.() ?? 0;

  it("reads a rollout the review user owns under the volume", () => {
    const { root, sessions, day } = reviewVolume();
    writeFileSync(join(day, "rollout-2026-12-07T10-00-00-t1.jsonl"), '{"ok":1}\n');
    const read = reviewRolloutReader(root, uid);

    const file = findRolloutFile(sessions, "t1");

    expect(file).not.toBeNull();
    expect(read(file as string)).toBe('{"ok":1}\n');
  });

  it("refuses a planted link, even one that points at a readable file", () => {
    const { root, sessions, day } = reviewVolume();
    const outside = join(tempDir("aio-engine-secret-"), "engine.token");
    writeFileSync(outside, "engine-token-value-0000\n");
    symlinkSync(outside, join(day, "rollout-2026-12-07T10-00-00-t2.jsonl"));
    const inside = join(day, "target.jsonl");
    writeFileSync(inside, "{}\n");
    symlinkSync(inside, join(day, "rollout-2026-12-07T10-00-00-t3.jsonl"));
    const read = reviewRolloutReader(root, uid);

    expect(read(findRolloutFile(sessions, "t2") as string)).toBeNull();
    expect(read(findRolloutFile(sessions, "t3") as string)).toBeNull();
  });

  it("refuses a folder link that leaves the volume", () => {
    const { root, sessions } = reviewVolume();
    const elsewhere = tempDir("aio-elsewhere-");
    writeFileSync(join(elsewhere, "rollout-2026-12-08T10-00-00-t4.jsonl"), "{}\n");
    symlinkSync(elsewhere, join(sessions, "2026", "12", "08"));
    const read = reviewRolloutReader(root, uid);

    const file = findRolloutFile(sessions, "t4");

    expect(file).not.toBeNull();
    expect(read(file as string)).toBeNull();
  });

  it("refuses a file of another owner and one over the size cap", () => {
    const { root, day } = reviewVolume();
    const file = join(day, "rollout-2026-12-07T10-00-00-t5.jsonl");
    writeFileSync(file, "x".repeat(100));

    expect(reviewRolloutReader(root, uid + 1)(file)).toBeNull();
    expect(reviewRolloutReader(root, uid, 10)(file)).toBeNull();
    expect(reviewRolloutReader(root, uid, 100)(file)).toBe("x".repeat(100));
  });

  it("feeds subagent token counts through the same checks", () => {
    const { root, sessions, day } = reviewVolume();
    const meta = JSON.stringify({
      type: "session_meta",
      payload: { id: "sub", parent_thread_id: "parent", thread_source: "subagent" },
    });
    const count = JSON.stringify({
      timestamp: "2026-12-07T10:05:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 40, cached_input_tokens: 0, output_tokens: 4 } },
      },
    });
    const outside = join(tempDir("aio-elsewhere-"), "planted.jsonl");
    writeFileSync(outside, `${meta}\n${count}\n`);
    symlinkSync(outside, join(day, "rollout-2026-12-07T10-00-00-sub.jsonl"));
    const read = reviewRolloutReader(root, uid);

    expect(codexSubagentTokens(sessions, "parent", 0)).toMatchObject({ input: 40 });
    expect(codexSubagentTokens(sessions, "parent", 0, read)).toBeUndefined();
  });
});

describe("CodexAdapter with a confined call", () => {
  it("refuses it: the CLI can't keep the agent from reading outside its folder", () => {
    const adapter = new CodexAdapter();
    expect(() => adapter.buildArgs({ ...base, tools: "confined" }, "/s.json")).toThrow(
      /can't confine/,
    );
  });
});
