// The launch parameters of a project container, described once (3.3.5
// `DockerBackend::launchSpec`, inventory sections 4.1 and 4.2), minus the
// port pool, plus the engine port, the engine environment, project TCP maps,
// and the secrets broker mount and transport. Secret values never reach the spec: the
// container asks the broker for them (see `docs/secrets.md`).
import fs from "node:fs";
import path from "node:path";
import {
  ContainerPathError,
  BROKER_ENV,
  BROKER_MOUNT,
  BROKER_SOCKET_PATH,
  BROKER_TCP_HOST,
  DEFAULT_ENGINE_PORT,
  brokerTcpUrl,
  ENGINE_CONFIG_MOUNT,
  ENGINE_ENV,
  hostPathProblem,
  mountProblem,
  type HostOs,
  type Mount,
  type TcpMap,
} from "@aio/contracts";
import { ApiError } from "../records/errors.js";
import { RESERVED_ENV_NAMES } from "../records/settings.js";
import { NOTES_DIR_NAME } from "../worktrees/worktrees.js";
import {
  bindOf,
  bindSource,
  brokerDirFor,
  engineConfigDirFor,
  homePaths,
  hostOsOf,
  hostToContainer,
  mirrorBind,
  sessionsDirFor,
  type HostEnv,
} from "../records/env.js";
import type { ContainerResourceLimits } from "./resources.js";
import { STARTUP_GRACE_SEC, STATE_MOUNT, sharedKeeperCommand } from "./scripts.js";
import { ENGINE_TOKEN_FILE_NAME, prepareStateDir } from "./state.js";
import type { ContainerCreateSpec } from "./types.js";

/** Labels the server sets on every project container. */
export const LABELS = {
  project: "aio.project",
  tcpMaps: "aio.tcp-maps",
  secretNames: "aio.secret-names",
  engineVersion: "aio.engine-version",
  /** `password` when the container user's sudo asks for a password, `off` when sudo is off. */
  sudo: "aio.sudo",
  /**
   * `broker` when secrets come from the broker socket. A container without
   * the label has its secret values in its environment.
   */
  secrets: "aio.secrets",
  /** `accounts` when the container mounts the account folders; absent or `host` otherwise. */
  accountsMode: "aio.accounts-mode",
  /** `tcp` when the container reaches the broker over TCP; absent means the Unix socket. */
  brokerTransport: "aio.broker-transport",
} as const;

/** The `aio.secrets` label value of a container that gets secrets from the broker. */
export const SECRETS_LABEL_BROKER = "broker";

/**
 * How the container reaches the secrets broker: the Unix socket in the
 * mounted directory, or TCP on the host's loopback address at `port`, which
 * Docker Desktop forwards from `host.docker.internal`. `hostGateway` adds
 * `host.docker.internal:host-gateway` to the hosts file, for a native Linux
 * engine that doesn't define the name.
 */
export type BrokerLaunch =
  { transport: "unix" } | { transport: "tcp"; port: number; hostGateway: boolean };

/** The hosts file entry that makes `host.docker.internal` resolve on a native Linux engine. */
export const HOST_GATEWAY_ENTRY = `${BROKER_TCP_HOST}:host-gateway`;

/**
 * Where the review user, `aio-review`, keeps its home, account folders,
 * scratch folders, and clones in the container. The image makes the tree;
 * the container mounts a named volume here (`reviewVolumeName`).
 */
export const REVIEW_MOUNT = "/var/lib/aio-review";

/**
 * The named Docker volume of a project container's review user folder:
 * `aio-review-CONTAINER`. A named volume, never a host folder, so no file
 * with the review user's uid lands in your folders. It outlives the
 * container, so review sessions resume after a restart, and goes with the
 * project.
 */
export function reviewVolumeName(container: string): string {
  return `aio-review-${container}`;
}

/** The bind string that mounts a container's review volume at `REVIEW_MOUNT`. */
export function reviewVolumeBind(container: string): string {
  return `${reviewVolumeName(container)}:${REVIEW_MOUNT}`;
}

/** The `aio.sudo` label value for a container with or without a sudo password. */
export function sudoLabel(passwordSet: boolean): "password" | "off" {
  return passwordSet ? "password" : "off";
}

