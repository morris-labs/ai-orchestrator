// Sample documents and fakes shared by the engine service tests.
import {
  type CoverageStatement,
  BuildPlanSchema,
  EngineRunCreateSchema,
  type BuildDecision,
  type PmInbox,
  type BuildFreezeAnswer,
  type BuildMeetingAnswer,
  type BuildPlanning,
  type BuildSeatAnswer,
  type BuildState,
  type FileGroup,
  type Finding,
  type Message,
  type RoundSummary,
  type RunState,
} from "@aio/contracts";
import { vi } from "vitest";
import type { FindingDetail, RunManager } from "../../src/api/core-interface.js";
import type { BuildManager } from "../../src/build/manager.js";
import { EngineLeaseBroker } from "../../src/events/leases.js";
import { EventHub } from "../../src/events/hub.js";
import { silentLogger } from "../../src/main/logger.js";

export const TOKEN = "test-token-0123456789abcdef";
export const T0 = "2026-10-28T09:00:00.000Z";
export const T1 = "2026-10-28T09:05:00.000Z";
export const RUN = "01JB8Z5K3W6Q2V9X4T7R0M1N2P";

/** A coverage statement of a clean one-round run. */
export const coverageStatement: CoverageStatement = {
  runId: RUN,
  outcome: "clean",
  summary:
    "Reviewed 1 of 1 file group (1 file, 10 changed lines) at the standard depth in 1 round, and raised 0 candidates: 0 confirmed, 0 disproved, 0 without a verdict. No confirmed finding is left in what the run checked; it didn't check behavior or runtime.",
  settings: {
    depth: "standard",
    profile: "offload",
    modelTier: "auto",
    verifyFloor: null,
    readOnly: false,
    wholeProject: false,
    rounds: 1,
    yieldRulesOff: [],
    roles: [{ role: "reviewer", calls: 1, tiers: ["medium"], models: ["gpt-5"] }],
  },
  intent: { supplied: false, source: null },
  rounds: [
    {
      round: 1,
      complete: true,
      groups: 1,
      files: 1,
      lines: 10,
      reviewed: [{ kind: "full", groups: 1, files: 1, lines: 10 }],
      unreviewed: [],
      hunks: { total: 1, sound: 1, findings: 0, missing: 0 },
      continuations: { calls: 0, skipped: 0 },
    },
  ],
  excluded: [],
  flows: [],
  flowNotes: [],
  skipped: [],
  candidates: {
    raised: 0,
    merged: 0,
    findings: 0,
    clusters: 0,
    clusterMembers: 0,
    verified: 0,
    scriptChecks: { total: 0, reproduced: 0, clean: 0, failed: 0, notRun: 0 },
    evidence: { executed: 0, staticScript: 0, reading: 0 },
    confirmed: 0,
    fixed: 0,
    disproved: 0,
    waived: 0,
    belowFloor: 0,
    unverified: 0,
    intentQuestions: 0,
    followUps: 0,
    uncheckedAtP2: 0,
  },
  cleanWithheld: [],
  notChecked: [
    "Runtime: the configuration, data, services, and deployment that the code meets when it runs.",
  ],
};
export const CONTAINER = "aio-agent-proj-example-1a2b3c4d";
export const PROJECT_ROOT = "/home/user/src/example";

export const runCreate = EngineRunCreateSchema.parse({
  runId: RUN,
  projectId: "example-1a2b3c4d",
  repoPath: PROJECT_ROOT,
  tip: "claude/feature",
});

export const runState: RunState = {
  id: RUN,
  projectId: "example-1a2b3c4d",
  container: CONTAINER,
  request: (({ runId: _r, ...rest }) => rest)(runCreate),
  status: "running",
  stage: "find",
  round: 1,
  profile: "offload",
  roles: { reviewer: ["codex"], disprover: "copilot", confirmer: "codex", fixer: "claude" },
  stopReason: null,
  decision: null,
  createdAt: T0,
  updatedAt: T1,
};

export const fileGroup: FileGroup = {
  id: "G-01",
  files: ["src/a.ts"],
  kind: "major",
  changedLines: 10,
  riskPath: false,
  hunks: [{ id: "H-1", file: "src/a.ts", start: 1, end: 5 }],
};

