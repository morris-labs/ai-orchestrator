import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CEILINGS, UsageSampleSchema } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ClaudeAdapter,
  claudeMcpConfig,
  ClaudeStreamParser,
  claudeAccount,
  claudeTokens,
} from "../../src/adapters/claude.js";
import { VendorFindingsOutputSchema } from "../../src/adapters/output.js";
import type { AdapterError } from "../../src/adapters/types.js";
import { type CliRequest } from "../../src/adapters/types.js";
import { fixture, lines } from "./helpers.js";
import { tempDir } from "../tmp.js";

const ceiling = DEFAULT_CEILINGS.claude;
const adapter = new ClaudeAdapter({ account: "user@example.com", bare: false });

function req<T>(
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  extra: Partial<CliRequest<T>> = {},
): CliRequest<T> {
  return {
    prompt: "p",
    cwd: "/work",
    tools: "read-only",
    timeoutMs: 1000,
    outputSchema: schema,
    ...extra,
  };
}

function replay(name: string) {
  const parser = new ClaudeStreamParser("user@example.com", ceiling);
  const raw = fixture(name);
  for (const line of lines(raw)) parser.push(line);
  return { summary: parser.summary(), raw };
}

describe("ClaudeStreamParser on sample output", () => {
  it("reads the session, model, and both rate-limit windows", () => {
    const { summary } = replay("claude-sample-review.jsonl");
    expect(summary.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(summary.model).toBe("claude-haiku-5-5");
    expect(summary.samples.map((s) => s.window).sort()).toEqual(["5h", "7d"]);
    for (const sample of summary.samples) {
      expect(UsageSampleSchema.parse(sample)).toEqual(sample);
      expect(sample.sampleSource).toBe("rate_limit_event");
      expect(sample.resetAt).toMatch(/Z$/);
    }
    expect(summary.result?.type).toBe("result");
    expect(summary.badLines).toBe(0);
  });

  it("records the API error of a not-logged-in run", () => {
    const { summary } = replay("claude-sample-not-logged-in.jsonl");
    expect(summary.apiError).toBe("authentication_failed");
    expect(summary.apiErrorText).toMatch(/Not logged in/);
  });

  it("marks a rejected rate_limit_event as a usage limit", () => {
    const parser = new ClaudeStreamParser("a", ceiling);
    const samples = parser.push(
      JSON.stringify({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: 1793166000,
          rateLimitType: "five_hour",
          utilization: 1.0,
        },
      }),
    );
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({
      window: "5h",
      utilization: 1,
      resetAt: "2026-10-28T05:40:00.000Z",
    });
    expect(parser.summary().rejected).toMatchObject({
      kind: "usage_limit",
      resetAt: "2026-10-28T05:40:00.000Z",
    });
  });

  it("counts lines that aren't JSON", () => {
    const parser = new ClaudeStreamParser("a", ceiling);
    parser.push("not json");
    parser.push("42");
    expect(parser.summary().badLines).toBe(2);
  });

  it("collects tool results marked as errors", () => {
    const parser = new ClaudeStreamParser("a", ceiling);
    const user = (blocks: unknown[]) =>
      JSON.stringify({ type: "user", message: { role: "user", content: blocks } });
    parser.push(
      user([
        { type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false },
        {
          type: "tool_result",
          tool_use_id: "t2",
          content: [{ type: "text", text: "Permission denied: python3" }],
          is_error: true,
        },
      ]),
    );
    parser.push(
      user([{ type: "tool_result", tool_use_id: "t3", content: "boom", is_error: true }]),
    );
    expect(parser.summary().toolErrors).toEqual(["Permission denied: python3", "boom"]);
  });
});

