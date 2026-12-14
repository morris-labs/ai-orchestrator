// The engine's adapters all take the run's isolation: every vendor's
// adapter from `createEngineAdapters()` has review isolation, so a call of a
// review-user run asks the launcher, and never runs its CLI as the container
// user when the launcher can't run it.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Vendor } from "@aio/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { setReviewRunner, type ReviewRunner } from "../../src/adapters/review-runner.js";
import type { CliRequest } from "../../src/adapters/types.js";
import { createEngineAdapters } from "../../src/main/adapters.js";
import { tempDir } from "../tmp.js";

afterEach(() => setReviewRunner(null));

function request(isolation: CliRequest["isolation"]): CliRequest<unknown> {
  return {
    prompt: "Review the change.",
    cwd: tempDir("isolation-wiring-cwd-"),
    tools: "read-only",
    timeoutMs: 5000,
    outputSchema: z.object({}),
    isolation,
  };
}

describe("the engine's adapters", () => {
  it.each<Vendor>(["claude", "codex", "copilot"])(
    "%s asks the review launcher for a review-user run's call, and refuses it when the launcher can't run it",
    async (vendor) => {
      let probes = 0;
      setReviewRunner({
        probe: async () => {
          probes += 1;
          return { available: false, kind: "missing", reason: "No launcher in this test." };
        },
      } as unknown as ReviewRunner);
      const adapter = createEngineAdapters(tempDir("isolation-wiring-"), {
        [vendor]: { command: "/bin/false" },
      })[vendor];
      const error = await adapter.review(request("review-user")).catch((e: unknown) => e);
      expect(error).toMatchObject({ kind: "unavailable" });
      expect((error as Error).message).toContain("No launcher in this test.");
      expect(probes).toBe(1);
    },
  );

  it.each<Vendor>(["claude", "codex", "copilot"])(
    "%s runs a container-user run's call without asking the launcher",
    async (vendor) => {
      let probes = 0;
      setReviewRunner({
        probe: async () => {
          probes += 1;
          return { available: true, engine: "e", reviewUid: 64900 };
        },
      } as unknown as ReviewRunner);
      // A script that leaves a mark and fails stands in for the CLI.
      const dir = tempDir("isolation-wiring-cli-");
      const ran = join(dir, "ran");
      const cli = join(dir, "cli");
      writeFileSync(cli, `#!/bin/sh\n: > '${ran}'\nexit 1\n`, { mode: 0o755 });
      const adapter = createEngineAdapters(tempDir("isolation-wiring-"), {
        [vendor]: { command: cli },
      })[vendor];
      await adapter.review(request("container-user")).catch(() => undefined);
      expect(probes).toBe(0);
      expect(existsSync(ran)).toBe(true);
    },
  );
});
