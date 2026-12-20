// The input token cap of one call: each adapter counts what its CLI reports
// while the call runs, and stops the CLI before the next model response
// would pass the cap.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { parseCopilotJson } from "../../src/adapters/copilot.js";
import { isRetryable } from "../../src/adapters/retry.js";
import { InputTokenCap } from "../../src/adapters/token-cap.js";
import { AdapterError, type CliVendorAdapter } from "../../src/adapters/types.js";
import { tempDir } from "../tmp.js";
import { MOCK_BIN } from "./helpers.js";

/** How long the mock CLI waits before it answers: far longer than a stopped call takes. */
const SLOW_MS = 20_000;

function adapter(vendor: Vendor, response: Record<string, unknown>): [CliVendorAdapter, string] {
  const dir = tempDir("aio-token-cap-");
  const scenario = join(dir, "scenario.json");
  writeFileSync(scenario, JSON.stringify({ [vendor]: { responses: [response] } }));
  const codexHome = join(dir, "codex-home");
  const options = {
    account: "user@example.com",
    command: join(MOCK_BIN, vendor),
    env: {
      MOCK_CLI_SCENARIO: scenario,
      CODEX_HOME: codexHome,
      CLAUDE_CONFIG_DIR: join(dir, "claude-config"),
      ANTHROPIC_API_KEY: undefined,
    },
  };
  return vendor === "codex"
    ? [new CodexAdapter({ ...options, codexHome, tokenPollMs: 50 }), dir]
    : [new ClaudeAdapter({ ...options, bare: false }), dir];
}

const request = (cwd: string, maxInputTokens?: number) => ({
  prompt: "Use the product.",
  cwd,
  tools: "write" as const,
  timeoutMs: 60_000,
  outputSchema: z.object({ done: z.boolean() }),
  ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
});

describe.each(["claude", "codex"] as const)("the input token cap of a %s call", (vendor) => {
  it("stops the CLI during the call, and reports what the call spent", async () => {
    const [cli, dir] = adapter(vendor, {
      output: { done: true },
      tokens: { input: 700, output: 10 },
      delayMs: SLOW_MS,
    });
    const started = Date.now();

    const error = await cli.fix(request(dir, 1000)).then(
      () => null,
      (e: unknown) => e as AdapterError,
    );

    expect(Date.now() - started).toBeLessThan(SLOW_MS);
    expect(error).toBeInstanceOf(AdapterError);
    expect(error).toMatchObject({ kind: "token_limit", tokens: { input: 700 } });
    expect(error?.message).toContain("cap of 1000 input tokens");
    expect(isRetryable(error)).toBe(false);
  }, 30_000);

  it("lets a call under its cap, and a call without one, answer", async () => {
    const [cli, dir] = adapter(vendor, {
      output: { done: true },
      tokens: { input: 700, output: 10 },
      delayMs: 400,
    });

    expect((await cli.fix(request(dir, 1400))).output).toEqual({ done: true });
    expect((await cli.fix(request(dir))).output).toEqual({ done: true });
  }, 30_000);
});

describe("the input token cap of a Codex call", () => {
  it("counts the subagents that the call spawned", async () => {
    const [cli, dir] = adapter("codex", {
      output: { done: true },
      tokens: { input: 300, output: 10 },
      subagents: [{ tokens: { input: 600, output: 10 } }],
      delayMs: SLOW_MS,
    });

    await expect(cli.fix(request(dir, 1000))).rejects.toMatchObject({
      kind: "token_limit",
      tokens: { input: 900 },
    });
  }, 30_000);
});

describe("InputTokenCap", () => {
  it("looks one response ahead, so the total stays within the cap", () => {
    const cap = new InputTokenCap(100);
    cap.note(40, 40);
    expect(cap.reached).toBe(false);
    cap.note(60, 40);
    expect(cap.reached).toBe(false);
    cap.note(61, 40);
    expect(cap.reached).toBe(true);
    expect(cap.signal?.aborted).toBe(true);
  });

  it("passes on the caller's stop without counting it as the cap's", () => {
    const caller = new AbortController();
    const cap = new InputTokenCap(100, caller.signal);
    caller.abort();
    expect(cap.signal?.aborted).toBe(true);
    expect(cap.reached).toBe(false);
  });

  it("reads a Copilot response's input from its usage line, cache reads included", () => {
    const line = JSON.stringify({
      type: "assistant.usage",
      data: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 900, model: "claude-sonnet-4.6" },
    });
    expect(parseCopilotJson(line).tokens.input).toBe(1000);
  });
});
