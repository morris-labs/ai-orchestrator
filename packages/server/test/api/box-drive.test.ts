// Each drive route of the secrets broker, with and without a grant. The
// broker serves the real box drive over the API harness's fake core and
// engine. The driving box is in its own project, `lab`, and its grant names
// the harness's project, which holds the box fixture and the engine.
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BROKER_ROUTES, projectContainerName, type Box } from "@aio/contracts";
import { createBoxDrive } from "../../src/api/box-drive.js";
import { SecretsBroker } from "../../src/secrets/broker.js";
import { tempDir } from "../tmp.js";
import { createHarness, type FakeEngine, type Harness } from "./harness.js";
import { PROJECT_ID, box, project, runState, viewOf } from "./fixtures.js";

const LAB = "lab-9f8e7d6c";
const LAB_CONTAINER = projectContainerName(LAB);

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads its own response shape
type Json = any;

function request(
  socketPath: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath,
        method,
        path: route,
        headers: data ? { "content-type": "application/json" } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

const brokers: SecretsBroker[] = [];
const harnesses: Harness[] = [];
afterEach(async () => {
  for (const b of brokers.splice(0)) await b.closeAll();
  for (const h of harnesses.splice(0)) await h.server.close();
});

const labBox = (id: string, driveProjects?: string[]): Box => ({
  ...box,
  id,
  projectId: LAB,
  hostKey: id.replace("aio-agent-", ""),
  targetDir: "/work/lab",
  worktree: undefined,
  branch: undefined,
  container: LAB_CONTAINER,
  session: id,
  ...(driveProjects ? { driveProjects } : {}),
});

/** The harness, a granted driver and an ungranted one, and a broker socket for the lab container. */
async function setup() {
  const h = await createHarness();
  harnesses.push(h);
  const driver = labBox("aio-agent-driver", [PROJECT_ID]);
  const idle = labBox("aio-agent-idle");
  h.core.views.set(driver.id, viewOf(driver));
  h.core.views.set(idle.id, viewOf(idle));
  const root = tempDir("aio-box-drive-");
  const log: string[] = [];
  const broker = new SecretsBroker({
    source: { names: async () => [], read: async () => ({}) },
    drive: createBoxDrive(h.deps, { hostOs: "linux" }),
    dirFor: (container) => path.join(root, container),
    log: (m) => log.push(m),
  });
  brokers.push(broker);
  await broker.open({ container: LAB_CONTAINER, projectId: LAB });
  const socket = broker.socketPath(LAB_CONTAINER);
  const call = (method: string, route: string, body?: unknown) =>
    request(socket, method, route, body);
  return { h, call, log, driver, idle };
}

function created(engine: FakeEngine) {
  return engine.calls.filter((c) => c.key === "engine.runs.create");
}

describe("drive routes through the broker", () => {
  it("lists the granted projects, and none for a box without a grant", async () => {
    const { call, driver, idle } = await setup();
    const granted = await call("GET", `${BROKER_ROUTES.driveProjects}?boxId=${driver.id}`);
    expect(granted.json).toEqual({
      projects: [{ id: PROJECT_ID, name: project.name, root: project.root }],
    });
    const none = await call("GET", `${BROKER_ROUTES.driveProjects}?boxId=${idle.id}`);
    expect(none.json).toEqual({ projects: [] });
    const missing = await call("GET", BROKER_ROUTES.driveProjects);
    expect(missing.status).toBe(400);
  });

  it("lists the granted project's boxes without their settings", async () => {
    const { call, driver, idle } = await setup();
    const res = await call(
      "GET",
      `${BROKER_ROUTES.driveBoxes}?boxId=${driver.id}&projectId=${PROJECT_ID}`,
    );
    expect(res.status).toBe(200);
    expect(res.json.boxes).toEqual([
      {
        id: box.id,
        projectId: PROJECT_ID,
        conversationName: box.conversationName,
        platform: "claude",
        status: "running",
        branch: box.branch,
        workDir: box.worktree,
        activeRunId: null,
      },
    ]);
    const refused = await call(
      "GET",
      `${BROKER_ROUTES.driveBoxes}?boxId=${idle.id}&projectId=${PROJECT_ID}`,
    );
    expect(refused.status).toBe(404);
    expect(refused.json.error.message).toContain(`no grant to drive project ${PROJECT_ID}`);
  });

  it("refuses a grant that names a project that no longer exists", async () => {
    const { h, call } = await setup();
    const stale = labBox("aio-agent-stale", ["gone-00000000"]);
    h.core.views.set(stale.id, viewOf(stale));
    const res = await call(
      "GET",
      `${BROKER_ROUTES.driveBoxes}?boxId=${stale.id}&projectId=gone-00000000`,
    );
    expect(res.status).toBe(404);
    const projects = await call("GET", `${BROKER_ROUTES.driveProjects}?boxId=${stale.id}`);
    expect(projects.json).toEqual({ projects: [] });
  });

  it("creates a box in the project's folder as a job that only its driver reads", async () => {
    const { h, call, driver, idle, log } = await setup();
    const res = await call("POST", BROKER_ROUTES.driveBoxes, {
      boxId: driver.id,
      projectId: PROJECT_ID,
      name: "measure",
      layout: "worktree",
      model: "claude-opus-5-5",
      effort: "high",
    });
    expect(res.status).toBe(201);
    expect(res.json.status).toBe("running");
    expect(h.core.calls).toContain("boxes.validateCreate");
    let job = res.json;
    for (let i = 0; i < 50 && job.status === "running"; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
      job = (await call("GET", `${BROKER_ROUTES.driveJobs}/${res.json.id}?boxId=${driver.id}`))
        .json;
    }
    expect(job).toMatchObject({ status: "finished", boxId: "aio-agent-new", error: null });
    // The new box knows its driver, so its session asks its questions as text.
    expect(h.core.views.get("aio-agent-new")?.box.drivenBy).toBe(driver.id);
    const other = await call("GET", `${BROKER_ROUTES.driveJobs}/${res.json.id}?boxId=${idle.id}`);
    expect(other.status).toBe(404);
    expect(
      log.some((l) => l.includes(`drive create for "box ${driver.id} project ${PROJECT_ID}`)),
    ).toBe(true);
  });

  it("creates nothing without a grant or with an option outside the project", async () => {
    const { h, call, driver, idle } = await setup();
    const ungranted = await call("POST", BROKER_ROUTES.driveBoxes, {
      boxId: idle.id,
      projectId: PROJECT_ID,
    });
    expect(ungranted.status).toBe(404);
    for (const extra of [
      { targetDir: "/etc" },
      { accounts: { claude: "claude/work" } },
      { conversation: { mode: "fork", fromBoxId: box.id } },
      { sshRemoteRefs: ["staging"] },
    ]) {
      const res = await call("POST", BROKER_ROUTES.driveBoxes, {
        boxId: driver.id,
        projectId: PROJECT_ID,
        ...extra,
      });
      expect(res.status).toBe(400);
    }
    expect(h.core.calls).not.toContain("boxes.validateCreate");
  });

  it("types a message into a granted box, and nothing without a grant", async () => {
    const { h, call, driver, idle, log } = await setup();
    const text = "! aio-build resume add-export";
    const ok = await call("POST", BROKER_ROUTES.driveMessage, {
      boxId: driver.id,
      target: box.id,
      text,
    });
    expect(ok.status).toBe(200);
    expect(h.core.calls).toContain(`message:${box.id}:${text.slice(0, 20)}`);
    const refused = await call("POST", BROKER_ROUTES.driveMessage, {
      boxId: idle.id,
      target: box.id,
      text,
    });
    expect(refused.status).toBe(404);
    expect(refused.json.error.message).not.toContain(PROJECT_ID);
    expect(h.core.calls.filter((c) => c.startsWith("message:"))).toHaveLength(1);
    expect(log.join("\n")).not.toContain(text);
    expect(log).toContainEqual(
      expect.stringContaining(`drive message for "box ${idle.id} target ${box.id}`),
    );
  });

  it("reads a granted box's screen with the scrollback asked for", async () => {
    const { h, call, driver, idle } = await setup();
    const res = await call(
      "GET",
      `${BROKER_ROUTES.driveScreen}?boxId=${driver.id}&target=${box.id}`,
    );
    expect(res.json).toEqual({
      target: box.id,
      status: "running",
      screen: `screen of ${box.id}\n`,
    });
    expect(h.core.calls).toContain(`screen:${box.id}:100`);
    await call("GET", `${BROKER_ROUTES.driveScreen}?boxId=${driver.id}&target=${box.id}&lines=0`);
    expect(h.core.calls).toContain(`screen:${box.id}:0`);
    for (const lines of ["-1", "2001", "ten", "1.5"]) {
      const bad = await call(
        "GET",
        `${BROKER_ROUTES.driveScreen}?boxId=${driver.id}&target=${box.id}&lines=${lines}`,
      );
      expect(bad.status).toBe(400);
    }
    const refused = await call(
      "GET",
      `${BROKER_ROUTES.driveScreen}?boxId=${idle.id}&target=${box.id}`,
    );
    expect(refused.status).toBe(404);
  });

  it("stops a granted box, and nothing without a grant", async () => {
    const { h, call, driver, idle } = await setup();
    const refused = await call("POST", BROKER_ROUTES.driveStop, { boxId: idle.id, target: box.id });
    expect(refused.status).toBe(404);
    expect(h.core.calls).not.toContain(`stop:${box.id}`);
    const ok = await call("POST", BROKER_ROUTES.driveStop, { boxId: driver.id, target: box.id });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ id: box.id, status: "stopping" });
    expect(h.core.calls).toContain(`stop:${box.id}`);
  });

  it("starts a review run of a repository in the granted project", async () => {
    const { h, call, driver } = await setup();
    const res = await call("POST", BROKER_ROUTES.driveReviewStart, {
      boxId: driver.id,
      projectId: PROJECT_ID,
      repo: `${project.root}/`,
      base: "origin/main",
      tip: "claude/emails",
      exactBase: true,
      readOnly: true,
      profile: "fast",
      vendor: "claude",
      codexAstra: true,
    });
    expect(res.status).toBe(201);
    expect(created(h.engine)[0]!.input.body).toMatchObject({
      projectId: PROJECT_ID,
      repoPath: project.root,
      base: "origin/main",
      tip: "claude/emails",
      exactBase: true,
      readOnly: true,
      profile: "fast",
      singleVendor: "claude",
      crossVendor: false,
      codexAstra: true,
    });
    expect(created(h.engine)[0]!.input.body).not.toHaveProperty("boxId");
  });

  it("passes a budget and a stop-after stage to the run", async () => {
    const { h, call, driver } = await setup();
    const res = await call("POST", BROKER_ROUTES.driveReviewStart, {
      boxId: driver.id,
      projectId: PROJECT_ID,
      repo: project.root,
      budget: { minutes: 30 },
      stopAfter: "verify",
    });
    expect(res.status).toBe(201);
    expect(created(h.engine)[0]!.input.body).toMatchObject({
      budget: { minutes: 30 },
      stopAfter: "verify",
    });
  });

  it("passes the pull request as the run's source of intent", async () => {
    const { h, call, driver } = await setup();
    const res = await call("POST", BROKER_ROUTES.driveReviewStart, {
      boxId: driver.id,
      projectId: PROJECT_ID,
      repo: project.root,
      intent: { source: "pull_request" },
    });
    expect(res.status).toBe(201);
    expect(created(h.engine)[0]!.input.body).toMatchObject({ intent: { source: "pull_request" } });
  });

  it("passes the finder template to the run", async () => {
    const { h, call, driver } = await setup();
    const res = await call("POST", BROKER_ROUTES.driveReviewStart, {
      boxId: driver.id,
      projectId: PROJECT_ID,
      repo: project.root,
      finderTemplate: "checklist",
    });
    expect(res.status).toBe(201);
    expect(created(h.engine)[0]!.input.body).toMatchObject({ finderTemplate: "checklist" });
  });

  it("reviews a granted box's tree and branch when named", async () => {
    const { h, call, driver } = await setup();
    const res = await call("POST", BROKER_ROUTES.driveReviewStart, {
      boxId: driver.id,
      projectId: PROJECT_ID,
      targetBox: box.id,
    });
    expect(res.status).toBe(201);
    expect(created(h.engine)[0]!.input.body).toMatchObject({
      boxId: box.id,
      repoPath: box.worktree,
      tip: box.branch,
    });
  });

  it("refuses a review outside the project's folder or without a grant", async () => {
    const { h, call, driver, idle } = await setup();
    for (const repo of ["/etc", "/work/example-app-other", "/work/example-app/../lab", "work"]) {
      const res = await call("POST", BROKER_ROUTES.driveReviewStart, {
        boxId: driver.id,
        projectId: PROJECT_ID,
        repo,
      });
      expect(res.status).toBe(400);
    }
    const none = await call("POST", BROKER_ROUTES.driveReviewStart, {
      boxId: driver.id,
      projectId: PROJECT_ID,
    });
    expect(none.status).toBe(400);
    const ungranted = await call("POST", BROKER_ROUTES.driveReviewStart, {
      boxId: idle.id,
      projectId: PROJECT_ID,
      repo: project.root,
    });
    expect(ungranted.status).toBe(404);
    const ownProject = await call("POST", BROKER_ROUTES.driveReviewStart, {
      boxId: driver.id,
      projectId: LAB,
      repo: "/work/lab",
    });
    expect(ownProject.status).toBe(404);
    expect(created(h.engine)).toHaveLength(0);
  });

  it("reads a granted project's run with its findings, and no run without a grant", async () => {
    const { h, call, driver, idle } = await setup();
    const res = await call(
      "GET",
      `${BROKER_ROUTES.driveReviewRuns}/${runState.id}?boxId=${driver.id}`,
    );
    expect(res.status).toBe(200);
    expect(res.json.run.id).toBe(runState.id);
    expect(res.json.findings).toHaveLength(1);
    const refused = await call(
      "GET",
      `${BROKER_ROUTES.driveReviewRuns}/${runState.id}?boxId=${idle.id}`,
    );
    expect(refused.status).toBe(404);
    expect(refused.json.error.code).toBe("run_not_found");
    // The mirror knows the run as one of an ungranted project.
    h.runs.upsert({ ...runState, id: "01JB8Z5K3W6Q2V9X4T7R0M1N2Y", projectId: LAB });
    const foreign = await call(
      "GET",
      `${BROKER_ROUTES.driveReviewRuns}/01JB8Z5K3W6Q2V9X4T7R0M1N2Y?boxId=${driver.id}`,
    );
    expect(foreign.json.error.code).toBe("run_not_found");
    // The mirror doesn't know the run, and the granted project's engine
    // answers with a run of another project.
    const unknown = "01JB8Z5K3W6Q2V9X4T7R0M1N2Z";
    h.engine.handlers["engine.runs.get"] = () => ({ ...runState, id: unknown, projectId: LAB });
    const asked = h.engine.calls.length;
    const answered = await call(
      "GET",
      `${BROKER_ROUTES.driveReviewRuns}/${unknown}?boxId=${driver.id}`,
    );
    expect(answered.json.error.code).toBe("run_not_found");
    expect(h.engine.calls.slice(asked).map((c) => c.key)).toEqual(["engine.runs.get"]);
    expect(h.runs.get(unknown)).toBeUndefined();
  });

  it("answers no drive routes on a broker without a drive source", async () => {
    const root = tempDir("aio-box-drive-");
    const broker = new SecretsBroker({
      source: { names: async () => [], read: async () => ({}) },
      dirFor: (container) => path.join(root, container),
      log: () => undefined,
    });
    brokers.push(broker);
    await broker.open({ container: LAB_CONTAINER, projectId: LAB });
    const res = await request(
      broker.socketPath(LAB_CONTAINER),
      "GET",
      `${BROKER_ROUTES.driveProjects}?boxId=aio-agent-driver`,
    );
    expect(res.status).toBe(404);
  });
});
