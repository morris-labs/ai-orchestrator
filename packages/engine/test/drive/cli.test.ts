// The `aio-drive` command: its argument handling, and its requests against
// a stand-in for the broker's drive routes, which answers like the server:
// the granted project's boxes, and a refusal for a project no grant names.
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunRequestSchema, type RunState } from "@aio/contracts";
import { DRIVE_USAGE, driveMain, parseDriveArgs } from "../../src/drive/cli.js";
import { tempDir } from "../tmp.js";

const DRIVER = "aio-agent-driver";
const GRANTED = "test-app-5e6f7a8b";
const TARGET = "aio-agent-measure";
const RUN = "01JB8Z5K3W6Q2V9X4T7R0M1N2P";
const JOB = "4f9a8e2c-1b3d-4e5f-9a7b-2c6d8e0f1a3b";
const T = "2026-10-28T09:00:00.000Z";

function runState(status: RunState["status"] = "pending"): RunState {
  return {
    id: RUN,
    projectId: GRANTED,
    container: "aio-agent-proj-test-app-5e6f7a8b",
    request: RunRequestSchema.parse({ projectId: GRANTED, repoPath: "/work/test-app" }),
    status,
    stage: "preflight",
    round: 0,
    profile: "offload",
    roles: { reviewer: ["codex"], disprover: "copilot", confirmer: "codex", fixer: "claude" },
    stopReason: status === "finished" ? "clean" : null,
    decision: null,
    createdAt: T,
    updatedAt: T,
  };
}

const driveBox = {
  id: TARGET,
  projectId: GRANTED,
  conversationName: "measure",
  platform: "claude",
  status: "running",
  branch: "claude/measure",
  workDir: "/work/test-app/.worktrees/measure",
  activeRunId: null,
};

interface FakeDriveBroker {
  socketPath: string;
  requests: { method: string; url: string; body: unknown }[];
  close(): Promise<void>;
}

/** Answers the drive routes for a driver granted `GRANTED` only. */
async function startFakeDriveBroker(jobReads = 1): Promise<FakeDriveBroker> {
  const socketPath = path.join(tempDir("aio-fake-drive-"), "broker.sock");
  let jobRead = 0;
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const refuse = (res: http.ServerResponse, project: string) =>
    send(res, 404, {
      error: {
        code: "not_found",
        message: `Box ${DRIVER} has no grant to drive project ${project}.`,
      },
    });
  const job = (status: "running" | "finished") => ({
    id: JOB,
    status,
    boxId: status === "finished" ? TARGET : null,
    error: null,
    startedAt: T,
    finishedAt: status === "finished" ? T : null,
  });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
      state.requests.push({ method: req.method ?? "", url: req.url ?? "", body });
      const url = new URL(req.url ?? "", "http://broker");
      const q = url.searchParams;
      const route = `${req.method} ${url.pathname}`;
      if (route === "GET /v1/drive/projects") {
        return send(res, 200, {
          projects: [{ id: GRANTED, name: "test-app", root: "/work/test-app" }],
        });
      }
      if (route === "GET /v1/drive/boxes") {
        if (q.get("projectId") !== GRANTED) return refuse(res, q.get("projectId") ?? "");
        return send(res, 200, { boxes: [driveBox] });
      }
      if (route === "POST /v1/drive/boxes") {
        if (body?.projectId !== GRANTED) return refuse(res, String(body?.projectId));
        return send(res, 201, job("running"));
      }
      if (route === `GET /v1/drive/jobs/${JOB}`) {
        jobRead += 1;
        return send(res, 200, job(jobRead >= jobReads ? "finished" : "running"));
      }
      if (route === "POST /v1/drive/message") return send(res, 200, { ok: true });
      if (route === "GET /v1/drive/screen") {
        return send(res, 200, { target: q.get("target"), status: "running", screen: "❯ ready\n" });
      }
      if (route === "POST /v1/drive/stop")
        return send(res, 200, { ...driveBox, status: "stopping" });
      if (route === "POST /v1/drive/review/start") {
        if (body?.projectId !== GRANTED) return refuse(res, String(body?.projectId));
        return send(res, 201, runState());
      }
      if (route === `GET /v1/drive/review/runs/${RUN}`) {
        return send(res, 200, { run: runState("finished"), findings: [] });
      }
      return send(res, 404, { error: { code: "not_found", message: "no route" } });
    });
  });
  const state: FakeDriveBroker = {
    socketPath,
    requests: [],
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return state;
}

