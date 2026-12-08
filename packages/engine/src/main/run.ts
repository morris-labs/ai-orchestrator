// Starts the engine: environment, logging, event stream, leases, core,
// repositories, port discovery, API, and the active-runs file, in that
// order, and stops them in reverse on a signal.
import {
  engineContentMatches,
  BROKER_ENV,
  BUILD_SOCKET_ENV,
  BUILD_SOCKET_PATH,
  DEFAULT_ENGINE_STATE_DIR,
  ENGINE_ACCOUNT_KEY_FILE,
  ENGINE_ENV,
  EngineEnvSchema,
  type EngineEnv,
} from "@aio/contracts";
import type { FastifyInstance } from "fastify";
import { join } from "node:path";
import { type LogLevel, type Logger, type RunManager } from "../api/core-interface.js";
import { RepoService } from "../api/repos.js";
import { execRunner, type CommandRunner } from "../api/runner.js";
import { buildEngineApp } from "../api/server.js";
import { EventHub } from "../events/hub.js";
import { EngineLeaseBroker } from "../events/leases.js";
import { boxSessionLive, scanListeners } from "../ports/scan.js";
import { PortWatcher } from "../ports/watcher.js";
import type { AdapterSet, EngineReviewIsolation } from "../core.js";
import type { ReviewIsolationMode, ReviewLauncherProbe } from "@aio/contracts";
import { createBuildManager, type BuildManager } from "../build/manager.js";
import { serveBuildSocket, type BuildSocketServer } from "../build-socket/server.js";
import { createRunManager } from "../state/manager.js";
import { TeamBus } from "../team/index.js";
import { ChildRegistry, setChildRegistry } from "../process/children.js";
import { ReviewRunner, launcherProbe, setReviewRunner } from "../adapters/review-runner.js";
import { REVIEW_PATHS } from "../review-run/paths.js";
import { sweepReviewLogs } from "../verify/review-logs.js";
import { sweepReviewRuns } from "../verify/review-user.js";
import { setCredentialSource } from "../process/credentials.js";
import { looksLikeCredential } from "../process/env.js";
import { engineTempParentPath, ensureEngineTempParent } from "../process/temp-parent.js";
import { reapEngineTempPaths } from "../process/temp-reaper.js";
import { BrokerClient } from "../secrets/broker-client.js";
import { moveSecretsOutOfEnviron } from "./environ.js";
import {
  policyPathSource,
  projectSettingsFileIn,
  reviewIsolationSource,
} from "../policy/setting.js";
import { startActiveRunsWriter } from "./active-runs.js";
import { accountDirsFileIn, readAccountDirs } from "../adapters/account-dirs.js";
import { accountSkillDirs } from "../build/specialties/index.js";
import { accountKeySource } from "../run/token-history.js";
import {
  CONFIG_DIR_ENV,
  MOCK_SCRIPT_ENV,
  MOCK_VENDORS_ENV,
  engineConfigDir,
  selectAdapters,
} from "./adapters.js";
import { LOG_LEVELS, createLogger, isLogLevel } from "./logger.js";
import { loadEngineToken } from "./token.js";
import { readPackageVersion, runningEngineVersion } from "./version.js";

export const LOG_LEVEL_ENV = "AIO_LOG_LEVEL";

/**
 * Overrides the `reviewIsolation` setting for every run of this engine:
 * `auto`, `required`, or `off`. With `off`, the engine never probes the
 * launcher, runs `reap`, or sweeps the review volume.
 */
export const REVIEW_ISOLATION_ENV = "AIO_REVIEW_ISOLATION";

export const USAGE = `Usage: aio-engine [--log-level LEVEL]

Runs the AI Orchestrator engine inside a project container.

Options:
  --log-level LEVEL  One of ${LOG_LEVELS.join(", ")}. Default: $${LOG_LEVEL_ENV}, or info.
  --version          Print the engine version and exit.
  --help             Print this help and exit.

Environment:
  ${ENGINE_ENV.tokenFile}  File that holds the bearer token for every request, 16
                         characters or more. This or ${ENGINE_ENV.token} is required.
  ${ENGINE_ENV.token}    The bearer token itself, for an engine started by hand in
                         development. Ignored when ${ENGINE_ENV.tokenFile} is set.
  ${ENGINE_ENV.port}     Port to listen on. Default: 20411.
  ${ENGINE_ENV.projectRoot}   The project root as the container sees it. Required.
  ${ENGINE_ENV.container}      The container's name. Required.
  ${ENGINE_ENV.engineVersion}  The engine version the server expects. Required.
  ${ENGINE_ENV.stateDir}       Where to write active-runs. Default: ${DEFAULT_ENGINE_STATE_DIR}.
  ${ENGINE_ENV.projectId}      The project's ID. The build socket refuses other projects.
  ${BUILD_SOCKET_ENV.socket}    The build socket, which serves only build requests.
                         Default: ${BUILD_SOCKET_PATH}.
  ${CONFIG_DIR_ENV}  The folder that holds account-dirs.json and the account key.
                         Default: the server's mount. Tests set it to a folder of their own.
  ${MOCK_VENDORS_ENV}    Vendors whose calls mock scripts answer: 1 for all, or a list
                         such as codex,copilot.
  ${MOCK_SCRIPT_ENV}     With ${MOCK_VENDORS_ENV}: a JSON file of responses per vendor.
  ${REVIEW_ISOLATION_ENV}  auto, required, or off: overrides the reviewIsolation
                         setting for every run of this engine. With off, the engine
                         never probes the review launcher, runs reap, or sweeps the
                         review volume at startup. Set it on a second engine that runs
                         beside the live one, such as a benchmark engine.
`;

