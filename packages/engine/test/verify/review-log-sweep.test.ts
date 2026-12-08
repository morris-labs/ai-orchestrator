// The review user's session logs: Claude project folders and Codex rollouts
// on the review volume. The engine maps each to the run whose checkout was
// the call's working folder, removes a run's logs when the run ends and at
// startup for runs that ended, and removes logs it can't map once they are
// older than the retention window. The launcher lists and removes them.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  claudeProjectFolder,
  runOfClaudeFolder,
  runOfWorkingFolder,
  sweepReviewLogs,
} from "../../src/verify/review-logs.js";
import { tempDir } from "../tmp.js";
import { reviewUserFixture, type ReviewUserFixture } from "./review-user-fixture.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-07T12:00:00Z");
const PARENT = "/tmp/aio-1000";

function ids(n: number): string {
  return `01JRSWEEP00000000000000${String(n).padStart(3, "0")}`;
}

function session(n: number): string {
  return `0f8e2a6c-1234-4abc-9def-${String(n).padStart(12, "0")}`;
}

function age(path: string, days: number): void {
  const at = new Date(NOW - days * DAY);
  utimesSync(path, at, at);
}

/** A run record in `project` with `status`, last changed `days` ago. */
function record(project: string, id: string, status: string, days: number): void {
  const dir = join(project, ".aio", "runs", id);
  mkdirSync(dir, { recursive: true });
  const at = new Date(NOW - days * DAY).toISOString();
  writeFileSync(join(dir, "state.json"), JSON.stringify({ id, status, updatedAt: at }));
}