const brokers: FakeDriveBroker[] = [];
afterEach(async () => {
  for (const b of brokers.splice(0)) await b.close();
});

async function broker(jobReads?: number) {
  const b = await startFakeDriveBroker(jobReads);
  brokers.push(b);
  return b;
}

async function run(
  argv: string[],
  b: FakeDriveBroker | null,
  env: Record<string, string | undefined> = {},
) {
  let stdout = "";
  let stderr = "";
  const code = await driveMain(argv, {
    stdout: (t) => (stdout += t),
    stderr: (t) => (stderr += t),
    env: {
      AIO_BROKER_SOCKET: b?.socketPath ?? path.join(tempDir("aio-no-broker-"), "broker.sock"),
      AIO_BOX_ID: DRIVER,
      ...env,
    },
    sleep: async () => undefined,
  });
  return { code, stdout, stderr };
}

describe("parseDriveArgs", () => {
  it("parses each request", () => {
    expect(parseDriveArgs(["projects"])).toEqual({ kind: "projects", json: false });
    expect(parseDriveArgs(["boxes", GRANTED, "--json"])).toEqual({
      kind: "boxes",
      projectId: GRANTED,
      json: true,
    });
    expect(
      parseDriveArgs([
        "new",
        GRANTED,
        "--name",
        "measure",
        "--platform",
        "codex",
        "--model",
        "gpt-6.1-sol",
        "--effort",
        "high",
        "--layout",
        "worktree",
        "--no-skip-permissions",
        "--no-start",
        "--no-wait",
      ]),
    ).toEqual({
      kind: "new",
      request: {
        projectId: GRANTED,
        name: "measure",
        platform: "codex",
        model: "gpt-6.1-sol",
        effort: "high",
        layout: "worktree",
        skipPermissions: false,
        start: false,
      },
      wait: false,
      json: false,
    });
    expect(parseDriveArgs(["screen", TARGET, "--lines", "0"])).toEqual({
      kind: "screen",
      target: TARGET,
      lines: 0,
      json: false,
    });
    expect(parseDriveArgs(["stop", TARGET])).toEqual({ kind: "stop", target: TARGET, json: false });
    expect(
      parseDriveArgs([
        "review",
        "start",
        GRANTED,
        "--repo",
        "/work/test-app",
        "--base",
        "origin/dev",
        "--tip",
        "claude/measure",
        "--exact-base",
        "--read-only",
        "--profile",
        "fast",
        "--depth",
        "thorough",
        "--vendor",
        "claude",
        "--codex-astra",
        "--wait",
      ]),
    ).toEqual({
      kind: "review-start",
      request: {
        projectId: GRANTED,
        repo: "/work/test-app",
        base: "origin/dev",
        tip: "claude/measure",
        exactBase: true,
        readOnly: true,
        profile: "fast",
        depth: "thorough",
        vendor: "claude",
        codexAstra: true,
      },
      wait: true,
      json: false,
    });
    expect(
      parseDriveArgs([
        "review",
        "start",
        GRANTED,
        "--box",
        TARGET,
        "--budget-calls",
        "60",
        "--stop-after",
        "verify",
      ]),
    ).toMatchObject({ request: { budget: { calls: 60 }, stopAfter: "verify" } });
    expect(() =>
      parseDriveArgs(["review", "start", GRANTED, "--box", TARGET, "--budget-minutes", "-1"]),
    ).toThrow(/--budget-minutes/);
    expect(
      parseDriveArgs(["review", "start", GRANTED, "--box", TARGET, "--intent", "Keep the date."]),
    ).toMatchObject({ request: { intent: { source: "owner", text: "Keep the date." } } });
    expect(
      parseDriveArgs(["review", "start", GRANTED, "--box", TARGET, "--intent-pr"]),
    ).toMatchObject({ request: { intent: { source: "pull_request" } } });
    expect(
      parseDriveArgs([
        "review",
        "start",
        GRANTED,
        "--box",
        TARGET,
        "--finder-template",
        "checklist",
      ]),
    ).toMatchObject({ request: { finderTemplate: "checklist" } });
    expect(() =>
      parseDriveArgs(["review", "start", GRANTED, "--box", TARGET, "--finder-template", "x"]),
    ).toThrow(/--finder-template takes current or checklist/);
    expect(parseDriveArgs(["review", "start", GRANTED, "--box", TARGET])).toMatchObject({
      request: { projectId: GRANTED, targetBox: TARGET },
      wait: false,
    });
    expect(parseDriveArgs(["review", "status", RUN, "--wait"])).toEqual({
      kind: "review-status",
      runId: RUN,
      wait: true,
      json: false,
    });
    expect(parseDriveArgs(["--help"])).toEqual({ kind: "help" });
  });

  it("takes every word after the box as the message, options included", () => {
    expect(parseDriveArgs(["message", TARGET, "!", "aio-build", "resume", "add-export"])).toEqual({
      kind: "message",
      target: TARGET,
      text: "! aio-build resume add-export",
    });
    expect(parseDriveArgs(["message", TARGET, "--", "--help", "me"])).toMatchObject({
      text: "--help me",
    });
    expect(parseDriveArgs(["message", TARGET, "--json"])).toMatchObject({ text: "--json" });
  });

  it.each([
    [[], "Name a request"],
    [["fly"], "fly isn't a request"],
    [["projects", "extra"], "takes no arguments"],
    [["boxes"], "needs a project ID"],
    [["new", GRANTED, "--platform", "gemini"], "--platform takes"],
    [["new", GRANTED, "--layout", "nowhere"], "--layout takes"],
    [["new", GRANTED, "--effort", "huge"], "--effort takes"],
    [["new", GRANTED, "--name"], "--name needs a value"],
    [["new", GRANTED, "--accounts", "claude/work"], "new doesn't take --accounts"],
    [["message", TARGET], "needs the text"],
    [["message"], "needs a box ID"],
    [["screen", TARGET, "--lines", "-1"], "--lines takes"],
    [["screen", TARGET, "--lines", "2001"], "--lines takes"],
    [["screen", TARGET, "--lines", "ten"], "--lines takes"],
    [["stop"], "needs a box ID"],
    [["review", "start", GRANTED], "needs --repo or --box"],
    [["review", "start", GRANTED, "--profile", "slow", "--repo", "/r"], "--profile takes"],
    [["review", "start", GRANTED, "--vendor", "gemini", "--repo", "/r"], "--vendor takes"],
    [["review", "status"], "needs a run ID"],
    [["review", "push"], "start or status"],
  ])("refuses %j", (argv, message) => {
    expect(() => parseDriveArgs(argv)).toThrow(message);
  });
});