describe("ClaudeAdapter.interpret", () => {
  it("returns structured findings, tokens, cost, and usage from a sample review", () => {
    const { summary, raw } = replay("claude-sample-review.jsonl");
    const result = adapter.interpret(req(VendorFindingsOutputSchema), summary, raw, "", 0, 10);
    expect(result.output.findings[0]).toMatchObject({
      file: "a.ts",
      severity: "nit",
      verdict: "pending",
    });
    expect(result.tokens.input).toBeGreaterThan(0);
    expect(result.tokens.output).toBeGreaterThan(0);
    expect(result.costUsd).toBeGreaterThan(0);
    expect(result.model).toBe("claude-haiku-5-5");
    expect(result.premiumRequests).toBe(0);
    expect(result.usage).toHaveLength(2);
  });

  it("parses a sample fix run", () => {
    const { summary, raw } = replay("claude-sample-fix.jsonl");
    const result = adapter.interpret(
      req(z.object({ done: z.boolean() }), { tools: "write" }),
      summary,
      raw,
      "",
      0,
      10,
    );
    expect(result.output.done).toBe(true);
  });

  it("rejects structured output that misses the schema", () => {
    const { summary, raw } = replay("claude-sample-structured.jsonl");
    try {
      adapter.interpret(req(VendorFindingsOutputSchema), summary, raw, "", 0, 10);
      expect.unreachable();
    } catch (err) {
      expect((err as AdapterError).kind).toBe("output");
      expect((err as AdapterError).sessionId).toBe(summary.sessionId);
    }
  });

  it("reports a call that stopped at its turn cap as a turn limit that names the cap", () => {
    const { summary, raw } = replay("claude-sample-max-turns.jsonl");
    try {
      adapter.interpret(req(VendorFindingsOutputSchema, { maxTurns: 1 }), summary, raw, "", 1, 10);
      expect.unreachable();
    } catch (err) {
      expect((err as AdapterError).kind).toBe("turn_limit");
      expect((err as AdapterError).sessionId).toBe(summary.sessionId);
      expect((err as Error).message).toMatch(/turn cap of 1/);
    }
  });

  it("doesn't take the model's own text about a 401 for a sign-in failure", () => {
    const parser = new ClaudeStreamParser("a", ceiling);
    parser.push(
      JSON.stringify({
        type: "result",
        subtype: "error_max_turns",
        is_error: false,
        result: "The handler at src/api.ts:40 returns 401 Unauthorized when the token expires.",
        session_id: "11111111-2222-4333-8444-555555555555",
      }),
    );
    try {
      adapter.interpret(req(VendorFindingsOutputSchema), parser.summary(), "", "", 1, 10);
      expect.unreachable();
    } catch (err) {
      expect((err as AdapterError).kind).toBe("turn_limit");
      expect((err as Error).message).not.toMatch(/401/);
    }
  });

  it("reports a missing sign-in as an auth error", () => {
    const { summary, raw } = replay("claude-sample-not-logged-in.jsonl");
    try {
      adapter.interpret(req(VendorFindingsOutputSchema), summary, raw, "", 1, 10);
      expect.unreachable();
    } catch (err) {
      expect((err as AdapterError).kind).toBe("auth");
    }
  });

  it("reports a usage limit from the API error text", () => {
    const parser = new ClaudeStreamParser("a", ceiling);
    parser.push(
      JSON.stringify({
        type: "assistant",
        message: {
          model: "<synthetic>",
          content: [{ type: "text", text: "Claude AI usage limit reached|1793166000" }],
        },
        error: "rate_limit",
      }),
    );
    parser.push(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: true,
        result: "Claude AI usage limit reached|1793166000",
      }),
    );
    try {
      adapter.interpret(req(VendorFindingsOutputSchema), parser.summary(), "", "", 1, 10);
      expect.unreachable();
    } catch (err) {
      const e = err as AdapterError;
      expect(e.kind).toBe("limit");
      expect(e.limit).toMatchObject({ kind: "usage_limit", resetAt: "2026-10-28T05:40:00.000Z" });
      expect(adapter.detectLimit(e)).toBe(e.limit);
    }
  });

  it("falls back to JSON in the result text", () => {
    const parser = new ClaudeStreamParser("a", ceiling);
    parser.push(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: 'Sure: {"done":true}',
        session_id: "s",
      }),
    );
    const result = adapter.interpret(
      req(z.object({ done: z.boolean() })),
      parser.summary(),
      "",
      "",
      0,
      1,
    );
    expect(result.output.done).toBe(true);
    expect(result.sessionId).toBe("s");
  });

  it("returns a prose answer's text, and gives the call no answer schema", () => {
    const parser = new ClaudeStreamParser("a", ceiling);
    parser.push(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "# Review\n\nNo findings.",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    );
    const prose = req(z.string(), { textAnswer: true });
    const result = adapter.interpret(prose, parser.summary(), "", "", 0, 1);
    expect(result.output).toBe("# Review\n\nNo findings.");
    expect(adapter.buildArgs(prose)).not.toContain("--json-schema");
    expect(adapter.buildArgs(req(z.object({})))).toContain("--json-schema");
  });

  it("reports a missing result line", () => {
    const parser = new ClaudeStreamParser("a", ceiling);
    expect(() => adapter.interpret(req(z.object({})), parser.summary(), "", "boom", 1, 1)).toThrow(
      /no result line/,
    );
  });
});

