import type Docker from "dockerode";
import { describe, expect, it } from "vitest";
import { failureOf } from "../../src/api/server.js";
import { DockerodeClient, createBody } from "../../src/docker/dockerode.js";
import {
  DockerApiError,
  DockerUnavailableError,
  isContainerGone,
  type ContainerCreateSpec,
} from "../../src/docker/types.js";

/** A dockerode stand-in whose container calls fail with `err`. */
function failingDocker(err: unknown): Docker {
  const fail = async () => {
    throw err;
  };
  return {
    getContainer: () => ({ exec: fail, start: fail, inspect: fail }),
    listContainers: fail,
  } as unknown as Docker;
}

function daemonError(statusCode: number, message: string): Error {
  return Object.assign(new Error(`(HTTP code ${statusCode}) unexpected - ${message}`), {
    statusCode,
    json: { message },
  });
}

describe("DockerodeClient errors", () => {
  it("throws a 409 from exec as a conflict the session start can retry", async () => {
    const client = new DockerodeClient(
      failingDocker(daemonError(409, "Container abc is not running")),
    );
    const err = await client.exec("box", { cmd: ["true"] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DockerApiError);
    expect(err).toMatchObject({
      code: "conflict",
      dockerStatus: 409,
      message: "Docker: Container abc is not running",
    });
    expect(isContainerGone(err)).toBe(true);
    expect(failureOf(err)).toMatchObject({ code: "conflict", status: 409 });
  });

  it("treats a removal already in progress as removed", async () => {
    const inProgress = daemonError(409, "removal of container abc is already in progress");
    const docker = { getContainer: () => ({ remove: async () => Promise.reject(inProgress) }) };
    const client = new DockerodeClient(docker as unknown as Docker);
    await expect(client.removeContainer("abc", { force: true })).resolves.toBeUndefined();
    const other = daemonError(409, "You cannot remove a running container abc");
    const refusing = { getContainer: () => ({ remove: async () => Promise.reject(other) }) };
    await expect(
      new DockerodeClient(refusing as unknown as Docker).removeContainer("abc"),
    ).rejects.toMatchObject({ dockerStatus: 409 });
  });

  it("treats a missing volume as removed, and throws a volume in use as a conflict", async () => {
    const removed: string[] = [];
    const ok = { getVolume: (name: string) => ({ remove: async () => removed.push(name) }) };
    await new DockerodeClient(ok as unknown as Docker).removeVolume("aio-review-x");
    expect(removed).toEqual(["aio-review-x"]);
    const gone = daemonError(404, "get aio-review-x: no such volume");
    const missing = { getVolume: () => ({ remove: async () => Promise.reject(gone) }) };
    await expect(
      new DockerodeClient(missing as unknown as Docker).removeVolume("aio-review-x"),
    ).resolves.toBeUndefined();
    const inUse = daemonError(409, "remove aio-review-x: volume is in use");
    const busy = { getVolume: () => ({ remove: async () => Promise.reject(inUse) }) };
    await expect(
      new DockerodeClient(busy as unknown as Docker).removeVolume("aio-review-x"),
    ).rejects.toMatchObject({ code: "conflict", dockerStatus: 409 });
  });

  it("throws a 404 as not_found", async () => {
    const client = new DockerodeClient(failingDocker(daemonError(404, "No such container: x")));
    const err = await client.exec("x", { cmd: ["true"] }).catch((e: unknown) => e);
    expect(failureOf(err)).toMatchObject({ code: "not_found", status: 404 });
  });

  it("throws an unreachable daemon as docker_unavailable", async () => {
    const client = new DockerodeClient(
      failingDocker(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })),
    );
    const err = await client.listContainers().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DockerUnavailableError);
    expect(failureOf(err)).toMatchObject({ code: "docker_unavailable", status: 503 });
  });
});