describe("aio-drive", () => {
  it("prints its help, and refuses to run outside a box session", async () => {
    const help = await run(["help"], null);
    expect(help.code).toBe(0);
    expect(help.stdout).toBe(DRIVE_USAGE);
    const outside = await run(["projects"], null, { AIO_BOX_ID: undefined });
    expect(outside.code).toBe(2);
    expect(outside.stderr).toContain("AIO_BOX_ID isn't set");
    const usage = await run(["boxes"], null);
    expect(usage.code).toBe(2);
    expect(usage.stderr).toContain("Usage:");
  });

  it("lists the granted projects and their boxes", async () => {
    const b = await broker();
    const projects = await run(["projects"], b);
    expect(projects).toMatchObject({ code: 0, stdout: `${GRANTED}  test-app  /work/test-app\n` });
    expect(b.requests[0]!.url).toBe(`/v1/drive/projects?boxId=${DRIVER}`);
    const boxes = await run(["boxes", GRANTED], b);
    expect(boxes.code).toBe(0);
    expect(boxes.stdout).toContain(`${TARGET}  running  claude  claude/measure  measure`);
    expect(b.requests[1]!.url).toBe(`/v1/drive/boxes?boxId=${DRIVER}&projectId=${GRANTED}`);
  });

  it("explains a refusal for a project that no grant names, with exit status 4", async () => {
    const b = await broker();
    const res = await run(["boxes", "other-app-00000000"], b);
    expect(res.code).toBe(4);
    expect(res.stderr).toContain("has no grant to drive project other-app-00000000");
  });

  it("creates a box and waits for its job", async () => {
    const b = await broker(3);
    const res = await run(["new", GRANTED, "--name", "measure", "--layout", "worktree"], b);
    expect(res).toMatchObject({ code: 0, stdout: `Created ${TARGET}.\n` });
    expect(b.requests[0]!.body).toEqual({
      boxId: DRIVER,
      projectId: GRANTED,
      name: "measure",
      layout: "worktree",
    });
    expect(
      b.requests.filter((r) => r.url === `/v1/drive/jobs/${JOB}?boxId=${DRIVER}`),
    ).toHaveLength(3);
    const noWait = await run(["new", GRANTED, "--no-wait", "--json"], b);
    expect(JSON.parse(noWait.stdout)).toMatchObject({ id: JOB, status: "running" });
  });

  it("sends a message, reads the screen, and stops a box", async () => {
    const b = await broker();
    const sent = await run(["message", TARGET, "Approve", "the", "plan."], b);
    expect(sent).toMatchObject({ code: 0, stdout: "Sent.\n" });
    expect(b.requests[0]!.body).toEqual({
      boxId: DRIVER,
      target: TARGET,
      text: "Approve the plan.",
    });
    const screen = await run(["screen", TARGET, "--lines", "500"], b);
    expect(screen).toMatchObject({ code: 0, stdout: "❯ ready\n" });
    expect(b.requests[1]!.url).toBe(`/v1/drive/screen?boxId=${DRIVER}&target=${TARGET}&lines=500`);
    const stop = await run(["stop", TARGET], b);
    expect(stop).toMatchObject({ code: 0, stdout: `${TARGET} is stopping.\n` });
    expect(b.requests[2]!.body).toEqual({ boxId: DRIVER, target: TARGET });
  });

  it("starts a review run, and waits for it with --wait", async () => {
    const b = await broker();
    const started = await run(["review", "start", GRANTED, "--repo", "/work/test-app"], b);
    expect(started).toMatchObject({ code: 0, stdout: `Started run ${RUN}.\n` });
    expect(b.requests[0]!.body).toEqual({
      boxId: DRIVER,
      projectId: GRANTED,
      repo: "/work/test-app",
    });
    const waited = await run(["review", "start", GRANTED, "--box", TARGET, "--wait"], b);
    expect(waited.code).toBe(0);
    expect(waited.stdout).toContain(
      `Run ${RUN} finished: no confirmed findings left in what the run checked.`,
    );
    const status = await run(["review", "status", RUN, "--json"], b);
    expect(JSON.parse(status.stdout).run.id).toBe(RUN);
    expect(b.requests.at(-1)!.url).toBe(`/v1/drive/review/runs/${RUN}?boxId=${DRIVER}`);
  });

  it("reports an unreachable broker with exit status 3", async () => {
    const res = await run(["projects"], null);
    expect(res.code).toBe(3);
    expect(res.stderr).toContain("Can't reach the secrets broker");
  });
});
