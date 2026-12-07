// The harness pieces that decide where the stack lives and how it reports a
// process that fails to start.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_SOCKET_BASE_BYTES, startProcess, tempBase, waitForOutput } from "./harness.js";

let dir: string | null = null;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe("tempBase", () => {
  it("uses a system temporary folder short enough for the stack's sockets", () => {
    const short = "/t".padEnd(MAX_SOCKET_BASE_BYTES, "x");
    expect(tempBase(short)).toBe(short);
  });

  it("uses /tmp when the system temporary folder is too long for the stack's sockets", () => {
    expect(tempBase("/t".padEnd(MAX_SOCKET_BASE_BYTES + 1, "x"))).toBe("/tmp");
  });
});

describe("waitForOutput", () => {
  it("fails at once with the output of a process that exits before it's ready", async () => {
    dir = mkdtempSync(path.join(tempBase(), "aio-e2e-harness-"));
    const script = path.join(dir, "exit.mjs");
    writeFileSync(script, 'console.error("The data directory is too long."); process.exit(1);\n');
    const proc = startProcess(script, { PATH: process.env.PATH });

    const began = Date.now();
    await expect(waitForOutput(proc, "the server to listen", "listening on")).rejects.toThrow(
      /the server to listen.*exited with code 1.*The data directory is too long\./s,
    );
    expect(Date.now() - began).toBeLessThan(10_000);
  });

  it("resolves once the process prints the marker", async () => {
    dir = mkdtempSync(path.join(tempBase(), "aio-e2e-harness-"));
    const script = path.join(dir, "ready.mjs");
    writeFileSync(script, 'console.log("listening on 1"); setTimeout(() => {}, 5000);\n');
    const proc = startProcess(script, { PATH: process.env.PATH });
    try {
      await waitForOutput(proc, "the server to listen", "listening on");
    } finally {
      proc.child.kill();
    }
  });
});
