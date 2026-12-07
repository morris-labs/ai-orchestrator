// The thin Docker layer the core uses. `DockerodeClient` implements it over
// the Engine API; `MemoryDocker` implements it in memory for tests.
import type { ApiErrorCode } from "@aio/contracts";
import { ApiError } from "../records/errors.js";
import type { ContainerResourceLimits } from "./resources.js";

/** A container as `GET /containers/json` lists it. */
export interface ContainerSummary {
  id: string;
  /** Without the leading slash. */
  name: string;
  /** `created`, `running`, `exited`, and so on. */
  state: string;
  /** Docker's status sentence, such as `Up 3 minutes`. */
  status: string;
  imageId: string;
  labels: Record<string, string>;
  /** Writable layer size, when asked for with `size`. */
  sizeRw?: number;
  sizeRootFs?: number;
}

/** The parts of `GET /containers/:id/json` the core reads. */
export interface ContainerInspect {
  id: string;
  name: string;
  running: boolean;
  /** `created`, `running`, `exited`, and so on. */
  state: string;
  /** The image id the container was created from. */
  imageId: string;
  binds: string[];
  env: string[];
  labels: Record<string, string>;
  /** Host ports bound per container port, such as `{ "20411/tcp": [{ hostIp, hostPort }] }`. */
  portBindings: Record<string, { hostIp: string; hostPort: string }[]>;
  sizeRw?: number;
  sizeRootFs?: number;
  /**
   * The resource limits the container runs with: the cgroup parent (empty
   * for Docker's default) and the memory cap (0 for none). Absent when the
   * client doesn't read them.
   */
  resources?: { cgroupParent: string; memory: number };
}

/** The body of `POST /containers/create`, as the core builds it. */
export interface ContainerCreateSpec {
  name: string;
  image: string;
  user: string;
  workingDir: string;
  cmd: string[];
  env: string[];
  binds: string[];
  /** `"<port>/tcp"` to host bindings. */
  portBindings: Record<string, { hostIp: string; hostPort: string }[]>;
  labels: Record<string, string>;
  /** Linux capabilities removed from the container's default set. */
  capDrop?: string[];
  /** Extra hosts file entries, `NAME:ADDRESS`, such as `host.docker.internal:host-gateway`. */
  extraHosts?: string[];
  tty: boolean;
  openStdin: boolean;
  autoRemove: boolean;
  /** CPU, I/O and memory limits; see `planContainerResources`. */
  resources?: ContainerResourceLimits;
}

export interface ExecOptions {
  cmd: string[];
  user?: string;
  env?: string[];
  workingDir?: string;
  /**
   * Written to the command's standard input. Unlike the command line and
   * the environment, it shows in no `docker inspect` output.
   */
  stdin?: string;
  /** Kills the wait after this many milliseconds; the result then has exit code `null`. */
  timeoutMs?: number;
}

export interface ExecResult {
  /** `null` when the command timed out or the exit code is unknown. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** The parts of `GET /info` the core reads. */
export interface DockerEngineInfo {
  /** Such as `Ubuntu 24.04 LTS`, or `Docker Desktop`. */
  operatingSystem: string;
  /** `linux` or `windows`. */
  osType: string;
  /** The engine's host name, `docker-desktop` under Docker Desktop. */
  name: string;
  labels: string[];
  /** `systemd` or `cgroupfs`, when the engine reports it. */
  cgroupDriver?: string;
  /** The CPUs the engine sees, when it reports them. */
  ncpu?: number;
}

/** A one-shot stats sample: the raw counters the CPU delta needs. */
export interface StatsSample {
  cpuTotalUsage: number;
  systemCpuUsage: number;
  onlineCpus: number;
  memUsage: number;
  memInactiveFile: number;
  memLimit: number;
}

export interface ImageInspect {
  id: string;
  /** ISO time. */
  created: string;
  labels: Record<string, string>;
}

export interface RunOnceOptions {
  image: string;
  /** Replaces the image's entry point; `[]` clears it. */
  entrypoint: string[];
  cmd: string[];
  timeoutMs?: number;
  /** Bind mounts, `HOST:CONTAINER[:OPTIONS]`. */
  binds?: string[];
  /** Environment variables, `NAME=VALUE`. */
  env?: string[];
  /** The user to run as. Default: the image's. */
  user?: string;
}

/** Thrown by a client when the daemon does not answer. */
export class DockerUnavailableError extends ApiError {
  constructor(message = "The Docker daemon is unreachable.") {
    super("docker_unavailable", message);
    this.name = "DockerUnavailableError";
  }
}

/** The contract error code for an HTTP status the Docker daemon answered with. */
export function codeForDockerStatus(status: number): ApiErrorCode {
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 400) return "validation";
  return "internal";
}

/**
 * Thrown by a client when the daemon refuses a call, such as 404 for a
 * container that is gone or 409 for one that is not running. `dockerStatus`
 * keeps the daemon's status; the field is not named `statusCode`, so the
 * HTTP layer maps the error by its contract `code`.
 */
export class DockerApiError extends ApiError {
  readonly dockerStatus: number;

  constructor(dockerStatus: number, message: string) {
    super(codeForDockerStatus(dockerStatus), message);
    this.name = "DockerApiError";
    this.dockerStatus = dockerStatus;
  }
}

/** Whether `err` says the container does not exist (404) or is not running (409). */
export function isContainerGone(err: unknown): boolean {
  return err instanceof DockerApiError && (err.dockerStatus === 404 || err.dockerStatus === 409);
}

export interface DockerClient {
  /** Whether the daemon answers. */
  ping(): Promise<boolean>;
  /**
   * The engine's `/info`. Optional, so a test double can leave it out; the
   * core then treats the engine as native Linux.
   */
  info?(): Promise<DockerEngineInfo>;
  /** Containers whose name matches `nameRegex` (default `^aio-agent-`). */
  listContainers(options?: {
    all?: boolean;
    size?: boolean;
    status?: string;
    nameRegex?: string;
  }): Promise<ContainerSummary[]>;
  /** `null` when no such container exists. */
  inspectContainer(
    nameOrId: string,
    options?: { size?: boolean },
  ): Promise<ContainerInspect | null>;
  /** Creates a container and returns its id. */
  createContainer(spec: ContainerCreateSpec): Promise<string>;
  startContainer(id: string): Promise<void>;
  /**
   * Changes a running container's limits, as `docker update` does. Docker
   * can't move a container to another cgroup parent, so the client leaves
   * that out. Optional, so a test double can leave it out.
   */
  updateContainer?(nameOrId: string, resources: ContainerResourceLimits): Promise<void>;
  /** Stops a container; a missing or stopped container is not an error. */
  stopContainer(nameOrId: string, timeoutS?: number): Promise<void>;
  /** Removes a container; a missing container is not an error. */
  removeContainer(nameOrId: string, options?: { force?: boolean }): Promise<void>;
  /**
   * Removes a named volume; a missing volume is not an error. Throws
   * `DockerApiError` with status 409 while a container uses it.
   */
  removeVolume(name: string): Promise<void>;
  /**
   * Runs a command in a container. Throws `DockerApiError` with status 404
   * when the container does not exist and 409 when it is not running.
   */
  exec(container: string, options: ExecOptions): Promise<ExecResult>;
  /** One stats sample, or `null` when the container is gone. */
  stats(nameOrId: string): Promise<StatsSample | null>;
  /** `null` when the image does not exist. */
  inspectImage(name: string): Promise<ImageInspect | null>;
  /** Runs a throwaway container (`docker run --rm`) and collects its output. */
  runOnce(options: RunOnceOptions): Promise<ExecResult>;
}