export const finding: Finding = {
  id: "F-0001",
  fingerprint: "3f786850e387550fdab836ed7e6dc881de23001b",
  severity: "P1",
  title: "Retry loop never gives up",
  file: "src/a.ts",
  lines: [1, 5],
  failureCase: "A closed socket retries forever.",
  category: "correctness",
  introduced: true,
  reportedBy: "codex-gpt-5",
  alsoReportedBy: [],
  verdict: "pending",
  verification: null,
  evidence: "",
  runId: RUN,
  round: 1,
  groupId: "G-01",
  hunkIds: ["H-1"],
  origin: "reviewer",
  history: [],
} as unknown as Finding;

export const roundSummary: RoundSummary = {
  runId: RUN,
  round: 1,
  perVendor: {},
  fixed: 0,
  overlapRate: 0,
  costUsd: 0,
  startedAt: T0,
  finishedAt: T1,
};

export const usageSample = {
  vendor: "claude" as const,
  account: "user@example.com",
  window: "5h" as const,
  utilization: 0.3,
  spendUsd: null,
  ceiling: { kind: "utilization" as const, window: "5h" as const, max: 0.6 },
  resetAt: T1,
  sampleSource: "rate_limit_event" as const,
  time: T0,
};

/** A run manager whose every method is a `vi.fn` returning sample data. */
export function fakeRunManager(): {
  [K in keyof RunManager]-?: ReturnType<typeof vi.fn>;
} & RunManager {
  const detail: FindingDetail = { finding, diff: "@@ -1 +1 @@", fixDiff: null };
  const m = {
    list: vi.fn(async () => [runState]),
    preview: vi.fn(async () => ({
      baseSha: "0123456789abcdef",
      tipSha: "89abcdef",
      diffBaseSha: "0123456789abcdef",
      groups: [fileGroup],
      changedLines: 10,
      dirty: false,
    })),
    start: vi.fn(async () => runState),
    get: vi.fn(async (id: string) => (id === RUN ? runState : null)),
    pause: vi.fn(async () => ({ ...runState, status: "paused" })),
    resume: vi.fn(async () => runState),
    cancel: vi.fn(async () => ({ ...runState, status: "cancelled" })),
    profile: vi.fn(async () => ({ ...runState, profile: "fast" })),
    assign: vi.fn(async () => runState),
    rebaseBase: vi.fn(async () => runState),
    retry: vi.fn(async () => runState),
    decide: vi.fn(async () => runState),
    push: vi.fn(async () => runState),
    groups: vi.fn(async () => [fileGroup]),
    rounds: vi.fn(async () => [roundSummary]),
    coverage: vi.fn(async () => coverageStatement),
    findings: vi.fn(async () => [finding]),
    finding: vi.fn(async (_r: string, id: string) => (id === finding.id ? detail : null)),
    waive: vi.fn(async () => ({ ...finding, verdict: "waived" })),
    answerIntent: vi.fn(async () => ({ ...finding, verdict: "confirmed" })),
    usageSamples: vi.fn(async () => [usageSample]),
    activeRunCount: vi.fn(() => 1),
    close: vi.fn(async () => {}),
  };
  return m as never;
}

export const buildState: BuildState = {
  version: 1,
  id: RUN,
  slug: "cart-total",
  projectId: "proj-1",
  boxId: null,
  container: CONTAINER,
  title: "Add a total to the cart",
  repoPath: PROJECT_ROOT,
  base: "0123456789abcdef0123456789abcdef01234567",
  branch: "build/cart-total",
  worktree: `${PROJECT_ROOT}/.worktrees/build-cart-total`,
  status: "running",
  step: "tasks",
  tasks: [{ id: "T1", status: "running", attempts: 1, commit: null }],
  escalations: [],
  placements: { singleVendor: null, plan: {}, live: [] },
  createdAt: "2026-11-23T09:00:00.000Z",
  updatedAt: "2026-11-23T09:00:00.000Z",
};

