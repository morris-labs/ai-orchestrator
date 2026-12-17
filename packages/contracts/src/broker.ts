// The secrets broker's protocol: HTTP/1.1 with JSON bodies, over a Unix
// socket that the server opens for each project container and mounts into
// it, or, under Docker Desktop, over TCP on the host's loopback address with
// a bearer token. The engine and the `aio-secret` client in the image speak
// it, the `aio-box-review` client uses its review routes to start a
// review run of a box's own branch, and the `aio-drive` client uses its
// drive routes to drive the boxes of a project the owner granted. See
// `docs/secrets.md` and `docs/box-drive.md`.
import { z } from "zod";
import {
  ApiErrorCodeSchema,
  EffortSchema,
  EnvVarNameSchema,
  IsoDateTimeSchema,
  PlatformSchema,
  VendorSchema,
} from "./common.js";
import { FindingSchema } from "./findings.js";
import { CoverageStatementSchema } from "./coverage.js";
import {
  ProfileSchema,
  RunBudgetSchema,
  RunDepthSchema,
  RunStateSchema,
  RunIntentSchema,
  RunStopAfterSchema,
} from "./runs.js";
import { FinderTemplateSchema } from "./review-areas.js";

/** Where the server mounts a container's broker directory, read-only. */
export const BROKER_MOUNT = "/run/aio-broker";

/** The socket's file name in the broker directory. */
export const BROKER_SOCKET_NAME = "broker.sock";

/** The socket path inside a container. */
export const BROKER_SOCKET_PATH = `${BROKER_MOUNT}/${BROKER_SOCKET_NAME}`;

/**
 * The bearer token file of the TCP transport, in the broker directory. The
 * server writes a fresh random token, mode 0600, each time it creates the
 * container.
 */
export const BROKER_TOKEN_NAME = "broker.token";

/** The token file path inside a container. */
export const BROKER_TOKEN_PATH = `${BROKER_MOUNT}/${BROKER_TOKEN_NAME}`;

/**
 * The file in the broker directory that holds the TCP broker's URL. A client
 * reads it when its environment names no broker, because the engine
 * withholds every `AIO_` variable from the processes it starts.
 */
export const BROKER_URL_NAME = "broker.url";

/** The URL file path inside a container. */
export const BROKER_URL_PATH = `${BROKER_MOUNT}/${BROKER_URL_NAME}`;

/** The host name a container reaches the TCP broker at. */
export const BROKER_TCP_HOST = "host.docker.internal";

/** The address the TCP broker listens on. Never another address. */
export const BROKER_TCP_BIND = "127.0.0.1";

/** The URL a container reaches the TCP broker at, for the broker's host port. */
export function brokerTcpUrl(port: number): string {
  return `http://${BROKER_TCP_HOST}:${port}`;
}

/** Environment variables that tell a client where the broker is. */
export const BROKER_ENV = {
  /** The socket path; the client falls back to `BROKER_SOCKET_PATH`. */
  socket: "AIO_BROKER_SOCKET",
  /**
   * The TCP broker's URL, `http://host.docker.internal:PORT`, which the
   * server sets in place of `socket` under Docker Desktop, where a host
   * socket can't be mounted. The client sends the token in
   * `BROKER_TOKEN_PATH` with each request.
   */
  url: "AIO_BROKER_URL",
} as const;

/**
 * How the broker reaches a container:
 *
 * - `auto`: a Unix socket with a native Docker engine on Linux, and TCP when
 *   the engine is Docker Desktop or the server runs on macOS or Windows.
 * - `unix`: always the Unix socket.
 * - `tcp`: always TCP on the host's loopback address, with a bearer token.
 */
export const BrokerTransportSettingSchema = z.enum(["auto", "unix", "tcp"]);
export type BrokerTransportSetting = z.infer<typeof BrokerTransportSettingSchema>;

/** The transport one container uses: `auto` resolved. */
export type BrokerTransport = Exclude<BrokerTransportSetting, "auto">;

