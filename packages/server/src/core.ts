// The composition root of the server core. `createServerCore()` builds the
// core modules over one database and Docker client. `createCore()` wraps that
// in the `Core` interface the API serves (`src/api/core-interface.ts`), wires
// the server's services in as hooks, and starts polling. The core never
// listens on a port itself.
import type { DeliveryTiming } from "./boxes/delivery.js";
import fs from "node:fs";
import path from "node:path";
import { parseAccountId, VendorSchema, type ImageStatus, type Platform } from "@aio/contracts";
import { apiCoreOf, relayEvents, wireHooks } from "./api/core-adapter.js";
import type { Core as ApiCore, CoreFactoryOptions } from "./api/core-interface.js";
import { AccountService } from "./accounts/service.js";
import { claudeStoreRoot } from "./accounts/store.js";
import { BoxService } from "./boxes/service.js";
import { ContainerMonitor } from "./boxes/monitor.js";
import * as conversations from "./catalog/conversations.js";
import { ModelCatalog } from "./catalog/models.js";
import { projectDirFor, transcriptPath } from "./catalog/paths.js";
import { openDatabase, repositories, type Repositories } from "./db/index.js";
import type { ResourceHost } from "./docker/resources.js";
import { DockerodeClient } from "./docker/dockerode.js";
import { ImageVersions, imageStatus, imageUpgradeFacts } from "./docker/image.js";
import type { DockerClient } from "./docker/types.js";
import type { ImageUpgradeFacts } from "./setup/upgrade-plan.js";
import { needsImport, runImport, type ImportReport } from "./import/importer.js";
import { ProjectService } from "./projects/service.js";
import { accountDirFor, defaultHostEnv, homePaths, type HostEnv } from "./records/env.js";
import { CoreEvents } from "./records/events.js";
import { defaultHooks, type CoreHooks } from "./records/hooks.js";
import { KeyedMutex } from "./records/mutex.js";
import { SettingsService } from "./records/settings.js";
import { SshRemoteService } from "./records/sshRemotes.js";
import { removeUnusedBrokerDirs } from "./secrets/broker-dirs.js";
import type { BrokerTransportDecision } from "./secrets/transport.js";
import { SessionWatcher } from "./watcher/sessionWatcher.js";
import * as worktrees from "./worktrees/index.js";

export interface CoreOptions {
  /** The engine version this server expects in the image (`/etc/aio-engine-version`). */
  engineVersion: string;
  /** Home directory, container user, and clock. Default: this process's. */
  env?: HostEnv;
  /** The SQLite file, or `":memory:"`. Default: `aio.db` in the data directory. */
  dbPath?: string;
  /** Temporary roots disallowed for durable accounts. Tests inject an empty list. */
  accountTempDirs?: readonly string[];
  /** Default: dockerode on the local socket (`DOCKER_HOST` honored). */
  docker?: DockerClient;
  /** Seconds a project container lingers with no sessions. Default 30. */
  graceSec?: number;
  /** Picks the engine's host port; tests replace it. */
  allocatePort?: (exclude: ReadonlySet<number>) => Promise<number>;
  /** Whether a stored engine port is free; tests replace it. */
  portFree?: (port: number) => Promise<boolean>;
  /** Milliseconds to wait for a stopped container or session to go away. */
  removalTimeoutMs?: number;
  sessionGoneTimeoutMs?: number;
  /** How long message delivery to a box's session waits; see `boxes/delivery.ts`. */
  deliveryTiming?: DeliveryTiming;
  /** Logs background failures, such as a failed status poll. Default: none. */
  log?: (message: string) => void;
  /** Decides the secrets broker transport; tests replace it. See `ProjectServiceDeps`. */
  brokerTransport?: () => Promise<BrokerTransportDecision>;
  /** The host the container resource plan sees; tests fix it. */
  resourceHost?: () => Promise<ResourceHost>;
}

export interface CoreStartOptions {
  /** Imports the 3.3.5 records once when the database has none. Default true. */
  importLegacy?: boolean;
  /** Milliseconds between polls of Docker. Default 3000; 0 turns polling off. */
  pollMs?: number;
  /** Starts the session watcher. Default true. */
  watch?: boolean;
}

/** The image route the core serves; `SetupService` runs builds as `docker build` jobs. */
export interface ImageApi {
  status(): Promise<ImageStatus>;
  /** What an upgrade needs to know about the image, or null without one. */
  upgradeFacts(): Promise<ImageUpgradeFacts | null>;
}

