// The part of the server core that the services and the API use.
// `createCore()` in `src/core.ts` builds an object that satisfies `Core` over
// the core modules; the API tests use the in-memory fake in
// `test/api/fake-core.ts`.
//
// Every input and output is a contract type. A method that fails throws an
// error whose `code` property names a contract `ApiErrorCode` (for example an
// `ApiError` from `./errors.ts`); the API maps it to a status code.
import type { DeliveryRequest, DeliveryResult } from "../boxes/delivery.js";
import type { BoxCreateOptions } from "../boxes/service.js";
import type {
  AccountCreate,
  AccountPrepareRequest,
  AccountPrepareResult,
  AccountImportRequest,
  AccountImportResult,
  AccountRelinkResult,
  TranscriptsAdoptRequest,
  TranscriptsAdoptResult,
  AccountSeedReport,
  AccountSeedRequest,
  AccountUpdate,
  AccountView,
  AioEvent,
  Box,
  BoxCreate,
  BoxView,
  ConvertToWorktreeResult,
  ConvertToWorktreePlan,
  EngineInfo,
  GlobalSettings,
  GlobalSettingsPatch,
  ImportReport,
  ImageStatus,
  Listener,
  Mount,
  Platform,
  PolicyPut,
  Project,
  ProjectSummary,
  PromptTemplates,
  SecretRef,
  SshRemote,
  BoxUpdateSchema,
  BoxRemoveResultSchema,
  BulkResultSchema,
  ConversationSummary,
  ModelsResultSchema,
  PolicyResultSchema,
  ProjectCreateSchema,
  ProjectUpdateResultSchema,
  ProjectUpdateSchema,
  PurgeResultSchema,
  BoxUpdateResultSchema,
  RunAccounts,
} from "@aio/contracts";
import type { ImageUpgradeFacts } from "../setup/upgrade-plan.js";
import type Docker from "dockerode";
import type { z } from "zod";

// ---------------------------------------------------------------------------
// Contract types that the contracts package exports only as schemas

export type ProjectCreate = z.infer<typeof ProjectCreateSchema>;
export type ProjectUpdate = z.infer<typeof ProjectUpdateSchema>;
export type ProjectUpdateResult = z.infer<typeof ProjectUpdateResultSchema>;
export type PolicyResult = z.infer<typeof PolicyResultSchema>;
export type BoxUpdate = z.infer<typeof BoxUpdateSchema>;
export type BoxUpdateResult = z.infer<typeof BoxUpdateResultSchema>;
export type BoxRemoveResult = z.infer<typeof BoxRemoveResultSchema>;
export type BulkResult = z.infer<typeof BulkResultSchema>;
export type PurgeResult = z.infer<typeof PurgeResultSchema>;
export type ModelsResult = z.infer<typeof ModelsResultSchema>;

// ---------------------------------------------------------------------------
// Events

/** The fields the event hub fills on every event. */
export type EventBaseKey = "id" | "time" | "source" | "streamId" | "seq" | "sourceSeq";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** An event as a producer emits it, before the hub numbers it. */
export type EventInput = DistributiveOmit<AioEvent, EventBaseKey>;

/** Where the core sends the events it emits (`box.changed`, `container.*`, `settings.changed`). */
export interface EventSink {
  /** Numbers, stores, and broadcasts the event, and returns it as sent. */
  emit(event: EventInput): AioEvent;
}

// ---------------------------------------------------------------------------
// SQLite

/** A prepared statement: the subset of better-sqlite3 that the services use. */
export interface SqlStatement {
  run(...params: unknown[]): { changes: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/** The subset of a better-sqlite3 `Database` that the services use. */
export interface SqlDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): SqlStatement;
}

// ---------------------------------------------------------------------------
// Core parts

/** Streams the output of a long-running core operation into its job terminal. */
export type JobLog = (text: string) => void;

export interface CoreProjects {
  list(): Promise<ProjectSummary[]>;
  create(input: ProjectCreate): Promise<Project>;
  /** Throws `not_found`. */
  get(projectId: string): Promise<ProjectSummary>;
  update(projectId: string, patch: ProjectUpdate): Promise<ProjectUpdateResult>;
  restartContainer(projectId: string): Promise<BulkResult>;
  /**
   * Readies the project container for a review run that names its own
   * accounts: lists them in its account folders file, and throws
   * `conflict` for one the container can't use.
   */
  useRunAccounts(projectId: string, accounts: RunAccounts): Promise<void>;
  recreateContainer?(projectId: string): Promise<void>;
  /** Throws `conflict` for a project with boxes unless `force`, and `box_running` while one runs. */
  remove(projectId: string, force: boolean): Promise<{ removed: boolean; boxes: string[] }>;
  /** Reads the project's policy, or with `repo`, that repository's; see `ProjectService.policyFile()`. */
  getPolicy(projectId: string, repo?: string): Promise<PolicyResult>;
  /**
   * Writes the policy, as an object or as text. With `baseRevision`, throws
   * `conflict` when the file changed since that revision.
   */
  putPolicy(
    projectId: string,
    policy: PolicyPut,
    baseRevision?: string,
    repo?: string,
  ): Promise<PolicyResult>;
}