describe("ClaudeAdapter.buildArgs", () => {
  it("confines a call to its working folder: no shell, reads and edits only there, hidden folders denied", () => {
    const args = adapter.buildArgs(
      req(z.object({}), {
        tools: "confined",
        cwd: "/tmp/suite/",
        hiddenDirs: ["/repo", "/repo/.worktrees/b1"],
      }),
    );
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Write,Edit");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe(
      "Read(//tmp/suite/**),Edit(//tmp/suite/**)",
    );
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe(
      "Bash,NotebookEdit,WebFetch,WebSearch,Read(//repo/**),Edit(//repo/**),Read(//repo/.worktrees/b1/**),Edit(//repo/.worktrees/b1/**)",
    );
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args).not.toContain("bypassPermissions");
    expect(args).not.toContain("--add-dir");
  });

  it("lets a read-only call write only to its scratch directory", () => {
    const args = adapter.buildArgs(req(z.object({}), { scratchDir: "/runs/r1/scratch/F-1/" }));
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash,Write");
    expect(args[args.indexOf("--allowedTools") + 1]).toContain("Edit(//runs/r1/scratch/F-1/**)");
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe(
      "Edit,NotebookEdit,Bash(*--output*),Bash(*--ext-diff*),Bash(*--textconv*)",
    );
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
  });

  it("lets a read-only call run the shell commands it names, and no others", () => {
    const args = adapter.buildArgs(
      req(z.object({}), {
        scratchDir: "/runs/r1/scratch/F-1",
        shellCommands: ["node /runs/r1/scratch/F-1/*", "pnpm test"],
      }),
    );
    const allowed = args[args.indexOf("--allowedTools") + 1]?.split(",");
    expect(allowed).toContain("Bash(node /runs/r1/scratch/F-1/*)");
    expect(allowed).toContain("Bash(pnpm test)");
    expect(allowed).toContain("Bash(git log *)");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
  });

  it("lets a read-only call run read-only git in each checkout it reads, by exact path", () => {
    const args = adapter.buildArgs(
      req(z.object({}), {
        cwd: "/tmp/aio-tip-r1/",
        addDirs: ["/tmp/aio-base-r1", "/runs/r1/scratch/F-1"],
        scratchDir: "/runs/r1/scratch/F-1",
      }),
    );
    const allowed = args[args.indexOf("--allowedTools") + 1]?.split(",") ?? [];
    for (const dir of ["/tmp/aio-tip-r1", "/tmp/aio-base-r1"]) {
      for (const sub of ["diff", "log", "show", "blame", "status", "ls-files", "check-ignore"]) {
        expect(allowed).toContain(`Bash(git -C ${dir} ${sub} *)`);
      }
    }
    // `git check-ignore` only reads the ignore rules, so a reviewer can ask
    // whether a build folder is ignored instead of guessing.
    expect(allowed).toContain("Bash(git check-ignore *)");
    // `grep` can't write or run programs, so a pattern such as `^a$` that
    // Claude Code's own check refuses is allowed. `rg --pre` runs a program.
    expect(allowed).toContain("Bash(grep *)");
    expect(allowed.some((r) => r.startsWith("Bash(rg"))).toBe(false);
    // No Git rule for the scratch directory, and none that leaves the path open.
    expect(allowed.filter((r) => r.includes("scratch") && r.startsWith("Bash(git"))).toEqual([]);
    expect(allowed.filter((r) => r.startsWith("Bash(git -C *"))).toEqual([]);
    // The rules that stop Git from writing files or running programs still apply.
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe(
      "Edit,NotebookEdit,Bash(*--output*),Bash(*--ext-diff*),Bash(*--textconv*)",
    );
  });

  it("lets a read-only call read the folders its checkouts' dependency links point to", () => {
    const args = adapter.buildArgs(
      req(z.object({}), {
        cwd: "/tmp/aio-tip-r1",
        readDirs: ["/tmp/aio-scripts-r1/prepared-tip/node_modules/", "/bad,dir"],
      }),
    );
    const allowed = args[args.indexOf("--allowedTools") + 1]?.split(",") ?? [];
    expect(allowed).toContain("Read(//tmp/aio-scripts-r1/prepared-tip/node_modules/**)");
    expect(allowed.some((r) => r.includes("/bad"))).toBe(false);
    // Reading a folder grants no writes there.
    expect(allowed.some((r) => r.startsWith("Edit(//tmp/aio-scripts-r1"))).toBe(false);
  });

  it("builds a read-only review", () => {
    const args = adapter.buildArgs(
      req(VendorFindingsOutputSchema, {
        model: "opus",
        effort: "medium",
        maxTurns: 5,
        maxBudgetUsd: 2,
        systemPrompt: "S",
      }),
    );
    expect(args.slice(0, 4)).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
    expect(args).not.toContain("--bare");
    expect(args).toEqual(
      expect.arrayContaining([
        "--model",
        "opus",
        "--effort",
        "medium",
        "--max-turns",
        "5",
        "--max-budget-usd",
        "2",
      ]),
    );
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe("S");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("dontAsk");
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash");
    expect(args[args.indexOf("--disallowedTools") + 1]).toBe(
      "Edit,Write,NotebookEdit,Bash(*--output*),Bash(*--ext-diff*),Bash(*--textconv*)",
    );
    expect(JSON.parse(args[args.indexOf("--json-schema") + 1]!)).toHaveProperty(
      "properties.findings",
    );
    expect(args).not.toContain("--resume");
  });

  it("builds a write call with bypass permissions and resume", () => {
    const args = adapter.buildArgs(req(z.object({}), { tools: "write", sessionId: "abc" }));
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
    expect(args[args.indexOf("--resume") + 1]).toBe("abc");
    expect(args).not.toContain("--tools");
  });

  it("attaches the team chat bus through a config file, with its tools allowed", () => {
    const team = {
      server: "aio_team",
      url: "http://127.0.0.1:41000/mcp",
      token: "secret-token-value",
      tools: ["send_message"],
    };
    const readOnly = adapter.buildArgs(
      req(z.object({}), { team }),
      {},
      { mcpConfig: "/t/mcp.json" },
    );
    expect(readOnly[readOnly.indexOf("--mcp-config") + 1]).toBe("/t/mcp.json");
    expect(readOnly).toContain("--strict-mcp-config");
    expect(readOnly[readOnly.indexOf("--allowedTools") + 1]).toMatch(
      /^Read,.*,mcp__aio_team__send_message$/,
    );
    const write = adapter.buildArgs(
      req(z.object({}), { team, tools: "write", sessionId: "abc" }),
      {},
      { mcpConfig: "/t/mcp.json" },
    );
    expect(write[write.indexOf("--allowedTools") + 1]).toBe("mcp__aio_team__send_message");
    expect(write).toContain("--strict-mcp-config");
    expect(write[write.indexOf("--resume") + 1]).toBe("abc");
    expect([...readOnly, ...write].join(" ")).not.toContain("secret-token-value");
  });

  it("writes the bus's URL and the agent's token in the MCP config", () => {
    expect(
      claudeMcpConfig({
        server: "aio_team",
        url: "http://127.0.0.1:41000/mcp",
        token: "tok",
        tools: ["send_message"],
      }),
    ).toEqual({
      mcpServers: {
        aio_team: {
          type: "http",
          url: "http://127.0.0.1:41000/mcp",
          headers: { Authorization: "Bearer tok" },
        },
      },
    });
  });

  it("gives a read-only or confined call no MCP server of the account", () => {
    // Without the flag, Claude Code loads the account's plugin and claude.ai
    // servers, whose tool definitions fill most of each turn's context.
    for (const tools of ["read-only", "confined"] as const) {
      const args = adapter.buildArgs(req(z.object({}), { tools }));
      expect(args).toContain("--strict-mcp-config");
      expect(args).not.toContain("--mcp-config");
    }
  });

  it("passes no MCP flags to a write call without the bus", () => {
    const args = adapter.buildArgs(req(z.object({}), { tools: "write" }));
    expect(args).not.toContain("--mcp-config");
    // The fixer keeps the account's MCP servers.
    expect(args).not.toContain("--strict-mcp-config");
    expect(args).not.toContain("--allowedTools");
  });

  it("adds each extra directory with --add-dir", () => {
    const args = adapter.buildArgs(req(z.object({}), { addDirs: ["/base", "/scratch"] }));
    expect(args.join(" ")).toContain("--add-dir /base --add-dir /scratch");
  });

  it("adds --bare when asked", () => {
    expect(new ClaudeAdapter({ bare: true }).buildArgs(req(z.object({})))).toContain("--bare");
  });

  it("adds --bare when the broker gives an API key", () => {
    const brokered = new ClaudeAdapter({ account: "user@example.com" });
    expect(brokered.buildArgs(req(z.object({})), { ANTHROPIC_API_KEY: "SYNTHETIC_key" })).toContain(
      "--bare",
    );
  });

  it("gives an isolated call the read-only tool set, so it has no web, agent, skill, or edit tools", () => {
    const plain = adapter.buildArgs(
      req(z.object({}), { cwd: "/tmp/aio-1000/aio-tip-r1" }),
      {},
      {},
      {
        isolated: true,
      },
    );
    expect(plain[plain.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash");
    const scratch = adapter.buildArgs(
      req(z.object({}), {
        cwd: "/tmp/aio-1000/aio-tip-r1",
        scratchDir: "/var/lib/aio-review/runs/R1/scratch/D1",
      }),
      {},
      {},
      { isolated: true },
    );
    expect(scratch[scratch.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash,Write");
    for (const args of [plain, scratch]) {
      expect(args).not.toContain("--allowedTools");
      expect(args.slice(-3)).toEqual([
        "--strict-mcp-config",
        "--permission-mode",
        "bypassPermissions",
      ]);
    }
  });

  it("builds the same read-only review for the container user and the review user, but the tool lists and settings", () => {
    // An account folder with no settings, so no carried settings either.
    const adapter = new ClaudeAdapter({
      account: "user@example.com",
      bare: false,
      env: { CLAUDE_CONFIG_DIR: tempDir("aio-acct-") },
    });
    const request = req(VendorFindingsOutputSchema, {
      cwd: "/tmp/aio-1000/aio-tip-r1",
      addDirs: ["/tmp/aio-1000/aio-base-r1"],
      model: "opus",
      effort: "high",
      maxTurns: 40,
      sessionId: "S-1",
    });
    const schema = JSON.stringify(
      JSON.parse(adapter.buildArgs(request).find((a) => a.startsWith("{")) ?? "{}"),
    );
    expect(adapter.buildArgs(request, {}, {}, { isolated: true })).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "opus",
      "--effort",
      "high",
      "--max-turns",
      "40",
      "--resume",
      "S-1",
      "--add-dir",
      "/tmp/aio-1000/aio-base-r1",
      "--json-schema",
      schema,
      "--tools",
      "Read,Grep,Glob,Bash",
      "--strict-mcp-config",
      "--permission-mode",
      "bypassPermissions",
    ]);
    const shared = adapter.buildArgs(request);
    expect(shared.slice(0, shared.indexOf("--tools"))).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      "opus",
      "--effort",
      "high",
      "--max-turns",
      "40",
      "--resume",
      "S-1",
      "--add-dir",
      "/tmp/aio-1000/aio-base-r1",
      "--json-schema",
      schema,
      "--setting-sources",
      "project,local",
      "--strict-mcp-config",
    ]);
    expect(shared[shared.indexOf("--permission-mode") + 1]).toBe("dontAsk");
  });

  it("runs a read-only or confined call as the container user on the account's carried settings only", () => {
    const dir = tempDir("aio-acct-");
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        effortLevel: "high",
        outputStyle: "Concise",
        permissions: { allow: ["Read(//home/**)"] },
        hooks: { Stop: [] },
      }),
    );
    const sealed = new ClaudeAdapter({ bare: false, env: { CLAUDE_CONFIG_DIR: dir } });
    for (const tools of ["read-only", "confined"] as const) {
      const args = sealed.buildArgs(req(z.object({}), { tools }));
      expect(args[args.indexOf("--setting-sources") + 1]).toBe("project,local");
      expect(JSON.parse(args[args.indexOf("--settings") + 1] as string)).toEqual({
        effortLevel: "high",
      });
      expect(args).not.toContain("--append-system-prompt-file");
    }
    // A build's writing call keeps the account's own settings.
    const write = sealed.buildArgs(req(z.object({}), { tools: "write" }));
    expect(write).not.toContain("--setting-sources");
    expect(write).not.toContain("--settings");
  });

  it("passes the account's effort for the call's model when the request gives none", () => {
    const dir = tempDir("aio-acct-");
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        effortLevel: "high",
        modelSettings: { "claude-haiku-5-5": { effortLevel: "medium" } },
      }),
    );
    const own = new ClaudeAdapter({ bare: false, env: { CLAUDE_CONFIG_DIR: dir } });
    const effort = (opts: Partial<CliRequest<unknown>>) => {
      const args = own.buildArgs(req(z.object({}), opts));
      return args.includes("--effort") ? args[args.indexOf("--effort") + 1] : undefined;
    };
    // Claude Code ignores the top-level level for Sonnet unless it comes as a flag.
    expect(effort({ model: "claude-sonnet-5-5" })).toBe("high");
    expect(effort({ model: "claude-haiku-5-5" })).toBe("medium");
    expect(effort({ model: "claude-sonnet-5-5", effort: "low" })).toBe("low");
    expect(effort({ model: "claude-sonnet-5-5", tools: "write" })).toBe("high");
    const none = new ClaudeAdapter({
      bare: false,
      env: { CLAUDE_CONFIG_DIR: tempDir("aio-acct-") },
    });
    expect(none.buildArgs(req(z.object({}), { model: "claude-sonnet-5-5" }))).not.toContain(
      "--effort",
    );
  });

  it("gives an isolated call no permission lists, even with a scratch folder and shell commands", () => {
    const args = adapter.buildArgs(
      req(z.object({}), {
        scratchDir: "/var/lib/aio-review/runs/r1/scratch/F-1",
        shellCommands: ["node /var/lib/aio-review/runs/r1/scratch/F-1/*"],
        readDirs: ["/opt/deps"],
      }),
      {},
      {},
      { isolated: true },
    );
    for (const flag of ["--allowedTools", "--disallowedTools", "--permission-prompts"]) {
      expect(args).not.toContain(flag);
    }
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash,Write");
    expect(args.slice(-2)).toEqual(["--permission-mode", "bypassPermissions"]);
  });

  it("adds --bare to an isolated call that carries an API key", () => {
    const brokered = new ClaudeAdapter({ account: "user@example.com" });
    const args = brokered.buildArgs(
      req(z.object({})),
      { ANTHROPIC_API_KEY: "SYNTHETIC_key" },
      {},
      { isolated: true },
    );
    expect(args).toContain("--bare");
    expect(args.join(" ")).not.toContain("SYNTHETIC_key");
  });

  it("turns session persistence off only when asked", () => {
    expect(adapter.buildArgs(req(z.object({})))).not.toContain("--no-session-persistence");
    expect(new ClaudeAdapter({ persistSessions: false }).buildArgs(req(z.object({})))).toContain(
      "--no-session-persistence",
    );
  });
});

