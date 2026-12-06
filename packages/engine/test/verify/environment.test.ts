import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExecaRunner, ShellRunner } from "../../src/range/exec.js";
import { Git } from "../../src/range/git.js";
import { ScriptEnvironment, ScriptEnvironmentError } from "../../src/verify/environment.js";
import { tempDir } from "../tmp.js";

function g(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

/** A repository with installed dependencies that git ignores, at the root and in a package. */
function repo(): { dir: string; commit: string } {
  const dir = tempDir("aio-env-repo-");
  g(dir, "init", "-q");
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
  mkdirSync(join(dir, "packages", "app"), { recursive: true });
  writeFileSync(join(dir, "packages", "app", "index.js"), "module.exports = require('helper');\n");
  writeFileSync(join(dir, "main.js"), "module.exports = require('dep');\n");
  g(dir, "add", ".");
  g(dir, "commit", "-q", "-m", "base");
  mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "dep", "index.js"), "module.exports = 41;\n");
  mkdirSync(join(dir, "packages", "app", "node_modules", "helper"), { recursive: true });
  writeFileSync(
    join(dir, "packages", "app", "node_modules", "helper", "index.js"),
    "module.exports = 'helper';\n",
  );
  return { dir, commit: g(dir, "rev-parse", "HEAD") };
}

function environment(source: string, setup: { command: string; cwd?: string }[] = []) {
  const runner = new ExecaRunner();
  return new ScriptEnvironment({
    git: new Git(runner, source),
    shell: new ShellRunner(runner),
    dir: join(tempDir("aio-env-scripts-"), "scripts"),
    sourceRepo: source,
    setup,
    timeoutMs: 60_000,
  });
}

function node(dir: string, code: string): string {
  return execFileSync("node", ["-e", code], { cwd: dir, encoding: "utf8" }).trim();
}

describe("ScriptEnvironment", () => {
  it("lets a script in its checkout load the reviewed checkout's installed dependencies", async () => {
    const { dir, commit } = repo();
    const env = environment(dir);
    expect(await env.kind()).toBe("linked");
    const loaded = await env.inCheckout("F-0001-tip", "tip", { commit, head: commit }, (co) =>
      Promise.resolve([
        node(co, "console.log(require('./main.js'))"),
        node(co, "console.log(require('./packages/app/index.js'))"),
        co,
      ]),
    );
    expect(loaded.slice(0, 2)).toEqual(["41", "helper"]);
    // The checkout is gone afterwards, and the reviewed checkout keeps its files.
    expect(existsSync(loaded[2] as string)).toBe(false);
    expect(existsSync(join(dir, "node_modules", "dep", "index.js"))).toBe(true);
    await env.dispose();
  });

  it("links the dependencies into a checkout that a disprover reads, so its own runs load them", async () => {
    const { dir, commit } = repo();
    const env = environment(dir);
    const read = join(tempDir("aio-env-read-"), "tip");
    g(dir, "worktree", "add", "-q", "--detach", read, commit);
    const targets = await env.linkInto(read, "tip", { commit, head: commit });
    expect(node(read, "console.log(require('./main.js'))")).toBe("41");
    expect(node(read, "console.log(require('./packages/app/index.js'))")).toBe("helper");
    // It names the folders the links point to, which the disprover may read.
    expect([...targets].sort()).toEqual(
      [join(dir, "node_modules"), join(dir, "packages", "app", "node_modules")].sort(),
    );
    // A second call leaves the links as they are and names the same folders.
    expect([...(await env.linkInto(read, "tip", { commit, head: commit }))].sort()).toEqual(
      [...targets].sort(),
    );
    await env.dispose();
  });

  it("has no dependencies to offer when the reviewed checkout has none and the policy no setup", async () => {
    const dir = tempDir("aio-env-bare-");
    g(dir, "init", "-q");
    writeFileSync(join(dir, "a.txt"), "a\n");
    g(dir, "add", ".");
    g(dir, "commit", "-q", "-m", "a");
    expect(await environment(dir).kind()).toBe("none");
  });

  it("runs the policy's setup commands once per commit and shares what they installed", async () => {
    const { dir, commit } = repo();
    const counter = join(tempDir("aio-env-count-"), "count");
    const env = environment(dir, [
      {
        command: `mkdir -p node_modules/dep && echo 'module.exports = 7;' > node_modules/dep/index.js && echo run >> ${counter}`,
      },
    ]);
    expect(await env.kind()).toBe("setup");
    const state = { commit, head: commit };
    const [a, b] = await Promise.all([
      env.inCheckout("F-0001-tip", "tip", state, (co) =>
        Promise.resolve(node(co, "console.log(require('./main.js'))")),
      ),
      env.inCheckout("F-0002-tip", "tip", state, (co) =>
        Promise.resolve(node(co, "console.log(require('./main.js'))")),
      ),
    ]);
    // The setup's own install, not the reviewed checkout's 41.
    expect([a, b]).toEqual(["7", "7"]);
    expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
    await env.dispose();
  });

  it("reports a failed setup as an environment error and never runs the script", async () => {
    const { dir, commit } = repo();
    const env = environment(dir, [{ command: "echo no registry >&2; exit 3" }]);
    let ran = false;
    const error = await env
      .inCheckout("F-0001-tip", "tip", { commit, head: commit }, () => {
        ran = true;
        return Promise.resolve();
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScriptEnvironmentError);
    expect((error as Error).message).toMatch(/exit 3.*no registry/s);
    expect(ran).toBe(false);
    await env.dispose();
  });
});
