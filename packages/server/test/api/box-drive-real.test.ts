// The owner grants a box another project through the server API, and the
// box drives that project's boxes through its container's secrets broker.
// The whole server runs over the real core and the in-memory Docker double.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BROKER_ROUTES, BROKER_SOCKET_NAME, type Box } from "@aio/contracts";
import { pinFromPem, pinnedFetch } from "@aio/contracts/tls";
import { startApp, type App } from "../../src/api/app.js";
import { createCore } from "../../src/core.js";
import { MemoryDocker } from "../../src/docker/memory.js";
import { brokerDirFor } from "../../src/records/env.js";
import { FakeRunner } from "../setup/fake-runner.js";
import { FakeExec } from "./harness.js";
import { configureTestAccounts } from "../account-fixture.js";
import { tempDir } from "../tmp.js";

const ENGINE_VERSION = "1.0.0-test";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each test reads its own response shape
type Json = any;

let app: App | null = null;
afterEach(async () => {
  await app?.close();
  app = null;
});

function brokerRequest(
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

/** The server with two projects, `lab` holding the driver box and `target` holding a box to drive. */
async function start() {
  const docker = new MemoryDocker();
  docker.addImage("aio-agent", { "aio.engine-version": ENGINE_VERSION });
  const home = fs.realpathSync(tempDir("aio-drive-"));
  const logs: string[] = [];
  let real: Awaited<ReturnType<typeof createCore>> | null = null;
  app = await startApp({
    home,
    createCore: async (options) => {
      real = await createCore({ ...options, docker, start: { pollMs: 0, watch: false } });
      configureTestAccounts(real.server);
      return real;
    },
    version: ENGINE_VERSION,
    expectedEngineVersion: ENGINE_VERSION,
    execStart: "/usr/bin/aio-server",
    imageContext: path.join(home, "image"),
    runner: new FakeRunner(),
    op: {
      status: async () => ({ installed: false, version: null, signedIn: false, mode: "none" }),
      read: async () => "",
      listItems: async () => [],
    },
    exec: new FakeExec(),
    port: 0,
    engineIntervalMs: 50,
    log: (m) => logs.push(m),
  });
  const token = fs.readFileSync(path.join(home, ".ai-orchestrator", "server.token"), "utf8").trim();
  const fetchPinned = pinnedFetch(() =>
    pinFromPem(fs.readFileSync(path.join(home, ".ai-orchestrator", "server.crt"), "utf8")),
  );
  async function api(method: string, url: string, body?: unknown, auth = true) {
    const res = await fetchPinned(`https://127.0.0.1:${app!.port}${url}`, {
      method,
      headers: {
        ...(auth ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  }
  const server = () => real!.server;
  const labDir = path.join(home, "lab");
  const targetDir = path.join(home, "target");
  fs.mkdirSync(labDir);
  fs.mkdirSync(targetDir);
  const driver: Box = await server().boxes.create({ targetDir: labDir, layout: "root" });
  const target: Box = await server().boxes.create({ targetDir, layout: "root" });
  const socket = path.join(brokerDirFor({ home }, driver.container), BROKER_SOCKET_NAME);
  const broker = (method: string, route: string, body?: unknown) =>
    brokerRequest(socket, method, route, body);
  return { api, server, driver, target, socket, broker, logs, docker };
}

describe("driving another project's boxes over the real core", () => {
  it("lets only the owner's API set, check, and revoke a grant", async () => {
    const { api, driver, target } = await start();
    const url = `/api/v1/boxes/${driver.id}`;
    const unauthenticated = await api("PATCH", url, { driveProjects: [target.projectId] }, false);
    expect(unauthenticated.status).toBe(401);

    const unknown = await api("PATCH", url, { driveProjects: ["no-such-project-00000000"] });
    expect(unknown.status).toBe(404);
    expect(unknown.json.error.code).toBe("not_found");

    const granted = await api("PATCH", url, {
      driveProjects: [target.projectId, target.projectId],
    });
    expect(granted.status).toBe(200);
    expect(granted.json.box.box.driveProjects).toEqual([target.projectId]);
    expect(granted.json.restartRequired).toBe(false);
    expect((await api("GET", url)).json.box.driveProjects).toEqual([target.projectId]);

    const revoked = await api("PATCH", url, { driveProjects: [] });
    expect(revoked.json.box.box.driveProjects).toBeUndefined();
  });

  it("refuses every drive route without a grant, and names the grant to ask for", async () => {
    const { broker, driver, target, server } = await start();
    const list = await broker(
      "GET",
      `${BROKER_ROUTES.driveBoxes}?boxId=${driver.id}&projectId=${target.projectId}`,
    );
    expect(list.status).toBe(404);
    expect(list.json.error.message).toContain(`no grant to drive project ${target.projectId}`);
    const message = await broker("POST", BROKER_ROUTES.driveMessage, {
      boxId: driver.id,
      target: target.id,
      text: "hello",
    });
    expect(message.status).toBe(404);
    const stop = await broker("POST", BROKER_ROUTES.driveStop, {
      boxId: driver.id,
      target: target.id,
    });
    expect(stop.status).toBe(404);
    expect(server().boxes.get(target.id)).toBeDefined();
    const projects = await broker("GET", `${BROKER_ROUTES.driveProjects}?boxId=${driver.id}`);
    expect(projects.json).toEqual({ projects: [] });
  });

  it("has no broker route that sets a grant", async () => {
    const { broker, driver, target, server } = await start();
    for (const route of ["/v1/drive/grant", "/v1/drive/projects", `/v1/boxes/${driver.id}`]) {
      for (const method of ["POST", "PUT", "PATCH"]) {
        const res = await broker(method, route, {
          boxId: driver.id,
          driveProjects: [target.projectId],
        });
        expect(res.status).toBe(404);
      }
    }
    expect(server().boxes.get(driver.id).driveProjects).toBeUndefined();
  });

  it("lists, messages, reads, and stops the granted project's boxes, and logs each call", async () => {
    const { api, broker, driver, target, logs, docker } = await start();
    await api("PATCH", `/api/v1/boxes/${driver.id}`, { driveProjects: [target.projectId] });

    const projects = await broker("GET", `${BROKER_ROUTES.driveProjects}?boxId=${driver.id}`);
    expect(projects.json.projects).toEqual([
      expect.objectContaining({ id: target.projectId, root: target.targetDir }),
    ]);

    const list = await broker(
      "GET",
      `${BROKER_ROUTES.driveBoxes}?boxId=${driver.id}&projectId=${target.projectId}`,
    );
    expect(list.status).toBe(200);
    expect(list.json.boxes).toEqual([
      expect.objectContaining({ id: target.id, status: "running", activeRunId: null }),
    ]);
    expect(list.json.boxes[0]).not.toHaveProperty("sshRemoteRefs");
    expect(list.json.boxes[0]).not.toHaveProperty("accounts");

    const text = "Run the measurement build";
    const sent = await broker("POST", BROKER_ROUTES.driveMessage, {
      boxId: driver.id,
      target: target.id,
      text,
    });
    expect(sent.status).toBe(200);
    const container = docker.containers.get(target.container)!;
    expect(container.sentKeys.get(target.session)).toContainEqual(expect.stringContaining(text));

    container.screens!.set(target.session, "line one\nline two\n");
    const screen = await broker(
      "GET",
      `${BROKER_ROUTES.driveScreen}?boxId=${driver.id}&target=${target.id}&lines=50`,
    );
    expect(screen.json).toEqual({
      target: target.id,
      status: "running",
      screen: "line one\nline two\n",
    });
    const capture = docker
      .callsOf("exec")
      .map((c) => (c.args[1] as { cmd: string[] }).cmd)
      .filter((cmd) => cmd[1] === "capture-pane")
      .at(-1);
    expect(capture).toEqual(expect.arrayContaining(["-p", "-J", "-S", "-50"]));
    expect(capture).not.toContain("-e");

    const stopped = await broker("POST", BROKER_ROUTES.driveStop, {
      boxId: driver.id,
      target: target.id,
    });
    expect(stopped.status).toBe(200);
    expect(stopped.json.id).toBe(target.id);

    // The driver's own project isn't granted, so its own box isn't a target.
    const own = await broker("POST", BROKER_ROUTES.driveStop, {
      boxId: driver.id,
      target: driver.id,
    });
    expect(own.status).toBe(404);

    const lines = logs.filter((l) => l.includes(" drive "));
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          new RegExp(`drive message for "box ${driver.id} target ${target.id}.*: ok`),
        ),
        expect.stringMatching(
          new RegExp(`drive screen for "box ${driver.id} target ${target.id}": ok`),
        ),
        expect.stringMatching(
          new RegExp(`drive stop for "box ${driver.id} target ${target.id}": ok`),
        ),
        expect.stringMatching(
          new RegExp(`drive stop for "box ${driver.id} target ${driver.id}": not_found`),
        ),
      ]),
    );
    expect(logs.join("\n")).not.toContain(text);
  });

  it("refuses a driver that claims a box of another project", async () => {
    const { api, broker, driver, target } = await start();
    // The target project's box holds the grant; the lab container can't use it.
    await api("PATCH", `/api/v1/boxes/${target.id}`, { driveProjects: [driver.projectId] });
    const res = await broker(
      "GET",
      `${BROKER_ROUTES.driveBoxes}?boxId=${target.id}&projectId=${driver.projectId}`,
    );
    expect(res.status).toBe(404);
    expect(res.json.error.message).toContain(`This project has no box ${target.id}`);
  });

  it("drops a removed project from every grant", async () => {
    const { api, server, driver, target } = await start();
    await api("PATCH", `/api/v1/boxes/${driver.id}`, { driveProjects: [target.projectId] });
    await api("POST", `/api/v1/boxes/${target.id}/stop`);
    const removed = await api("DELETE", `/api/v1/projects/${target.projectId}?force=true`);
    expect(removed.status).toBe(200);
    expect(server().boxes.get(driver.id).driveProjects).toBeUndefined();
  });
});
