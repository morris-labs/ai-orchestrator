import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, makeBundle, type Io } from "../src/index.js";
import { makeRun } from "./fixture.js";

function io(): Io & { out: string; err: string; calls: string[][] } {
  const box = {
    out: "",
    err: "",
    calls: [] as string[][],
    stdout: (s: string) => void (box.out += s),
    stderr: (s: string) => void (box.err += s),
    exec: (cmd: string, args: string[]) => {
      box.calls.push([cmd, ...args]);
      return 0;
    },
  };
  return box;
}

function sampleCase(): string {
  const src = mkdtempSync(join(tmpdir(), "review-bench-src-"));
  const g = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=Bench", "-c", "user.email=bench@example.com", ...a], {
      cwd: src,
      encoding: "utf8",
    }).trim();
  g("init", "-q");
  writeFileSync(join(src, "a.txt"), "a\n");
  g("add", ".");
  g("commit", "-q", "-m", "base");
  const base = g("rev-parse", "HEAD");
  writeFileSync(join(src, "b.txt"), "b\n");
  g("add", ".");
  g("commit", "-q", "-m", "tip");
  const tip = g("rev-parse", "HEAD");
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
  writeFileSync(
    join(dir, "key.json"),
    JSON.stringify({
      case: "sample",
      entries: [
        {
          id: "K-01",
          title: "Bug",
          files: ["b.txt"],
          symbol: "b",
          severity: "P3",
          sources: ["hunt"],
          match: { files: ["b.txt"], all: [["bug"]] },
        },
      ],
    }),
  );
  makeBundle(dir, src);
  return dir;
}

describe("main", () => {
  it("refuses a run without a budget before it checks anything out or calls aio", async () => {
    const dir = sampleCase();
    const work = join(mkdtempSync(join(tmpdir(), "review-bench-work-")), "w");
    const box = io();
    const code = await main(["run", "--case-dir", dir, "--project", "p", "--work-dir", work], box);
    expect(code).toBe(2);
    expect(box.err).toMatch(/needs a budget/);
    expect(existsSync(work)).toBe(false);
    expect(box.calls).toEqual([]);
  });

  it("checks the case out and starts aio review with the budget", async () => {
    const dir = sampleCase();
    const work = join(mkdtempSync(join(tmpdir(), "review-bench-work-")), "w");
    const box = io();
    const code = await main(
      [
        "run",
        "--case-dir",
        dir,
        "--project",
        "p",
        "--work-dir",
        work,
        "--budget-calls",
        "30",
        "--stop-after",
        "find",
        "--",
        "--depth",
        "standard",
      ],
      box,
    );
    expect(code).toBe(0);
    expect(existsSync(join(work, ".git"))).toBe(true);
    expect(box.calls).toHaveLength(1);
    const call = box.calls[0] as string[];
    expect(call[0]).toBe("aio");
    expect(call).toEqual(
      expect.arrayContaining(["--budget-calls", "30", "--stop-after", "find", "--depth"]),
    );
  });

  it("prints the aio command without running it on a dry run", async () => {
    const dir = sampleCase();
    const work = join(mkdtempSync(join(tmpdir(), "review-bench-work-")), "w");
    const box = io();
    const code = await main(
      [
        "run",
        "--case-dir",
        dir,
        "--project",
        "p",
        "--work-dir",
        work,
        "--budget-tokens",
        "1000",
        "--dry-run",
      ],
      box,
    );
    expect(code).toBe(0);
    expect(box.calls).toEqual([]);
    expect(box.out).toContain("aio review start --project p");
    expect(existsSync(work)).toBe(false);
  });

  it("scores a run folder against a case's key, as text or JSON", async () => {
    const dir = sampleCase();
    const run = makeRun({ findings: [{ id: "F-0001", file: "b.txt", title: "A bug" }] });
    const text = io();
    expect(await main(["score", "--case-dir", dir, run], text)).toBe(0);
    expect(text.out).toContain("Recall (found / total): all 1/1");
    const json = io();
    expect(await main(["score", "--case-dir", dir, "--json", run], json)).toBe(0);
    expect(JSON.parse(json.out).entries[0]).toMatchObject({ id: "K-01", status: "found" });
  });
});