export interface ServerCore {
  readonly env: HostEnv;
  readonly db: Repositories;
  readonly docker: DockerClient;
  readonly events: CoreEvents;
  readonly settings: SettingsService;
  readonly projects: ProjectService;
  readonly boxes: BoxService;
  readonly sshRemotes: SshRemoteService;
  readonly accounts: AccountService;
  readonly worktrees: typeof worktrees;
  readonly catalog: {
    conversations: (dir: string) => ReturnType<BoxService["conversations"]>;
    titleForUuid: (workDir: string, uuid: string) => Promise<string>;
    projectDirFor: (workDir: string) => string;
    transcriptPath: (workDir: string, uuid: string) => string;
  };
  readonly watcher: SessionWatcher;
  readonly models: ModelCatalog;
  readonly monitor: ContainerMonitor;
  readonly image: ImageApi;
  readonly legacyImport: {
    needed(): boolean;
    run(force?: boolean, dryRun?: boolean): ImportReport;
  };
  /** The engine version this server expects. */
  readonly engineVersion: string;
  hooks(): CoreHooks;
  /** Replaces some or all of the hooks; `createCore()` wires the server's services in. */
  setHooks(hooks: Partial<CoreHooks>): void;
  /** Seeds settings, runs the one-time import, and starts polling and watching. */
  start(options?: CoreStartOptions): Promise<{ imported: ImportReport | null }>;
  /** Stops polling and watching and closes the database. */
  close(): void;
}

export function createServerCore(options: CoreOptions): ServerCore {
  // The hook below is set on this object, which the caller may keep using.
  const env: HostEnv = options.env ?? defaultHostEnv();
  const dbPath = options.dbPath ?? homePaths(env).database;
  const db = repositories(openDatabase(dbPath), { log: options.log });
  const docker = options.docker ?? new DockerodeClient();
  const events = new CoreEvents();
  const settings = new SettingsService(
    env,
    db.settings,
    events,
    (id) => db.accounts.get(id) !== undefined,
    (next) => accounts.assertCanUseAccounts(next),
  );
  env.claudeProjectsRoot = () =>
    settings.get().accountsMode === "host"
      ? homePaths(env).claudeProjects
      : claudeStoreRoot(env, settings.get().transcriptStore);
  let hooks: CoreHooks = defaultHooks();
  const getHooks = () => hooks;
  const imageVersions = new ImageVersions(docker);
  const projects: ProjectService = new ProjectService({
    env,
    repos: db,
    docker,
    events,
    settings,
    hooks: getHooks,
    prepareAccount: (vendor, name) => accounts.prepareAccount(vendor, name),
    mutex: new KeyedMutex(),
    imageVersions,
    engineVersion: options.engineVersion,
    allocatePort: options.allocatePort,
    portFree: options.portFree,
    graceSec: options.graceSec,
    removalTimeoutMs: options.removalTimeoutMs,
    brokerTransport: options.brokerTransport,
    resourceHost: options.resourceHost,
    log: options.log,
  });
  const boxes: BoxService = new BoxService({
    env,
    repos: db,
    docker,
    events,
    settings,
    projects,
    hooks: getHooks,
    prepareAccount: (vendor, name) => accounts.prepareAccount(vendor, name),
    sessionGoneTimeoutMs: options.sessionGoneTimeoutMs,
    ...(options.deliveryTiming ? { deliveryTiming: options.deliveryTiming } : {}),
    log: options.log,
  });
  const accounts: AccountService = new AccountService({
    env,
    repo: db.accounts,
    tempDirs: options.accountTempDirs,
    db: db.sqlite,
    settings,
    docker,
    runningBoxes: () =>
      db.boxes
        .list()
        .filter((b) => boxes.isRunning(b))
        .map((b) => b.id),
  });
  const watcher = new SessionWatcher({ env, boxes: db.boxes, events });
  const monitor = new ContainerMonitor({
    repos: db,
    docker,
    events,
    boxes,
    onRunning: (ids) => watcher.setRunning(ids),
    now: () => env.now().getTime(),
    log: options.log,
  });
  const models = new ModelCatalog({
    env,
    docker,
    image: () => settings.get().engineImage,
    accountHome: (vendor, account) => {
      if (settings.get().accountsMode !== "accounts") return undefined;
      const id = account ?? settings.get().accountDefaults[vendor];
      const parsed = id ? parseAccountId(id) : null;
      if (!parsed || parsed.vendor !== vendor) return undefined;
      const dir = accountDirFor(env, vendor, parsed.name);
      try {
        const root = fs.realpathSync(homePaths(env).accountsDir);
        if (!fs.realpathSync(dir).startsWith(`${root}${path.sep}`)) return undefined;
      } catch {
        return undefined;
      }
      return dir;
    },
    getCache: (vendor) =>
      vendor === "claude" ? settings.get().modelCache : settings.get().vendorModelCache?.[vendor],
    setCache: (cache, vendor) => {
      settings.setModelCache(cache, vendor);
    },
  });
  const image: ImageApi = {
    status: () =>
      imageStatus(imageVersions, docker, settings.get().engineImage, options.engineVersion),
    upgradeFacts: () => imageUpgradeFacts(docker, imageVersions, settings.get().engineImage),
  };

  const core: ServerCore = {
    env,
    db,
    docker,
    events,
    settings,
    projects,
    boxes,
    sshRemotes: new SshRemoteService(env, db),
    accounts,
    worktrees,
    catalog: {
      conversations: (dir) => boxes.conversations(dir),
      titleForUuid: (workDir, uuid) => conversations.titleForUuid(env, workDir, uuid),
      projectDirFor: (workDir) => projectDirFor(env, workDir),
      transcriptPath: (workDir, uuid) => transcriptPath(env, workDir, uuid),
    },
    watcher,
    models,
    monitor,
    image,
    legacyImport: {
      needed: () => needsImport(env, db),
      run: (force = false, dryRun = false) => runImport({ env, repos: db, force, dryRun }),
    },
    engineVersion: options.engineVersion,
    hooks: getHooks,
    setHooks(partial) {
      hooks = { ...hooks, ...partial };
    },
    async start(startOptions = {}) {
      fs.mkdirSync(homePaths(env).dataDir, { recursive: true });
      // A bad config file means the defaults apply, so always say so.
      settings.seedFromConfigFile(options.log ?? ((message) => console.warn(message)));
      const log = options.log ?? ((message: string) => console.warn(message));
      try {
        const skills = accounts.installPackagedSkills();
        if (skills.changed.length > 0)
          log(`Installed the packaged skills in ${skills.changed.join(", ")}.`);
        for (const line of skills.skipped) log(line);
      } catch (err) {
        log(`Couldn't install the packaged skills: ${(err as Error).message}`);
      }
      let imported: ImportReport | null = null;
      if ((startOptions.importLegacy ?? true) && needsImport(env, db)) {
        imported = runImport({ env, repos: db });
      }
      if (startOptions.watch ?? true) watcher.start();
      const pollMs = startOptions.pollMs ?? 3000;
      if (pollMs > 0) monitor.start(pollMs);
      for (const vendor of VendorSchema.options)
        void models.refreshIfStale(vendor).catch(() => false);
      return { imported };
    },
    close() {
      monitor.stop();
      watcher.stop();
      db.close();
    },
  };
  return core;
}