/** A Claude project folder for working folder `cwd` with one session, `days` old. */
function claudeFolder(f: ReviewUserFixture, cwd: string, n: number, days: number): string {
  const dir = join(f.root, "claude", "personal", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const log = join(dir, `${session(n)}.jsonl`);
  writeFileSync(log, "{}\n");
  age(log, days);
  age(dir, days);
  return dir;
}

/** A Codex rollout whose first line names `cwd`, `days` old. */
function rollout(f: ReviewUserFixture, cwd: string | null, n: number, days: number): string {
  const dir = join(f.root, "codex", "work", "sessions", "2026", "11", "20");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-11-20T10-00-00-${session(n)}.jsonl`);
  const meta = cwd === null ? { type: "event" } : { type: "session_meta", payload: { cwd } };
  writeFileSync(file, `${JSON.stringify(meta)}\n`);
  age(file, days);
  return file;
}

describe("the map from a log to its run", () => {
  it("names a working folder's Claude project folder as Claude Code does", () => {
    expect(claudeProjectFolder(`${PARENT}/aio-tip-${ids(1)}`)).toBe(
      `-tmp-aio-1000-aio-tip-${ids(1)}`,
    );
    expect(claudeProjectFolder("/home/u/Bin/my_app.v2")).toBe("-home-u-Bin-my-app-v2");
  });

  it("finds the run of a folder named after a run's tip or base checkout", () => {
    expect(runOfClaudeFolder(`-tmp-aio-1000-aio-tip-${ids(1)}`, [PARENT])).toBe(ids(1));
    expect(runOfClaudeFolder(`-tmp-aio-1000-aio-base-${ids(2)}`, [PARENT])).toBe(ids(2));
    expect(runOfWorkingFolder(`${PARENT}/aio-tip-${ids(3)}`, [PARENT])).toBe(ids(3));
    expect(runOfWorkingFolder(`${PARENT}/aio-base-${ids(4)}`, ["/elsewhere", PARENT])).toBe(ids(4));
  });

  it("maps nothing else to a run", () => {
    for (const folder of [
      "-home-u-p",
      `-tmp-aio-1001-aio-tip-${ids(1)}`,
      `-tmp-aio-1000-aio-scripts-${ids(1)}`,
      `-tmp-aio-1000-aio-tip-${ids(1)}-x`,
      `-tmp-aio-1000-aio-tip-${ids(1).toLowerCase()}`,
      `-tmp-aio-1000-aio-tip-run1`,
      `-tmp-aio-1000-x-aio-tip-${ids(1)}`,
    ]) {
      expect([folder, runOfClaudeFolder(folder, [PARENT])]).toEqual([folder, null]);
    }
    for (const cwd of [
      "/home/u/p",
      `${PARENT}/aio-tip-${ids(1)}/sub`,
      `/tmp/aio-1001/aio-tip-${ids(1)}`,
      `${PARENT}-aio-tip-${ids(1)}`,
    ]) {
      expect([cwd, runOfWorkingFolder(cwd, [PARENT])]).toEqual([cwd, null]);
    }
  });
});

describe("sweepReviewLogs", () => {
  it("removes the logs of runs that ended and old logs it can't map, and keeps the rest", async () => {
    const f = reviewUserFixture();
    const project = tempDir("aio-log-sweep-project-");
    const tip = (n: number) => `${PARENT}/aio-tip-${ids(n)}`;
    const runs: Array<[number, string | null, number, boolean]> = [
      // Run, status (null: no record), age of the record and the logs, removed.
      [1, "finished", 1, true],
      [2, "cancelled", 0, true],
      [3, "failed", 10, true],
      [4, "failed", 1, false],
      [5, "running", 30, false],
      [6, "waiting_decision", 30, false],
      [7, "paused", 30, false],
      [8, "pending", 30, false],
      [9, null, 1, false],
      [10, null, 10, true],
    ];
    const folders = new Map<number, string>();
    for (const [n, status, days] of runs) {
      if (status !== null) record(project, ids(n), status, days);
      folders.set(n, claudeFolder(f, tip(n), n, days));
    }
    const base = claudeFolder(f, `${PARENT}/aio-base-${ids(1)}`, 11, 1);
    const shared = join(f.root, "claude/personal/projects/-home-u-p");
    claudeFolder(f, "/home/u/p", 12, 10);
    claudeFolder(f, "/home/u/p", 13, 1);
    const rollouts: Array<[string, boolean]> = [
      [rollout(f, tip(1), 21, 1), true],
      [rollout(f, tip(5), 22, 30), false],
      [rollout(f, tip(9), 23, 1), false],
      [rollout(f, "/home/u/p", 24, 10), true],
      [rollout(f, "/home/u/p", 25, 1), false],
      [rollout(f, null, 26, 10), true],
    ];

    const removed = await sweepReviewLogs({
      runner: f.runner(),
      paths: f.paths,
      projectRoot: project,
      now: NOW,
      retentionMs: 7 * DAY,
      tempParents: [PARENT],
    });

    for (const [n, , , gone] of runs) {
      expect([n, existsSync(folders.get(n) as string)]).toEqual([n, !gone]);
    }
    expect(existsSync(base)).toBe(false);
    expect(existsSync(join(shared, `${session(12)}.jsonl`))).toBe(false);
    expect(existsSync(join(shared, `${session(13)}.jsonl`))).toBe(true);
    for (const [file, gone] of rollouts) expect([file, existsSync(file)]).toEqual([file, !gone]);
    expect(removed).toHaveLength(runs.filter((r) => r[3]).length + 1 + 1 + 3);
    // One listing and one removal, not one launcher call per log.
    expect(f.invocations().map((a) => a[0])).toEqual(["session-logs", "cleanup"]);
  });

  it("never follows a link at a run's folder name out of the volume", async () => {
    const f = reviewUserFixture();
    const project = tempDir("aio-log-sweep-project-");
    record(project, ids(1), "finished", 1);
    const outside = tempDir("aio-log-sweep-outside-");
    writeFileSync(join(outside, `${session(1)}.jsonl`), "keep");
    const projects = join(f.root, "claude/personal/projects");
    mkdirSync(projects, { recursive: true });
    symlinkSync(outside, join(projects, claudeProjectFolder(`${PARENT}/aio-tip-${ids(1)}`)));
    const removed = await sweepReviewLogs({
      runner: f.runner(),
      paths: f.paths,
      projectRoot: project,
      now: NOW,
      tempParents: [PARENT],
    });
    expect(removed).toEqual([]);
    expect(readFileSync(join(outside, `${session(1)}.jsonl`), "utf8")).toBe("keep");
  });

  it("leaves another engine's recent logs on a shared volume, whose runs it has no record of", async () => {
    const f = reviewUserFixture();
    const mine = tempDir("aio-log-sweep-mine-");
    const theirs = tempDir("aio-log-sweep-theirs-");
    record(mine, ids(1), "finished", 0);
    record(theirs, ids(2), "running", 0);
    const myFolder = claudeFolder(f, `${PARENT}/aio-tip-${ids(1)}`, 1, 0);
    const theirFolder = claudeFolder(f, `${PARENT}/aio-tip-${ids(2)}`, 2, 0);
    const theirRollout = rollout(f, `${PARENT}/aio-base-${ids(2)}`, 3, 0);
    const sweep = (projectRoot: string) =>
      sweepReviewLogs({
        runner: f.runner(),
        paths: f.paths,
        projectRoot,
        now: NOW,
        tempParents: [PARENT],
      });
    await sweep(mine);
    expect(existsSync(myFolder)).toBe(false);
    expect(existsSync(theirFolder)).toBe(true);
    expect(existsSync(theirRollout)).toBe(true);
    // The other engine removes them once its run ends.
    record(theirs, ids(2), "finished", 0);
    await sweep(theirs);
    expect(existsSync(theirFolder)).toBe(false);
    expect(existsSync(theirRollout)).toBe(false);
  });

  it("does nothing on a volume without logs, and reports a launcher that can't list", async () => {
    const f = reviewUserFixture();
    const project = tempDir("aio-log-sweep-project-");
    const opts = { paths: f.paths, projectRoot: project, now: NOW, tempParents: [PARENT] };
    expect(await sweepReviewLogs({ runner: f.runner(), ...opts })).toEqual([]);
    expect(f.invocations().map((a) => a[0])).toEqual(["session-logs"]);
    const errors: string[] = [];
    const refused = reviewUserFixture({ refuse: true });
    expect(
      await sweepReviewLogs({
        runner: refused.runner(),
        ...opts,
        paths: refused.paths,
        onError: (error) => errors.push(error),
      }),
    ).toEqual([]);
    expect(errors).toHaveLength(1);
  });
});