/** The broker's routes. */
export const BROKER_ROUTES = {
  names: "/v1/names",
  read: "/v1/read",
  /** `POST`: starts a review run of a box's own branch. See `BrokerReviewStartRequestSchema`. */
  reviewStart: "/v1/review/start",
  /**
   * `GET /v1/review/runs/RUN_ID?boxId=BOX_ID`: the run that box started,
   * with its findings. See `BrokerReviewRunResponseSchema`.
   */
  reviewRuns: "/v1/review/runs",
  /**
   * `GET /v1/drive/projects?boxId=BOX_ID`: the projects the box's drive
   * grant names. See `BrokerDriveProjectsResponseSchema`.
   */
  driveProjects: "/v1/drive/projects",
  /**
   * `GET /v1/drive/boxes?boxId=BOX_ID&projectId=PROJECT_ID`: a granted
   * project's boxes. `POST`: creates a box there, as a job. See
   * `BrokerDriveCreateRequestSchema`.
   */
  driveBoxes: "/v1/drive/boxes",
  /** `GET /v1/drive/jobs/JOB_ID?boxId=BOX_ID`: a box creation job that box started. */
  driveJobs: "/v1/drive/jobs",
  /** `POST`: types one message into a granted box's session. */
  driveMessage: "/v1/drive/message",
  /**
   * `GET /v1/drive/screen?boxId=BOX_ID&target=TARGET&lines=N`: the text of
   * a granted box's session pane, with `N` lines of scrollback.
   */
  driveScreen: "/v1/drive/screen",
  /** `POST`: stops a granted box's session. */
  driveStop: "/v1/drive/stop",
  /** `POST`: starts a review run in a granted project. */
  driveReviewStart: "/v1/drive/review/start",
  /** `GET /v1/drive/review/runs/RUN_ID?boxId=BOX_ID`: a granted project's run and its findings. */
  driveReviewRuns: "/v1/drive/review/runs",
} as const;

/** The most names one read request can ask for. */
export const BROKER_MAX_NAMES = 64;

/** The largest request body the broker reads, in bytes. */
export const BROKER_MAX_BODY_BYTES = 16 * 1024;

/** The response of `GET /v1/names`: the names the container may request. */
export const BrokerNamesResponseSchema = z.object({
  names: z.array(EnvVarNameSchema),
});
export type BrokerNamesResponse = z.infer<typeof BrokerNamesResponseSchema>;

/** The body of `POST /v1/read`. */
export const BrokerReadRequestSchema = z
  .object({
    names: z.array(EnvVarNameSchema).min(1).max(BROKER_MAX_NAMES),
    /** Free text for the log, such as the client's command line. Never trusted. */
    caller: z.string().max(500).optional(),
  })
  .strict();
export type BrokerReadRequest = z.infer<typeof BrokerReadRequestSchema>;

/** The response of `POST /v1/read`: one value for each requested name. */
export const BrokerReadResponseSchema = z.object({
  values: z.record(EnvVarNameSchema, z.string()),
});
export type BrokerReadResponse = z.infer<typeof BrokerReadResponseSchema>;

/**
 * The body of `POST /v1/review/start`: a review run of the box's own branch,
 * in the project whose container sent the request. The server takes the
 * project from the socket or token, and the repository and branch from the
 * box's record, and refuses a box of another project or another branch.
 */
export const BrokerReviewStartRequestSchema = z
  .object({
    /** The asking box: `AIO_BOX_ID` in its session. */
    boxId: z.string().min(1).max(200),
    /**
     * The branch to review. It must be the box's own branch; absent means
     * that branch, or for a box without one, its checked-out branch.
     */
    branch: z.string().min(1).max(500).optional(),
    /** The base ref, as for `runs.create`. Default: `origin/main`. */
    base: z.string().min(1).max(500).optional(),
    /** Review without fixing. Default: false. */
    readOnly: z.boolean().optional(),
    profile: ProfileSchema.optional(),
    depth: RunDepthSchema.optional(),
    /** The one vendor every agent call of the run goes to: the run's `singleVendor`. */
    vendor: VendorSchema.optional(),
    /** The run's `codexAstra`: Astra and Sol for Codex calls. */
    codexAstra: z.boolean().optional(),
    /** The run's `budget`. */
    budget: RunBudgetSchema.optional(),
    /** The run's `stopAfter`. */
    stopAfter: RunStopAfterSchema.optional(),
    /** The run's `intent`: what the change is meant to do. */
    intent: RunIntentSchema.optional(),
    /** The run's `finderTemplate`: the prompt that its reviewers get. */
    finderTemplate: FinderTemplateSchema.optional(),
  })
  .strict();
