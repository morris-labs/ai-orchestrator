// A review-user run's session logs on the review volume: a run that can go
// on keeps them, since a resumed session reads its log, and a run that
// finishes or is cancelled removes them through the launcher. Other runs'
// logs stay. The launcher runs through a fake sudo
// (`test/verify/review-user-fixture.ts`).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readOnlyCheckoutPath } from "../../src/state/checkout.js";
import { disposeCheckouts } from "../../src/state/steps.js";
import { baseWorktreePath } from "../../src/verify/verify.js";
import { claudeProjectFolder } from "../../src/verify/review-logs.js";
import { reviewUserFixture, type ReviewUserFixture } from "../verify/review-user-fixture.js";
import { contextOf, makeRun } from "./harness.js";

const OTHER_RUN = "01JFANTHERRVN0000000000000";
const SESSION = "0f8e2a6c-1234-4abc-9def-0123456789ab";

/** A Claude project folder for working folder `cwd`, with one session log. */
function claudeFolder(f: ReviewUserFixture, cwd: string): string {
  const dir = join(f.root, "claude/personal/projects", claudeProjectFolder(cwd));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SESSION}.jsonl`), "{}\n");
  return dir;
}

/** A Codex rollout whose first line names working folder `cwd`. */
function rollout(f: ReviewUserFixture, cwd: string): string {
  const dir = join(f.root, "codex/work/sessions/2026/12/07");
  mkdirSync(dir, { recursive: true });
  const file = join(
    dir,
    `rollout-2026-12-07T10-00-00-${claudeProjectFolder(cwd).slice(-26)}.jsonl`,
  );
  writeFileSync(file, `${JSON.stringify({ type: "session_meta", payload: { cwd } })}\n`);
  return file;
}

async function reviewUserRun() {
  const f = reviewUserFixture();
  const h = await makeRun({
    deps: { reviewIsolation: { runner: f.runner(), paths: f.paths } },
  });
  const id = h.run.id;
  expect(h.run.state.isolation?.effective).toBe("review-user");
  const logs = {
    tip: claudeFolder(f, readOnlyCheckoutPath(id)),
    base: claudeFolder(f, baseWorktreePath(id)),
    rollout: rollout(f, readOnlyCheckoutPath(id)),
    other: claudeFolder(f, readOnlyCheckoutPath(OTHER_RUN)),
    otherRollout: rollout(f, baseWorktreePath(OTHER_RUN)),
    shared: claudeFolder(f, h.repo),
  };
  return { f, h, logs };
}

describe("a review-user run's session logs", () => {
  it("stay while the run can go on, and go when it ends; other runs' logs stay", async () => {
    const { h, logs } = await reviewUserRun();
    const ctx = contextOf(h.run);
    await disposeCheckouts(ctx);
    for (const path of Object.values(logs)) expect([path, existsSync(path)]).toEqual([path, true]);
    await disposeCheckouts(ctx, { final: true });
    expect(existsSync(logs.tip)).toBe(false);
    expect(existsSync(logs.base)).toBe(false);
    expect(existsSync(logs.rollout)).toBe(false);
    expect(existsSync(logs.other)).toBe(true);
    expect(existsSync(logs.otherRollout)).toBe(true);
    // The repository's folder holds every run's clustering calls, and its
    // recent sessions stay.
    expect(existsSync(join(logs.shared, `${SESSION}.jsonl`))).toBe(true);
  });

  it("go when a run that never ran a script is cancelled", async () => {
    const { f, h, logs } = await reviewUserRun();
    await h.run.cancel();
    expect(h.run.status).toBe("cancelled");
    expect(existsSync(logs.tip)).toBe(false);
    expect(existsSync(logs.other)).toBe(true);
    expect(f.invocations().map((a) => a[0])).toContain("session-logs");
  });

  it("stay for a run that runs its review roles as the container user", async () => {
    const f = reviewUserFixture();
    const h = await makeRun({
      deps: { reviewIsolation: { runner: f.runner(), paths: f.paths, mode: () => "off" } },
    });
    expect(h.run.state.isolation?.effective).toBe("container-user");
    const tip = claudeFolder(f, readOnlyCheckoutPath(h.run.id));
    await h.run.cancel();
    expect(existsSync(tip)).toBe(true);
    expect(f.invocations().map((a) => a[0])).not.toContain("session-logs");
  });
});
