import { describe, expect, expectTypeOf, it } from "vitest";
import {
  ApiErrorCodeSchema,
  ApiErrorSchema,
  EngineHealthSchema,
  type RouteDef,
  type RouteOf,
  buildPath,
  engineRoutes,
  pathParamNames,
  pathParamsSchema,
  routes,
  serverRoutes,
  RunStateSchema,
  StopReasonSchema,
  belowVerifyFloor,
} from "../src/index.js";
import { RUN, box, runRequest } from "./fixtures.js";

describe("route catalog", () => {
  it("has no two routes with one method and path in the same API", () => {
    for (const table of [serverRoutes, engineRoutes]) {
      const seen = new Set<string>();
      for (const route of Object.values(table)) {
        const key = `${route.method} ${route.path}`;
        expect(seen.has(key), key).toBe(false);
        seen.add(key);
      }
    }
  });

  it("covers every API area the plan and the review list", () => {
    const keys = Object.keys(routes);
    const areas = [
      "auth.",
      "projects.",
      "boxes.",
      "terminals.",
      "jobs.",
      "conversations.",
      "models.",
      "image.",
      "updates.",
      "stats.",
      "setup.",
      "settings.",
      "prompts.",
      "sshRemotes.",
      "globalMounts.",
      "secrets.",
      "import.",
      "fs.",
      "runs.",
      "findings.",
      "usage.",
      "notifications.",
      "events.",
      "engine.repos.",
      "engine.runs.",
      "engine.builds.",
      "engine.findings.",
      "engine.usage.",
      "engine.ports",
      "engine.proxy",
      "engine.health",
      "engine.events",
    ];
    for (const area of areas)
      expect(
        keys.some((k) => k.startsWith(area)),
        area,
      ).toBe(true);
    for (const action of [
      "create",
      "start",
      "stop",
      "restart",
      "remove",
      "purge",
      "move",
      "relink",
      "convertToWorktree",
      "convertToWorktree.plan",
      "attachCommand",
      "sideSessions.start",
      "sideSessions.stop",
      "platform",
    ]) {
      expect(keys, action).toContain(`boxes.${action}`);
    }
    for (const action of [
      "create",
      "pause",
      "resume",
      "cancel",
      "profile",
      "assign",
      "rebaseBase",
      "retry",
      "decide",
    ]) {
      expect(keys, action).toContain(`engine.runs.${action}`);
    }
    expect(keys).not.toContain("engine.leases.respond");
    expect(keys).toContain("sshRemotes.reconnect");
    expect(keys).toContain("projects.repos.list");
    expect(keys).toContain("projects.repos.refs");
  });

  it("serves the engine's repository bodies unchanged through the server", () => {
    expect(serverRoutes["projects.repos.list"].response).toBe(
      engineRoutes["engine.repos.list"].response,
    );
    expect(serverRoutes["projects.repos.refs"].response).toBe(
      engineRoutes["engine.repos.refs"].response,
    );
    expect(serverRoutes["projects.repos.refs"].query).toBe(engineRoutes["engine.repos.refs"].query);
  });

  it("keeps every server path under /api/v1 and requires auth except for health", () => {
    for (const [key, route] of Object.entries(serverRoutes)) {
      expect(route.path.startsWith("/api/v1/") || route.path === "/api/v1", key).toBe(true);
      expect(route.auth, key).toBe(key !== "health");
    }
  });

  it("keeps a token out of every WebSocket route's query", () => {
    for (const [key, route] of Object.entries(routes)) {
      if (route.kind !== "ws") continue;
      const query = route.query as {
        safeParse(v: unknown): { success: boolean; data?: Record<string, unknown> };
      };
      expect(query, key).toBeDefined();
      const sample =
        key === "terminals.open" ? { kind: "session", boxId: "b", token: "t" } : { token: "t" };
      const parsed = query.safeParse(sample);
      expect(parsed.success, key).toBe(true);
      expect(parsed.data, key).not.toHaveProperty("token");
    }
  });

  it("returns a job with status 202 for creation and conversion", () => {
    for (const key of ["boxes.create", "boxes.convertToWorktree", "image.build"] as const) {
      expect(serverRoutes[key].status, key).toBe(202);
    }
  });

  it("only lists known error codes", () => {
    for (const [key, route] of Object.entries(routes)) {
      for (const code of (route as RouteDef).errors ?? [])
        expect(ApiErrorCodeSchema.safeParse(code).success, `${key} ${code}`).toBe(true);
    }
    expect(ApiErrorSchema.safeParse({ error: { code: "teapot", message: "x" } }).success).toBe(
      false,
    );
  });

  it("has codes for a failed authentication and an unexpected failure", () => {
    for (const code of ["unauthorized", "internal"]) {
      expect(ApiErrorCodeSchema.safeParse(code).success, code).toBe(true);
    }
  });

  it("reports whether the engine version matches on the engine's health route", () => {
    const health = {
      version: "1.0.0",
      uptimeS: 12,
      engineVersion: "1.0.0",
      container: "aio-agent-proj-example-app-1a2b3c4d",
      projectRoot: "/home/user/src/example-app",
      streamId: "S1",
    };
    expect(EngineHealthSchema.safeParse(health).success).toBe(false);
    expect(EngineHealthSchema.parse({ ...health, versionMatches: false }).versionMatches).toBe(
      false,
    );
  });
});