export type BrokerReviewStartRequest = z.infer<typeof BrokerReviewStartRequestSchema>;

/**
 * The response of `GET /v1/review/runs/RUN_ID`: the run, its findings, and
 * what it checked. `coverage` is absent when the engine can't give it, such
 * as an engine from before the coverage statement or a stopped container.
 */
export const BrokerReviewRunResponseSchema = z.object({
  run: RunStateSchema,
  findings: z.array(FindingSchema),
  coverage: CoverageStatementSchema.optional(),
});
export type BrokerReviewRunResponse = z.infer<typeof BrokerReviewRunResponseSchema>;

// ---------------------------------------------------------------------------
// Drive routes

/**
 * A box's status, as `BoxStatusSchema` in `events.ts` names it. Repeated
 * here because `events.ts` imports this module through `records.ts`.
 */
const DriveBoxStatusSchema = z.enum(["running", "starting", "stopping", "stopped"]);

/** A box ID as the drive routes take it. */
const DriveBoxIdSchema = z.string().min(1).max(200);

/** The most scrollback lines one screen read returns. */
export const DRIVE_MAX_SCREEN_LINES = 2000;

/** The scrollback lines a screen read returns by default. */
export const DRIVE_DEFAULT_SCREEN_LINES = 100;

/** The longest message one drive request can type. */
export const DRIVE_MAX_MESSAGE_CHARS = 8000;

/** A granted project, as `GET /v1/drive/projects` lists it. */
export const DriveProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  /** The project's folder, which is every box's target directory there. */
  root: z.string().min(1),
});
export type DriveProject = z.infer<typeof DriveProjectSchema>;

export const BrokerDriveProjectsResponseSchema = z.object({
  projects: z.array(DriveProjectSchema),
});
export type BrokerDriveProjectsResponse = z.infer<typeof BrokerDriveProjectsResponseSchema>;

/**
 * A box of a granted project, as the drive routes show it: what a driver
 * needs to work with it, and nothing of its accounts, remotes, or settings.
 */
export const DriveBoxSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  conversationName: z.string(),
  platform: PlatformSchema,
  status: DriveBoxStatusSchema,
  model: z.string().min(1).optional(),
  effort: EffortSchema.optional(),
  branch: z.string().min(1).optional(),
  /** The directory the box works in, as its container sees it. */
  workDir: z.string().min(1),
  /** The run that holds the box's working tree, or `null`. */
  activeRunId: z.string().min(1).nullable(),
});
export type DriveBox = z.infer<typeof DriveBoxSchema>;

export const BrokerDriveBoxesResponseSchema = z.object({ boxes: z.array(DriveBoxSchema) });
export type BrokerDriveBoxesResponse = z.infer<typeof BrokerDriveBoxesResponseSchema>;

/**
 * The body of `POST /v1/drive/boxes`: a new box in a granted project, with
 * the options of `aio box new` that touch nothing outside the project. The
 * box's target directory is the project's folder, it starts a new
 * conversation, and it uses the default accounts.
 */
export const BrokerDriveCreateRequestSchema = z
  .object({
    /** The driving box: `AIO_BOX_ID` in its session. */
    boxId: DriveBoxIdSchema,
    projectId: z.string().min(1).max(200),
    /** The conversation name; a worktree or workspace layout needs one. */
    name: z.string().max(200).default(""),
    platform: PlatformSchema.default("claude"),
    model: z.string().min(1).max(200).optional(),
    effort: EffortSchema.optional(),
    layout: z.enum(["worktree", "workspace", "root", "auto"]).default("auto"),
    /** Passes `--allow-dangerously-skip-permissions`. Default: true, as for `aio box new`. */
    skipPermissions: z.boolean().default(true),
    /** False saves the box without starting it. Default: true. */
    start: z.boolean().default(true),
  })
  .strict();
export type BrokerDriveCreateRequest = z.infer<typeof BrokerDriveCreateRequestSchema>;
export type BrokerDriveCreateInput = z.input<typeof BrokerDriveCreateRequestSchema>;