describe("createBody", () => {
  const base: ContainerCreateSpec = {
    name: "aio-agent-proj-app-1a2b3c4d",
    image: "aio-agent",
    user: "tester",
    workingDir: "/home/tester/work/app",
    cmd: ["bash"],
    env: ["AIO_BROKER_SOCKET=/run/aio-broker/broker.sock"],
    binds: ["/home/tester/.ai-orchestrator/broker/0123456789abcdef:/run/aio-broker:ro"],
    portBindings: { "20411/tcp": [{ hostIp: "127.0.0.1", hostPort: "41000" }] },
    labels: { "aio.project": "app-1a2b3c4d" },
    capDrop: ["MKNOD", "SETFCAP"],
    tty: true,
    openStdin: true,
    autoRemove: true,
  };

  it("publishes the engine on loopback and adds no ExtraHosts for the Unix socket", () => {
    const body = createBody(base);
    expect(body.HostConfig).toEqual({
      Binds: base.binds,
      AutoRemove: true,
      PortBindings: { "20411/tcp": [{ HostIp: "127.0.0.1", HostPort: "41000" }] },
      CapDrop: ["MKNOD", "SETFCAP"],
    });
    expect(body.ExposedPorts).toEqual({ "20411/tcp": {} });
    expect(body.Env).toEqual(base.env);
  });

  it("passes the host-gateway entry as ExtraHosts for TCP on native Linux", () => {
    const body = createBody({
      ...base,
      env: ["AIO_BROKER_URL=http://host.docker.internal:41500"],
      extraHosts: ["host.docker.internal:host-gateway"],
    });
    expect(body.HostConfig?.ExtraHosts).toEqual(["host.docker.internal:host-gateway"]);
    expect(body.Env).toEqual(["AIO_BROKER_URL=http://host.docker.internal:41500"]);
  });

  it("sets the resource limits in the host config", () => {
    const body = createBody({
      ...base,
      resources: {
        cgroupParent: "aio.slice",
        cpuShares: 256,
        blkioWeight: 100,
        cpusetCpus: "2-15,18-31",
        nanoCpus: 21_000_000_000,
        memory: 1024 ** 3,
        memorySwap: 2 * 1024 ** 3,
      },
    });
    expect(body.HostConfig).toMatchObject({
      CgroupParent: "aio.slice",
      CpuShares: 256,
      BlkioWeight: 100,
      CpusetCpus: "2-15,18-31",
      NanoCpus: 21_000_000_000,
      Memory: 1024 ** 3,
      MemorySwap: 2 * 1024 ** 3,
    });
  });

  it("updates a running container's limits, without the cgroup parent", async () => {
    let sent: unknown;
    const docker = {
      getContainer: () => ({
        update: async (opts: unknown) => {
          sent = opts;
          return { Warnings: [] };
        },
      }),
    };
    await new DockerodeClient(docker as unknown as Docker).updateContainer("c1", {
      cgroupParent: "aio.slice",
      cpuShares: 256,
      cpusetCpus: "0-3",
      nanoCpus: 3_000_000_000,
    });
    expect(sent).toEqual({ CpuShares: 256, CpusetCpus: "0-3", NanoCpus: 3_000_000_000 });
  });

  it("reads the engine's cgroup driver and CPU count", async () => {
    const docker = {
      info: async () => ({ OperatingSystem: "Ubuntu", CgroupDriver: "systemd", NCPU: 32 }),
    };
    expect(await new DockerodeClient(docker as unknown as Docker).info()).toMatchObject({
      cgroupDriver: "systemd",
      ncpu: 32,
    });
  });

  it("reads the engine's /info fields", async () => {
    const docker = {
      info: async () => ({
        OperatingSystem: "Docker Desktop",
        OSType: "linux",
        Name: "docker-desktop",
        Labels: ["com.docker.desktop.address=npipe://x"],
      }),
    };
    expect(await new DockerodeClient(docker as unknown as Docker).info()).toEqual({
      operatingSystem: "Docker Desktop",
      osType: "linux",
      name: "docker-desktop",
      labels: ["com.docker.desktop.address=npipe://x"],
    });
  });
});
