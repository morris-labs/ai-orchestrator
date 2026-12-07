import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectSchema, ProjectSummarySchema } from "@aio/contracts";
import {
  defaultProjectName,
  detectPrimaryRepo,
  normalizeRoot,
  projectIdForRoot,
  projectSlug,
} from "../../src/projects/ids.js";
import { freeLoopbackPort, loopbackPortFree } from "../../src/projects/service.js";
import { REVIEW_USER, ROOT_SETUP_SCRIPT, SUDOERS_FILE } from "../../src/docker/scripts.js";
import { engineTokenFile, projectSettingsFile, readMountsFile } from "../../src/docker/state.js";
import type { ExecOptions } from "../../src/docker/types.js";
import { containerHome } from "../../src/records/env.js";
import { ApiError } from "../../src/records/errors.js";
import { sha512Crypt } from "../../src/secrets/crypt.js";
import { ENGINE_VERSION, assertContractEvent, makeHarness } from "../boxes/harness.js";

describe("project ids", () => {
  it("normalizes like QDir::cleanPath", () => {
    expect(normalizeRoot(" /work//app/ ")).toBe("/work/app");
    expect(normalizeRoot("/work/./x/../app")).toBe("/work/app");
    expect(normalizeRoot("/")).toBe("/");
    expect(normalizeRoot("  ")).toBe("");
  });

  it("derives the 3.3.5 id: slug of the folder plus sha1 of the root", () => {
    // sha1("/home/dev/My Project.v2") computed independently.
    expect(projectIdForRoot("/home/dev/My Project.v2/")).toMatch(/^My-Project-v2-[0-9a-f]{8}$/);
    expect(projectIdForRoot("/home/dev/app")).toBe(projectIdForRoot("/home/dev/app/"));
    expect(projectIdForRoot("/home/dev/app")).not.toBe(projectIdForRoot("/home/dev/app2"));
    expect(projectIdForRoot("/home/dev/...")).toMatch(/^project-[0-9a-f]{8}$/);
    expect(projectSlug("foo.bar_baz--qux-")).toBe("foo-bar-baz-qux");
    expect(projectIdForRoot("")).toBe("");
    expect(defaultProjectName("/home/dev/app")).toBe("app");
    expect(defaultProjectName("/")).toBe("/");
  });

  it("matches a known sha1", () => {
    // printf '%s' /tmp/app | sha1sum -> first 8 hex digits.
    expect(projectIdForRoot("/tmp/app")).toBe("app-bfdd05f6");
  });

  it("detects a primary repository by its .git entry", () => {
    const h = makeHarness();
    const dir = h.dir("repo");
    expect(detectPrimaryRepo(dir)).toBeUndefined();
    fs.writeFileSync(path.join(dir, ".git"), "gitdir: /elsewhere\n");
    expect(detectPrimaryRepo(dir)).toBe(dir);
  });
});