describe("request schemas", () => {
  it("validates run bodies, with the run id on the engine only", () => {
    expect(routes["runs.create"].body.parse(runRequest).roundCap).toBe(2);
    expect(routes["engine.runs.create"].body.safeParse(runRequest).success).toBe(false);
    expect(routes["engine.runs.create"].body.parse({ ...runRequest, runId: RUN }).runId).toBe(RUN);
    expect(routes["runs.assign"].body.safeParse({ role: "reviewer", vendors: [] }).success).toBe(
      false,
    );
    expect(
      routes["runs.assign"].body.parse({ role: "reviewer", vendors: ["codex", "copilot"] }).vendors,
    ).toHaveLength(2);
  });

  it("requires a layout on box creation and applies the other defaults", () => {
    const body = routes["boxes.create"].body;
    expect(body.safeParse({ targetDir: "/x" }).success).toBe(false);
    expect(body.parse({ targetDir: "/x", layout: "auto" })).toMatchObject({
      platform: "claude",
      conversation: { mode: "new" },
      rememberLayout: false,
      force: false,
    });
  });

  it("enforces the platform and layout rules on box creation", () => {
    const body = routes["boxes.create"].body;
    expect(
      body.safeParse({
        targetDir: "/x",
        layout: "root",
        platform: "codex",
        model: "m",
        effort: "minimal",
      }).success,
    ).toBe(true);
    expect(body.safeParse({ targetDir: "/x", layout: "root", effort: "minimal" }).success).toBe(
      false,
    );
    expect(
      body.safeParse({
        targetDir: "/x",
        layout: "root",
        platform: "copilot",
        conversation: { mode: "adopt", sessionUuid: "0b9f2a7e-4c1d-4e8a-9f3b-2d6c8e1a5b70" },
      }).success,
    ).toBe(false);
    expect(body.safeParse({ targetDir: "/x", layout: "root", platform: "codex" }).success).toBe(
      true,
    );
    expect(body.safeParse({ targetDir: "/x", layout: "worktree" }).success).toBe(false);
    expect(
      body.safeParse({ targetDir: "/x", layout: "worktree", conversationName: "Fix login" })
        .success,
    ).toBe(true);
  });

  it("checks terminal and attach-command targets", () => {
    const terminal = routes["terminals.open"].query;
    expect(terminal.safeParse({ kind: "session" }).success).toBe(false);
    expect(terminal.safeParse({ kind: "side", boxId: "b" }).success).toBe(false);
    expect(terminal.safeParse({ kind: "session", boxId: "b", platform: "codex" }).success).toBe(
      false,
    );
    expect(terminal.safeParse({ kind: "shell" }).success).toBe(false);
    expect(terminal.parse({ kind: "shell", projectId: "p", cols: "120" })).toMatchObject({
      cols: 120,
      rows: 24,
    });
    const attach = routes["boxes.attachCommand"].query;
    expect(attach.safeParse({ kind: "side" }).success).toBe(false);
    expect(attach.safeParse({ kind: "side", platform: "codex" }).success).toBe(true);
  });

  it("rejects server-owned fields in a settings patch", () => {
    const body = routes["settings.patch"].body;
    expect(body.safeParse({ serverPort: 1 }).success).toBe(false);
    expect(body.safeParse({ engineImage: "aio-agent" }).success).toBe(true);
  });

  it("parses query booleans as strings", () => {
    expect(routes["boxes.remove"].query.parse({}).removeWorktree).toBe(false);
    expect(routes["boxes.remove"].query.parse({ removeWorktree: "true" }).removeWorktree).toBe(
      true,
    );
    expect(routes["boxes.remove"].query.safeParse({ removeWorktree: "yes" }).success).toBe(false);
  });

  it("tests an unsaved SSH remote at the collection, and a saved one by name", () => {
    expect(routes["sshRemotes.test"].path).toBe("/api/v1/ssh-remotes/test");
    expect(routes["sshRemotes.test"].body.safeParse(undefined).success).toBe(false);
    expect(routes["sshRemotes.test"].body.parse({ name: "n", host: "h" }).forwards).toEqual([]);
    const saved = routes["sshRemotes.testSaved"].body;
    expect(pathParamNames(routes["sshRemotes.testSaved"].path)).toEqual(["name"]);
    expect(saved.safeParse(undefined).success).toBe(true);
    expect(saved.parse({ name: "n", host: "h" })?.forwards).toEqual([]);
  });

  it("starts a box with or without force", () => {
    const body = routes["boxes.start"].body;
    expect(body.parse(undefined)).toEqual({ force: false });
    expect(body.parse({ force: true })).toEqual({ force: true });
  });

  it("previews a purge with dryRun and reports which kind it was", () => {
    expect(routes["boxes.purge"].body.parse(undefined)).toEqual({ dryRun: false });
    expect(routes["boxes.purge"].body.parse({ dryRun: true })).toEqual({ dryRun: true });
    const result = { dryRun: true, removedRecords: ["aio-agent-x"], removedTranscriptDirs: [] };
    expect(routes["boxes.purge"].response.parse(result)).toEqual(result);
    const { dryRun: _d, ...withoutFlag } = result;
    expect(routes["boxes.purge"].response.safeParse(withoutFlag).success).toBe(false);
  });

  it("requires dryRun on an import and returns a report", () => {
    const route = routes["import.run"];
    expect(route.method).toBe("POST");
    expect(route.path).toBe("/api/v1/import");
    expect(route.body.safeParse({}).success).toBe(false);
    const report = {
      dryRun: true,
      projects: 2,
      boxes: 5,
      sshRemotes: 1,
      settingsApplied: true,
      warnings: ["Skipped the mount /srv/data on aio-agent-x: /srv/data is already mounted."],
    };
    expect(route.response.parse(report)).toEqual(report);
  });

  it("plans a worktree conversion without a body", () => {
    const route = routes["boxes.convertToWorktree.plan"];
    expect(route.path).toBe("/api/v1/boxes/:boxId/convert-to-worktree/plan");
    expect(
      route.response.parse({ report: "Would fetch 3 branches.", buildOutputBytes: 0 }),
    ).toEqual({ report: "Would fetch 3 branches.", buildOutputBytes: 0 });
    expect(route.response.safeParse({ report: "", buildOutputBytes: -1 }).success).toBe(false);
  });

  it("tells whether a box's target directory exists", () => {
    const view = {
      box,
      status: "stopped",
      container: box.container,
      tmuxSession: box.session,
      reviewState: { state: "idle" },
      stats: null,
      listeners: [],
      proxyUrls: [],
      sideSessions: [],
      targetDirExists: false,
    };
    expect(routes["boxes.get"].response.parse(view).targetDirExists).toBe(false);
    const { targetDirExists: _t, ...withoutFlag } = view;
    expect(routes["boxes.get"].response.safeParse(withoutFlag).success).toBe(false);
  });

  it("lists directories, with a null parent at the root", () => {
    const route = routes["fs.dirs"];
    expect(route.query.parse({})).toEqual({});
    const listing = { path: "/", parent: null, entries: [{ name: "home", path: "/home" }] };
    expect(route.response.parse(listing)).toEqual(listing);
  });
});