/**
 * The mode `AIO_REVIEW_ISOLATION` names, or `undefined` when it is unset or
 * empty. Throws for any other value.
 */
export function engineIsolationOverride(
  env: Record<string, string | undefined>,
): ReviewIsolationMode | undefined {
  const value = env[REVIEW_ISOLATION_ENV];
  if (value === undefined || value === "") return undefined;
  if (value === "auto" || value === "required" || value === "off") return value;
  throw new Error(`${REVIEW_ISOLATION_ENV} must be auto, required, or off, not "${value}".`);
}

/**
 * Review isolation at startup, before any run resumes: probes the launcher,
 * runs `reap`, and sweeps the review volume's run folders and session logs
 * that no run can use again. `off` does none of them, since `reap` kills every process of
 * the review user, which another engine in the container might own. Returns
 * the probe for the health route.
 */
export async function startReviewIsolation(opts: {
  runner: Pick<ReviewRunner, "start">;
  mode: ReviewIsolationMode;
  sweep: () => Promise<string[]>;
  log: Logger;
}): Promise<ReviewLauncherProbe> {
  const { log } = opts;
  if (opts.mode === "off") {
    log.info("Review isolation is off; the engine skips the launcher probe, reap, and sweep");
    return {
      kind: "off",
      reason:
        "Review isolation was off when the engine started, so the engine never probed the launcher.",
    };
  }
  const review = await opts.runner.start();
  if (review.isolation.available) {
    if (review.reap?.ok === false)
      log.warn("The review launcher couldn't reap the review user's processes", {
        reason: review.reap.error,
      });
    const swept = await opts.sweep();
    if (swept.length > 0)
      log.info("Removed run folders on the review volume", { runs: swept.length });
  } else if (review.isolation.kind !== "missing") {
    log.warn("Review calls can't run as the review user", { reason: review.isolation.reason });
  }
  return launcherProbe(review.isolation);
}

export interface CliArgs {
  logLevel: LogLevel | null;
  help: boolean;
  version: boolean;
}