export interface LaunchInput {
  /** `projectContainerName(projectId)`. */
  container: string;
  projectId: string;
  /** The project root on the host. */
  root: string;
  /** The project's own mounts. */
  mounts: readonly Mount[];
  /** The global mounts; one whose container path the project already uses is dropped. */
  globalMounts: readonly Mount[];
  tcpMaps: readonly TcpMap[];
  image: string;
  engine: { hostPort: number; token: string; version: string };
  /**
   * The names of the secrets the container may request from the broker, for
   * the `aio.secret-names` label. The values never enter the spec.
   */
  secretNames: readonly string[];
  /**
   * Plain variables that the host test scripts add, such as
   * `AIO_MOCK_VENDORS`. Never secrets: `docker inspect` shows them. A
   * name the server sets itself is dropped.
   */
  extraEnv?: Readonly<Record<string, string>>;
  /** Seconds the keeper lingers with no sessions; 30 unless a test shortens it. */
  graceSec?: number;
  /** Whether the root setup step installs a sudo password; false means sudo is off. */
  sudoPassword?: boolean;
  /**
   * The Claude account folders whose session metadata must stay scoped to
   * this project container. Every launch mounts `DATA_DIR/accounts`.
   */
  accounts?: { claudeDirs: readonly string[] };
  /** The broker transport; absent means the Unix socket. */
  broker?: BrokerLaunch;
  /** CPU, I/O and memory limits; absent means Docker's defaults. */
  resources?: ContainerResourceLimits;
}

/** What the launch needs to know about the host, gathered by `prepareLaunchHost()`. */
export interface LaunchHostFacts {
  /** Whether `<root>/gitconfig` exists. */
  hasGitconfig: boolean;
  /**
   * Accounts mode: the targets of symbolic links at the top of each Claude
   * account folder that point outside it, such as a `projects` link to the
   * shared transcript store. Each is bound at its own path.
   */
  accountLinkTargets?: string[];
}

/**
 * Returns the merged mount list: the project's own mounts, then each global
 * mount whose container path is not already used.
 */
export function mergeMounts(own: readonly Mount[], global: readonly Mount[]): Mount[] {
  const clean = (p: string) => {
    const n = path.posix.normalize(p);
    return n.length > 1 && n.endsWith("/") ? n.slice(0, -1) : n;
  };
  const out = [...own];
  const used = new Set(own.map((m) => clean(m.container)));
  for (const m of global) {
    const c = clean(m.container);
    if (used.has(c)) continue;
    used.add(c);
    out.push(m);
  }
  return out;
}

/**
 * A mount as a docker bind string, with the host side made absolute (and,
 * on Windows, put in the stored `C:/...` form).
 */
export function mountBind(m: Mount, hostOs: HostOs = "linux"): string {
  return bindOf(bindSource(m.host, hostOs), m.container);
}

/**
 * The container paths of the project root and its merged mounts: the paths
 * whose root-owned parents the root setup step gives the container user.
 */
export function mountContainerPaths(
  input: Pick<LaunchInput, "root" | "mounts" | "globalMounts">,
  accountsDir?: string,
  hostOs: HostOs = "linux",
): string[] {
  return [
    hostToContainer(input.root, hostOs),
    ...mergeMounts(input.mounts, input.globalMounts).map((m) => m.container),
    ...(accountsDir === undefined ? [] : [hostToContainer(accountsDir, hostOs)]),
  ];
}

/**
 * The existing targets of the symbolic links directly inside an account
 * folder that lead outside it. Only
 * the account folders are mounted, so such a link would dangle in the
 * container and `claude --resume` would find no transcript.
 */
