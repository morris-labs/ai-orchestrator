import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../tmp.js";
import { readCalls } from "./harness.js";

describe("the mock CLI call log", () => {
  it("leaves a line that a mock CLI is still appending for a later read", () => {
    const log = join(tempDir("aio-call-log-"), "calls.jsonl");
    const line = (prompt: string) =>
      `${JSON.stringify({ cli: "claude", cwd: "/work", prompt, argv: [] })}\n`;
    expect(readCalls(log)).toEqual([]);

    appendFileSync(log, line("Plan the build."));
    // A test can poll while a mock CLI's append is only partly in the file.
    const fix = line("Fix the confirmed findings.");
    appendFileSync(log, fix.slice(0, 40));
    expect(readCalls(log).map((c) => c.prompt)).toEqual(["Plan the build."]);

    appendFileSync(log, fix.slice(40));
    expect(readCalls(log).map((c) => c.prompt)).toEqual([
      "Plan the build.",
      "Fix the confirmed findings.",
    ]);
  });
});