/** A build's planning record, with one Analyst call and no frozen plan. */
export const planningRecord: BuildPlanning = {
  version: 1,
  id: RUN,
  slug: "cart-total",
  projectId: "proj-1",
  boxId: null,
  container: CONTAINER,
  repoPath: PROJECT_ROOT,
  issue: null,
  calls: [
    {
      key: "plan-analyst-1",
      seat: "analyst",
      n: 1,
      status: "done",
      file: "planning/analyst-1.json",
      startedAt: "2026-11-23T09:00:00.000Z",
      finishedAt: "2026-11-23T09:05:00.000Z",
    },
  ],
  frozen: [],
  meetings: [],
  recommendation: null,
  questions: [],
  singleVendor: null,
  createdAt: "2026-11-23T09:00:00.000Z",
  updatedAt: "2026-11-23T09:05:00.000Z",
};

/** The answer to a seat call. */
export const seatAnswer: BuildSeatAnswer = {
  planning: planningRecord,
  call: planningRecord.calls[0] as BuildSeatAnswer["call"],
  answer: { title: "Add a total to the cart", size: "small" },
};

/** The answer to a freeze. */
export const freezeAnswer: BuildFreezeAnswer = {
  planning: {
    ...planningRecord,
    frozen: [
      {
        version: 1,
        file: "plans/v1.json",
        hash: "a".repeat(64),
        push: true,
        flow: "pipeline",
        frozenAt: "2026-11-23T09:10:00.000Z",
      },
    ],
  },
  frozen: {
    version: 1,
    file: "plans/v1.json",
    hash: "a".repeat(64),
    push: true,
    flow: "pipeline",
    frozenAt: "2026-11-23T09:10:00.000Z",
  },
  plan: BuildPlanSchema.parse({
    title: "Add a total to the cart",
    criteria: [{ id: "AC1", text: "The cart reports the sum of its item prices." }],
    tasks: [
      {
        id: "T1",
        title: "Cart total",
        description: "Sum the prices.",
        ownedFiles: ["src/cart.mjs"],
        criteria: ["AC1"],
      },
    ],
    commands: { test: [{ command: "node test/cart.test.mjs" }] },
    push: true,
  }),
};

/** The answer to a meeting that ended with a major objection open. */
export const meetingAnswer: BuildMeetingAnswer = {
  planning: {
    ...planningRecord,
    meetings: [{ id: "meeting-1", file: "meetings/meeting-1.json", status: "round_cap" }],
  },
  meeting: {
    version: 1,
    id: "meeting-1",
    proposer: "architect",
    members: ["critic"],
    brief: "Attack the design.",
    roundCap: 1,
    status: "round_cap",
    rounds: [
      {
        n: 1,
        proposal: "planning/architect-1.json",
        turns: [
          {
            seat: "critic",
            status: "done",
            files: ["planning/critic-1.json"],
            reply: {
              position: "object",
              summary: "The design misses the empty cart.",
              points: [
                { severity: "major", point: "No task covers an empty cart.", reason: "AC1." },
              ],
            },
            posts: [],
          },
        ],
      },
    ],
    posts: [],
    open: [
      { seat: "critic", severity: "major", point: "No task covers an empty cart.", reason: "AC1." },
    ],
    startedAt: "2026-11-23T09:06:00.000Z",
    finishedAt: "2026-11-23T09:08:00.000Z",
  },
};

/** A direct message from the Developer of T1 to the owner. */
export const directMessage: Message = {
  version: 1,
  id: "M1",
  buildId: RUN,
  from: { kind: "seat", seat: "developer", taskId: "T1" },
  to: { kind: "owner" },
  routing: "addressed",
  type: "note",
  taskId: "T1",
  milestone: null,
  paths: [],
  body: "The criteria miss an empty cart.",
  createdAt: "2026-10-28T09:00:00.000Z",
};

/** An owner post to the Developer of T1. */
export const ownerPost: Message = {
  ...directMessage,
  id: "M2",
  from: { kind: "owner" },
  to: { kind: "seat", seat: "developer", taskId: "T1" },
  body: "Keep the total in whole dollars.",
};

/** The decision that records `ownerPost`, flagged as a plan change. */
export const decision: BuildDecision = {
  version: 1,
  id: "D1",
  buildId: RUN,
  messageId: "M2",
  to: ownerPost.to,
  taskId: "T1",
  milestone: null,
  body: ownerPost.body,
  createdAt: ownerPost.createdAt,
  planChange: {
    criteria: ["AC1"],
    reason: "AC1: it asks for the exact sum.",
    reportedBy: { kind: "seat", seat: "developer", taskId: "T1" },
    messageId: "M3",
    flaggedAt: ownerPost.createdAt,
  },
};