describe("path helpers", () => {
  it("builds and lists path parameters", () => {
    const path = routes["findings.get"].path;
    expect(pathParamNames(path)).toEqual(["runId", "findingId"]);
    expect(buildPath(path, { runId: "R 1", findingId: "F-0001" })).toBe(
      "/api/v1/runs/R%201/findings/F-0001",
    );
    expect(pathParamsSchema(routes["engine.proxy"].path).parse({ port: "5173" })).toEqual({
      port: "5173",
    });
    expect(() => buildPath("/a/:b" as string, {} as never)).toThrow(/Missing path parameter/);
  });

  it("refuses a value that URL parsing would resolve to another route", () => {
    for (const id of ["..", ".", ""]) {
      expect(() => buildPath("/a/:id", { id })).toThrow(/Invalid path parameter/);
    }
    expect(buildPath("/a/:id", { id: "..." })).toBe("/a/...");
    expect(buildPath("/a/:id", { id: "a.b" })).toBe("/a/a.b");
  });
});

describe("RouteOf", () => {
  it("types routes", () => {
    type Get = RouteOf<"boxes.get">;
    expectTypeOf<Get["params"]>().toEqualTypeOf<{ boxId: string }>();
    expectTypeOf<Get["method"]>().toEqualTypeOf<"GET">();
    expectTypeOf<Get["response"]["box"]["platform"]>().toEqualTypeOf<
      "claude" | "codex" | "copilot"
    >();
    expectTypeOf<Get["response"]["tmuxSession"]>().toEqualTypeOf<string>();
    type Waive = RouteOf<"engine.findings.waive">;
    expectTypeOf<Waive["params"]>().toEqualTypeOf<{ runId: string; findingId: string }>();
    expectTypeOf<Waive["body"]>().toEqualTypeOf<{ reason: string }>();
    type Answer = RouteOf<"engine.findings.answerIntent">;
    expectTypeOf<Answer["params"]>().toEqualTypeOf<{ runId: string; findingId: string }>();
    expectTypeOf<Answer["body"]>().toEqualTypeOf<{
      answer: "intended" | "not_intended";
      note?: string | undefined;
    }>();
    type Events = RouteOf<"events.stream">;
    expectTypeOf<Events["kind"]>().toEqualTypeOf<"ws">();
    expectTypeOf<
      Extract<Events["serverMessage"], { type: "hello" }>["streamId"]
    >().toEqualTypeOf<string>();
    type Stop = RouteOf<"boxes.sideSessions.stop">;
    expectTypeOf<Stop["params"]>().toEqualTypeOf<{ boxId: string; platform: string }>();
    type Create = RouteOf<"boxes.create">;
    expectTypeOf<Create["response"]["boxId"]>().toEqualTypeOf<string | null>();
  });
});

