import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeBundle, prepareCheckout } from "../src/index.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Bench", "-c", "user.email=bench@example.com", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

/** A source repository with a base commit, a tip commit, and a later commit. */
function sourceRepo(): { dir: string; base: string; tip: string } {
  const dir = mkdtempSync(join(tmpdir(), "review-bench-src-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "base\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "app.ts"), "export const x = 1;\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "tip");
  const tip = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, "later.ts"), "later\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "later");
  return { dir, base, tip };
}

function caseDir(base: string, tip: string): string {
  const dir = mkdtempSync(join(tmpdir(), "review-bench-case-"));
  writeFileSync(
    join(dir, "case.json"),
    JSON.stringify({
      id: "sample",
      title: "Sample",
      base,
      tip,
      bundle: "repo.bundle",
      key: "key.json",
    }),
  );
  return dir;
}

describe("case bundles", () => {
  it("bundles the case's base and tip and checks them out on bench branches, leaving the source unchanged", () => {
    const src = sourceRepo();
    const dir = caseDir(src.base, src.tip);
    const refsBefore = git(src.dir, "show-ref");

    makeBundle(dir, src.dir);
    expect(git(src.dir, "show-ref")).toBe(refsBefore);

    const work = join(mkdtempSync(join(tmpdir(), "review-bench-work-")), "checkout");
    prepareCheckout(dir, work);
    expect(git(work, "rev-parse", "bench-base")).toBe(src.base);
    expect(git(work, "rev-parse", "HEAD")).toBe(src.tip);
    expect(git(work, "branch", "--show-current")).toBe("bench-tip");
    expect(existsSync(join(work, "later.ts"))).toBe(false);
    expect(git(work, "remote")).toBe("");
    // An empty policy file gives the engine's default policy, not the caller's project's.
    expect(readFileSync(join(work, ".aio", "policy.yaml"), "utf8")).toBe("");
    expect(git(work, "status", "--porcelain")).toBe("");
  });

  it("refuses to check out into a folder that isn't empty", () => {
    const src = sourceRepo();
    const dir = caseDir(src.base, src.tip);
    makeBundle(dir, src.dir);
    const work = mkdtempSync(join(tmpdir(), "review-bench-work-"));
    mkdirSync(join(work, "x"));
    expect(() => prepareCheckout(dir, work)).toThrow(/isn't empty/);
  });

  it("refuses a source repository whose tip isn't the case's tip", () => {
    const src = sourceRepo();
    const dir = caseDir(src.base, "0".repeat(40));
    expect(() => makeBundle(dir, src.dir)).toThrow(/doesn't have/);
  });
});
