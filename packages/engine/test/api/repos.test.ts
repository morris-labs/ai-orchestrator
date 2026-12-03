// RepoService against real git repositories in a temporary directory, with
// `gh` replaced by a fake.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RepoInfoSchema, RepoRefsSchema } from "@aio/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RepoService } from "../../src/api/repos.js";
import { execRunner, type CommandRunner } from "../../src/api/runner.js";
import { silentLogger } from "../../src/main/logger.js";
import { tempDir } from "../tmp.js";

let root: string;
const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test Author",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_COMMITTER_NAME: "Test Author",
  GIT_COMMITTER_EMAIL: "author@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env, encoding: "utf8" });

let ghOutput = { code: 0, stdout: "[]", stderr: "" };
const runner: CommandRunner = {
  run: (program, args, options) =>
    program === "gh"
      ? Promise.resolve(ghOutput)
      : execRunner.run(program, args, { ...options, env }),
};

beforeAll(() => {
  root = tempDir("engine-repos-");
  git(root, "init", "-q", "-b", "main");
  writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-q", "-m", "First commit");
  git(root, "tag", "v1.0.0");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  writeFileSync(path.join(root, ".git", "info", "exclude"), ".worktrees/\n");
  git(
    root,
    "worktree",
    "add",
    "-q",
    "-b",
    "claude/feature",
    path.join(root, ".worktrees", "feature"),
  );
  writeFileSync(path.join(root, ".worktrees", "feature", "b.txt"), "dirty\n");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const service = () => new RepoService({ projectRoot: root, runner, log: silentLogger });

describe("RepoService", () => {
  it("lists the root and each worktree", async () => {
    const repos = await service().list();
    for (const r of repos) RepoInfoSchema.parse(r);
    expect(repos.map((r) => [r.name, r.currentBranch, r.dirty])).toEqual([
      [path.basename(root), "main", false],
      [path.join(".worktrees", "feature"), "claude/feature", true],
    ]);
    expect(repos[0]?.headSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("reads branches, tags, commits, and pull requests", async () => {
    ghOutput = {
      code: 0,
      stdout: JSON.stringify([
        {
          number: 7,
          title: "Fix it",
          headRefName: "claude/feature",
          baseRefName: "main",
          url: "https://github.com/example/repo/pull/7",
        },
      ]),
      stderr: "",
    };
    const refs = RepoRefsSchema.parse(await service().refs(root));
    expect(refs.localBranches).toEqual(["claude/feature", "main"]);
    expect(refs.remoteBranches).toEqual(["origin/main"]);
    expect(refs.tags).toEqual(["v1.0.0"]);
    expect(refs.recentCommits).toHaveLength(1);
    expect(refs.recentCommits[0]).toMatchObject({ subject: "First commit", author: "Test Author" });
    expect(refs.pullRequests).toEqual([
      {
        number: 7,
        title: "Fix it",
        headRef: "claude/feature",
        baseRef: "main",
        url: "https://github.com/example/repo/pull/7",
      },
    ]);
  });

  it("reports no pull requests when gh fails or prints junk", async () => {
    ghOutput = { code: 1, stdout: "", stderr: "not logged in" };
    expect((await service().refs(root)).pullRequests).toEqual([]);
    ghOutput = { code: 0, stdout: "not json", stderr: "" };
    expect((await service().refs(root)).pullRequests).toEqual([]);
  });

  it("offers the broker's token to github.com only when it fetches", async () => {
    const seen: string[][] = [];
    const capture: CommandRunner = {
      run: (program, args, options) => {
        if (args.includes("fetch")) seen.push([...args]);
        return runner.run(program, args, options);
      },
    };
    const repos = new RepoService({ projectRoot: root, runner: capture, log: silentLogger });
    await repos.refs(root, true);
    const settings = seen[0]!.filter((a) => a.startsWith("credential."));
    expect(settings).toHaveLength(2);
    for (const s of settings) expect(s).toMatch(/^credential\.https:\/\/github\.com\.helper=/);
  });

  it("gives git longer than the runner's default, and a fetch the longest", async () => {
    const timeouts = new Map<string, number | undefined>();
    const capture: CommandRunner = {
      run: (program, args, options) => {
        if (program === "git")
          timeouts.set(args.includes("fetch") ? "fetch" : "read", options?.timeoutMs);
        return runner.run(program, args, options);
      },
    };
    const repos = new RepoService({ projectRoot: root, runner: capture, log: silentLogger });
    await repos.refs(root, true);
    expect(timeouts.get("read")).toBe(60_000);
    expect(timeouts.get("fetch")).toBe(180_000);
  });

  it("accepts a worktree path relative to the root", async () => {
    const refs = await service().refs(".worktrees/feature");
    expect(refs.localBranches).toContain("claude/feature");
  });

  it("refuses a path that isn't a listed repository", async () => {
    await expect(service().refs("/etc")).rejects.toMatchObject({ code: "not_found" });
  });

  it("lists repositories nested in the project's folders, by their path from the root", async () => {
    const project = tempDir("engine-nested-");
    const repo = (rel: string) => {
      const dir = path.join(project, rel);
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main");
      return dir;
    };
    try {
      repo(".");
      const app = repo("repos/app");
      repo("repos/group/lib");
      repo("node_modules/pkg");
      repo(".cache/hidden");
      repo("a/b/c/d/too-deep");
      symlinkSync(app, path.join(project, "linked"));
      const svc = new RepoService({ projectRoot: project, runner, log: silentLogger });
      const repos = await svc.list();
      expect(repos.map((r) => r.name)).toEqual([
        path.basename(project),
        path.join("repos", "app"),
        path.join("repos", "group", "lib"),
      ]);
      expect(repos[1]?.currentBranch).toBe("main");
      expect(await svc.resolve("repos/app")).toBe(app);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("lists nested repositories under a root that isn't a repository", async () => {
    const project = tempDir("engine-plain-");
    try {
      const dir = path.join(project, "repos", "app");
      mkdirSync(dir, { recursive: true });
      git(dir, "init", "-q", "-b", "main");
      const repos = await new RepoService({
        projectRoot: project,
        runner,
        log: silentLogger,
      }).list();
      expect(repos.map((r) => r.path)).toEqual([dir]);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });

  it("lists nothing under a root that isn't a repository", async () => {
    const empty = tempDir("engine-empty-");
    try {
      expect(
        await new RepoService({ projectRoot: empty, runner, log: silentLogger }).list(),
      ).toEqual([]);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("RepoService folder listing", () => {
  let project: string;
  let outside: string;
  let svc: RepoService;
  const repo = (rel: string) => {
    const dir = path.join(project, rel);
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(path.join(dir, "a.txt"), "one\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-q", "-m", "First commit");
    return dir;
  };

  beforeAll(() => {
    project = tempDir("engine-folder-");
    outside = tempDir("engine-outside-");
    repo(".");
    const app = repo("repos/app");
    repo("repos/deep/a/b/lib");
    repo("repos/node_modules/pkg");
    repo("other/tool");
    // A worktree outside `.worktrees`, one in another folder of the root,
    // and one outside the project root.
    git(app, "worktree", "add", "-q", "-b", "side", path.join(app, "side-wt"));
    git(app, "worktree", "add", "-q", "-b", "elsewhere", path.join(project, "wt", "app-elsewhere"));
    git(app, "worktree", "add", "-q", "-b", "away", path.join(outside, "app-away"));
    // A repository outside the root that shares no worktrees with one inside it.
    mkdirSync(path.join(outside, "stranger"));
    git(path.join(outside, "stranger"), "init", "-q", "-b", "main");
    symlinkSync(outside, path.join(project, "escape"));
    svc = new RepoService({ projectRoot: project, runner, log: silentLogger });
  });

  afterAll(() => {
    rmSync(project, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("lists the repositories in a folder, and every worktree of each, by path from the root", async () => {
    const { folder, repos } = await svc.listFolder("repos");
    expect(folder).toBe(path.join(project, "repos"));
    for (const r of repos) RepoInfoSchema.parse(r);
    expect(repos.map((r) => [r.name, r.currentBranch])).toEqual([
      [path.join("repos", "app"), "main"],
      [path.join("repos", "app", "side-wt"), "side"],
      [path.join("wt", "app-elsewhere"), "elsewhere"],
      [path.relative(project, path.join(outside, "app-away")), "away"],
      [path.join("repos", "deep", "a", "b", "lib"), "main"],
    ]);
  });

  it("lists the folder's own repository first, from an absolute path", async () => {
    const { folder, repos } = await svc.listFolder(path.join(project, "repos", "app"));
    expect(repos[0]?.path).toBe(folder);
    expect(folder).toBe(path.join(project, "repos", "app"));
    expect(repos.map((r) => r.currentBranch)).toEqual(["main", "side", "elsewhere", "away"]);
  });

  it("lists the root and its nested repositories for the root folder", async () => {
    const names = (await svc.listFolder(".")).repos.map((r) => r.name);
    expect(names[0]).toBe(path.basename(project));
    expect(names).toContain(path.join("other", "tool"));
    expect(names).toContain(path.join("repos", "app"));
  });

  it("refuses a folder outside the project root", async () => {
    await expect(svc.listFolder(outside)).rejects.toMatchObject({ code: "validation" });
    await expect(svc.listFolder("..")).rejects.toMatchObject({ code: "validation" });
    await expect(svc.listFolder("escape")).rejects.toMatchObject({ code: "validation" });
    await expect(svc.listFolder("missing")).rejects.toMatchObject({ code: "not_found" });
  });

  it("accepts every repository and worktree a folder listing returns", async () => {
    const listed = [
      ...(await svc.listFolder("repos")).repos,
      ...(await svc.listFolder("other")).repos,
    ];
    for (const r of listed) {
      expect(await svc.resolve(r.path)).toBe(r.path);
      expect((await svc.refs(r.path)).recentCommits).toHaveLength(1);
    }
  });

  it("refuses a repository outside the root that shares no worktrees with one inside it", async () => {
    await expect(svc.refs(path.join(outside, "stranger"))).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(svc.refs("escape/stranger")).rejects.toMatchObject({ code: "not_found" });
  });
});