export function linkTargetsOutside(accountDir: string): string[] {
  let realDir: string;
  let names: string[];
  try {
    realDir = fs.realpathSync(accountDir);
    names = fs.readdirSync(accountDir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    const link = path.join(accountDir, name);
    try {
      if (!fs.lstatSync(link).isSymbolicLink()) continue;
      const target = path.resolve(path.dirname(link), fs.readlinkSync(link));
      if (target === realDir || target.startsWith(`${realDir}${path.sep}`)) continue;
      if (target === accountDir || target.startsWith(`${accountDir}${path.sep}`)) continue;
      fs.statSync(target);
      if (!out.includes(target)) out.push(target);
    } catch {
      // A dangling link has nothing to mount.
    }
  }
  return out;
}

/** Legacy account links and explicit mounts may never expose host vendor folders. */
function assertAccountPath(env: HostEnv, candidate: string): void {
  const paths = homePaths(env);
  const normalize = (value: string) => {
    const normalized = value.replaceAll("\\", "/").replace(/\/$/, "");
    return hostOsOf(env) === "win32" ? normalized.toLowerCase() : normalized;
  };
  let resolved = candidate;
  try {
    resolved = fs.realpathSync(candidate);
  } catch {
    /* A new mount can be absent. */
  }
  for (const root of [paths.claudeDir, paths.claudeJson, paths.codexDir, paths.copilotDir]) {
    const blocked = normalize(root);
    if (
      [candidate, resolved].some(
        (value) => normalize(value) === blocked || normalize(value).startsWith(`${blocked}/`),
      )
    ) {
      throw new ApiError(
        "conflict",
        `Host vendor files cannot be mounted (${candidate}). Set up self-contained accounts and run "aio accounts relink" to copy legacy linked entries before starting boxes.`,
      );
    }
  }
}

/**
 * Capabilities every project container drops. Neither is one `sudo` needs
 * (it needs `SETUID`, `SETGID`, and a setuid binary, which stay), and each
 * would let container root leave something on a host bind mount that
 * escalates on the host: a device node (`MKNOD`) or a binary with file
 * capabilities (`SETFCAP`). Container root can still leave a setuid-root
 * file; docs/architecture.md describes that risk.
 */
export const DROPPED_CAPABILITIES = ["MKNOD", "SETFCAP"] as const;

/**
 * Creates the account and broker directories before Docker can create them
 * as root; empties the container's sessions directory, clears
 * a stale keeper state file, and gathers the host facts the launch spec
 * needs.
 */
export function prepareLaunchHost(
  env: HostEnv,
  input: Pick<LaunchInput, "container" | "root" | "accounts">,
): LaunchHostFacts {
  const paths = homePaths(env);
  fs.mkdirSync(paths.accountsDir, { recursive: true, mode: 0o700 });
  const accountLinkTargets: string[] = [];
  for (const dir of input.accounts?.claudeDirs ?? []) {
    assertAccountPath(env, dir);
    // The mount point of the per-container sessions directory.
    fs.mkdirSync(path.join(dir, "sessions"), { recursive: true, mode: 0o700 });
    for (const target of linkTargetsOutside(dir)) {
      assertAccountPath(env, target);
      if (!accountLinkTargets.includes(target)) accountLinkTargets.push(target);
    }
  }
  // The broker listens here; created now so docker doesn't create it as root.
  const broker = brokerDirFor(env, input.container);
  fs.mkdirSync(broker, { recursive: true, mode: 0o700 });
  // Made here so Docker never creates it, as root, for the read-only bind.
  fs.mkdirSync(engineConfigDirFor(env, input.container), { recursive: true, mode: 0o700 });
  fs.chmodSync(broker, 0o700);
  const sessions = sessionsDirFor(env, input.container);
  fs.rmSync(sessions, { recursive: true, force: true });
  fs.mkdirSync(sessions, { recursive: true });
  prepareStateDir(env, input.container, STATE_MOUNT);
  return {
    hasGitconfig: fs.existsSync(path.join(input.root, "gitconfig")),
    accountLinkTargets,
  };
}

/** The container path of a `host:container[:mode]` bind. A Windows host path holds a colon. */
function bindDestination(bind: string): string {
  const match = /:(\/[^:]*?)\/?(?::(?:ro|rw))?$/.exec(bind);
  return match?.[1] || bind;
}

/** Builds the container's create body. Pure: every host fact comes in through `facts`. */
export function buildLaunchSpec(
  env: HostEnv,
  input: LaunchInput,
  facts: LaunchHostFacts,
): ContainerCreateSpec {
  const paths = homePaths(env);
  const hostOs = hostOsOf(env);
  // A bad path otherwise reaches docker as a bind it refuses with a 400, or
  // a relative one that it takes for a named volume.
  const rootProblem = hostPathProblem(input.root, hostOs);
  if (rootProblem)
    throw new ApiError("validation", `The project root can't be mounted: ${rootProblem}`);
  const merged = mergeMounts(input.mounts, input.globalMounts);
  for (const m of merged) {
    const problem = mountProblem(m, hostOs);
    if (problem) throw new ApiError("validation", `The mount ${m.host} can't be used: ${problem}`);
  }
  let containerDir: string;
  try {
    containerDir = hostToContainer(input.root, hostOs);
  } catch (err) {
    if (err instanceof ContainerPathError)
      throw new ApiError("validation", `The project root can't be mounted: ${err.message}`);
    throw err;
  }
  const tcpBroker = input.broker?.transport === "tcp" ? input.broker : null;

  // Every host path becomes a container path through `hostToContainer()`:
  // the identity on Linux and macOS, `/mnt/host/<drive>/...` on Windows.
  const binds = [bindOf(input.root, containerDir)];
  // Mount the entire accounts directory, so atomic saves and new entries
  // are visible to existing containers without binding individual files.
  binds.push(mirrorBind(paths.accountsDir, hostOs));
  for (const dir of input.accounts?.claudeDirs ?? []) {
    binds.push(
      bindOf(sessionsDirFor(env, input.container), `${hostToContainer(dir, hostOs)}/sessions`),
    );
  }
  for (const target of facts.accountLinkTargets ?? []) {
    const bind = mirrorBind(target, hostOs);
    if (!binds.includes(bind)) binds.push(bind);
  }
  for (const candidate of [
    input.root,
    ...merged.map((m) => m.host),
    ...(facts.accountLinkTargets ?? []),
  ])
    assertAccountPath(env, candidate);
  const userBinds = new Set(merged.map((m) => mountBind(m, hostOs)));
  binds.push(...userBinds);
  binds.push(bindOf(path.join(paths.stateDir, input.container), STATE_MOUNT));
  // Docker fills a new, empty volume from the image's tree, with its owners
  // and modes. An image without the review user leaves the volume empty
  // and unused.
  binds.push(reviewVolumeBind(input.container));
  // Read-only, so the container can't remove or replace the socket or the
  // TCP token; connecting to the socket needs no write access. The
  // directory, not the socket, is mounted, so a socket the server recreates
  // stays reachable, and a rotated token file shows through.
  binds.push(bindOf(brokerDirFor(env, input.container), BROKER_MOUNT, "ro"));
  // Read-only for the same reason: the account folders this names decide
  // which configuration every vendor CLI loads.
  binds.push(bindOf(engineConfigDirFor(env, input.container), ENGINE_CONFIG_MOUNT, "ro"));
  // Docker refuses a container with two mounts at one path, so a person's mount
  // gives way to a fixed one or to an earlier mount at the same path.
  const destinations = new Set(binds.filter((b) => !userBinds.has(b)).map(bindDestination));
  for (const b of userBinds) {
    if (destinations.has(bindDestination(b))) binds.splice(binds.indexOf(b), 1);
    else destinations.add(bindDestination(b));
  }

  const envList = ["IS_SANDBOX=1", "DISABLE_AUTOUPDATER=1"];
  if (facts.hasGitconfig) envList.push(`GIT_CONFIG_GLOBAL=${containerDir}/gitconfig`);
  // The project root is a mount of its own, on another file system than the
  // container's home, so pnpm can't link from its default store and puts
  // one at the mount's root: the main checkout, where it shows as untracked
  // files and fails the engine's read-only check. The notes folder is on the
  // same mount, so pnpm still links, and git ignores it through
  // `info/exclude`. pnpm 10 and earlier read the `npm_config_` name, and
  // later versions the `pnpm_config_` one.
  const pnpmStore = `${containerDir}/${NOTES_DIR_NAME}/pnpm-store`;
  envList.push(`npm_config_store_dir=${pnpmStore}`, `pnpm_config_store_dir=${pnpmStore}`);
  // The engine token is not in this list: `writeEngineTokenFile()` puts it in
  // the state directory, out of reach of the environment `docker exec`
  // passes to every session.
  envList.push(
    `${ENGINE_ENV.tokenFile}=${STATE_MOUNT}/${ENGINE_TOKEN_FILE_NAME}`,
    `${ENGINE_ENV.port}=${DEFAULT_ENGINE_PORT}`,
    `${ENGINE_ENV.projectRoot}=${containerDir}`,
    `${ENGINE_ENV.container}=${input.container}`,
    `${ENGINE_ENV.engineVersion}=${input.engine.version}`,
    `${ENGINE_ENV.stateDir}=${STATE_MOUNT}`,
    `${ENGINE_ENV.projectId}=${input.projectId}`,
    tcpBroker
      ? `${BROKER_ENV.url}=${brokerTcpUrl(tcpBroker.port)}`
      : `${BROKER_ENV.socket}=${BROKER_SOCKET_PATH}`,
  );
  for (const [name, value] of Object.entries(input.extraEnv ?? {})) {
    if (!RESERVED_ENV_NAMES.has(name)) envList.push(`${name}=${value}`);
  }
  // Names only, for the label. A reserved name, stored before the settings
  // refused it, is left out.
  const secretNames = [...new Set(input.secretNames)]
    .filter((n) => !RESERVED_ENV_NAMES.has(n))
    .sort();

  const portBindings: ContainerCreateSpec["portBindings"] = {
    [`${DEFAULT_ENGINE_PORT}/tcp`]: [
      { hostIp: "127.0.0.1", hostPort: String(input.engine.hostPort) },
    ],
  };
  // Loopback unless the map asks for every interface: a published port is
  // otherwise reachable from the network the host is on.
  for (const t of input.tcpMaps) {
    portBindings[`${t.container}/tcp`] = [
      { hostIp: t.allInterfaces ? "" : "127.0.0.1", hostPort: String(t.host) },
    ];
  }

  return {
    name: input.container,
    image: input.image,
    user: env.user,
    workingDir: containerDir,
    cmd: sharedKeeperCommand(input.graceSec ?? STARTUP_GRACE_SEC),
    env: envList,
    binds,
    portBindings,
    labels: {
      [LABELS.project]: input.projectId,
      [LABELS.tcpMaps]: tcpMapsLabel(input.tcpMaps),
      [LABELS.secretNames]: secretNames.join(","),
      [LABELS.engineVersion]: input.engine.version,
      [LABELS.sudo]: sudoLabel(input.sudoPassword ?? false),
      [LABELS.secrets]: SECRETS_LABEL_BROKER,
      // Absent means `host`: a host-mode launch is what it always was.
      [LABELS.accountsMode]: "accounts",
      // Absent means the Unix socket, so a socket launch is what it always was.
      ...(tcpBroker ? { [LABELS.brokerTransport]: "tcp" } : {}),
    },
    capDrop: [...DROPPED_CAPABILITIES],
    ...(tcpBroker?.hostGateway ? { extraHosts: [HOST_GATEWAY_ENTRY] } : {}),
    tty: true,
    openStdin: true,
    autoRemove: true,
    ...(input.resources ? { resources: input.resources } : {}),
  };
}

/**
 * The `aio.tcp-maps` label value, sorted and comma-separated:
 * `127.0.0.1:HOST:CONTAINER` for a loopback map and `HOST:CONTAINER` for one
 * on every interface. Containers created before loopback became the default
 * published every map on all interfaces with the second form, so they show
 * as stale until restarted.
 */
export function tcpMapsLabel(maps: readonly TcpMap[]): string {
  return maps
    .map((t) =>
      t.allInterfaces ? `${t.host}:${t.container}` : `127.0.0.1:${t.host}:${t.container}`,
    )
    .sort()
    .join(",");
}

/**
 * The same spec as a `docker run` command line, for logs, docs, and the host
 * test scripts. Environment values are masked except the fixed ones, so the
 * result is safe to print even for a spec from before the broker.
 */
export function toDockerRunArgs(
  spec: ContainerCreateSpec,
  options: { maskEnv?: boolean } = {},
): string[] {
  const mask = options.maskEnv ?? true;
  const shown = new Set([
    "IS_SANDBOX",
    "DISABLE_AUTOUPDATER",
    "GIT_CONFIG_GLOBAL",
    ENGINE_ENV.tokenFile,
    ENGINE_ENV.port,
    ENGINE_ENV.projectRoot,
    ENGINE_ENV.container,
    ENGINE_ENV.engineVersion,
    ENGINE_ENV.stateDir,
    ENGINE_ENV.projectId,
    BROKER_ENV.socket,
    BROKER_ENV.url,
  ]);
  const args = ["run", "-d", "-i", "-t"];
  if (spec.autoRemove) args.push("--rm");
  args.push("--name", spec.name, "--user", spec.user);
  for (const cap of spec.capDrop ?? []) args.push("--cap-drop", cap);
  for (const host of spec.extraHosts ?? []) args.push("--add-host", host);
  const r = spec.resources;
  if (r) {
    if (r.cgroupParent) args.push("--cgroup-parent", r.cgroupParent);
    args.push("--cpu-shares", String(r.cpuShares));
    if (r.blkioWeight !== undefined) args.push("--blkio-weight", String(r.blkioWeight));
    if (r.cpusetCpus !== undefined) args.push("--cpuset-cpus", r.cpusetCpus);
    args.push("--cpus", String(r.nanoCpus / 1e9));
    if (r.memory !== undefined) args.push("--memory", `${r.memory}b`);
    if (r.memorySwap !== undefined) args.push("--memory-swap", `${r.memorySwap}b`);
  }
  for (const e of spec.env) {
    const name = e.slice(0, e.indexOf("="));
    args.push("-e", mask && !shown.has(name) ? `${name}=***` : e);
  }
  args.push("-w", spec.workingDir);
  for (const b of spec.binds) args.push("-v", b);
  for (const [port, bindings] of Object.entries(spec.portBindings)) {
    for (const b of bindings) {
      const containerPort = port.replace(/\/tcp$/, "");
      args.push(
        "-p",
        b.hostIp ? `${b.hostIp}:${b.hostPort}:${containerPort}` : `${b.hostPort}:${containerPort}`,
      );
    }
  }
  for (const [k, v] of Object.entries(spec.labels)) args.push("--label", `${k}=${v}`);
  args.push(spec.image, ...spec.cmd);
  return args;
}
