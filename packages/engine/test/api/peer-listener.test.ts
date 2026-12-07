// The peer uid check on the engine API's real TCP listener: HTTP requests,
// the event WebSocket, and the proxy all ride one port, so the check runs
// on each accepted connection, before the token check.
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createPeerCheck, type ConnectionEnds, type PeerVerdict } from "../../src/api/peer.js";
import { buildEngineApp } from "../../src/api/server.js";
import type { Logger } from "../../src/api/core-interface.js";
import {
  CONTAINER,
  PROJECT_ROOT,
  TOKEN,
  fakeBuildManager,
  fakeRunManager,
  newBroker,
  newHub,
} from "./fixtures.js";

const OWN_UID = process.getuid?.() ?? 0;
const hasTables = existsSync("/proc/net/tcp");

interface Logged {
  level: string;
  message: string;
  fields?: Record<string, unknown>;
}

let app: FastifyInstance | null = null;
let logged: Logged[] = [];

const recordingLogger: Logger = {
  debug: (message, fields) => logged.push({ level: "debug", message, fields }),
  info: (message, fields) => logged.push({ level: "info", message, fields }),
  warn: (message, fields) => logged.push({ level: "warn", message, fields }),
  error: (message, fields) => logged.push({ level: "error", message, fields }),
};

async function start(peerCheck: (conn: ConnectionEnds) => PeerVerdict): Promise<string> {
  const hub = newHub();
  logged = [];
  app = await buildEngineApp({
    token: TOKEN,
    container: CONTAINER,
    projectRoot: PROJECT_ROOT,
    engineVersion: "1.0.0-dev",
    expectedVersion: "1.0.0-dev",
    hub,
    leases: newBroker(hub),
    log: recordingLogger,
    runs: fakeRunManager(),
    builds: fakeBuildManager(),
    repos: {
      list: async () => [],
      listFolder: async (folder) => ({ folder, repos: [] }),
      refs: async () => ({
        localBranches: [],
        remoteBranches: [],
        tags: [],
        recentCommits: [],
        pullRequests: [],
      }),
    },
    ports: { list: () => [] },
    peerCheck,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  await app?.close();
  app = null;
});

describe.skipIf(!hasTables)("the engine API's peer check", () => {
  it("serves a peer that runs as the engine's uid", async () => {
    const base = await start(createPeerCheck());
    const res = await fetch(`${base}/api/v1/health`);
    expect(res.status).toBe(200);
  });

  it("drops a peer whose uid isn't the engine's before it reads the request", async () => {
    // The engine expects another uid, so this test's own socket is foreign.
    const base = await start(createPeerCheck({ uid: OWN_UID + 1 }));
    await expect(
      fetch(`${base}/api/v1/runs?secret=marker`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    ).rejects.toThrow();
    const refusal = logged.find((entry) => entry.message.includes("Refused"));
    expect(refusal?.level).toBe("warn");
    expect(refusal?.fields).toMatchObject({ uid: OWN_UID, reason: "other_uid" });
    expect(JSON.stringify(logged)).not.toContain("marker");
    expect(logged.some((entry) => entry.message === "Request")).toBe(false);
  });

  it("drops a dev-server proxy request from a foreign uid", async () => {
    const base = await start(createPeerCheck({ uid: OWN_UID + 1 }));
    await expect(
      fetch(`${base}/proxy/5173/`, { headers: { "x-aio-engine-token": TOKEN } }),
    ).rejects.toThrow();
    expect(logged.some((entry) => entry.message === "Proxy request")).toBe(false);
  });

  it("drops a WebSocket upgrade from a foreign uid", async () => {
    const base = await start(createPeerCheck({ uid: OWN_UID + 1 }));
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/v1/events`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const outcome = await new Promise<string>((resolve) => {
      ws.on("open", () => resolve("open"));
      ws.on("unexpected-response", (_req, res) => resolve(`status ${res.statusCode}`));
      ws.on("error", (error) => resolve(`error ${(error as NodeJS.ErrnoException).code}`));
    });
    ws.terminate();
    expect(outcome).toMatch(/^error (ECONNRESET|EPIPE)$/);
    expect(logged.some((entry) => entry.message === "Event subscriber connected")).toBe(false);
  });
});
