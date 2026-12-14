import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cutFixture, exportFixture, loadFixture } from "../src/index.js";
import { main, type Io } from "../src/cli.js";
import { syntheticBuild } from "./synthetic.js";
import { tempDir } from "./tmp.js";

/** An exported fixture of the synthetic build. */
function exported(): string {
  const build = syntheticBuild();
  const outDir = join(tempDir("aio-replay-out-"), "demo");
  exportFixture({ buildDir: build.buildDir, repo: build.repo, outDir });
  return outDir;
}

function captured(): Io & { out: string; err: string } {
  const io = {
    out: "",
    err: "",
    stdout: (t: string) => void (io.out += t),
    stderr: (t: string) => void (io.err += t),
  };
  return io;
}

describe("cutFixture", () => {
  it("cuts before a call: keeps the calls before it, their patches and results, and ends at it", async () => {
    const source = exported();
    const outDir = join(tempDir("aio-replay-cut-"), "cut");

    const report = await cutFixture(source, { call: "T1-attempt-1" }, outDir);
    const cut = await loadFixture(outDir);

    expect(report).toMatchObject({ end: "T1-attempt-1", calls: 2, resolutions: 0 });
    expect(cut.calls.map((c) => c.key)).toEqual(["tests-first-round-1", "coverage-check"]);
    expect(cut.fixture.end).toEqual({ call: "T1-attempt-1" });
    expect(cut.gates.map((g) => g.after)).toEqual(["tests-first-round-1"]);
    expect(cut.reviews).toEqual([]);
    expect(cut.fixture.expected).toEqual({
      status: "running",
      step: null,
      tasks: null,
      escalations: [],
      lockedTests: null,
    });
    expect(existsSync(join(outDir, "patches/tests-first-round-1.1.patch"))).toBe(true);
    expect(existsSync(join(outDir, "patches/T1-attempt-1.1.patch"))).toBe(false);
    expect(existsSync(join(outDir, "base.bundle"))).toBe(true);
  });

  it("refuses a cut at an escalation that falls after the last call", async () => {
    const source = exported();

    await expect(
      cutFixture(source, { escalation: "E1" }, join(tempDir("aio-replay-cut-"), "cut")),
    ).rejects.toThrow("cuts nothing");
  });

  it("names the fixture's escalations when it has no such escalation", async () => {
    const source = exported();

    await expect(
      cutFixture(source, { escalation: "E9" }, join(tempDir("aio-replay-cut-"), "cut")),
    ).rejects.toThrow("Its escalations: E1.");
  });
});

describe("the replay command", () => {
  it("exports a build and cuts the fixture", async () => {
    const build = syntheticBuild();
    const root = tempDir("aio-replay-cli-");
    const io = captured();

    expect(
      await main(
        [
          "export",
          build.buildDir,
          build.repo,
          join(root, "demo"),
          "--alias",
          "T1-first-try=T1-attempt-1",
        ],
        io,
      ),
    ).toBe(0);
    expect((await loadFixture(join(root, "demo"))).fixture.aliases).toEqual({
      "T1-first-try": "T1-attempt-1",
    });
    expect(io.out).toMatch(/^Wrote the fixture .*demo: 3 calls, 4 patches, \d+ KiB\.\n- /);
    expect(
      await main(
        ["cut", join(root, "demo"), join(root, "cut"), "--before-call", "coverage-check"],
        io,
      ),
    ).toBe(0);
    expect(io.out).toContain("1 calls and 0 resolutions, ending at call coverage-check.");
  });

  it("prints the usage with no command and exits 2 on a wrong command", async () => {
    const io = captured();

    expect(await main([], io)).toBe(2);
    expect(io.out).toContain("Usage:");
    expect(await main(["export", "only-one"], io)).toBe(2);
    expect(io.err).toContain("unknown command or wrong arguments");
    expect(await main(["export", "a", "b", "c", "--alias", "no-equals"], io)).toBe(2);
    expect(io.err).toContain("--alias takes KEY=RECORDED_KEY, not no-equals.");
    expect(await main(["cut", "a", "b"], io)).toBe(2);
    expect(io.err).toContain("cut needs one of --at-escalation and --before-call");
  });

  it("refuses an alias that names no call of the build", async () => {
    const build = syntheticBuild();
    const io = captured();

    expect(
      await main(
        [
          "export",
          build.buildDir,
          build.repo,
          join(tempDir("aio-replay-out-"), "x"),
          "--alias",
          "a=missing",
        ],
        io,
      ),
    ).toBe(1);
    expect(io.err).toContain("The alias a=missing names no call of the build.");
  });

  it("reports an export error and exits 1", async () => {
    const io = captured();

    expect(
      await main(
        [
          "export",
          tempDir("aio-replay-none-"),
          tempDir("aio-replay-none-"),
          join(tempDir("aio-replay-out-"), "x"),
        ],
        io,
      ),
    ).toBe(1);
    expect(io.err).toContain("has no state.json");
  });
});