describe("the verification floor and retry", () => {
  it("takes a request without a floor and refuses an unknown floor", () => {
    const create = routes["runs.create"].body;
    expect(routes["runs.retry"].body.parse({})).toEqual({});
    expect(routes["runs.retry"].body.parse({ verifyFloor: "all" }).verifyFloor).toBe("all");
    expect(routes["runs.retry"].body.safeParse({ verifyFloor: "P0" }).success).toBe(false);
    const request = { projectId: "p", repoPath: "/r" };
    expect(create.parse(request).verifyFloor).toBe("P2");
    expect(create.parse({ ...request, depth: "thorough" }).verifyFloor).toBe("P2");
    expect(
      create.parse({ ...request, depth: "thorough", thoroughShape: "full" }).verifyFloor,
    ).toBeUndefined();
    expect(create.parse({ ...request, verifyFloor: "P2" }).verifyFloor).toBe("P2");
    expect(create.safeParse({ ...request, verifyFloor: "P0" }).success).toBe(false);
  });

  it.each([
    ["P1", undefined, false],
    ["nit", undefined, false],
    ["P1", "P1", false],
    ["P2", "P1", true],
    ["P2", "P2", false],
    ["P3", "P2", true],
    ["nit", "P3", true],
    ["nit", "nit", false],
  ] as const)("a %s finding with floor %s: below is %s", (severity, floor, want) => {
    expect(belowVerifyFloor({ severity }, floor)).toBe(want);
  });

  it("never puts an imported finding below the floor", () => {
    expect(belowVerifyFloor({ severity: "nit", origin: "pr_comment" }, "P1")).toBe(false);
    expect(belowVerifyFloor({ severity: "nit", origin: "check_run" }, "P1")).toBe(false);
  });
});

it("keeps a stored run and finding without the optional fields parsing", () => {
  const stored = routes["runs.get"].response;
  expect(stored).toBe(RunStateSchema);
  expect(StopReasonSchema.parse("clean_above_floor")).toBe("clean_above_floor");
});

describe("models.list query", () => {
  const query = routes["models.list"].query;

  it("takes an account id and refuses a path", () => {
    expect(query.safeParse({ account: "claude/work" }).success).toBe(true);
    expect(query.safeParse({ account: "claude/../../../x" }).success).toBe(false);
  });
});
