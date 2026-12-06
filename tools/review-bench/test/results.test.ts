import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultResultsFile, readResults, saveResult } from "../src/index.js";
import { sampleRecord } from "./fixture.js";

describe("the results file", () => {
  it("adds records, and replaces a run's record when the run is scored again", () => {
    const file = join(mkdtempSync(join(tmpdir(), "review-bench-results-")), "a", "results.jsonl");
    expect(readResults(file)).toEqual([]);
    saveResult(file, sampleRecord());
    saveResult(file, sampleRecord({ runId: "01RUNB" }));
    saveResult(file, sampleRecord({ scoredAt: "2026-02-01T00:00:00.000Z" }));
    const records = readResults(file);
    expect(records.map((r) => r.runId)).toEqual(["01RUNA", "01RUNB"]);
    expect(records[0]?.scoredAt).toBe("2026-02-01T00:00:00.000Z");
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("keeps one run's records for two cases apart", () => {
    const file = join(mkdtempSync(join(tmpdir(), "review-bench-results-")), "results.jsonl");
    saveResult(file, sampleRecord());
    saveResult(file, sampleRecord({ case: "other" }));
    expect(readResults(file)).toHaveLength(2);
  });

  it("skips a line it can't read and says so", () => {
    const file = join(mkdtempSync(join(tmpdir(), "review-bench-results-")), "results.jsonl");
    writeFileSync(file, `not json\n${JSON.stringify(sampleRecord())}\n`);
    const warnings: string[] = [];
    expect(readResults(file, (w) => warnings.push(w))).toHaveLength(1);
    expect(warnings[0]).toMatch(/line 1/);
  });

  it("lives in the main checkout's .aio folder, also when you work in a linked worktree", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "review-bench-repo-")));
    const g = (cwd: string, ...a: string[]) =>
      execFileSync("git", ["-c", "user.name=Bench", "-c", "user.email=bench@example.com", ...a], {
        cwd,
        encoding: "utf8",
      });
    g(root, "init", "-q");
    g(root, "commit", "-q", "--allow-empty", "-m", "base");
    const worktree = join(root, "wt");
    g(root, "worktree", "add", "-q", worktree);
    mkdirSync(join(worktree, "sub"));
    const expected = join(root, ".aio", "review-bench", "results.jsonl");
    expect(defaultResultsFile(root)).toBe(expected);
    expect(defaultResultsFile(join(worktree, "sub"))).toBe(expected);
  });

  it("falls back to the working folder outside a Git repository", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-bench-plain-")));
    expect(defaultResultsFile(dir)).toBe(join(dir, ".aio", "review-bench", "results.jsonl"));
  });
});