/** A Project manager inbox with one escalation that waits for its answer. */
export const pmInbox: PmInbox = {
  buildId: RUN,
  slug: "cart-total",
  boxId: "box-1",
  items: [
    {
      id: "I1",
      kind: "escalation",
      ref: "E1",
      summary: "Escalation E1 (attempt_cap, for the project manager): Task T1 failed 4 attempts.",
      file: "escalations/E1.json",
      path: "/work/shop/.aio/builds/cart-total/escalations/E1.json",
      needsAnswer: true,
      createdAt: ownerPost.createdAt,
      deliveredAt: ownerPost.createdAt,
      answeredAt: null,
      pointer:
        "[aio-build cart-total I1] Escalation E1 (attempt_cap, for the project manager): Task T1 failed 4 attempts. Read /work/shop/.aio/builds/cart-total/escalations/E1.json",
    },
  ],
};

/** A build manager whose every method is a `vi.fn` returning sample data. */
export function fakeBuildManager(): {
  [K in keyof BuildManager]-?: ReturnType<typeof vi.fn>;
} & BuildManager {
  const m = {
    plan: vi.fn(async () => seatAnswer),
    freeze: vi.fn(async () => freezeAnswer),
    meet: vi.fn(async () => meetingAnswer),
    meetingPost: vi.fn(async () => meetingAnswer),
    meetingEnd: vi.fn(async () => meetingAnswer),
    start: vi.fn(async () => buildState),
    get: vi.fn(async (slug: string) => (slug === buildState.slug ? buildState : null)),
    planning: vi.fn(async (slug: string) =>
      slug === "in-planning" ? { ...planningRecord, slug } : null,
    ),
    pausePlanning: vi.fn(async () => ({ paused: true })),
    resumePlanning: vi.fn(async () => ({ paused: false })),
    pause: vi.fn(async () => ({ ...buildState, status: "paused" })),
    resume: vi.fn(async () => buildState),
    resolve: vi.fn(async () => buildState),
    post: vi.fn(async () => ({
      route: "agent",
      message: ownerPost,
      decision: { ...decision, planChange: null },
    })),
    messages: vi.fn(async (_slug: string, options?: { direct?: boolean }) =>
      options?.direct ? [directMessage] : [directMessage, ownerPost],
    ),
    decisions: vi.fn(async () => [decision]),
    inbox: vi.fn(async () => pmInbox),
    delivered: vi.fn(async () => {
      const { pointer: _pointer, ...item } = pmInbox.items[0]!;
      return item;
    }),
    cancel: vi.fn(async () => ({ ...buildState, status: "cancelled" })),
    delete: vi.fn(async () => ({
      ...buildState,
      status: "cancelled",
      deletedAt: buildState.updatedAt,
    })),
    noteSession: vi.fn(async () => {}),
    activeCount: vi.fn(() => 0),
    liveBuild: vi.fn(() => false),
    close: vi.fn(async () => {}),
  };
  return m as never;
}

export function newHub(): EventHub {
  return new EventHub({ source: `engine:${CONTAINER}`, streamId: "stream-1" });
}

export function newBroker(hub: EventHub, now?: () => Date): EngineLeaseBroker {
  return new EngineLeaseBroker({ log: silentLogger, now, tickMs: 60_000 });
}

/** Builds the engine app on a fake core and listens on a free loopback port. */
export async function listenEngine(overrides: { hub?: EventHub; leases?: EngineLeaseBroker } = {}) {
  const { buildEngineApp } = await import("../../src/api/server.js");
  const hub = overrides.hub ?? newHub();
  const leases = overrides.leases ?? newBroker(hub);
  const app = await buildEngineApp({
    token: TOKEN,
    container: CONTAINER,
    projectRoot: PROJECT_ROOT,
    engineVersion: "1.0.0-dev",
    expectedVersion: "1.0.0-dev",
    hub,
    leases,
    log: silentLogger,
    runs: fakeRunManager(),
    builds: fakeBuildManager(),
    repos: {
      list: async () => [],
      listFolder: async (folder) => ({ folder, repos: [] }),
      refs: async () => ({}) as never,
    },
    ports: { list: () => [] },
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { app, hub, leases, port, base: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}` };
}