/**
 * Builds the API's `Core` over the core modules: opens the database under
 * `home`, connects to Docker on its local socket, installs the server's
 * services as hooks, relays the core's events, and starts the import,
 * polling, and the session watcher. A Docker daemon that does not answer is
 * logged and polled again; the server starts anyway.
 */
export async function createCore(
  options: CoreFactoryOptions & {
    /** Replaces the Docker client; tests pass the in-memory double. */
    docker?: DockerClient;
    start?: CoreStartOptions;
  },
): Promise<ApiCore & { server: ServerCore; close(): Promise<void> }> {
  const log = options.log ?? ((m: string) => console.error(m));
  const dockerode = new DockerodeClient();
  const env: HostEnv = { ...defaultHostEnv(), home: options.home, dataDir: options.dataDir };
  const server = createServerCore({
    engineVersion: options.engineVersion,
    env,
    docker: options.docker ?? dockerode,
    log,
  });
  wireHooks(server, options.services);
  const stopRelay = relayEvents(server, options.services);
  try {
    if (!(await server.docker.ping())) {
      log("Docker is unreachable. Box actions fail until the daemon answers; polling continues.");
    } else {
      // Before the API listens, so no container start opens a directory meanwhile.
      try {
        const removed = await removeUnusedBrokerDirs(env, server.docker);
        if (removed.length > 0) {
          log(
            `Removed ${removed.length} unused secrets broker director${removed.length === 1 ? "y" : "ies"}: ${removed.join(", ")}.`,
          );
        }
      } catch (err) {
        log(`Couldn't remove unused secrets broker directories: ${(err as Error).message}`);
      }
    }
    const { imported } = await server.start(options.start);
    if (imported) {
      log(
        `Imported ${imported.projects.imported.length} project(s) and ${imported.boxes.imported.length} box(es) from ${imported.source}.`,
      );
    }
  } catch (err) {
    stopRelay();
    server.close();
    throw err;
  }
  return {
    ...apiCoreOf(server, dockerode.docker),
    server,
    async close() {
      stopRelay();
      server.close();
    },
  };
}

export type { Platform };
export * from "./records/index.js";
export * from "./db/index.js";
export * from "./docker/index.js";
export * from "./projects/index.js";
export * from "./boxes/index.js";
export * from "./catalog/index.js";
export * from "./watcher/index.js";
export * from "./import/index.js";
export { worktrees };
