// What a disprover can run: its own reproduction script in the scratch
// directory, and the repository's tests when the checkouts it reads have the
// project's dependencies. Without dependencies and setup commands, the
// prompt and the coverage statement say so instead of promising execution.
//
// Each case runs as the engine's user and, with review isolation on, as the
// review user through a fake sudo (`test/verify/review-user-fixture.ts`).
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FindingInputSchema, type Finding, type Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { DEFAULT_TURN_CAPS, type AdapterRequest, type VendorAdapter } from "../../src/core.js";
import { disposeCheckouts, verifyPending } from "../../src/state/steps.js";
import { tempDir } from "../tmp.js";
import { reviewUserFixture, type ReviewUserFixture } from "../verify/review-user-fixture.js";
import { makeRun } from "./harness.js";
import { buildSampleRepo } from "./scenario.js";

type Mode = "engine" | "review user";

function finding(runId: string): Finding {
  return FindingInputSchema.parse({
    id: "F-0001",
    fingerprint: "F-0001",
    severity: "P2",
    severityFields: { impact: "wrong_result", reach: "ordinary_sequence", kind: "product_bug" },
    title: "Totals drop the last line",
    file: "shop/cart.py",
    lines: [1, 2],
    failureCase: "A cart of two lines totals the first line only.",
    category: "logic",
    introduced: true,
    reportedBy: "codex-gpt",
    verdict: "pending",
    runId,
    round: 1,
    groupId: "G01",
    origin: "reviewer",
  });
}

/**
 * A disprover that records each request and confirms by reading. Asked again
 * in its session, it returns a script that reproduces the flaw.
 */
