// Driving another project's boxes: a box that the owner granted a project
// asks for it through the secrets broker, and the `aio-drive` command in
// the image is the client. The broker passes the project its socket or
// token belongs to, which must hold the driving box; this module then
// checks the driving box's grant (`Box.driveProjects`) for every target.
//
// The grant reaches only the granted project's boxes and review runs. A
// driver can list, create, message, read, and stop boxes there, and start
// and read review runs. It can't read the project's secrets, accounts, or
// settings, adopt or fork a conversation, or set a grant: only the owner's
// authenticated API changes `driveProjects`. See `docs/box-drive.md` and
// ADR 0009.
import path from "node:path";
import {
  BoxCreateSchema,
  RunRequestSchema,
  boxWorkDir,
  hostOsFrom,
  hostToContainer,
  type Box,
  type BoxView,
  type BrokerDriveBoxesResponse,
  type BrokerDriveCreateRequest,
  type BrokerDriveMessageRequest,
  type BrokerDriveProjectsResponse,
  type BrokerDriveReviewStartRequest,
  type BrokerDriveScreenResponse,
  type BrokerDriveStopRequest,
  type BrokerReviewRunResponse,
  type DriveBox,
  type DriveJob,
  type Finding,
  type HostOs,
  type Job,
  type RunState,
} from "@aio/contracts";
import type { ApiDeps } from "./deps.js";
import { ApiError } from "./errors.js";
import { startRun, type RunStartDeps } from "./run-start.js";
import { engineCoverage } from "./box-review.js";

/** What the broker's drive routes call. `projectId` is the broker socket's project. */
export interface BoxDrive {
  projects(projectId: string, boxId: string): Promise<BrokerDriveProjectsResponse>;
  boxes(projectId: string, boxId: string, target: string): Promise<BrokerDriveBoxesResponse>;
  create(projectId: string, request: BrokerDriveCreateRequest): Promise<DriveJob>;
  job(projectId: string, boxId: string, jobId: string): Promise<DriveJob>;
  message(projectId: string, request: BrokerDriveMessageRequest): Promise<void>;
  screen(
    projectId: string,
    boxId: string,
    target: string,
    lines: number,
  ): Promise<BrokerDriveScreenResponse>;
  stop(projectId: string, request: BrokerDriveStopRequest): Promise<DriveBox>;
  startReview(projectId: string, request: BrokerDriveReviewStartRequest): Promise<RunState>;
  reviewRun(projectId: string, boxId: string, runId: string): Promise<BrokerReviewRunResponse>;
}

export type BoxDriveDeps = RunStartDeps & Pick<ApiDeps, "jobs" | "upgrade">;

export interface BoxDriveOptions {
  /** The host's operating system, for container paths. Default: this process's. */
  hostOs?: HostOs;
  /** How many creation jobs the module remembers. Default: 200. */
  maxJobs?: number;
}

/** A box view as a driver sees it: no accounts, remotes, or settings. */
export function driveBoxOf(view: BoxView): DriveBox {
  const { box } = view;
  return {
    id: box.id,
    projectId: box.projectId,
    conversationName: box.conversationName,
    platform: box.platform,
    status: view.status,
    ...(box.model !== undefined ? { model: box.model } : {}),
    ...(box.effort !== undefined ? { effort: box.effort } : {}),
    ...(box.branch !== undefined ? { branch: box.branch } : {}),
    workDir: view.containerWorkDir ?? boxWorkDir(box),
    activeRunId: view.reviewState.state === "under_review" ? view.reviewState.runId : null,
  };
}