/** A box creation job, as the drive routes show it. */
export const DriveJobSchema = z.object({
  id: z.string().min(1),
  status: z.enum(["running", "finished", "failed"]),
  /** The box the job created, once known, or `null`. */
  boxId: z.string().min(1).nullable(),
  error: z.object({ code: ApiErrorCodeSchema, message: z.string() }).nullable(),
  startedAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema.nullable(),
});
export type DriveJob = z.infer<typeof DriveJobSchema>;

/** The body of `POST /v1/drive/message`. */
export const BrokerDriveMessageRequestSchema = z
  .object({
    boxId: DriveBoxIdSchema,
    /** The box to type into, in a granted project. */
    target: DriveBoxIdSchema,
    text: z.string().min(1).max(DRIVE_MAX_MESSAGE_CHARS),
  })
  .strict();
export type BrokerDriveMessageRequest = z.infer<typeof BrokerDriveMessageRequestSchema>;

/** The body of `POST /v1/drive/stop`. */
export const BrokerDriveStopRequestSchema = z
  .object({ boxId: DriveBoxIdSchema, target: DriveBoxIdSchema })
  .strict();
export type BrokerDriveStopRequest = z.infer<typeof BrokerDriveStopRequestSchema>;

/** The response of `GET /v1/drive/screen`. */
export const BrokerDriveScreenResponseSchema = z.object({
  target: z.string().min(1),
  status: DriveBoxStatusSchema,
  /** The pane's text without styles, oldest line first. */
  screen: z.string(),
});
export type BrokerDriveScreenResponse = z.infer<typeof BrokerDriveScreenResponseSchema>;

/**
 * The body of `POST /v1/drive/review/start`: a review run in a granted
 * project, with the options of `aio review start`. Name the repository with
 * `repo`, as the project's container sees it, or a box of the project with
 * `targetBox`, whose working tree and branch the run then reviews and holds.
 */
export const BrokerDriveReviewStartRequestSchema = z
  .object({
    boxId: DriveBoxIdSchema,
    projectId: z.string().min(1).max(200),
    targetBox: DriveBoxIdSchema.optional(),
    /** An absolute path inside the project's folder. */
    repo: z.string().min(1).max(1000).optional(),
    base: z.string().min(1).max(500).optional(),
    tip: z.string().min(1).max(500).optional(),
    exactBase: z.boolean().optional(),
    readOnly: z.boolean().optional(),
    profile: ProfileSchema.optional(),
    depth: RunDepthSchema.optional(),
    /** The one vendor every agent call of the run goes to: the run's `singleVendor`. */
    vendor: VendorSchema.optional(),
    /** The run's `codexAstra`: Astra and Sol for Codex calls. */
    codexAstra: z.boolean().optional(),
    /** The run's `budget`. */
    budget: RunBudgetSchema.optional(),
    /** The run's `stopAfter`. */
    stopAfter: RunStopAfterSchema.optional(),
    /** The run's `intent`: what the change is meant to do. */
    intent: RunIntentSchema.optional(),
    /** The run's `finderTemplate`: the prompt that its reviewers get. */
    finderTemplate: FinderTemplateSchema.optional(),
  })
  .strict();
export type BrokerDriveReviewStartRequest = z.infer<typeof BrokerDriveReviewStartRequestSchema>;

/**
 * The error codes the broker returns: `not_found` for a name the project
 * doesn't list, a box outside the project, or a project that no drive grant
 * names, `secrets_locked` and `secrets_unavailable` as in the server API,
 * `validation` for a malformed request or another branch, `unauthorized`
 * for a TCP request without the right bearer token, `run_not_found`,
 * `conflict`, and `engine_mismatch` for a review request the project's
 * engine can't take, `dirty_tree` for a review of a tree with uncommitted
 * changes, `image_missing` and `stale_mounts` for a box the
 * server can't create or start, and `internal`.
 */
export const BrokerErrorCodeSchema = ApiErrorCodeSchema.extract([
  "not_found",
  "run_not_found",
  "conflict",
  "dirty_tree",
  "engine_mismatch",
  "image_missing",
  "stale_mounts",
  "unauthorized",
  "secrets_locked",
  "secrets_unavailable",
  "validation",
  "internal",
]);
export type BrokerErrorCode = z.infer<typeof BrokerErrorCodeSchema>;
