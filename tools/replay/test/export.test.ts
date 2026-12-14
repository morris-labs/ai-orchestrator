import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REPO_PLACEHOLDER,
  SecretFound,
  exportFixture,
  loadFixture,
  type FixtureCall,
} from "../src/index.js";
import { ACCOUNT, HOST_HOME, SESSION_ID, syntheticBuild } from "./synthetic.js";
import { tempDir } from "./tmp.js";

/** Every file under `dir`, as text. */
function allText(dir: string): string {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => readFileSync(path, "latin1"))
    .join("\n");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

/** A made-up AWS access key ID, put together at run time so no source file holds one. */
const FAKE_KEY = ["AKIA", "EXAMPLE0", "EXAMPLE0"].join("");

describe("exportFixture", () => {
  it("rebuilds each call's patch from the branch history and the records", async () => {
    const build = syntheticBuild();
    const outDir = join(tempDir("aio-replay-out-"), "demo");

    const report = exportFixture({ buildDir: build.buildDir, repo: build.repo, outDir });
    const fixture = await loadFixture(outDir);

    expect(report).toMatchObject({
      calls: 3,
      patches: 4,
      notIsolated: ["tests-first-round-1", "coverage-check"],
    });
    const byKey = new Map<string, FixtureCall>(fixture.calls.map((c) => [c.key, c]));
    // Planning calls stay out, and the rest are in the order they ended.
    expect(fixture.calls.map((c) => c.key)).toEqual([
      "tests-first-round-1",
      "coverage-check",
      "T1-attempt-1",
    ]);
    // The engine committed both tests first calls' changes together: the
    // first call holds them, uncommitted, and both say so.
    expect(byKey.get("tests-first-round-1")).toMatchObject({
      patches: [{ file: "patches/tests-first-round-1.1.patch", commit: null }],
      isolated: false,
    });
    expect(byKey.get("coverage-check")).toMatchObject({ patches: [], isolated: false });
    expect(byKey.get("coverage-check")?.note).toContain("tests-first-round-1");
    // The task's own commit, then the changes it left for the finish commit.
    expect(byKey.get("T1-attempt-1")).toMatchObject({
      isolated: true,
      patches: [
        { file: "patches/T1-attempt-1.1.patch", commit: "feat(cart): add the total" },
        { file: "patches/T1-attempt-1.2.patch", commit: null },
      ],
    });
    expect(readFileSync(join(outDir, "patches/T1-attempt-1.2.patch"), "utf8")).toContain(
      "+Left by the Developer.",
    );
    // The review fix goes to the review run whose time holds it.
    expect(fixture.reviews).toHaveLength(1);
    expect(fixture.reviews[0]).toMatchObject({
      state: { status: "finished", stopReason: "clean" },
      findings: [{ id: "F-0001" }],
      patches: [{ commit: "fix(cart): round the total (F-0001)" }],
    });
    expect(fixture.fixture.notes.join("\n")).toContain(
      `Commit ${build.commits.stray!.slice(0, 7)} ("docs: a hand edit") belongs to no call or review run`,
    );
    expect(fixture.fixture.notes.join("\n")).toContain(
      `Commit ${build.commits.setAside!.slice(0, 7)} ("chore(build): set task T2 aside") is the engine's own`,
    );
  });

  it("applies the patches, in order, to rebuild the branch's changes", () => {
    const build = syntheticBuild();
    const outDir = join(tempDir("aio-replay-out-"), "demo");
    exportFixture({ buildDir: build.buildDir, repo: build.repo, outDir });
    const work = tempDir("aio-replay-apply-");
    git(work, "clone", "-q", "-b", "main", join(outDir, "base.bundle"), ".");

    for (const patch of [
      "tests-first-round-1.1",
      "T1-attempt-1.1",
      "T1-attempt-1.2",
      `review-RUN-1.1`,
    ]) {
      git(work, "apply", "--binary", join(outDir, "patches", `${patch}.patch`));
    }

    expect(readFileSync(join(work, "src/cart.mjs"), "utf8")).toBe(
      git(build.repo, "show", `${build.commits.review}:src/cart.mjs`) + "\n",
    );
    expect(existsSync(join(work, "src/notes.md"))).toBe(true);
  });

  it("writes the base as one commit with a synthetic author and no source history", () => {
    const build = syntheticBuild();
    const outDir = join(tempDir("aio-replay-out-"), "demo");
    exportFixture({ buildDir: build.buildDir, repo: build.repo, outDir });
    const work = tempDir("aio-replay-base-");
    git(work, "clone", "-q", "-b", "main", join(outDir, "base.bundle"), ".");

    expect(git(work, "log", "--format=%an <%ae> %s")).toBe(
      "Example Owner <owner@example.com> chore: the build's base",
    );
    expect(git(work, "rev-parse", "HEAD^{tree}")).toBe(
      git(build.repo, "rev-parse", `${build.commits.base}^{tree}`),
    );
  });

  it("strips host paths, account folders, and session IDs, and drops the fields that name them", async () => {
    const build = syntheticBuild();
    const outDir = join(tempDir("aio-replay-out-"), "demo");
    exportFixture({ buildDir: build.buildDir, repo: build.repo, outDir });
    const fixture = await loadFixture(outDir);

    const text = allText(outDir);
    expect(text).not.toContain(build.repo);
    expect(text).not.toContain(HOST_HOME);
    expect(text).not.toContain(SESSION_ID);
    expect(text).not.toContain(ACCOUNT);
    expect(text).not.toContain("accountFolder");
    // A string output that holds JSON is parsed, as the engine parsed it.
    expect(fixture.calls[0]?.output).toEqual({
      summary: `Wrote ${REPO_PLACEHOLDER}/test/cart.test.mjs.`,
    });
    expect(fixture.calls.find((c) => c.key === "T1-attempt-1")?.output).toEqual({
      summary: "Added the total.",
      session: "SESSION",
    });
    expect(fixture.resolutions).toEqual([
      {
        id: "E1",
        kind: "release_ready",
        taskId: null,
        summary: `The check failed in ${REPO_PLACEHOLDER}/src and /home/user/cache.`,
        createdAt: build.escalationAt,
        resolution: { action: "retry", note: "Try again.", cause: "engine_defect" },
      },
    ]);
    expect(fixture.gates).toEqual([
      expect.objectContaining({
        after: "tests-first-round-1",
        results: [
          expect.objectContaining({
            command: "node test/cart.test.mjs",
            exitCode: 1,
            outcome: "failed",
          }),
        ],
      }),
      expect.objectContaining({
        after: "T1-attempt-1",
        results: [expect.objectContaining({ exitCode: 0, output: `ok ${REPO_PLACEHOLDER}/test` })],
      }),
    ]);
  });

  it("records the expected state and the steps the build ran", async () => {
    const build = syntheticBuild();
    const outDir = join(tempDir("aio-replay-out-"), "demo");
    exportFixture({ buildDir: build.buildDir, repo: build.repo, outDir });
    const { fixture } = await loadFixture(outDir);

    expect(fixture.steps).toEqual(["preflight", "tests_first", "tasks", "review", "release_ready"]);
    expect(fixture.expected).toEqual({
      status: "finished",
      step: "release_ready",
      tasks: { T1: { status: "done", attempts: 1 }, T2: { status: "set_aside", attempts: 0 } },
      escalations: ["release_ready"],
      lockedTests: ["test/cart.test.mjs > AC1 the cart reports the sum"],
    });
  });

  it("refuses a fixture that would hold a secret, writes nothing, and doesn't repeat the value", () => {
    const build = syntheticBuild({ extra: `const key = "${FAKE_KEY}";\n` });
    const outDir = join(tempDir("aio-replay-out-"), "demo");

    let error: unknown;
    try {
      exportFixture({ buildDir: build.buildDir, repo: build.repo, outDir });
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(SecretFound);
    expect((error as SecretFound).matches[0]).toMatchObject({
      source: "patches/T1-attempt-1.1.patch",
    });
    expect((error as Error).message).not.toContain(FAKE_KEY);
    expect(existsSync(outDir)).toBe(false);
    expect(readdirSync(join(outDir, ".."))).toEqual([]);
  });

  it("lets through a match that --allow-secret names, and notes it", async () => {
    const build = syntheticBuild({ extra: `const key = "${FAKE_KEY}";\n` });
    const outDir = join(tempDir("aio-replay-out-"), "demo");

    exportFixture({
      buildDir: build.buildDir,
      repo: build.repo,
      outDir,
      allowSecrets: ["[redacted AWS access key]"],
    });

    const { fixture } = await loadFixture(outDir);
    // The review fix's patch holds the line as context.
    expect(fixture.notes.join("\n")).toMatch(
      /let through 2 matches of the secret rules that --allow-secret names: patches\/T1-attempt-1\.1\.patch:\d+, patches\/review-RUN-1\.1\.patch:\d+\./,
    );
  });

  it("leaves the source repository and build folder as they were", () => {
    const build = syntheticBuild();
    const refs = git(build.repo, "show-ref");
    const before = allText(build.buildDir);

    exportFixture({
      buildDir: build.buildDir,
      repo: build.repo,
      outDir: join(tempDir("aio-replay-out-"), "demo"),
    });

    expect(git(build.repo, "show-ref")).toBe(refs);
    expect(git(build.repo, "status", "--porcelain")).toBe("");
    expect(git(build.repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(allText(build.buildDir)).toBe(before);
  });

  it("refuses a fixture folder that isn't empty", () => {
    const build = syntheticBuild();
    const outDir = tempDir("aio-replay-out-");
    exportFixture({ buildDir: build.buildDir, repo: build.repo, outDir: join(outDir, "a") });

    expect(() =>
      exportFixture({ buildDir: build.buildDir, repo: build.repo, outDir: join(outDir, "a") }),
    ).toThrow(/isn't empty/);
  });
});
