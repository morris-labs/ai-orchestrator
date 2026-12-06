// What a disprover can run: its own reproduction script in the scratch
// directory, and the repository's tests when the checkouts it reads have the
// project's dependencies. Without dependencies and setup commands, the
// prompt and the coverage statement say so instead of promising execution.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FindingInputSchema, type Finding, type Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import type { AdapterRequest, VendorAdapter } from "../../src/core.js";
import { verifyPending } from "../../src/state/steps.js";
import { makeRun } from "./harness.js";
import { buildSampleRepo } from "./scenario.js";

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

/** A disprover that records each request and confirms by reading. */
function disprover(requests: AdapterRequest[]): VendorAdapter {
  return {
    vendor: "claude" as Vendor,
    verify: async (request: AdapterRequest) => {
      requests.push(request);
      return {
        output: {
          verdict: "confirmed",
          verification: "code-reading",
          evidence: "cart.py:2 sums lines[:-1].",
          presentAtBase: false,
          script: null,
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

async function verify(repo?: string, tests: string[] = [], setup: string[] = []) {
  const requests: AdapterRequest[] = [];
  const { ctx } = await makeRun({
    adapters: { claude: disprover(requests) },
    request: { thoroughShape: "lean", singleVendor: "claude" },
    ...(repo ? { repo } : {}),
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
  return { ctx, requests };
}

describe("a disprover's environment", () => {
  it("may run its own script in the scratch directory with a script interpreter", async () => {
    const { requests } = await verify();
    const request = requests[0];
    expect(request?.scratchDir).toBeDefined();
    expect(request?.shellCommands).toContain(`node ${request?.scratchDir}/*`);
    expect(request?.shellCommands).toContain(`python3 ${request?.scratchDir}/*`);
  });

  it("says, with no dependencies and no setup, that nothing can run the repository's packages", async () => {
    const { ctx, requests } = await verify(undefined, ["pnpm test"]);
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
    const { requests } = await verify(repo, ["pnpm test"]);
    const request = requests[0];
    expect(existsSync(join(request?.repoPath ?? "", "node_modules", "dep", "index.js"))).toBe(true);
    expect(request?.shellCommands).toEqual(expect.arrayContaining(["pnpm test", "pnpm test *"]));
    expect(request?.prompt).toContain("`pnpm test`");
    expect(request?.prompt).not.toMatch(/no setup commands/);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toBe(
      "",
    );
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
    );
    const request = requests[0];
    expect(existsSync(join(request?.repoPath ?? "", "node_modules", "dep", "index.js"))).toBe(true);
    expect(request?.shellCommands).toContain("pnpm test");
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
