// An in-memory `Core` for the API tests. It keeps projects, boxes, settings,
// and SSH remotes in maps and records every call.
import { openDatabase } from "../../src/db/index.js";
import {
  parseConfig,
  type AccountView,
  type Box,
  type BoxView,
  type GlobalSettings,
  type SshRemote,
} from "@aio/contracts";
import type { Core, EngineEndpoint } from "../../src/api/core-interface.js";
import { ApiError } from "../../src/api/errors.js";
import {
  CONTAINER,
  T1,
  UUID,
  box as boxFixture,
  policyResult,
  project,
  projectSummary,
  sshRemote,
  viewOf,
} from "./fixtures.js";

export interface FakeCore extends Core {
  calls: string[];
  views: Map<string, BoxView>;
  remotes: Map<string, SshRemote>;
  endpoints: EngineEndpoint[];
  settingsValue: GlobalSettings;
  /** Boxes the fake reports as running, for `accounts.validateSeed`. */
  runningBoxIds: string[];
}

function notFound(what: string): never {
  throw new ApiError("not_found", `No ${what}.`);
}

export function createFakeCore(): FakeCore {
  const calls: string[] = [];
  const views = new Map<string, BoxView>([[boxFixture.id, viewOf(boxFixture)]]);
  const remotes = new Map<string, SshRemote>([[sshRemote.name, sshRemote]]);
  const accounts = new Map<string, AccountView>([
    [
      "claude/work",
      {
        account: {
          id: "claude/work",
          vendor: "claude",
          name: "work",
          label: "Work",
          overflow: false,
          signIn: { state: "unknown" },
          createdAt: T1,
          updatedAt: T1,
        },
        dir: "/home/u/.ai-orchestrator/accounts/claude/work",
        dirExists: true,
        isDefault: false,
      },
    ],
  ]);
  const state = { settings: parseConfig({}) };
  const view = (id: string) => views.get(id) ?? notFound(`box ${id}`);
  const record = (name: string) => calls.push(name);
  const bulk = { done: [boxFixture.id], failed: [] };

  const core: FakeCore = {
    calls,
    views,
    remotes,
    endpoints: [],
    get settingsValue() {
      return state.settings;
    },
    db: openDatabase(":memory:"),
    docker: {
      api: {} as Core["docker"]["api"],
      ping: async () => true,
      refreshStats: async () => void record("docker.refreshStats"),
    },
    image: {
      status: async () => ({
        name: "aio-agent",
        exists: true,
        imageId: "sha256:abc",
        createdAt: T1,
        engineVersion: "1.0.0-dev",
        expectedEngineVersion: "1.0.0-dev",
        engineMatches: true,
        cliVersions: { claude: "2.1.300", codex: null, copilot: null },
      }),
    },
    projects: {
      list: async () => [projectSummary],
      create: async (input) => {
        record("projects.create");
        if (input.root === project.root) throw new ApiError("conflict", "Already a project.");
        return { ...project, root: input.root, name: input.name ?? "new" };
      },
      get: async (id) => (id === project.id ? projectSummary : notFound(`project ${id}`)),
      update: async (id, patch) => {
        record("projects.update");
        if (id !== project.id) notFound(`project ${id}`);
        return { project: { ...project, name: patch.name ?? project.name }, staleBoxes: [] };
      },
      restartContainer: async () => (record("projects.restartContainer"), bulk),
      useRunAccounts: async (_id, accounts) =>
        void record(`projects.useRunAccounts:${Object.values(accounts).join(",")}`),
      remove: async (id, force) => {
        record(`projects.remove:${id}:${String(force)}`);
        return { removed: true, boxes: [] };
      },
      getPolicy: async (_id, repo) => {
        if (repo !== undefined) record(`projects.getPolicy:${repo}`);
        return policyResult;
      },
      putPolicy: async (_id, policy, _base, repo) => ({
        ...(repo !== undefined ? (record(`projects.putPolicy:${repo}`), {}) : {}),
        ...policyResult,
        exists: true,
        ...("text" in policy ? {} : { policy }),
      }),
    },
    boxes: {
      list: async (q) =>
        [...views.values()].filter(
          (v) => q.projectId === undefined || v.box.projectId === q.projectId,
        ),
      get: async (id) => view(id),
      validateCreate: async (input) => {
        record("boxes.validateCreate");
        if (input.conversation.mode === "adopt" && input.conversation.sessionUuid === UUID) {
          throw new ApiError("adoption_refused", "A running box holds that session.");
        }
      },
      create: async (input, log, options) => {
        log("Creating\r\n");
        const b: Box = {
          ...boxFixture,
          id: "aio-agent-new",
          hostKey: "new",
          conversationName: input.conversationName,
          ...(options?.drivenBy !== undefined ? { drivenBy: options.drivenBy } : {}),
        };
        views.set(b.id, viewOf(b, "starting"));
        return b;
      },
      update: async (id, patch) => ({
        box: {
          ...view(id),
          box: { ...view(id).box, conversationName: patch.conversationName ?? "" },
        },
        restartRequired: patch.sessionUuid !== undefined,
      }),
      start: async (id, options) => {
        if (options?.force) record(`start:force:${id}`);
        if (view(id).status === "running") throw new ApiError("box_running", "Already running.");
        return { ...view(id), status: "starting" };
      },
      stop: async (id) => {
        record(`stop:${id}`);
        return { ...view(id), status: "stopping" };
      },
      restart: async (id) => view(id),
      remove: async (id) => {
        if (view(id).status === "running") throw new ApiError("box_running", "Stop it first.");
        views.delete(id);
        return { removed: true, worktree: "none", reason: null };
      },
      purge: async (id, options) => ({
        dryRun: options?.dryRun ?? false,
        removedRecords: [id],
        removedTranscriptDirs: [],
      }),
      move: async (id) => ({ movedBoxes: [id] }),
      relink: async (id, targetDir) => ({ ...view(id), box: { ...view(id).box, targetDir } }),
      validateConvertToWorktree: async (id) => void view(id),
      planConvertToWorktree: async (id) => {
        record(`plan:${view(id).box.id}`);
        return { report: "Worktree:    /work/example-app/.worktrees/emails", buildOutputBytes: 0 };
      },
      convertToWorktree: async (id) => ({
        box: view(id).box,
        worktree: "/work/example-app/.worktrees/emails",
        branch: "claude/emails",
        oldFolder: "/work/example-app/emails.pre-worktree",
        recordBackup: "/home/user/.ai-orchestrator/backup/x",
        keptRefs: [],
        notCarried: [],
      }),
      startSideSession: async (id, platform) => ({
        session: `${view(id).tmuxSession}-${platform}`,
      }),
      stopSideSession: async (id, platform) => void record(`stopSide:${id}:${platform}`),
      setPlatform: async (id, platform) => ({ ...view(id), box: { ...view(id).box, platform } }),
      message: async (id, text) => void record(`message:${id}:${text.slice(0, 20)}`),
      screen: async (id, lines) => {
        record(`screen:${id}:${lines}`);
        if (view(id).status !== "running") throw new ApiError("conflict", `${id} is not running.`);
        return `screen of ${id}\n`;
      },
      deliver: async (id, request) => {
        record(`deliver:${id}:${request.text.slice(0, 20)}`);
        return { delivered: true, confirmed: null };
      },
      startAll: async () => bulk,
      stopAll: async () => bulk,
      restartAll: async () => bulk,
    },
    catalog: {
      list: async (dir) => ({
        dir,
        conversations: [
          {
            sessionUuid: UUID,
            title: "Emails",
            titleSource: "custom-title",
            turns: 3,
            modifiedAt: T1,
            sizeBytes: 100,
            lastPrompt: "Fix it",
            trackedBy: [boxFixture.id],
          },
        ],
      }),
    },
    models: {
      list: async () => ({
        models: ["claude-opus-5-5"],
        efforts: ["low", "medium", "high"],
        defaults: { model: "claude-opus-5-5", effort: "high" },
        source: "baseline",
      }),
      rescan: async () => {
        throw new ApiError("image_missing", "Build the image first.");
      },
    },
    settings: {
      get: () => state.settings,
      patch: async (p) => {
        state.settings = {
          ...state.settings,
          ...(p.engineImage ? { engineImage: p.engineImage } : {}),
          notifications: { ...state.settings.notifications, ...p.notifications },
        };
        return state.settings;
      },
      setPromptTemplates: async (t) => (state.settings = { ...state.settings, promptTemplates: t }),
      setGlobalMounts: async (mounts) => {
        state.settings = { ...state.settings, globalMounts: mounts };
        return { mounts, staleContainers: [CONTAINER] };
      },
      setSecretRefs: async (refs) => (state.settings = { ...state.settings, secretRefs: refs }),
      completeSetup: async (input) =>
        (state.settings = {
          ...state.settings,
          setupCompleted: true,
          ...(input.defaultTargetDir ? { defaultTargetDir: input.defaultTargetDir } : {}),
        }),
    },
    sshRemotes: {
      list: async () => [...remotes.values()],
      get: async (name) => remotes.get(name) ?? notFound(`remote ${name}`),
      put: async (name, remote) => {
        if (remote.name !== name && remotes.has(remote.name))
          throw new ApiError("conflict", "Taken.");
        remotes.delete(name);
        remotes.set(remote.name, remote);
        return remote;
      },
      delete: async (name) => {
        remotes.delete(name);
        return { unlinkedBoxes: [boxFixture.id] };
      },
    },
    accounts: {
      prepare: async ({ vendor, name }) => ({
        dir: `/accounts/${vendor}/${name ?? "personal"}`,
        problems: [],
      }),
      list: async () => [...accounts.values()],
      get: async (id) => accounts.get(id) ?? notFound(`account ${id}`),
      create: async (input) => {
        record("accounts.create");
        const id = `${input.vendor}/${input.name}`;
        if (accounts.has(id)) throw new ApiError("conflict", `The account ${id} exists.`);
        const v: AccountView = {
          account: {
            id,
            vendor: input.vendor,
            name: input.name,
            label: input.label ?? input.name,
            overflow: input.overflow ?? false,
            signIn: { state: "not_signed_in" },
            createdAt: T1,
            updatedAt: T1,
          },
          dir: `/home/u/.ai-orchestrator/accounts/${id}`,
          dirExists: true,
          isDefault: false,
        };
        accounts.set(id, v);
        return v;
      },
      update: async (id, patch) => {
        const v = accounts.get(id) ?? notFound(`account ${id}`);
        const next = {
          ...v,
          account: { ...v.account, ...(patch.label ? { label: patch.label } : {}) },
        };
        accounts.set(id, next);
        return next;
      },
      remove: async (id) => {
        const v = accounts.get(id) ?? notFound(`account ${id}`);
        if (v.isDefault) throw new ApiError("conflict", `${id} is a default.`);
        accounts.delete(id);
        return { keptDir: v.dir };
      },
      importFolder: async (input) => {
        record("accounts.importFolder");
        const id = `${input.vendor}/${input.name}`;
        if (accounts.has(id)) throw new ApiError("conflict", `The account ${id} exists.`);
        const v: AccountView = {
          account: {
            id,
            vendor: input.vendor,
            name: input.name,
            label: input.label ?? input.name,
            overflow: false,
            signIn: { state: "unknown" },
            createdAt: T1,
            updatedAt: T1,
          },
          dir: `/home/u/.ai-orchestrator/accounts/${id}`,
          dirExists: true,
          isDefault: false,
        };
        accounts.set(id, v);
        return {
          ...v,
          mode: input.copy ? ("copied" as const) : ("moved" as const),
          warnings: [],
        };
      },
      check: async (id) => {
        record(`accounts.check:${id}`);
        return accounts.get(id) ?? notFound(`account ${id}`);
      },
      relink: async () => {
        record("accounts.relink");
        return { store: "/store", source: "data" as const, accounts: [] };
      },
      adoptTranscripts: async () => {
        record("transcripts.adopt");
        return {
          store: "/store",
          dryRun: false,
          status: "unchanged" as const,
          moved: 0,
          duplicates: 0,
          clashes: [],
          actions: [],
        };
      },
      validateSeed: async (input) => {
        record("accounts.validateSeed");
        if (core.runningBoxIds.length > 0 && !input.dryRun)
          throw new ApiError("box_running", "Stop every box first.");
      },
      seed: async (input, log) => {
        record(`accounts.seed:${input.dryRun ?? false}`);
        log("Seeded.\r\n");
        return { dryRun: input.dryRun ?? false, accounts: [] };
      },
    },
    runningBoxIds: [],
    engines: { list: async () => core.endpoints },
    legacyImport: {
      run: async ({ dryRun }) => {
        record(`import:${dryRun}`);
        return {
          dryRun,
          projects: 1,
          boxes: 2,
          sshRemotes: 0,
          settingsApplied: true,
          warnings: [],
        };
      },
    },
  };
  return core;
}
