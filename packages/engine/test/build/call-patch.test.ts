// The recorder for replay: each seat call that can write leaves a compressed
// patch that applies to the call's start and gives the worktree at its end.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  callPatchStart,
  recordCallPatch,
  type CallPatchRecord,
} from "../../src/build/call-patch.js";
import { BuildStore } from "../../src/build/store.js";
import { ProcessRunner } from "../../src/range/exec.js";
import { Git } from "../../src/range/git.js";
import { tempDir } from "../tmp.js";
import { CART_DONE, CART_WRONG, REPORT, buildWorld, cartPlan } from "./harness.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

/** A repository with two files and one commit, and a build store beside it. */
function repo(): { root: string; git: Git; store: BuildStore } {
  const root = tempDir("aio-call-patch-");
  writeFileSync(join(root, "a.txt"), "one\n");
  writeFileSync(join(root, "b.txt"), "two\n");
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  const project = tempDir("aio-call-patch-project-");
  return {
    root,
    git: new Git(new ProcessRunner(), root, { literalPathspecs: true }),
    store: new BuildStore(project, "cart"),
  };
}

const now = () => new Date("2026-12-03T10:00:00.000Z");

/** Applies a stored patch to `start` in a fresh checkout and returns the resulting tree. */
function applied(root: string, record: CallPatchRecord, patchFile: string): string {
  const out = tempDir("aio-call-patch-apply-");
  const checkout = join(out, "co");
  git(root, "worktree", "add", "-q", "--detach", checkout, record.start);
  const patch = join(out, "call.patch");
  writeFileSync(patch, gunzipSync(readFileSync(patchFile)));
  git(checkout, "apply", "--binary", "--index", patch);
  return git(checkout, "write-tree");
}

describe("the call recorder", () => {
  it("saves a patch that applies to the call's start and gives the tree at its end", async () => {
    const { root, git: g, store } = repo();
    // Uncommitted work from before the call belongs to the start, not the patch.
    writeFileSync(join(root, "b.txt"), "two, edited before the call\n");
    const start = await callPatchStart(g);

    writeFileSync(join(root, "a.txt"), "one, changed\n");
    git(root, "add", "a.txt");
    git(root, "commit", "-q", "-m", "agent commit");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "new.txt"), "untracked\n");
    writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 255, 0, 7]));
    const record = await recordCallPatch(g, store, "T1-attempt-1", start, { now });

    expect(record).toMatchObject({
      key: "T1-attempt-1",
      startHead: start.head,
      start: start.snapshot,
      files: 3,
      patch: "T1-attempt-1.patch.gz",
    });
    expect(record.endHead).not.toBe(start.head);
    expect(record.note).toBeUndefined();
    const patchFile = store.callPatchPath("T1-attempt-1");
    expect(record.storedBytes).toBe(readFileSync(patchFile).length);
    expect(JSON.parse(readFileSync(store.callPatchRecordPath("T1-attempt-1"), "utf8"))).toEqual(
      record,
    );
    expect(applied(root, record, patchFile)).toBe(git(root, "rev-parse", `${record.end}^{tree}`));
    // The recorder leaves the worktree, its index, and the branch as the call did.
    // `git()` trims the output, so the first line loses its leading space.
    expect(git(root, "status", "--porcelain").split("\n")).toEqual([
      "M b.txt",
      "?? bin.dat",
      "?? src/",
    ]);
    expect(git(root, "rev-parse", "HEAD")).toBe(record.endHead);
  });

  it("records a call that changed nothing without a patch file", async () => {
    const { git: g, store } = repo();
    const start = await callPatchStart(g);
    const record = await recordCallPatch(g, store, "T1-attempt-1", start, { now });
    expect(record).toMatchObject({ files: 0, bytes: 0, patch: null, storedBytes: null });
    expect(record.note).toMatch(/changed no file/);
    expect(existsSync(store.callPatchPath("T1-attempt-1"))).toBe(false);
  });

  it("notes a patch over the cap in the record and stores no patch file", async () => {
    const { root, git: g, store } = repo();
    const start = await callPatchStart(g);
    writeFileSync(join(root, "a.txt"), `${"x".repeat(4000)}\n`);
    const record = await recordCallPatch(g, store, "T1-attempt-1", start, { now, capBytes: 10 });
    expect(record).toMatchObject({ files: 1, patch: null, storedBytes: null });
    expect(record.bytes).toBeGreaterThan(4000);
    expect(record.note).toMatch(/over the cap of 10 bytes/);
    expect(existsSync(store.callPatchPath("T1-attempt-1"))).toBe(false);
  });
});

describe("a build's seat calls", () => {
  it("leave a patch for each call that writes", async () => {
    const world = await buildWorld();
    world.script({
      claude: [
        { match: "Task T1", times: 1, output: REPORT, writeFiles: { "src/cart.mjs": CART_WRONG } },
        { match: "Task T1", output: REPORT, writeFiles: { "src/cart.mjs": CART_DONE } },
      ],
      codex: [
        { match: "Task T1", times: 1, output: REPORT, writeFiles: { "src/cart.mjs": CART_WRONG } },
        { match: "Task T1", output: REPORT, writeFiles: { "src/cart.mjs": CART_DONE } },
      ],
    });
    await world.start("cart-total", cartPlan());
    const state = await world.settle("cart-total");
    expect(state.tasks.find((t) => t.id === "T1")?.status).toBe("done");

    const records = world.jsonFiles("cart-total", "calls/patches") as CallPatchRecord[];
    const keys = records.map((r) => r.key);
    expect(keys).toEqual(["T1-attempt-1", "T1-attempt-2"]);
    const second = records[1] as CallPatchRecord;
    const patch = gunzipSync(
      readFileSync(join(world.dir("cart-total"), "calls", "patches", second.patch ?? "")),
    ).toString("utf8");
    expect(patch).toContain("src/cart.mjs");
    expect(patch).toContain("+  return items.reduce");
    // Every call record that a patch names is a finished call's record.
    for (const key of keys) {
      expect(existsSync(join(world.dir("cart-total"), "calls", `${key}.json`))).toBe(true);
    }
  });
});