/** Parses the engine's command line. Throws with a message for a bad argument. */
export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = { logLevel: null, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--version") args.version = true;
    else if (a === "--log-level" || a.startsWith("--log-level=")) {
      const value = a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i];
      if (value === undefined || !isLogLevel(value)) {
        throw new Error(`--log-level takes one of: ${LOG_LEVELS.join(", ")}.`);
      }
      args.logLevel = value;
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

/**
 * Validates the engine's environment. Returns the parsed settings or the
 * names of the variables that are missing or invalid, never their values.
 */
export function checkEnv(
  env: Record<string, string | undefined>,
): { ok: true; env: EngineEnv } | { ok: false; problems: string[] } {
  const parsed = EngineEnvSchema.safeParse(env);
  if (parsed.success) return { ok: true, env: parsed.data };
  const problems = parsed.error.issues.map((issue) => {
    if (issue.code === "custom") return issue.message;
    const name = String(issue.path[0] ?? "environment");
    if (env[name] === undefined || env[name] === "") return `${name} isn't set.`;
    if (name === ENGINE_ENV.token) return `${name} must be at least 16 characters.`;
    return `${name} is invalid: ${issue.message}`;
  });
  return { ok: false, problems: [...new Set(problems)] };
}

export interface EngineHandle {
  app: FastifyInstance;
  hub: EventHub;
  leases: EngineLeaseBroker;
  runs: RunManager;
  builds: BuildManager;
  /** The team chat bus that build agents reach on the loopback interface. */
  team: TeamBus;
  ports: PortWatcher;
  /** The address the API listens on. */
  address: { host: string; port: number };
  close(): Promise<void>;
}

export interface StartOptions {
  env: EngineEnv;
  /** The bearer token the API requires, from `loadEngineToken`. */
  token: string;
  log: Logger;
  /** Where to write `active-runs`. Defaults to `AIO_STATE_DIR`. */
  stateDir?: string;
  host?: string;
  runner?: CommandRunner;
  /** The vendor adapters for the core. Defaults to an empty set. */
  adapters?: AdapterSet;
  /** Replaces the core, for tests. */
  runs?: RunManager;
  /** Replaces the build manager, for tests. */
  builds?: BuildManager;
  /**
   * Where to open the build socket for the `aio-build` command. Absent
   * means no socket. When the socket can't be opened, the engine logs a
   * warning and starts without it.
   */
  buildSocket?: string;
  /**
   * The secret names the project gives builds, from the secrets broker.
   * Absent means preflight doesn't check a build plan's secrets.
   */
  secretNames?: () => Promise<string[]>;
  portIntervalMs?: number;
  /**
   * The folder whose `account-dirs.json` names the account skills folders
   * for builds. Default: the build manager's own default, the server's mount.
   */
  configDir?: string;
  /**
   * The parent folder of the engine's temporary paths. The engine creates or
   * checks it before anything else, and refuses to start when it fails a
   * check. Default: `aio-UID` under the system temporary folder.
   */
  tempParent?: string;
  /**
   * Review isolation for review runs: the runner and volume. Without a
   * `mode`, each run reads the `reviewIsolation` setting from the project
   * settings file in `configDir`. Absent means no isolation, as in tests.
   */
  reviewIsolation?: EngineReviewIsolation;
  /** The review launcher's answer to the startup probe, which the health route reports. */
  launcherProbe?: ReviewLauncherProbe;
}

/** Starts every part of the engine and returns a handle that stops them. */
export async function startEngine(options: StartOptions): Promise<EngineHandle> {
  const { env, log } = options;
  // Before anything makes a temporary path: a link or a folder another user
  // planted at this name would steer every checkout the engine makes.
  const tempParent = ensureEngineTempParent(options.tempParent ?? engineTempParentPath());
  const runner = options.runner ?? execRunner;
  const container = env[ENGINE_ENV.container];
  const projectRoot = env[ENGINE_ENV.projectRoot];
  // Before the run manager loads a run: what an engine that crashed or
  // stopped mid-call left is stale, and no run of this engine is live yet.
  const reaped = reapEngineTempPaths({ parent: tempParent, projectRoot });
  if (reaped.length > 0) {
    log.info("Removed stale temporary paths", { parent: tempParent, count: reaped.length });
  }
  const port = env[ENGINE_ENV.port];
  const engineVersion = runningEngineVersion();
  const expectedVersion = env[ENGINE_ENV.engineVersion];
  if (!engineContentMatches(engineVersion, expectedVersion)) {
    log.warn("The engine version differs from the one the server expects", {
      engineVersion,
      expectedVersion,
    });
  }

  const hub = new EventHub({ source: `engine:${container}` });
  const leases = new EngineLeaseBroker({ log });
  // Agents run in this container, so the bus listens on the loopback
  // interface only, apart from the API's port.
  const team = new TeamBus({ log, version: engineVersion });
  await team.start();
  // The project's policy path setting, read on each policy load. An engine
  // with no config folder, such as one in a test, uses the default path.
  const policyPath =
    options.configDir !== undefined
      ? policyPathSource(projectSettingsFileIn(options.configDir), (message) => log.warn(message))
      : undefined;
  // The reviewIsolation setting, read as each run starts.
  const isolationMode =
    options.reviewIsolation?.mode ??
    (options.configDir !== undefined
      ? reviewIsolationSource(projectSettingsFileIn(options.configDir), (message) =>
          log.warn(message),
        )
      : undefined);
  const reviewIsolation = options.reviewIsolation
    ? { ...options.reviewIsolation, ...(isolationMode ? { mode: isolationMode } : {}) }
    : undefined;
  let runs: RunManager;
  // The run manager starts first, and a review run asks the build manager
  // whether the build that started it is live only once it waits.
  let builds: BuildManager | undefined;
  try {
    runs =
      options.runs ??
      (await createRunManager({
        projectRoot,
        ...(policyPath ? { policyPath } : {}),
        container,
        events: hub,
        leases,
        adapters: options.adapters ?? {},
        log,
        owners: {
          liveBuild: (buildId) => builds?.liveBuild(buildId) ?? false,
          liveBox: (boxId) => boxSessionLive(runner, boxId),
        },
        ...(reviewIsolation ? { reviewIsolation } : {}),
      }));
  } catch (err) {
    leases.close();
    await team.close();
    throw err;
  }
  try {
    builds =
      options.builds ??
      (await createBuildManager({
        projectRoot,
        ...(policyPath ? { policyPath } : {}),
        container,
        events: hub,
        leases,
        adapters: options.adapters ?? {},
        log,
        team,
        reviews: runs,
        ...(options.secretNames ? { secretNames: options.secretNames } : {}),
        ...(options.configDir !== undefined
          ? {
              skillDirs: () =>
                accountSkillDirs(readAccountDirs(accountDirsFileIn(options.configDir as string))),
            }
          : {}),
      }));
  } catch (err) {
    await runs.close?.();
    leases.close();
    await team.close();
    throw err;
  }
  const repos = new RepoService({ projectRoot, runner, log });
  const ports = new PortWatcher({
    container,
    events: hub,
    log,
    intervalMs: options.portIntervalMs,
    scan: () => scanListeners({ runner, excludePorts: [port] }),
  });
  ports.start();

  const app = await buildEngineApp({
    token: options.token,
    container,
    projectRoot,
    engineVersion,
    expectedVersion,
    hub,
    leases,
    log,
    runs,
    builds,
    repos,
    ports,
    ...(options.launcherProbe ? { reviewIsolation: () => options.launcherProbe } : {}),
  });
  const host = options.host ?? "0.0.0.0";
  try {
    await app.listen({ host, port });
  } catch (err) {
    await ports.stop();
    leases.close();
    await team.close();
    throw err;
  }
  let buildSocket: BuildSocketServer | null = null;
  if (options.buildSocket !== undefined) {
    try {
      buildSocket = await serveBuildSocket({
        path: options.buildSocket,
        builds,
        projectId: env[ENGINE_ENV.projectId] ?? null,
        log,
        engineVersion,
      });
    } catch (err) {
      log.warn("The engine runs without its build socket", {
        path: options.buildSocket,
        reason: (err as Error).message,
      });
    }
  }
  const bound = app.server.address();
  const boundPort = typeof bound === "object" && bound ? bound.port : port;
  log.info("The engine is listening", { host, port: boundPort, engineVersion, container });

  const stateDir = options.stateDir ?? env[ENGINE_ENV.stateDir];
  const activeRuns = startActiveRunsWriter(
    stateDir,
    () => runs.activeRunCount() + builds.activeCount(),
    log,
  );

  let closing: Promise<void> | null = null;
  const close = () => {
    closing ??= (async () => {
      log.info("The engine is shutting down");
      await ports.stop();
      await buildSocket?.close();
      await app.close();
      // The runs learn that the engine is stopping before the broker rejects
      // their pending lease requests, so those runs stay `running` and the
      // next engine continues them instead of finding them failed.
      const runsClosed = runs.close?.();
      const buildsClosed = builds.close();
      leases.close();
      await Promise.all([runsClosed, buildsClosed]);
      await team.close();
      activeRuns.stop(0);
      log.info("The engine stopped");
    })();
    return closing;
  };
  return {
    app,
    hub,
    leases,
    runs,
    builds,
    team,
    ports,
    address: { host, port: boundPort },
    close,
  };
}

/**
 * The command-line entry point. Returns the process exit code for early
 * exits; on a normal start it resolves once a signal has stopped the engine.
 */
export async function main(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.version) {
    process.stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }
  const envLevel = env[LOG_LEVEL_ENV];
  const level: LogLevel = args.logLevel ?? (envLevel && isLogLevel(envLevel) ? envLevel : "info");
  const log = createLogger(level);

  if (env === process.env) {
    // Executes the engine again without its credentials in the environ, the
    // first time through; returns once they are back in `process.env`.
    const step = moveSecretsOutOfEnviron({ isSecret: looksLikeCredential });
    if (step.kind === "unsupported") {
      log.warn(
        "This Node has no process.execve, so the engine's /proc environ still holds its credentials",
        { names: step.names },
      );
    }
  }

  const checked = checkEnv(env);
  if (!checked.ok) {
    for (const problem of checked.problems) log.error(`The engine refuses to start: ${problem}`);
    return 2;
  }
  const loaded = loadEngineToken(checked.env);
  if (!loaded.ok) {
    log.error(`The engine refuses to start: ${loaded.problem}`);
    return 2;
  }

  // The token stays in `loaded.token` for the API. Removing it, and the name
  // of its file, from `process.env` keeps both out of every child, whatever
  // runner starts the child. `/proc/PID/environ` doesn't change when
  // `process.env` does; `moveSecretsOutOfEnviron` above keeps the token out
  // of it.
  if (env === process.env) {
    delete process.env[ENGINE_ENV.token];
    delete process.env[ENGINE_ENV.tokenFile];
  }

  // Before any run resumes, stop the vendor CLIs and commands that a crashed
  // engine in this container left running, so a resumed fixer never works
  // beside an orphaned one.
  const children = new ChildRegistry(
    join(checked.env[ENGINE_ENV.stateDir], "engine-children.json"),
  );
  const reaped = children.reap();
  if (reaped > 0)
    log.warn("Stopped process groups that an earlier engine left running", { reaped });
  setChildRegistry(children);

  // The same for the review user's processes, which the record above can't
  // reach: they run as another user. Only this engine starts them, so none
  // can belong to a live call yet. `AIO_REVIEW_ISOLATION=off`, or the
  // setting off, skips the probe, `reap`, and the volume sweep, so a second
  // engine beside a live one, as for a benchmark, never kills its calls.
  // The variable also holds every run of this engine to its mode.
  let override: ReviewIsolationMode | undefined;
  try {
    override = engineIsolationOverride(env);
  } catch (err) {
    log.error(`The engine refuses to start: ${(err as Error).message}`);
    return 2;
  }
  const configDir = engineConfigDir(env);
  const startupMode =
    override ??
    reviewIsolationSource(projectSettingsFileIn(configDir), (message) => log.warn(message))();
  const reviewRunner = new ReviewRunner({
    engineVersion: runningEngineVersion(),
    ...(override === "off" ? { enabled: false } : {}),
  });
  setReviewRunner(reviewRunner);
  const probe = await startReviewIsolation({
    runner: reviewRunner,
    mode: startupMode,
    sweep: async () => {
      const projectRoot = checked.env[ENGINE_ENV.projectRoot];
      const runs = await sweepReviewRuns({
        runner: reviewRunner,
        paths: REVIEW_PATHS,
        projectRoot,
        onError: (runId, error) =>
          log.warn("The review launcher couldn't remove a run's folder", { runId, error }),
      });
      const logs = await sweepReviewLogs({
        runner: reviewRunner,
        paths: REVIEW_PATHS,
        projectRoot,
        onError: (error) =>
          log.warn("The review launcher couldn't list or remove session logs", { error }),
      });
      if (logs.length > 0)
        log.info("Removed session logs on the review volume", { logs: logs.length });
      return runs;
    },
    log,
  });

  // The server sets the broker socket on every container it creates; an
  // engine started by hand without it gives children no brokered credentials.
  let broker: BrokerClient | null = null;
  if (env[BROKER_ENV.socket] || env[BROKER_ENV.url]) {
    try {
      broker = new BrokerClient({ env });
      setCredentialSource(broker, (message, fields) => log.warn(message, fields));
    } catch (err) {
      log.warn("The engine can't use the secrets broker", { reason: (err as Error).message });
    }
  }

  const secrets = broker;
  // Every reader of the server's mount goes through one folder, so a test
  // engine that names its own reads no live account folder.
  accountKeySource.file = join(configDir, ENGINE_ACCOUNT_KEY_FILE);
  let handle: EngineHandle;
  try {
    const { adapters } = await selectAdapters(env, log);
    handle = await startEngine({
      env: checked.env,
      token: loaded.token,
      log,
      adapters,
      buildSocket: env[BUILD_SOCKET_ENV.socket] || BUILD_SOCKET_PATH,
      configDir,
      // Every review run reads the reviewIsolation setting at its start and
      // follows it in every adapter and in its verify stage.
      reviewIsolation: {
        runner: reviewRunner,
        paths: REVIEW_PATHS,
        ...(override ? { mode: () => override } : {}),
      },
      launcherProbe: probe,
      ...(secrets ? { secretNames: () => secrets.names() } : {}),
    });
  } catch (err) {
    log.error("The engine failed to start", { error: String(err) });
    return 1;
  }

  return new Promise<number>((resolve) => {
    let signals = 0;
    const onSignal = (signal: NodeJS.Signals) => {
      signals += 1;
      if (signals > 1) {
        log.warn("Second signal; exiting without a clean shutdown", { signal });
        resolve(1);
        return;
      }
      log.info("Received a signal", { signal });
      const force = setTimeout(() => {
        log.error("Shutdown took longer than 10 seconds; exiting");
        resolve(1);
      }, 10_000);
      force.unref();
      handle.close().then(
        () => resolve(0),
        (err: unknown) => {
          log.error("Shutdown failed", { error: String(err) });
          resolve(1);
        },
      );
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  });
}