function driveJobOf(job: Job): DriveJob {
  const result = job.result as { box?: Pick<Box, "id"> } | null;
  return {
    id: job.id,
    status: job.status,
    boxId: job.boxId ?? result?.box?.id ?? null,
    error: job.error ? { code: job.error.code, message: job.error.message } : null,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}

function noGrant(boxId: string, project: string): ApiError {
  return new ApiError(
    "not_found",
    `Box ${boxId} has no grant to drive project ${project}. The owner grants one under ` +
      `Drive other projects in the box's Edit Box dialog, or with aio box drive ${boxId} ${project}.`,
  );
}

function noTarget(target: string): ApiError {
  return new ApiError("not_found", `No project this box may drive has a box ${target}.`);
}

function runNotFound(runId: string): ApiError {
  return new ApiError("run_not_found", `No project this box may drive has a run ${runId}.`);
}

export function createBoxDrive(deps: BoxDriveDeps, options: BoxDriveOptions = {}): BoxDrive {
  const hostOs = options.hostOs ?? hostOsFrom(process.platform);
  const maxJobs = options.maxJobs ?? 200;
  /** Creation jobs by ID: the driving box and the project of each. */
  const jobs = new Map<string, { driver: string; project: string }>();

  async function viewOrNull(boxId: string): Promise<BoxView | null> {
    try {
      return await deps.core.boxes.get(boxId);
    } catch (err) {
      if ((err as ApiError).code === "not_found") return null;
      throw err;
    }
  }

  /**
   * The driving box, which must be in the broker socket's project. A box
   * of another project gets the same answer as one that doesn't exist.
   */
  async function driver(projectId: string, boxId: string): Promise<Box> {
    const view = await viewOrNull(boxId);
    if (!view || view.box.projectId !== projectId) {
      throw new ApiError("not_found", `This project has no box ${boxId}.`);
    }
    return view.box;
  }

  /** The granted project `target`, or `not_found` whether it's ungranted or gone. */
  async function granted(box: Box, target: string) {
    if (!box.driveProjects?.includes(target)) throw noGrant(box.id, target);
    try {
      return (await deps.core.projects.get(target)).project;
    } catch (err) {
      if ((err as ApiError).code === "not_found") throw noGrant(box.id, target);
      throw err;
    }
  }

  /**
   * The target box, which must be in a project the driver's grant names. A
   * box of an ungranted project gets the same answer as one that doesn't
   * exist.
   */
  async function targetBox(box: Box, target: string): Promise<BoxView> {
    const view = await viewOrNull(target);
    if (!view || !box.driveProjects?.includes(view.box.projectId)) throw noTarget(target);
    await granted(box, view.box.projectId);
    return view;
  }

  /** The project's folder as its container sees it. */
  function containerRoot(root: string): string {
    try {
      return hostToContainer(root, hostOs);
    } catch (err) {
      throw new ApiError("validation", (err as Error).message);
    }
  }

  return {
    async projects(projectId, boxId) {
      const box = await driver(projectId, boxId);
      const projects = [];
      for (const id of box.driveProjects ?? []) {
        try {
          const { project } = await deps.core.projects.get(id);
          projects.push({ id: project.id, name: project.name, root: project.root });
        } catch (err) {
          if ((err as ApiError).code !== "not_found") throw err;
        }
      }
      return { projects };
    },

    async boxes(projectId, boxId, target) {
      const box = await driver(projectId, boxId);
      await granted(box, target);
      const views = await deps.core.boxes.list({ projectId: target });
      return { boxes: views.filter((v) => v.box.projectId === target).map(driveBoxOf) };
    },

    async create(projectId, request) {
      const box = await driver(projectId, request.boxId);
      const project = await granted(box, request.projectId);
      await deps.upgrade?.waitReady();
      // A new conversation in the project's folder, on the default accounts:
      // nothing that reaches outside the project.
      const body = BoxCreateSchema.parse({
        targetDir: project.root,
        platform: request.platform,
        conversationName: request.name,
        conversation: { mode: "new" },
        ...(request.model !== undefined ? { model: request.model } : {}),
        ...(request.effort !== undefined ? { effort: request.effort } : {}),
        skipPermissions: request.skipPermissions,
        layout: request.layout,
        start: request.start,
      });
      await deps.core.boxes.validateCreate(body);
      const label = body.conversationName.trim() || project.name;
      const job = deps.jobs.start(
        { kind: "box_create", command: `Create box "${label}" (driven by ${box.id})` },
        async (io) => {
          // The new box records its driver, so its session asks its
          // questions as text that the driver's messages can answer.
          const created = await deps.core.boxes.create(body, (text) => io.write(text), {
            drivenBy: box.id,
          });
          return { exitCode: 0, result: { box: created } };
        },
      );
      jobs.set(job.id, { driver: box.id, project: project.id });
      while (jobs.size > maxJobs) jobs.delete(jobs.keys().next().value as string);
      return driveJobOf(job);
    },

    async job(projectId, boxId, jobId) {
      const box = await driver(projectId, boxId);
      const owner = jobs.get(jobId);
      const job = owner?.driver === box.id ? deps.jobs.get(jobId) : undefined;
      if (!owner || !job) {
        throw new ApiError("not_found", `Box ${box.id} started no box creation job ${jobId}.`);
      }
      // A grant revoked since the job started hides it too.
      await granted(box, owner.project);
      return driveJobOf(job);
    },

    async message(projectId, request) {
      const box = await driver(projectId, request.boxId);
      const view = await targetBox(box, request.target);
      await deps.core.boxes.message(view.box.id, request.text);
    },

    async screen(projectId, boxId, target, lines) {
      const box = await driver(projectId, boxId);
      const view = await targetBox(box, target);
      const screen = await deps.core.boxes.screen(view.box.id, lines);
      return { target: view.box.id, status: view.status, screen };
    },

    async stop(projectId, request) {
      const box = await driver(projectId, request.boxId);
      const view = await targetBox(box, request.target);
      const stopped = await deps.core.boxes.stop(view.box.id);
      // As for the owner's stop: an upgrade leaves the stopped box alone.
      deps.upgrade?.forget({ boxId: view.box.id });
      return driveBoxOf(stopped);
    },

    async startReview(projectId, request) {
      const box = await driver(projectId, request.boxId);
      const project = await granted(box, request.projectId);
      let repoPath = request.repo;
      let tip = request.tip;
      let runBox: string | undefined;
      if (request.targetBox !== undefined) {
        const view = await targetBox(box, request.targetBox);
        if (view.box.projectId !== project.id) throw noTarget(request.targetBox);
        runBox = view.box.id;
        repoPath ??= view.containerWorkDir ?? containerRoot(boxWorkDir(view.box));
        tip ??= view.box.branch;
      }
      if (repoPath === undefined) {
        throw new ApiError("validation", "Name a repository with repo, or a box with targetBox.");
      }
      // The engine runs in the project's container, which mounts more than
      // the project's folder, so the repository must be inside the folder.
      const root = containerRoot(project.root);
      const repo = path.posix.normalize(repoPath).replace(/(.)\/+$/, "$1");
      if (
        !path.posix.isAbsolute(repoPath) ||
        repoPath.split("/").includes("..") ||
        (repo !== root && !repo.startsWith(`${root.replace(/\/$/, "")}/`))
      ) {
        throw new ApiError(
          "validation",
          `The repository must be an absolute path inside the project's folder, ${root}: ${repoPath}.`,
        );
      }
      const body = RunRequestSchema.parse({
        projectId: project.id,
        ...(runBox !== undefined ? { boxId: runBox } : {}),
        repoPath: repo,
        ...(tip !== undefined ? { tip } : {}),
        ...(request.base !== undefined ? { base: request.base } : {}),
        ...(request.exactBase !== undefined ? { exactBase: request.exactBase } : {}),
        ...(request.readOnly !== undefined ? { readOnly: request.readOnly } : {}),
        ...(request.profile !== undefined ? { profile: request.profile } : {}),
        ...(request.depth !== undefined ? { depth: request.depth } : {}),
        ...(request.vendor !== undefined ? { singleVendor: request.vendor } : {}),
        ...(request.codexAstra !== undefined ? { codexAstra: request.codexAstra } : {}),
        ...(request.budget !== undefined ? { budget: request.budget } : {}),
        ...(request.stopAfter !== undefined ? { stopAfter: request.stopAfter } : {}),
        ...(request.intent !== undefined ? { intent: request.intent } : {}),
        ...(request.finderTemplate !== undefined ? { finderTemplate: request.finderTemplate } : {}),
      });
      return startRun(deps, body);
    },

    async reviewRun(projectId, boxId, runId) {
      const box = await driver(projectId, boxId);
      const grants = box.driveProjects ?? [];
      const known = deps.runs.get(runId);
      const candidates = known ? [known.projectId] : grants;
      for (const target of candidates) {
        if (!grants.includes(target)) break;
        await granted(box, target);
        const engine = deps.engines.forProject(target);
        let run: RunState | undefined;
        let findings: Finding[];
        if (engine) {
          engine.assertVersion();
          try {
            run = (await engine.call("engine.runs.get", { params: { runId } })) as RunState;
          } catch (err) {
            if ((err as ApiError).code === "run_not_found") continue;
            throw err;
          }
          if (deps.runs.foreignReason(engine.endpoint, run) !== null) continue;
          deps.runs.upsert(run);
        } else {
          // A stopped container's run stays readable from the mirror.
          run = known;
        }
        if (!run || run.projectId !== target) continue;
        if (engine) {
          const listed = (await engine.call("engine.findings.list", { params: { runId } })) as {
            findings: Finding[];
          };
          findings = listed.findings;
          const coverage = await engineCoverage(engine, runId);
          return { run, findings, ...(coverage ? { coverage } : {}) };
        }
        findings = deps.runs.findings?.(runId) ?? [];
        return { run, findings };
      }
      throw runNotFound(runId);
    },
  };
}