export interface CoreBoxes {
  list(query: { projectId?: string }): Promise<BoxView[]>;
  /** Throws `not_found`. */
  get(boxId: string): Promise<BoxView>;
  /**
   * Checks a `boxes.create` body before the job starts, so the conflicts
   * (`adoption_refused`, `session_tracked`, `secrets_*`, `image_missing`,
   * `engine_mismatch`, `stale_mounts`) answer the request itself.
   */
  validateCreate(input: BoxCreate): Promise<void>;
  /**
   * Creates (and with `start`, starts) the box; runs inside a `box_create`
   * job. `options.drivenBy` names the driving box of an `aio-drive new`.
   */
  create(input: BoxCreate, log: JobLog, options?: BoxCreateOptions): Promise<Box>;
  update(boxId: string, patch: BoxUpdate): Promise<BoxUpdateResult>;
  /** With `force`, starts the box although its container's mounts are stale. */
  start(boxId: string, options?: { force?: boolean }): Promise<BoxView>;
  stop(boxId: string): Promise<BoxView>;
  restart(boxId: string): Promise<BoxView>;
  remove(boxId: string, options: { removeWorktree: boolean }): Promise<BoxRemoveResult>;
  /** With `dryRun`, reports what a purge would delete and deletes nothing. */
  purge(boxId: string, options?: { dryRun?: boolean }): Promise<PurgeResult>;
  move(boxId: string, newDir: string): Promise<{ movedBoxes: string[] }>;
  relink(boxId: string, targetDir: string): Promise<BoxView>;
  /** Checks a Convert to Worktree request before the job starts (`box_running`, `conflict`). */
  validateConvertToWorktree(boxId: string): Promise<void>;
  /** Previews Convert to Worktree without changing anything (`box_running`, `conflict`). */
  planConvertToWorktree(boxId: string): Promise<ConvertToWorktreePlan>;
  convertToWorktree(
    boxId: string,
    options: { copyBuildOutput: boolean },
    log: JobLog,
  ): Promise<ConvertToWorktreeResult>;
  startSideSession(boxId: string, platform: Platform): Promise<{ session: string }>;
  stopSideSession(boxId: string, platform: Platform): Promise<void>;
  setPlatform(boxId: string, platform: Platform, restart: boolean): Promise<BoxView>;
  /** Types one message into the box's interactive session. */
  message(boxId: string, text: string): Promise<void>;
  /**
   * The text of the box's main session pane, without styles, with up to
   * `lines` lines of scrollback above it. Reads only. Throws `conflict`
   * when the box isn't running.
   */
  screen(boxId: string, lines: number): Promise<string>;
  /**
   * Types a message into the box's session when it can take it, and
   * confirms it from the transcript; never throws for a stopped box or a
   * session that shows a dialog. See `boxes/delivery.ts`.
   */
  deliver(boxId: string, request: DeliveryRequest): Promise<DeliveryResult>;
  startAll(onlyWasRunning: boolean): Promise<BulkResult>;
  stopAll(): Promise<BulkResult>;
  restartAll(): Promise<BulkResult>;
}

export interface CoreDocker {
  /** The dockerode client; terminals use it for `exec` with a TTY. */
  api: Docker;
  /** True when the daemon answers. */
  ping(): Promise<boolean>;
  /** Samples container stats now; `container.stats` events follow. */
  refreshStats(): Promise<void>;
}

export interface CoreImage {
  status(): Promise<ImageStatus>;
  /** What an upgrade needs to know about the image, or null without one. */
  upgradeFacts?(): Promise<ImageUpgradeFacts | null>;
}

export interface CoreCatalog {
  list(dir: string): Promise<{ dir: string; conversations: ConversationSummary[] }>;
}

export interface CoreModels {
  list(dir?: string, account?: string, vendor?: Platform): Promise<ModelsResult>;
  /** Throws `image_missing`. */
  rescan(vendor?: Platform): Promise<ModelsResult>;
}

/**
 * The global settings in `~/.ai-orchestrator/config.json`. Every write emits
 * `settings.changed`.
 */
export interface CoreSettings {
  get(): GlobalSettings;
  /** Applies a `PATCH /api/v1/settings` body. */
  patch(patch: GlobalSettingsPatch): Promise<GlobalSettings>;
  setPromptTemplates(templates: PromptTemplates): Promise<GlobalSettings>;
  /** Host directories must exist (`validation`). Returns running containers that lack the mounts. */
  setGlobalMounts(mounts: Mount[]): Promise<{ mounts: Mount[]; staleContainers: string[] }>;
  setSecretRefs(refs: SecretRef[]): Promise<GlobalSettings>;
  completeSetup(input: { defaultTargetDir?: string }): Promise<GlobalSettings>;
}

