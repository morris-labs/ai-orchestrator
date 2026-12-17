// The startup reaper: what it removes from the engine's temporary folder,
// and what it must leave for a run or a call that's still live.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reapEngineTempPaths } from "../../src/process/temp-reaper.js";
import { tempDir } from "../tmp.js";

const RUN_A = "01JD0000000000000000000AAA";
const RUN_B = "01JD0000000000000000000BBB";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

/** A repository with one commit, in a folder of its own. */
function repo(): string {
  const dir = path.join(tempDir("aio-reaper-repo-"), "repo");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(
    dir,
    "-c",
    "user.email=dev@example.com",
    "-c",
    "user.name=Dev",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "first",
  );
  return dir;
}

/** A detached worktree of `source` at `at`, as the engine's checkouts are. */
function checkout(source: string, at: string): string {
  mkdirSync(path.dirname(at), { recursive: true });
  git(source, "worktree", "add", "-q", "--detach", at, "HEAD");
  return at;
}

function parent(): string {
  return tempDir("aio-reaper-");
}

describe("reapEngineTempPaths", () => {
  it("removes a run checkout whose repository is gone, and keeps one whose repository is there", () => {
    const temp = parent();
    const gone = repo();
    const kept = repo();
    checkout(gone, path.join(temp, `aio-tip-${RUN_A}`));
    checkout(kept, path.join(temp, `aio-tip-${RUN_B}`));
    rmSync(path.dirname(gone), { recursive: true, force: true });

    const removed = reapEngineTempPaths({ parent: temp });

    expect(removed).toEqual([`aio-tip-${RUN_A}`]);
    expect(existsSync(path.join(temp, `aio-tip-${RUN_A}`))).toBe(false);
    expect(existsSync(path.join(temp, `aio-tip-${RUN_B}`))).toBe(true);
  });

  it("reads a relative repository link from the checkout's own folder", () => {
    const temp = parent();
    const kept = repo();
    const at = checkout(kept, path.join(temp, `aio-tip-${RUN_A}`));
    const admin = git(at, "rev-parse", "--absolute-git-dir");
    writeFileSync(path.join(at, ".git"), `gitdir: ${path.relative(at, admin)}\n`);

    expect(reapEngineTempPaths({ parent: temp })).toEqual([]);
  });

  it("removes a script checkout folder only when every checkout in it is stale", () => {
    const temp = parent();
    const gone = repo();
    const kept = repo();
    checkout(gone, path.join(temp, `aio-scripts-${RUN_A}`, "F-1"));
    checkout(gone, path.join(temp, `aio-scripts-${RUN_B}`, "F-1"));
    checkout(kept, path.join(temp, `aio-scripts-${RUN_B}`, "F-2"));
    rmSync(path.dirname(gone), { recursive: true, force: true });

    expect(reapEngineTempPaths({ parent: temp })).toEqual([`aio-scripts-${RUN_A}`]);
    expect(existsSync(path.join(temp, `aio-scripts-${RUN_B}`, "F-2"))).toBe(true);
  });

  it("removes the checkouts of the project's ended runs, and keeps those of a run that can go on", () => {
    const temp = parent();
    const project = repo();
    const run = (id: string, status: string) => {
      const dir = path.join(project, ".aio", "runs", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "state.json"), JSON.stringify({ id, status }));
    };
    run(RUN_A, "finished");
    run(RUN_B, "paused");
    for (const id of [RUN_A, RUN_B]) {
      checkout(project, path.join(temp, `aio-tip-${id}`));
      checkout(project, path.join(temp, `aio-base-${id}`));
      checkout(project, path.join(temp, `aio-scripts-${id}`, "F-1"));
    }

    expect(reapEngineTempPaths({ parent: temp, projectRoot: project })).toEqual([
      `aio-base-${RUN_A}`,
      `aio-scripts-${RUN_A}`,
      `aio-tip-${RUN_A}`,
    ]);
    for (const kind of ["tip", "base", "scripts"]) {
      expect(existsSync(path.join(temp, `aio-${kind}-${RUN_B}`))).toBe(true);
    }
  });

  it("removes a call's folder or file when the process that made it has exited", () => {
    const temp = parent();
    const dead = spawnSync("true").pid;
    const live = process.pid;
    const made = [
      `aio-claude-mcp-${dead}-AbC123`,
      `aio-codex-${dead}-AbC123`,
      `aio-copilot-${dead}-AbC123`,
      `aio-brief-base-${dead}-AbC123`,
      `aio-brief-tests-${dead}-AbC123`,
      `aio-fresh-clone-${dead}-AbC123`,
      `aio-harden-use-${dead}-AbC123`,
      `aio-index-call-${dead}-0b7c`,
      `aio-index-range-${dead}-0b7c`,
      `aio-base-${dead}-1765000000000`,
      `aio-claude-mcp-${live}-AbC123`,
      `aio-codex-${live}-AbC123`,
      // A name from before calls carried their process: nothing proves it's stale.
      "aio-claude-mcp-AbC123",
    ];
    for (const name of made) mkdirSync(path.join(temp, name));
    writeFileSync(path.join(temp, `aio-call-patch-${dead}-0b7c.patch`), "");
    writeFileSync(path.join(temp, `aio-call-patch-${live}-0b7c.patch`), "");

    expect(reapEngineTempPaths({ parent: temp })).toEqual(
      [...made.slice(0, 10), `aio-call-patch-${dead}-0b7c.patch`].sort(),
    );
    expect(readdirSync(temp).sort()).toEqual(
      [
        `aio-claude-mcp-${live}-AbC123`,
        `aio-codex-${live}-AbC123`,
        "aio-claude-mcp-AbC123",
        `aio-call-patch-${live}-0b7c.patch`,
      ].sort(),
    );
  });

  it("leaves entries it doesn't know, links, and a missing folder alone", () => {
    const temp = parent();
    const dead = spawnSync("true").pid;
    const target = tempDir("aio-reaper-target-");
    symlinkSync(target, path.join(temp, `aio-codex-${dead}-AbC123`));
    mkdirSync(path.join(temp, `notes-${dead}-x`));

    expect(reapEngineTempPaths({ parent: temp })).toEqual([]);
    expect(existsSync(target)).toBe(true);
    expect(reapEngineTempPaths({ parent: path.join(temp, "missing") })).toEqual([]);
  });
});
