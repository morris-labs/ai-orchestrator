// The review runner's `clone` mode, through the fake sudo: a writable
// checkout of a snapshot that the review user owns.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runsDir } from "../../src/review-run/paths.js";
import { tempDir } from "../tmp.js";
import { reviewUserFixture } from "../verify/review-user-fixture.js";

function g(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

function repo(): { gitDir: string; first: string; second: string } {
  const dir = tempDir("aio-clone-repo-");
  g(dir, "init", "-q");
  writeFileSync(join(dir, "a.txt"), "one\n");
  g(dir, "add", ".");
  g(dir, "commit", "-q", "-m", "one");
  const first = g(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "a.txt"), "two\n");
  g(dir, "commit", "-q", "-am", "two");
  return { gitDir: join(dir, ".git"), first, second: g(dir, "rev-parse", "HEAD") };
}

const RUN = "01JREVIEWRUN0000000000000A";

describe("ReviewRunner.clone", () => {
  it("makes a checkout of the commit, with HEAD at the snapshot's head", async () => {
    const f = reviewUserFixture();
    const { gitDir, first, second } = repo();
    const dest = join(runsDir(f.paths), RUN, "checkouts", "F-0001-tip");
    const result = await f.runner().clone(gitDir, second, first, dest);
    expect(result).toEqual({ ok: true });
    expect(readFileSync(join(dest, "a.txt"), "utf8")).toBe("two\n");
    // The difference from HEAD shows as an uncommitted change.
    expect(g(dest, "rev-parse", "HEAD")).toBe(first);
    expect(g(dest, "status", "--porcelain")).toBe("M a.txt");
    expect(f.invocations().at(-1)).toEqual(["clone", gitDir, second, first, dest]);
  });

  it("reports git's error and leaves nothing behind when the commit is unknown", async () => {
    const f = reviewUserFixture();
    const { gitDir, first } = repo();
    const dest = join(runsDir(f.paths), RUN, "checkouts", "F-0002-tip");
    const missing = "0".repeat(40);
    const result = await f.runner().clone(gitDir, missing, first, dest);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/clone/);
    expect(result.error).toMatch(/0000000000/);
    expect(existsSync(dest)).toBe(false);
  });

  it("reports the launcher's refusal of a destination outside the runs folder", async () => {
    const f = reviewUserFixture();
    const { gitDir, first } = repo();
    const result = await f.runner().clone(gitDir, first, first, join(f.root, "elsewhere"));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/^aio-review-run: Usage: clone/);
  });
});