describe("ProjectService", () => {
  it("creates projects implicitly and explicitly", () => {
    const h = makeHarness();
    const dir = h.dir("work", "app");
    const p = h.core.projects.ensureForRoot(`${dir}/`);
    expect(ProjectSchema.parse(p)).toEqual(p);
    expect(p).toMatchObject({
      root: dir,
      name: "app",
      tcpMaps: [],
      mounts: [],
      secretRefs: [],
      policyPath: ".aio/policy.yaml",
    });
    expect(h.core.projects.ensureForRoot(dir).id).toBe(p.id);
    expect(() => h.core.projects.create({ root: dir })).toThrow(/already a project/);
    expect(() => h.core.projects.create({ root: path.join(dir, "missing") })).toThrow(
      /not a directory/,
    );
    const other = h.core.projects.create({ root: h.dir("work", "other"), name: "Other" });
    expect(other.name).toBe("Other");
    expect(h.core.projects.policyFile(other)).toBe(path.join(other.root, ".aio/policy.yaml"));
    expect(() => h.core.projects.get("nope-00000000")).toThrow(ApiError);
  });

  it("validates updates", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    await expect(
      h.core.projects.update(p.id, { tcpMaps: [{ host: 9000, container: 20411 }] }),
    ).rejects.toThrow(/engine/);
    await expect(
      h.core.projects.update(p.id, {
        tcpMaps: [
          { host: 9000, container: 3000 },
          { host: 9000, container: 3001 },
        ],
      }),
    ).rejects.toThrow(/repeats/);
    await expect(
      h.core.projects.update(p.id, {
        mounts: [{ host: path.join(h.home, "nope"), container: "/x" }],
      }),
    ).rejects.toThrow(/do not exist/);
    const ref = { name: "TOKEN", ref: "op://V/I/f" };
    await expect(h.core.projects.update(p.id, { secretRefs: [ref, ref] })).rejects.toThrow(/twice/);
    const r = await h.core.projects.update(p.id, {
      name: "",
      tcpMaps: [{ host: 9000, container: 3000 }],
      mounts: [{ host: h.home, container: "/h" }],
      secretRefs: [ref],
      ceilingsOverride: { claude: { kind: "utilization", window: "5h", max: 0.4 } },
      policyPath: "/etc/policy.yaml",
    });
    expect(r.staleBoxes).toEqual([]);
    expect(r.project).toMatchObject({ name: "app", policyPath: "/etc/policy.yaml" });
    expect(h.core.projects.policyFile(r.project)).toBe("/etc/policy.yaml");
    const cleared = await h.core.projects.update(p.id, {
      ceilingsOverride: null,
      primaryRepo: null,
    });
    expect(cleared.project.ceilingsOverride).toBeUndefined();
  });

  it("picks up a git repository added to the project folder later, unless the owner removed it", async () => {
    const h = makeHarness();
    const root = h.dir("later");
    const created = h.core.projects.ensureForRoot(root);
    expect(created.primaryRepo).toBeUndefined();
    fs.mkdirSync(path.join(root, ".git"));
    expect(h.core.projects.get(created.id).primaryRepo).toBe(root);
    expect(h.core.projects.list().find((p) => p.id === created.id)?.primaryRepo).toBe(root);
    expect(h.core.projects.ensureForRoot(root).primaryRepo).toBe(root);

    const { project: cleared } = await h.core.projects.update(created.id, { primaryRepo: null });
    expect(cleared.primaryRepo).toBeUndefined();
    expect(h.core.projects.get(created.id).primaryRepo).toBeUndefined();
    expect(h.core.projects.list().find((p) => p.id === created.id)?.primaryRepo).toBeUndefined();

    const { project: set } = await h.core.projects.update(created.id, { primaryRepo: root });
    expect(set.primaryRepo).toBe(root);
    expect(set.primaryRepoCleared).toBeUndefined();
  });

  it("creates the container once, registers the engine, and reuses it", async () => {
    const h = makeHarness();
    const created = h.core.projects.ensureForRoot(h.dir("app"));
    const { project: p } = await h.core.projects.update(created.id, {
      secretRefs: [{ name: "SECRET", ref: "op://V/I/f" }],
    });
    const prepared: string[][] = [];
    h.core.setHooks({
      prepareSecrets: async (projectId, container) => {
        prepared.push([projectId, container]);
        return ["SECRET"];
      },
    });
    const r = await h.core.projects.ensureContainer(p.id);
    expect(prepared).toEqual([[p.id, `aio-agent-proj-${p.id}`]]);
    expect(r).toEqual({ container: `aio-agent-proj-${p.id}`, created: true, stale: [] });
    const endpoint = h.core.projects.engineEndpoint(p.id)!;
    expect(endpoint).toMatchObject({ hostPort: 41000, container: r.container });
    expect(endpoint.token).toMatch(/^[0-9a-f]{64}$/);
    const c = h.docker.containers.get(r.container)!;
    expect(c.spec.env.join("\n")).not.toContain(endpoint.token);
    const tokenFile = engineTokenFile(h.env, r.container);
    expect(fs.readFileSync(tokenFile, "utf8")).toBe(`${endpoint.token}\n`);
    expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(c.spec.env.some((e) => e.startsWith("SECRET="))).toBe(false);
    expect(c.spec.labels["aio.secret-names"]).toBe("SECRET");
    expect(c.spec.env).toContain(`AIO_ENGINE_VERSION=${ENGINE_VERSION}`);
    expect(readMountsFile(h.env, r.container)).toEqual([]);
    const again = await h.core.projects.ensureContainer(p.id);
    expect(again.created).toBe(false);
    expect(h.docker.callsOf("createContainer")).toHaveLength(1);
    const changed = h.events.filter((e) => e.type === "container.changed");
    expect(changed).toHaveLength(1);
    assertContractEvent(changed[0]!);
    const summary = await h.core.projects.summary(p);
    expect(ProjectSummarySchema.parse(summary)).toMatchObject({
      running: 0,
      total: 0,
      container: { state: "running", engine: { hostPort: 41000 } },
    });
  });

  it("names the policy file of a repository in the project for the editor", async () => {
    const h = makeHarness();
    const root = h.dir("app");
    const p = h.core.projects.ensureForRoot(root);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
    const nested = path.join(root, "repos", "lib");
    fs.mkdirSync(nested, { recursive: true });
    git(nested, "init", "-q", "-b", "main");
    git(
      nested,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "c",
    );
    const linked = path.join(h.dir("elsewhere"), "lib-side");
    git(nested, "worktree", "add", "-q", "-b", "side", linked);
    const own = path.join(nested, ".aio", "policy.yaml");

    expect(h.core.projects.policyFile(p, root)).toBe(path.join(root, ".aio/policy.yaml"));
    expect(h.core.projects.policyFile(p, nested)).toBe(own);
    // A worktree without its own file edits its repository's, once that exists.
    expect(h.core.projects.policyFile(p, linked)).toBe(path.join(linked, ".aio/policy.yaml"));
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, "version: 1\n");
    expect(h.core.projects.policyFile(p, linked)).toBe(own);
    // The project root follows the policy path setting.
    const { project: set } = await h.core.projects.update(p.id, { policyPath: "review.yaml" });
    expect(h.core.projects.policyFile(set, root)).toBe(path.join(root, "review.yaml"));
    expect(() => h.core.projects.policyFile(p, h.dir("other"))).toThrow(
      expect.objectContaining({ code: "validation" }),
    );
  });

  it("gives the engine the policy path at the start and on each change", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    const read = () =>
      JSON.parse(fs.readFileSync(projectSettingsFile(h.env, r.container), "utf8")) as unknown;
    expect(read()).toEqual({ policyPath: ".aio/policy.yaml", reviewIsolation: "auto" });
    await h.core.projects.update(p.id, { policyPath: "review/policy.yaml" });
    expect(read()).toEqual({ policyPath: "review/policy.yaml", reviewIsolation: "auto" });
    // An absolute host path reaches the engine as the container sees it.
    const custom = path.join(h.dir("policies"), "app.yaml");
    await h.core.projects.update(p.id, { policyPath: custom });
    expect(read()).toEqual({ policyPath: custom, reviewIsolation: "auto" });
    // A container from an older server gets the file when the server reuses it.
    fs.rmSync(projectSettingsFile(h.env, r.container));
    expect((await h.core.projects.ensureContainer(p.id)).created).toBe(false);
    expect(read()).toEqual({ policyPath: custom, reviewIsolation: "auto" });
  });

  it("gives every engine the reviewIsolation setting at the start and on each change", async () => {
    const h = makeHarness();
    h.core.settings.patch({ reviewIsolation: "required" });
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    const read = () =>
      (
        JSON.parse(fs.readFileSync(projectSettingsFile(h.env, r.container), "utf8")) as {
          reviewIsolation?: string;
        }
      ).reviewIsolation;
    expect(read()).toBe("required");
    expect(h.core.settings.get().reviewIsolation).toBe("required");
    h.core.settings.patch({ reviewIsolation: "off" });
    expect(read()).toBe("off");
    // `null` goes back to the default, which the engine gets by name.
    h.core.settings.patch({ reviewIsolation: null });
    expect(h.core.settings.get().reviewIsolation).toBeUndefined();
    expect(read()).toBe("auto");
  });

  it("reports the engine's review launcher probe on the container", async () => {
    const probe = { kind: "available" as const, reason: "ok", reviewUid: 64900 };
    const h = makeHarness();
    h.core.setHooks({
      engineHealth: () => ({
        version: "v",
        healthy: true,
        versionMatches: true,
        reviewIsolation: probe,
      }),
    });
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    await h.core.projects.ensureContainer(p.id);
    const info = await h.core.projects.containerInfo(p);
    expect(info.engine?.reviewIsolation).toEqual(probe);
  });

  it("runs the root setup step as root, without sudo, and turns sudo off by default", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    const execs = h.docker.callsOf("exec");
    expect(execs.filter((c) => (c.args[1] as ExecOptions).user === "root")).toHaveLength(1);
    const [, options] = execs[0]!.args as [string, ExecOptions];
    expect(options.user).toBe("root");
    expect(options.cmd.slice(0, 3)).toEqual(["/bin/sh", "-c", ROOT_SETUP_SCRIPT]);
    expect(options.cmd.slice(4)).toEqual([
      h.env.user,
      containerHome(h.env),
      SUDOERS_FILE,
      REVIEW_USER,
      p.root,
      path.join(h.home, ".ai-orchestrator", "accounts"),
    ]);
    expect(options.stdin).toBe("\n");
    expect(h.docker.containers.get(r.container)!.spec.labels["aio.sudo"]).toBe("off");
  });

  it("installs the sudo password hash only through the root step's standard input", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const hash = sha512Crypt("SYNTHETIC_PASSWORD", "SYNTHETICsalt", 1000);
    h.core.setHooks({ sudoPasswordHash: async () => hash });
    const r = await h.core.projects.ensureContainer(p.id);
    const [, options] = h.docker.callsOf("exec")[0]!.args as [string, ExecOptions];
    expect(options.stdin).toBe(`${hash}\n`);
    const c = h.docker.containers.get(r.container)!;
    expect(c.spec.labels["aio.sudo"]).toBe("password");
    expect(JSON.stringify(c.spec)).not.toContain(hash);
    expect(JSON.stringify(options.cmd) + JSON.stringify(options.env)).not.toContain(hash);
  });

  it("removes the container when the root setup step fails", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    h.docker.execHandler = (_c, options) =>
      options.user === "root"
        ? { exitCode: 12, stdout: "", stderr: "can't remove /etc/sudoers.d/aio\n" }
        : undefined;
    await expect(h.core.projects.ensureContainer(p.id)).rejects.toMatchObject({
      code: "internal",
      message: expect.stringContaining("can't remove /etc/sudoers.d/aio"),
    });
    expect(h.docker.callsOf("removeContainer")).toHaveLength(1);
    expect(h.core.projects.engineEndpoint(p.id)).toBeUndefined();
  });

  it("blocks the launch when the sudo password can't be resolved", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    h.core.setHooks({
      sudoPasswordHash: async () => {
        throw new ApiError("secrets_locked", "The 1Password CLI is not signed in.");
      },
    });
    await expect(h.core.projects.ensureContainer(p.id)).rejects.toMatchObject({
      code: "secrets_locked",
    });
    expect(h.docker.callsOf("createContainer")).toHaveLength(0);
  });

  it("creates the container with the resource limits the settings ask for", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    // 8 threads leave a reserve of 2, one whole core; 6 threads at 75%.
    expect(h.docker.containers.get(r.container)!.spec.resources).toEqual({
      cpuShares: 256,
      blkioWeight: 100,
      cpusetCpus: "1-3,5-7",
      nanoCpus: 4_500_000_000,
    });
  });

  it("puts the container in the package's slice when the host has it", async () => {
    const h = makeHarness({ resourceHost: { topology: [[0], [1]], cgroupParent: "aio.slice" } });
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    expect(h.docker.containers.get(r.container)!.spec.resources?.cgroupParent).toBe("aio.slice");
    expect(await h.core.projects.staleDifferences(p)).toEqual([]);
    h.core.settings.patch({ containerResources: { cgroupParent: "" } });
    expect(await h.core.projects.staleDifferences(p)).toEqual([
      "cgroup parent aio.slice -> Docker's default",
    ]);
  });

  it("applies changed resource settings to running containers", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    h.core.settings.patch({
      containerResources: { threads: 4, cpuPercent: 50, memoryMiB: 4096 },
    });
    await h.core.projects.resourcesApplied();
    const calls = h.docker.callsOf("updateContainer");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual([
      r.container,
      {
        cpuShares: 256,
        blkioWeight: 100,
        cpusetCpus: "2-3,6-7",
        nanoCpus: 2_000_000_000,
        memory: 4096 * 1024 * 1024,
        memorySwap: 8192 * 1024 * 1024,
      },
    ]);
    expect(await h.core.projects.staleDifferences(p)).toEqual([]);
    // Docker can't lift a memory cap in place, so the container needs a restart.
    h.core.settings.patch({ containerResources: { memoryMiB: null } });
    await h.core.projects.resourcesApplied();
    expect(await h.core.projects.staleDifferences(p)).toEqual(["memory cap 4096 MiB -> none"]);
  });

  it("refuses resource settings out of range", () => {
    const h = makeHarness();
    expect(() => h.core.settings.patch({ containerResources: { cpuPercent: 0 } })).toThrow();
    expect(() => h.core.settings.patch({ containerResources: { ioWeight: 5 } })).toThrow();
    h.core.settings.patch({ containerResources: { threads: 2 } });
    h.core.settings.patch({ containerResources: { cpuPercent: 50 } });
    expect(h.core.settings.get().containerResources).toEqual({ threads: 2, cpuPercent: 50 });
    h.core.settings.patch({ containerResources: null });
    expect(h.core.settings.get().containerResources).toBeUndefined();
  });

  it("reports a container whose sudo policy differs from the settings as stale", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    expect(await h.core.projects.staleDifferences(p)).toEqual([]);
    h.core.settings.patch({ sudoPasswordRef: "op://SYNTHETIC/sudo/password" });
    expect(await h.core.projects.staleDifferences(p)).toEqual(["sudo off -> password"]);
    // A container from an older server has the image's passwordless sudo.
    delete h.docker.containers.get(r.container)!.spec.labels["aio.sudo"];
    h.core.settings.patch({ sudoPasswordRef: null });
    expect(await h.core.projects.staleDifferences(p)).toEqual(["sudo passwordless -> off"]);
  });

  it("logs an image without the review user and folders the root setup step left alone", async () => {
    const lines: string[] = [];
    const h = makeHarness({ log: (m) => lines.push(m) });
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    h.docker.execHandler = (_c, options) =>
      options.user === "root" ? { exitCode: 0, stdout: "no-review-user\n", stderr: "" } : undefined;
    const r = await h.core.projects.ensureContainer(p.id);
    expect(r.created).toBe(true);
    expect(lines.filter((l) => l.includes("review user"))).toEqual([
      `${r.container}: the image has no review user (aio-review), so review agents run as ${h.env.user}. Rebuild the image to run them as the review user.`,
    ]);

    lines.length = 0;
    await h.core.projects.stopContainer(p.id);
    h.docker.execHandler = (_c, options) =>
      options.user === "root"
        ? {
            exitCode: 0,
            stdout: "review-skipped /home/tester\nreview-skipped /home/tester/.cache\n",
            stderr: "",
          }
        : undefined;
    await h.core.projects.ensureContainer(p.id);
    expect(lines.filter((l) => l.includes("review user"))).toEqual([
      `${r.container}: the root setup step left the mode of /home/tester, /home/tester/.cache as it was, because each is a link, a mount point, or inside a mount. The review user might reach more, or less, than it should.`,
    ]);
  });

  it("reports a container without the review volume as stale, and keeps the volume across restarts", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    expect(await h.core.projects.staleDifferences(p)).toEqual([]);
    // A container that a server from before the review volume created.
    const spec = h.docker.containers.get(r.container)!.spec;
    spec.binds = spec.binds.filter((b) => !b.endsWith(":/var/lib/aio-review"));
    expect(await h.core.projects.staleDifferences(p)).toEqual(["review isolation off -> on"]);
    await h.core.projects.stopContainer(p.id);
    expect(h.docker.callsOf("removeVolume")).toEqual([]);
  });

  it("reports a container with secrets in its environment as stale", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    expect(await h.core.projects.staleDifferences(p)).toEqual([]);
    // A container that a server from before the broker created has no label.
    delete h.docker.containers.get(r.container)!.spec.labels["aio.secrets"];
    expect(await h.core.projects.staleDifferences(p)).toEqual(["secrets environment -> broker"]);
  });

  it("reports a container on an image from before a rebuild as stale", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    expect(await h.core.projects.staleDifferences(p)).toEqual([]);
    // The tag now names a rebuilt image; the container keeps the old one.
    h.docker.containers.get(r.container)!.imageId = "sha256:older";
    expect(await h.core.projects.staleDifferences(p)).toEqual(["image -> rebuilt"]);
    expect((await h.core.projects.summary(p)).container?.stale).toEqual(["image -> rebuilt"]);
    // Without image data, nothing is flagged.
    h.docker.images.clear();
    expect(await h.core.projects.staleDifferences(p)).toEqual([]);
  });

  it("flags a stale container in the project list and the project view", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    expect((await h.core.projects.summary(p)).container).not.toHaveProperty("stale");
    delete h.docker.containers.get(r.container)!.spec.labels["aio.secrets"];
    expect((await h.core.projects.summary(p)).container?.stale).toEqual([
      "secrets environment -> broker",
    ]);
    const listed = (await h.core.projects.summaries()).find((s) => s.project.id === p.id);
    expect(listed?.container?.stale).toEqual(["secrets environment -> broker"]);
  });

  it("blocks the launch when the pre-start check fails", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    h.core.setHooks({
      prepareSecrets: async () => {
        throw new ApiError("secrets_locked", "The 1Password CLI is not signed in.");
      },
    });
    await expect(h.core.projects.ensureContainer(p.id)).rejects.toMatchObject({
      code: "secrets_locked",
    });
    expect(h.docker.callsOf("createContainer")).toHaveLength(0);
  });

  it("refuses a missing image or a mismatched engine", async () => {
    const missing = makeHarness({ image: false });
    const p1 = missing.core.projects.ensureForRoot(missing.dir("app"));
    await expect(missing.core.projects.ensureContainer(p1.id)).rejects.toMatchObject({
      code: "image_missing",
    });
    const old = makeHarness({ engineLabel: "3.9.0" });
    const p2 = old.core.projects.ensureForRoot(old.dir("app"));
    await expect(old.core.projects.ensureContainer(p2.id)).rejects.toMatchObject({
      code: "engine_mismatch",
      details: { imageEngineVersion: "3.9.0" },
    });
  });

  it("names the missing engine for an image without one", async () => {
    // An image with no engine has no version label.
    const h = makeHarness();
    h.docker.addImage("aio-agent", {});
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    await expect(h.core.projects.ensureContainer(p.id)).rejects.toMatchObject({
      code: "engine_mismatch",
      message: expect.stringContaining("has no AI Orchestrator engine"),
      details: { imageEngineVersion: null },
    });
    expect(h.docker.callsOf("createContainer")).toHaveLength(0);
  });

  it("reports stale mounts, maps, and secrets and replaces an idle stale container", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    await h.core.projects.ensureContainer(p.id);
    const extra = h.dir("extra");
    await h.core.projects.update(p.id, {
      mounts: [{ host: extra, container: "/extra" }],
      tcpMaps: [{ host: 9000, container: 3000 }],
    });
    const updated = h.core.projects.get(p.id);
    expect(await h.core.projects.staleDifferences(updated)).toEqual([
      `${extra}:/extra`,
      "TCP maps none -> 127.0.0.1:9000:3000",
    ]);
    // The secret list doesn't make a container stale: the broker reads it on every request.
    await h.core.projects.update(p.id, { secretRefs: [{ name: "X", ref: "op://V/I/x" }] });
    expect(await h.core.projects.staleDifferences(h.core.projects.get(p.id))).toHaveLength(2);
    const r = await h.core.projects.ensureContainer(p.id);
    expect(r.created).toBe(true);
    expect(h.docker.callsOf("stopContainer")).toHaveLength(1);
    expect(await h.core.projects.staleDifferences(h.core.projects.get(p.id))).toEqual([]);
  });

  it("refuses a relative root and mounts docker can't bind", async () => {
    const h = makeHarness();
    expect(() => h.core.projects.ensureForRoot("SYNTHETIC_relative")).toThrow(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => h.core.projects.create({ root: "SYNTHETIC_relative" })).toThrow(
      expect.objectContaining({ code: "validation" }),
    );
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    await expect(
      h.core.projects.update(p.id, { mounts: [{ host: h.dir("x"), container: "relative" }] }),
    ).rejects.toMatchObject({ code: "validation" });
    expect(() => h.core.settings.setGlobalMounts([{ host: "relative", container: "/x" }])).toThrow(
      expect.objectContaining({ code: "validation" }),
    );
  });

  it("waits for an exited container the daemon is still removing before creating one", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const first = await h.core.projects.ensureContainer(p.id);
    const c = h.docker.containers.get(first.container)!;
    c.running = false;
    c.state = "exited";
    h.docker.removing.set(first.container, 2);
    const r = await h.core.projects.ensureContainer(p.id);
    expect(r.created).toBe(true);
    expect(h.docker.callsOf("createContainer")).toHaveLength(2);
    expect(h.docker.containers.get(first.container)?.running).toBe(true);
  });

  it("replaces an idle container built from an older image", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    await h.core.projects.ensureContainer(p.id);
    h.docker.addImage("aio-agent", { "aio.engine-version": ENGINE_VERSION }, "sha256:aio-agent-2");
    expect((await h.core.projects.ensureContainer(p.id)).created).toBe(true);
  });

  it("keeps the stored engine port when it is free and avoids other projects' ports", async () => {
    const h = makeHarness();
    const a = h.core.projects.ensureForRoot(h.dir("a"));
    const b = h.core.projects.ensureForRoot(h.dir("b"));
    await h.core.projects.ensureContainer(a.id);
    await h.core.projects.ensureContainer(b.id);
    expect(h.core.projects.engineEndpoint(a.id)?.hostPort).toBe(41000);
    expect(h.core.projects.engineEndpoint(b.id)?.hostPort).toBe(41001);
    await h.core.projects.stopContainer(a.id);
    const token = h.core.projects.engineEndpoint(a.id)?.token;
    await h.core.projects.ensureContainer(a.id);
    expect(h.core.projects.engineEndpoint(a.id)?.hostPort).toBe(41000);
    expect(h.core.projects.engineEndpoint(a.id)?.token).not.toBe(token);
  });
});

