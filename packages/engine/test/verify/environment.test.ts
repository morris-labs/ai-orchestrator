import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ExecaRunner, ShellRunner } from "../../src/range/exec.js";
import { Git } from "../../src/range/git.js";
import { ScriptEnvironment, ScriptEnvironmentError } from "../../src/verify/environment.js";
import { LINK_DIRS, ReviewUserWork } from "../../src/verify/review-user.js";
import { tempDir } from "../tmp.js";
import { reviewUserFixture, type ReviewUserFixture } from "./review-user-fixture.js";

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

type Mode = "engine" | "review user";

const RUN_ID = "01JREVIEWRUN0000000000000B";

/**
 * An environment as the engine's user, or as the review user through a
 * fake sudo, with `git` as the review user's git program.
 */
function build(
  source: string,
  setup: { command: string; cwd?: string }[],
  mode: Mode,
  reviewGit?: string,
): { env: ScriptEnvironment; f: ReviewUserFixture | null; checkouts: string } {
  const runner = new ExecaRunner();
  const git = new Git(runner, source);
  const f = mode === "review user" ? reviewUserFixture(reviewGit ? { git: reviewGit } : {}) : null;
  const env = new ScriptEnvironment({
    git,
    shell: new ShellRunner(runner),
    dir: join(tempDir("aio-env-scripts-"), "scripts"),
    sourceRepo: source,
    setup,
    timeoutMs: 60_000,
    ...(f
      ? {
          workspace: new ReviewUserWork({
            runner: f.runner(),
            paths: f.paths,
            reviewUid: process.getuid?.() ?? 0,
            runId: RUN_ID,
            git,
          }),
        }
      : {}),
  });
  return { env, f, checkouts: f ? join(f.root, "runs", RUN_ID, "checkouts") : "" };
}

function environment(
  source: string,
  setup: { command: string; cwd?: string }[] = [],
  mode: Mode = "engine",
): ScriptEnvironment {
  return build(source, setup, mode).env;
}

function node(dir: string, code: string): string {
  return execFileSync("node", ["-e", code], { cwd: dir, encoding: "utf8" }).trim();
}

