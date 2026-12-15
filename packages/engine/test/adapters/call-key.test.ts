// The call key each vendor CLI gets as AIO_CALL_KEY, which the replay
// harness's mock CLIs answer by.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CALL_KEY_ENV } from "../../src/adapters/base.js";
import { ClaudeAdapter } from "../../src/adapters/claude.js";
import { CodexAdapter } from "../../src/adapters/codex.js";
import { CopilotAdapter } from "../../src/adapters/copilot.js";
import { tempDir } from "../tmp.js";

/** A CLI that appends its AIO_CALL_KEY to `seen` and fails. */
function recordingCli(dir: string): { cli: string; seen: string } {
  const seen = join(dir, "seen.txt");
  const cli = join(dir, "cli");
  writeFileSync(
    cli,
    `#!/bin/sh\nprintf '%s\\n' "\${${CALL_KEY_ENV}:-unset}" >> '${seen}'\nexit 1\n`,
    {
      mode: 0o755,
    },
  );
  return { cli, seen };
}

function request(cwd: string, callKey?: string) {
  return {
    prompt: "p",
    cwd,
    tools: "read-only" as const,
    timeoutMs: 10_000,
    outputSchema: z.object({}),
    ...(callKey !== undefined ? { callKey } : {}),
  };
}

describe("the call key", () => {
  it("reaches every vendor's CLI as AIO_CALL_KEY, and stays unset without one", async () => {
    const dir = tempDir("call-key-");
    const { cli, seen } = recordingCli(dir);
    const env = { [CALL_KEY_ENV]: undefined };
    const adapters = [
      new ClaudeAdapter({ command: cli, reviewIsolation: false, env }),
      new CodexAdapter({ command: cli, env }),
      new CopilotAdapter({ command: cli, env }),
    ];

    for (const adapter of adapters)
      await adapter.review(request(dir, "T1-attempt-1")).catch(() => 0);
    await adapters[0]!.review(request(dir)).catch(() => 0);

    expect(readFileSync(seen, "utf8").trim().split("\n")).toEqual([
      "T1-attempt-1",
      "T1-attempt-1",
      "T1-attempt-1",
      "unset",
    ]);
  });
});
