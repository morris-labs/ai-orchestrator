import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tempDir } from "./tmp.js";
import { describe, expect, it } from "vitest";
import { defaultResultsFile, readResults, saveResult } from "../src/index.js";
import { sampleRecord } from "./fixture.js";

describe("the results file", () => {
  it("adds records, and replaces a run's record when the run is scored again", () => {
    const file = join(tempDir("review-bench-results-"), "a", "results.jsonl");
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
    const file = join(tempDir("review-bench-results-"), "results.jsonl");
    saveResult(file, sampleRecord());
    saveResult(file, sampleRecord({ case: "other" }));
    expect(readResults(file)).toHaveLength(2);
  });

  it("skips a line it can't read and says so", () => {
    const file = join(tempDir("review-bench-results-"), "results.jsonl");
    writeFileSync(file, `not json\n${JSON.stringify(sampleRecord())}\n`);
    const warnings: string[] = [];
    expect(readResults(file, (w) => warnings.push(w))).toHaveLength(1);
    expect(warnings[0]).toMatch(/line 1/);
  });

  it("keeps a line it can't read when it saves another record", () => {
    const file = join(tempDir("review-bench-results-"), "results.jsonl");
    writeFileSync(file, `{"torn": \n${JSON.stringify(sampleRecord())}\n`);
    saveResult(file, sampleRecord({ runId: "01RUNB" }));
    saveResult(file, sampleRecord({ scoredAt: "2026-02-01T00:00:00.000Z" }));
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines[0]).toBe('{"torn": ');
    expect(lines).toHaveLength(3);
  });

  it("waits for another writer's lock, and takes a stale one", async () => {
    const file = join(tempDir("review-bench-results-"), "results.jsonl");
    const lock = `${file}.lock`;
    writeFileSync(lock, "");
    // Another writer lets go of the lock in a moment.
    const other = spawn("sh", ["-c", `sleep 0.3; rm -f '${lock}'`]);
    const closed = new Promise((r) => other.on("close", r));
    saveResult(file, sampleRecord());
    await closed;
    expect(readResults(file)).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);

    writeFileSync(lock, "");
    const old = new Date(Date.now() - 120_000);
    utimesSync(lock, old, old);
    saveResult(file, sampleRecord({ runId: "01RUNB" }));
    expect(readResults(file)).toHaveLength(2);

    writeFileSync(lock, "");
    expect(() =>
      saveResult(file, sampleRecord({ runId: "01RUNC" }), { lockTimeoutMs: 100 }),
    ).toThrow(/Another writer holds/);
    expect(readResults(file)).toHaveLength(2);
  });

  it("leaves a stale lock to the writer that is already taking it", () => {
    const file = join(tempDir("review-bench-results-"), "results.jsonl");
    const lock = `${file}.lock`;
    const old = new Date(Date.now() - 120_000);
    writeFileSync(lock, "");
    utimesSync(lock, old, old);
    // Another writer holds the guard: it saw the lock stale too, and it can
    // make a fresh lock in its place, which this writer must not remove.
    writeFileSync(`${lock}.stale`, "");
    expect(() => saveResult(file, sampleRecord(), { lockTimeoutMs: 100 })).toThrow(
      /Another writer holds/,
    );
    expect(existsSync(lock)).toBe(true);
    expect(readResults(file)).toEqual([]);

    // A guard that a crash left stale goes, and then the stale lock does.
    utimesSync(`${lock}.stale`, old, old);
    saveResult(file, sampleRecord());
    expect(readResults(file)).toHaveLength(1);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(`${lock}.stale`)).toBe(false);
  });

  it("lives in the main checkout's .aio folder, also when you work in a linked worktree", () => {
    const root = realpathSync(tempDir("review-bench-repo-"));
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

  it("lives at the top of a submodule's work tree, from any folder in it", () => {
    const base = realpathSync(tempDir("review-bench-sub-"));
    const g = (cwd: string, ...a: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Bench",
          "-c",
          "user.email=bench@example.com",
          "-c",
          "protocol.file.allow=always",
          ...a,
        ],
        { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
    const lib = join(base, "lib");
    const app = join(base, "app");
    for (const d of [lib, app]) {
      mkdirSync(d);
      g(d, "init", "-q");
      g(d, "commit", "-q", "--allow-empty", "-m", "base");
    }
    g(app, "submodule", "add", "-q", lib, "vendor/lib");
    mkdirSync(join(app, "vendor", "lib", "src"));
    const expected = join(app, "vendor", "lib", ".aio", "review-bench", "results.jsonl");
    expect(defaultResultsFile(join(app, "vendor", "lib"))).toBe(expected);
    expect(defaultResultsFile(join(app, "vendor", "lib", "src"))).toBe(expected);
  });

  it("falls back to the working folder outside a Git repository", () => {
    const dir = realpathSync(tempDir("review-bench-plain-"));
    expect(defaultResultsFile(dir)).toBe(join(dir, ".aio", "review-bench", "results.jsonl"));
  });
});