describe("loopback ports", () => {
  it("finds a free port and sees it free", async () => {
    const port = await freeLoopbackPort(new Set());
    expect(port).toBeGreaterThan(0);
    expect(await loopbackPortFree(port)).toBe(true);
  });
});

describe("ProjectService broker transport", () => {
  it("creates a Docker Desktop container with the TCP broker and records its port", async () => {
    const h = makeHarness();
    h.docker.engineInfo = {
      operatingSystem: "Docker Desktop",
      osType: "linux",
      name: "docker-desktop",
      labels: [],
    };
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const prepared: unknown[][] = [];
    h.core.setHooks({
      prepareSecrets: async (...args) => {
        prepared.push(args);
        return [];
      },
    });
    const r = await h.core.projects.ensureContainer(p.id);
    const endpoint = h.core.projects.engineEndpoint(p.id)!;
    expect(endpoint.brokerPort).toBeTypeOf("number");
    expect(endpoint.brokerPort).not.toBe(endpoint.hostPort);
    expect(prepared).toEqual([
      [p.id, r.container, { transport: "tcp", port: endpoint.brokerPort }],
    ]);
    const spec = h.docker.containers.get(r.container)!.spec;
    expect(spec.env).toContain(`AIO_BROKER_URL=http://host.docker.internal:${endpoint.brokerPort}`);
    expect(spec.env.some((e) => e.startsWith("AIO_BROKER_SOCKET="))).toBe(false);
    expect(spec.labels["aio.broker-transport"]).toBe("tcp");
    expect(spec.extraHosts).toBeUndefined();
    expect(await h.core.projects.staleDifferences(p)).toEqual([]);

    // Created again, the container keeps its port while the broker holds it.
    await h.core.projects.stopContainer(p.id);
    h.core.setHooks({
      prepareSecrets: async (...args) => {
        prepared.push(args);
        return [];
      },
      brokerTcpPort: () => endpoint.brokerPort!,
    });
    await h.core.projects.ensureContainer(p.id);
    expect(h.core.projects.engineEndpoint(p.id)!.brokerPort).toBe(endpoint.brokerPort);
  });

  it("follows the brokerTransport setting, and flags a container made with the other one", async () => {
    const h = makeHarness();
    const p = h.core.projects.ensureForRoot(h.dir("app"));
    const r = await h.core.projects.ensureContainer(p.id);
    expect(h.core.projects.engineEndpoint(p.id)!.brokerPort).toBeUndefined();
    expect(h.docker.containers.get(r.container)!.spec.env).toContain(
      "AIO_BROKER_SOCKET=/run/aio-broker/broker.sock",
    );

    h.core.settings.patch({ brokerTransport: "tcp" });
    expect(h.core.settings.get().brokerTransport).toBe("tcp");
    expect(await h.core.projects.staleDifferences(p)).toEqual(["broker unix -> tcp"]);
    await h.core.projects.stopContainer(p.id);
    await h.core.projects.ensureContainer(p.id);
    const spec = h.docker.containers.get(r.container)!.spec;
    // A native Linux engine doesn't define host.docker.internal.
    expect(spec.extraHosts).toEqual(["host.docker.internal:host-gateway"]);
    expect(h.core.projects.engineEndpoint(p.id)!.brokerPort).toBeTypeOf("number");

    h.core.settings.patch({ brokerTransport: null });
    expect(h.core.settings.get()).not.toHaveProperty("brokerTransport");
    expect(await h.core.projects.staleDifferences(p)).toEqual(["broker tcp -> unix"]);
  });
});