describe.each<Mode>(["engine", "review user"])("ScriptEnvironment as the %s", (mode) => {
  it("lets a script in its checkout load the reviewed checkout's installed dependencies", async () => {
    const { dir, commit } = repo();
    const env = environment(dir, [], mode);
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
    const env = environment(dir, [], mode);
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

  it("links one checkout for calls that start at once, as parallel reviewers do", async () => {
    const { dir, commit } = repo();
    const env = environment(dir);
    const read = join(tempDir("aio-env-race-"), "tip");
    g(dir, "worktree", "add", "-q", "--detach", read, commit);
    const state = { commit, head: commit };
    const all = await Promise.all(
      Array.from({ length: 8 }, () => env.linkInto(read, "tip", state)),
    );
    for (const targets of all) {
      expect([...targets].sort()).toEqual(
        [join(dir, "node_modules"), join(dir, "packages", "app", "node_modules")].sort(),
      );
    }
    expect(node(read, "console.log(require('./main.js'))")).toBe("41");
    await env.dispose();
  });

  it("refuses a link that another call left pointing somewhere else", async () => {
    const { dir, commit } = repo();
    const env = environment(dir);
    const read = join(tempDir("aio-env-other-"), "tip");
    g(dir, "worktree", "add", "-q", "--detach", read, commit);
    const elsewhere = tempDir("aio-env-elsewhere-");
    symlinkSync(elsewhere, join(read, "node_modules"), "dir");
    // An existing entry that isn't this link stays as it is, as before.
    await expect(env.linkInto(read, "tip", { commit, head: commit })).resolves.toBeDefined();
    expect(readlinkSync(join(read, "node_modules"))).toBe(elsewhere);
    await env.dispose();
  });

  it("has no dependencies to offer when the reviewed checkout has none and the policy no setup", async () => {
    const dir = tempDir("aio-env-bare-");
    g(dir, "init", "-q");
    writeFileSync(join(dir, "a.txt"), "a\n");
    g(dir, "add", ".");
    g(dir, "commit", "-q", "-m", "a");
    expect(await environment(dir, [], mode).kind()).toBe("none");
  });

  it("runs the policy's setup commands once per commit and shares what they installed", async () => {
    const { dir, commit } = repo();
    const counter = join(tempDir("aio-env-count-"), "count");
    const env = environment(
      dir,
      [
        {
          command: `mkdir -p node_modules/dep && echo 'module.exports = 7;' > node_modules/dep/index.js && echo run >> ${counter}`,
        },
      ],
      mode,
    );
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

  it("lets a script load the build output that the setup commands made", async () => {
    const { dir, commit } = repo();
    writeFileSync(join(dir, ".gitignore"), "node_modules/\ndist/\n*.log\n");
    g(dir, "commit", "-q", "-am", "ignore build output");
    const tip = g(dir, "rev-parse", "HEAD");
    const env = environment(
      dir,
      [
        {
          command:
            "mkdir -p packages/app/dist && echo 'module.exports = \"built\";' > packages/app/dist/index.js && echo x > build.log",
        },
      ],
      mode,
    );
    const state = { commit: tip, head: tip };
    const out = await env.inCheckout("F-0001-tip", "tip", state, (co) => {
      // An ignored file the setup made stays out; only folders are linked.
      expect(existsSync(join(co, "build.log"))).toBe(false);
      return Promise.resolve(node(co, "console.log(require('./packages/app/dist/index.js'))"));
    });
    expect(out).toBe("built");
    expect(commit).not.toBe(tip);
    await env.dispose();
  });

  it("gives each script its own copy of the build output, and links the dependencies", async () => {
    const { dir } = repo();
    writeFileSync(join(dir, ".gitignore"), "node_modules/\ndist/\n");
    g(dir, "commit", "-q", "-am", "ignore build output");
    const tip = g(dir, "rev-parse", "HEAD");
    const env = environment(
      dir,
      [
        {
          command:
            "mkdir -p dist node_modules/dep && echo 'module.exports = \"built\";' > dist/index.js && echo 'module.exports = 1;' > node_modules/dep/index.js",
        },
      ],
      mode,
    );
    const state = { commit: tip, head: tip };
    await env.inCheckout("F-0001-tip", "tip", state, (co) => {
      expect(lstatSync(join(co, "node_modules")).isSymbolicLink()).toBe(true);
      expect(lstatSync(join(co, "dist")).isSymbolicLink()).toBe(false);
      writeFileSync(join(co, "dist", "index.js"), 'module.exports = "changed";\n');
      return Promise.resolve();
    });
    const out = await env.inCheckout("F-0002-tip", "tip", state, (co) =>
      Promise.resolve(node(co, "console.log(require('./dist/index.js'))")),
    );
    expect(out).toBe("built");
    await env.dispose();
  });

  it("reports a failed setup as an environment error and never runs the script", async () => {
    const { dir, commit } = repo();
    const env = environment(dir, [{ command: "echo no registry >&2; exit 3" }], mode);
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

describe("ScriptEnvironment as the review user, on the review volume", () => {
  it("makes each script checkout a launcher clone and removes it with cleanup", async () => {
    const { dir, commit } = repo();
    const { env, f, checkouts } = build(dir, [], "review user");
    const where = await env.inCheckout("F-0001-tip", "tip", { commit, head: commit }, (co) => {
      expect(existsSync(join(co, "main.js"))).toBe(true);
      return Promise.resolve(co);
    });
    expect(where).toBe(join(checkouts, "F-0001-tip"));
    expect(existsSync(where)).toBe(false);
    // The clone reads the repository's common Git folder.
    const clone = f?.invocations().find((a) => a[0] === "clone");
    expect(clone).toEqual(["clone", join(dir, ".git"), commit, commit, where]);
    expect(f?.invocations()).toContainEqual(["cleanup", where]);
    await env.dispose();
  });

  it("runs the setup commands through the launcher in the prepared clone", async () => {
    const { dir, commit } = repo();
    const seen = join(tempDir("aio-env-seen-"), "seen");
    const { env, f, checkouts } = build(
      dir,
      [
        {
          command: `mkdir -p node_modules/dep && echo 'module.exports = 9;' > node_modules/dep/index.js && echo "$HOME $PWD" > ${seen}`,
        },
      ],
      "review user",
    );
    const out = await env.inCheckout("F-0001-tip", "tip", { commit, head: commit }, (co) =>
      Promise.resolve(node(co, "console.log(require('./main.js'))")),
    );
    expect(out).toBe("9");
    // The launcher's environment: the review user's home, in the prepared clone.
    expect(readFileSync(seen, "utf8").trim()).toBe(
      `${join(f?.root ?? "", "home")} ${join(checkouts, "prepared-tip")}`,
    );
    await env.dispose();
    expect(f?.invocations()).toContainEqual(["cleanup", join(checkouts, "prepared-tip")]);
  });

  it("reports a clone that fails as an environment error and never runs the script", async () => {
    const { dir, commit } = repo();
    const { env } = build(dir, [], "review user", "/bin/false");
    let ran = false;
    const error = await env
      .inCheckout("F-0001-tip", "tip", { commit, head: commit }, () => {
        ran = true;
        return Promise.resolve();
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScriptEnvironmentError);
    expect((error as Error).message).toMatch(/clone/);
    expect(ran).toBe(false);
    await env.dispose();
  });

  it("reports a prepared clone that fails as a setup failure", async () => {
    const { dir, commit } = repo();
    const { env } = build(dir, [{ command: "true" }], "review user", "/bin/false");
    const error = await env
      .inCheckout("F-0001-tip", "tip", { commit, head: commit }, () => Promise.resolve())
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScriptEnvironmentError);
    expect((error as Error).message).toMatch(/couldn't make the tip checkout for the setup/);
    await env.dispose();
  });
});

describe("the review user's link script", () => {
  it("lets parallel runs of the review user's link script share one link", async () => {
    const root = tempDir("aio-env-link-root-");
    mkdirSync(join(root, "node_modules"));
    mkdirSync(join(root, "packages", "app", "node_modules"), { recursive: true });
    const elsewhere = tempDir("aio-env-link-elsewhere-");
    for (let round = 0; round < 5; round++) {
      const dir = tempDir("aio-env-link-dir-");
      const dirs = ["node_modules", "packages/app/node_modules"];
      const codes = await Promise.all(
        Array.from(
          { length: 8 },
          () =>
            new Promise<number | null>((done) => {
              execFile("/bin/sh", ["-c", LINK_DIRS, "sh", dir, root, ...dirs], (error) =>
                done(error ? ((error as { code?: number }).code ?? 1) : 0),
              );
            }),
        ),
      );
      expect(codes).toEqual(Array(8).fill(0));
      expect(readlinkSync(join(dir, "node_modules"))).toBe(join(root, "node_modules"));
      // A link to another folder at the name is still an error, and nothing
      // is linked inside that folder.
      const other = tempDir("aio-env-link-other-");
      symlinkSync(elsewhere, join(other, "node_modules"), "dir");
      const script = LINK_DIRS.replace('if [ -e "$t" ] || [ -L "$t" ]; then continue; fi', ":");
      await expect(
        new Promise((done, fail) =>
          execFile("/bin/sh", ["-c", script, "sh", other, root, "node_modules"], (error) =>
            error ? fail(error) : done(null),
          ),
        ),
      ).rejects.toBeDefined();
      expect(existsSync(join(elsewhere, "node_modules"))).toBe(false);
    }
  });
});
