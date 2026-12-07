// The startup sweep of the review volume's run folders: it removes the
// folders of runs that can't resume, and of failed runs past the retention
// window, through the launcher's `cleanup` mode.
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runsDir } from "../../src/review-run/paths.js";
import { sweepReviewRuns } from "../../src/verify/review-user.js";
import { tempDir } from "../tmp.js";
import { reviewUserFixture } from "./review-user-fixture.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-07T12:00:00Z");

function ids(n: number): string {
  return `01JREVIEWRUN00000000000${String(n).padStart(3, "0")}`;
}

describe("sweepReviewRuns", () => {
  it("removes the folders of runs that can't resume and keeps the rest", async () => {
    const f = reviewUserFixture();
    const project = tempDir("aio-sweep-project-");
    const runs: Array<[string, string | null, number]> = [
      [ids(1), "finished", 1],
      [ids(2), "cancelled", 0],
      [ids(3), "failed", 10],
      [ids(4), "failed", 1],
      [ids(5), "running", 30],
      [ids(6), "waiting_decision", 30],
      [ids(7), "paused", 30],
      [ids(8), "pending", 30],
      [ids(9), null, 30],
    ];
    for (const [id, status, age] of runs) {
      mkdirSync(join(runsDir(f.paths), id, "scratch", "F-0001"), { recursive: true });
      if (status === null) continue;
      const record = join(project, ".aio", "runs", id);
      mkdirSync(record, { recursive: true });
      const at = new Date(NOW - age * DAY).toISOString();
      writeFileSync(join(record, "state.json"), JSON.stringify({ id, status, updatedAt: at }));
    }
    const removed = await sweepReviewRuns({
      runner: f.runner(),
      paths: f.paths,
      projectRoot: project,
      now: NOW,
      retentionMs: 7 * DAY,
    });
    expect(removed.sort()).toEqual([ids(1), ids(2), ids(3), ids(9)]);
    for (const [id] of runs) {
      const there = existsSync(join(runsDir(f.paths), id));
      expect([id, there]).toEqual([id, !removed.includes(id)]);
    }
    expect(f.invocations()).toContainEqual(["cleanup", join(runsDir(f.paths), ids(3))]);
  });

  it("skips links and odd names, and does nothing without a runs folder", async () => {
    const f = reviewUserFixture();
    const project = tempDir("aio-sweep-project-");
    expect(
      await sweepReviewRuns({ runner: f.runner(), paths: f.paths, projectRoot: project, now: NOW }),
    ).toEqual([]);
    mkdirSync(runsDir(f.paths));
    const elsewhere = tempDir("aio-sweep-elsewhere-");
    symlinkSync(elsewhere, join(runsDir(f.paths), ids(1)));
    mkdirSync(join(runsDir(f.paths), ".hidden"));
    expect(
      await sweepReviewRuns({ runner: f.runner(), paths: f.paths, projectRoot: project, now: NOW }),
    ).toEqual([]);
    expect(existsSync(elsewhere)).toBe(true);
    expect(f.invocations().filter((a) => a[0] === "cleanup")).toEqual([]);
  });
});