describe("claudeTokens", () => {
  it("falls back to the usage block without modelUsage", () => {
    expect(
      claudeTokens(
        { usage: { input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 } },
        "m",
      ),
    ).toEqual({
      tokens: { input: 5, output: 4, fresh: 2, cacheWrite: 0, cacheRead: 3 },
      model: "m",
    });
  });
});

describe("claudeAccount", () => {
  it("reads the OAuth email and tolerates a missing file", () => {
    const dir = tempDir("aio-acct-");
    const file = join(dir, "claude.json");
    writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: "user@example.com" } }));
    expect(claudeAccount(file)).toBe("user@example.com");
    expect(claudeAccount(join(dir, "missing.json"))).toBeNull();
  });

  it("keeps the last email while another claude rewrites the file", () => {
    const dir = tempDir("aio-acct-");
    const file = join(dir, "claude.json");
    writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: "user@example.com" } }));
    expect(claudeAccount(file)).toBe("user@example.com");
    writeFileSync(file, '{"oauthAccount": {"emailAdd');
    expect(claudeAccount(file)).toBe("user@example.com");
    writeFileSync(file, "");
    expect(claudeAccount(file)).toBe("user@example.com");
    writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: "other@example.com" } }));
    expect(claudeAccount(file)).toBe("other@example.com");
  });
});