/** The named SSH remotes. */
export interface CoreSshRemotes {
  list(): Promise<SshRemote[]>;
  /** Throws `not_found`. */
  get(name: string): Promise<SshRemote>;
  /**
   * Creates or replaces the remote stored as `name`. A different
   * `remote.name` renames it and rewrites every box's `sshRemoteRefs`; an
   * existing remote with the new name fails with `conflict`.
   */
  put(name: string, remote: SshRemote): Promise<SshRemote>;
  /** Deletes the remote and drops it from every box. */
  delete(name: string): Promise<{ unlinkedBoxes: string[] }>;
}

/** Accounts: records plus folders under `DATA_DIR/accounts`. */
export interface CoreAccounts {
  prepare(input: AccountPrepareRequest): Promise<AccountPrepareResult>;
  list(): Promise<AccountView[]>;
  /** Throws `not_found`. */
  get(id: string): Promise<AccountView>;
  /** Throws `conflict` when the record or the folder exists. */
  create(input: AccountCreate): Promise<AccountView>;
  update(id: string, patch: AccountUpdate): Promise<AccountView>;
  /** Deletes the record and keeps the folder; `conflict` for a vendor's default. */
  remove(id: string): Promise<{ keptDir: string }>;
  /** Installs a signed-in folder as an account (`conflict`, `validation`). */
  importFolder(input: AccountImportRequest): Promise<AccountImportResult>;
  /** Asks the vendor CLI for the sign-in state (`image_missing`). */
  check(id: string): Promise<AccountView>;
  /** Points every Claude account's `projects` entry at the shared transcript store. */
  relink(): Promise<AccountRelinkResult>;
  /** Moves the host's transcripts into the store (`box_running`). */
  adoptTranscripts(input: TranscriptsAdoptRequest): Promise<TranscriptsAdoptResult>;
  /** Checks a seed request before its job starts (`box_running`, `conflict`). */
  validateSeed(input: AccountSeedRequest): Promise<void>;
  /** Seeds accounts from the host folders; runs inside an `account_seed` job. */
  seed(input: AccountSeedRequest, log: JobLog): Promise<AccountSeedReport>;
}

/** How the server reaches one project container's engine. */
export interface EngineEndpoint {
  container: string;
  projectId: string;
  /** The host loopback port Docker maps to the engine's 20411; `null` while unknown. */
  hostPort: number | null;
  /** The `AIO_ENGINE_TOKEN` the server gave the container. Never logged. */
  token: string;
  /**
   * The loopback port of the container's TCP secrets broker; absent when the
   * container uses the Unix socket.
   */
  brokerPort?: number;
}

export interface CoreEngines {
  /** The engines of every running project container. */
  list(): Promise<EngineEndpoint[]>;
}

/** The one-time import of the 3.3.5 records and settings. */
export interface CoreLegacyImport {
  /** Imports, or with `dryRun`, reports what it would import and changes nothing. */
  run(options: { dryRun: boolean }): Promise<ImportReport>;
}

export interface Core {
  db: SqlDatabase;
  docker: CoreDocker;
  image: CoreImage;
  projects: CoreProjects;
  boxes: CoreBoxes;
  catalog: CoreCatalog;
  models: CoreModels;
  settings: CoreSettings;
  sshRemotes: CoreSshRemotes;
  accounts: CoreAccounts;
  engines: CoreEngines;
  legacyImport: CoreLegacyImport;
}

/**
 * Services the server builds before the core and hands to it: the event
 * sink, the secret resolver for launches, the active runs that make a box
 * `under_review`, and what the engines report. The core calls them lazily,
 * so they may depend on objects built after the core.
 */
export interface CoreServices {
  events: EventSink;
  /**
   * Checks that the global and project secret references resolve, opens the
   * container's secrets broker socket, or with `broker`, its TCP listener
   * with a fresh token, and returns the secret names.
   */
  prepareSecrets(
    projectId: string,
    container: string,
    broker?: { transport: "tcp"; port: number },
  ): Promise<string[]>;
  /** The port the broker listens on for `container` over TCP, or `null`. */
  brokerTcpPort?(container: string): number | null;
  /** The hash of the container user's sudo password, or `null` for sudo off. Default: `null`. */
  sudoPasswordHash?(): Promise<string | null>;
  /** The active run that holds a box's working tree, or `null`. */
  activeRunForBox(boxId: string): string | null;
  /** The listeners the engine in `container` last reported. Default: none. */
  listeners?(container: string): Listener[];
  /** The engine in `container` as the server last saw it, or `null`. */
  engineInfo?(container: string): EngineInfo | null;
}

export interface CoreFactoryOptions {
  /** The host user's home directory; every `~` path resolves against it. */
  home: string;
  /** The data directory in place of `~/.ai-orchestrator`; see `HostEnv.dataDir`. */
  dataDir?: string;
  services: CoreServices;
  /** The engine version this server expects in the image and in each container. */
  engineVersion: string;
  log?(message: string): void;
}

/** The signature of `createCore` in `src/core.ts`. */
export type CoreFactory = (
  options: CoreFactoryOptions,
) => Promise<Core & { close?(): Promise<void> }>;