function disprover(requests: AdapterRequest[]): VendorAdapter {
  return {
    vendor: "claude" as Vendor,
    verify: async (request: AdapterRequest & { sessionId?: string }) => {
      requests.push(request);
      return {
        output: {
          verdict: "confirmed",
          verification: request.sessionId ? "script" : "code-reading",
          evidence: "cart.py:2 sums lines[:-1].",
          presentAtBase: false,
          script: request.sessionId
            ? { path: "repro.sh", interpreter: "sh", content: "exit 1\n", runsCode: true }
            : null,
        },
        model: "claude",
        sessionId: "s",
        tokens: { in: 1, out: 1 },
        usage: [],
        premiumRequests: 0,
        costEstimate: 0,
      };
    },
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

async function verify(
  repo?: string,
  tests: string[] = [],
  setup: string[] = [],
  mode: Mode = "engine",
  fixture: ReviewUserFixture | null = mode === "review user" ? reviewUserFixture() : null,
  requests: AdapterRequest[] = [],
) {
  const { ctx } = await makeRun({
    adapters: { claude: disprover(requests) },
    request: { thoroughShape: "lean", singleVendor: "claude" },
    ...(repo ? { repo } : {}),
    ...(fixture
      ? { deps: { reviewIsolation: { runner: fixture.runner(), paths: fixture.paths } } }
      : {}),
  });
  ctx.policy = {
    ...ctx.policy,
    tests: tests.map((command) => ({ command })),
    setup: setup.map((command) => ({ command })),
  };
  ctx.state.round = 1;
  ctx.findings = [finding(ctx.state.id)];
  await ctx.store.saveGroups([], 1);
  await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
  return { ctx, requests, fixture };
}

describe("a disprover's turn cap", () => {
  it("is the engine's default for the role unless the policy sets one", async () => {
    const { requests } = await verify();
    expect(requests[0]?.maxTurns).toBe(DEFAULT_TURN_CAPS.disprover);

    const capped: AdapterRequest[] = [];
    const { ctx } = await makeRun({
      adapters: { claude: disprover(capped) },
      request: { thoroughShape: "lean", singleVendor: "claude" },
    });
    ctx.policy = { ...ctx.policy, calls: { timeoutMinutes: {}, maxTurns: { disprover: 12 } } };
    ctx.state.round = 1;
    ctx.findings = [finding(ctx.state.id)];
    await ctx.store.saveGroups([], 1);
    await verifyPending(ctx, ctx.store.roundFile(1, "verify"));
    expect(capped[0]?.maxTurns).toBe(12);
  });
});

describe.each<Mode>(["engine", "review user"])("a disprover's environment as the %s", (mode) => {
  it("may run its own script in the scratch directory with a script interpreter", async () => {
    const { requests } = await verify(undefined, [], [], mode);
    const request = requests[0];
    expect(request?.scratchDir).toBeDefined();
    expect(request?.shellCommands).toContain(`node ${request?.scratchDir}/*`);
    expect(request?.shellCommands).toContain(`python3 ${request?.scratchDir}/*`);
    expect(request?.readDirs).toBeUndefined();
  });

  it("says, with no dependencies and no setup, that nothing can run the repository's packages", async () => {
    const { ctx, requests } = await verify(undefined, ["pnpm test"], [], mode);
    expect(requests[0]?.prompt).toMatch(/no setup commands/);
    expect(requests[0]?.shellCommands).not.toContain("pnpm test");
    expect(await ctx.store.readJson(ctx.store.roundFile(1, "script-environment"))).toMatchObject({
      kind: "none",
    });
  });

  it("links the dependencies into the checkout it reads and lets it run the tests", async () => {
    const repo = buildSampleRepo();
    mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    appendFileSync(join(repo, ".git", "info", "exclude"), "\nnode_modules/\n");
    const { requests } = await verify(repo, ["pnpm test"], [], mode);
    const request = requests[0];
    expect(existsSync(join(request?.repoPath ?? "", "node_modules", "dep", "index.js"))).toBe(true);
    expect(request?.shellCommands).toEqual(expect.arrayContaining(["pnpm test", "pnpm test *"]));
    // The link points outside the checkout, so the call may read its target.
    expect(request?.readDirs).toEqual([join(repo, "node_modules")]);
    expect(request?.prompt).toContain("`pnpm test`");
    expect(request?.prompt).not.toMatch(/no setup commands/);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toBe(
      "",
    );
  });

  it("asks once, in the same session and with the same tools, for the script it didn't return", async () => {
    const repo = buildSampleRepo();
    mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    appendFileSync(join(repo, ".git", "info", "exclude"), "\nnode_modules/\n");
    const { ctx, requests } = await verify(repo, ["pnpm test"], [], mode);
    expect(requests).toHaveLength(2);
    const [first, again] = requests as [
      AdapterRequest & { sessionId?: string },
      AdapterRequest & { sessionId?: string },
    ];
    expect(first.sessionId).toBeUndefined();
    expect(again.sessionId).toBe("s");
    expect(again.prompt).toMatch(/Your answer has no script/);
    for (const field of ["repoPath", "scratchDir", "shellCommands", "readDirs", "toolPolicy"]) {
      expect(again[field as keyof AdapterRequest]).toEqual(first[field as keyof AdapterRequest]);
    }
    // The script from the follow-up decides: the engine reran it.
    expect(ctx.findings[0]).toMatchObject({ verdict: "confirmed", evidenceKind: "executed" });
  });

  it("doesn't ask for a script when the checkouts can't run the code", async () => {
    const { requests } = await verify(undefined, [], [], mode);
    expect(requests).toHaveLength(1);
  });

  it("keeps the tip's dependencies when the setup fails only in the base checkout", async () => {
    const repo = buildSampleRepo();
    appendFileSync(join(repo, ".git", "info", "exclude"), "\nnode_modules/\n");
    // Only the tip has the docs/reports.md file, so the setup fails at the base.
    const { ctx, requests } = await verify(
      repo,
      ["pnpm test"],
      [
        "test -f docs/reports.md && mkdir -p node_modules/dep && echo 1 > node_modules/dep/index.js",
      ],
      mode,
    );
    const request = requests[0];
    expect(existsSync(join(request?.repoPath ?? "", "node_modules", "dep", "index.js"))).toBe(true);
    expect(request?.shellCommands).toContain("pnpm test");
    // Only the tip's prepared dependencies exist, and the call may read them.
    expect(request?.readDirs).toHaveLength(1);
    expect(request?.readDirs?.[0]).toMatch(/prepared-tip\/node_modules$/);
    expect(request?.prompt).not.toMatch(/the checkouts have no installed dependencies/i);
    expect(request?.prompt).toMatch(/base checkout has no installed dependencies/);
    const record = await ctx.store.readJson<Record<string, unknown>>(
      ctx.store.roundFile(1, "script-environment"),
    );
    expect(record).toMatchObject({ kind: "setup" });
    expect(record?.baseSetupFailed).toMatch(/base checkout/);
    expect(record?.setupFailed).toBeUndefined();
  });
});

describe("a disprover's environment as the review user, on the review volume", () => {
  /** A repository whose ignored `node_modules` can run the code, so the disprover is asked for a script. */
  function withDependencies(): string {
    const repo = buildSampleRepo();
    mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    appendFileSync(join(repo, ".git", "info", "exclude"), "\nnode_modules/\n");
    return repo;
  }

  it("names the scratch folder on the volume and keeps a copy of its script in the run record", async () => {
    const { ctx, requests, fixture } = await verify(
      withDependencies(),
      ["pnpm test"],
      [],
      "review user",
    );
    const scratch = join(fixture?.root ?? "", "runs", ctx.state.id, "scratch", "F-0001");
    expect(requests[0]?.scratchDir).toBe(scratch);
    expect(requests[0]?.prompt).toContain(scratch);
    expect(requests[1]?.prompt).toContain(scratch);
    expect(ctx.findings[0]).toMatchObject({ verdict: "confirmed", evidenceKind: "executed" });
    // The engine reran the script in a review-user clone, through the launcher.
    const modes = fixture?.invocations().map((a) => a[0]) ?? [];
    expect(modes).toEqual(expect.arrayContaining(["probe", "clone", "call", "cleanup"]));
    expect(readFileSync(join(ctx.store.scratchDir("F-0001"), "repro.sh"), "utf8")).toBe("exit 1\n");
  });

  it("runs the setup commands in a review-user clone that the disprover's call may read", async () => {
    const { ctx, requests, fixture } = await verify(
      withDependencies(),
      ["pnpm test"],
      ["mkdir -p node_modules/dep && echo 1 > node_modules/dep/index.js"],
      "review user",
    );
    const prepared = join(fixture?.root ?? "", "runs", ctx.state.id, "checkouts", "prepared-tip");
    expect(requests[0]?.readDirs).toContain(join(prepared, "node_modules"));
    expect(existsSync(join(prepared, "node_modules", "dep", "index.js"))).toBe(true);
  });

  it("removes the run's checkouts on the volume with the others, and the whole folder at the end", async () => {
    const { ctx, fixture } = await verify(
      withDependencies(),
      ["pnpm test"],
      ["mkdir -p node_modules/dep && echo 1 > node_modules/dep/index.js"],
      "review user",
    );
    const runDir = join(fixture?.root ?? "", "runs", ctx.state.id);
    await disposeCheckouts(ctx);
    expect(existsSync(join(runDir, "checkouts"))).toBe(false);
    expect(existsSync(join(runDir, "scratch", "F-0001"))).toBe(true);
    await disposeCheckouts(ctx, { final: true });
    expect(existsSync(runDir)).toBe(false);
    expect(fixture?.invocations()).toContainEqual(["cleanup", runDir]);
  });

  it("refuses the run, and never runs a script as the engine's user, when the launcher refuses", async () => {
    const fixture = reviewUserFixture({ refuse: true });
    const requests: AdapterRequest[] = [];
    const marker = join(tempDir("refused-setup-"), "ran");
    const error = await verify(
      withDependencies(),
      ["pnpm test"],
      [`: > '${marker}'`],
      "review user",
      fixture,
      requests,
    ).catch((e: unknown) => e);
    // No disprover was asked for a script, and no setup command ran.
    expect(requests).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    expect(fixture.invocations().map((a) => a[0])).toEqual(["probe"]);
    expect((error as Error).message).toMatch(/review launcher/);
  });
});
