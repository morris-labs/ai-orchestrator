// What a file group reviewer can read beyond the change: the project's
// installed dependencies, linked into the checkout it reviews, so it can
// check how a library that the change relies on behaves.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FileGroup, Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { ReviewOutputSchema, type AdapterRequest, type VendorAdapter } from "../../src/core.js";
import { runFind } from "../../src/state/steps.js";
import { makeRun } from "./harness.js";
import { buildSampleRepo } from "./scenario.js";
import { findingsInPrompt, isBriefCall, isConversionCall, reviewText } from "./brief-reviewer.js";

const group: FileGroup = {
  id: "G01",
  files: ["shop/cart.py"],
  kind: "major",
  changedLines: 20,
  riskPath: false,
  hunks: [{ id: "G01-H01", file: "shop/cart.py", start: 1, end: 5 }],
  tier: "large",
  tierReason: "The run uses the large tier.",
};

/** A reviewer that records each request; its first pass finds a P3, then nothing. */
function reviewer(requests: AdapterRequest[]): VendorAdapter {
  const call = (continued: boolean) => async (request: AdapterRequest) => {
    // The links must exist while the call runs.
    requests.push({
      ...request,
      linked: existsSync(join(request.repoPath, "node_modules", "dep", "index.js")),
    } as AdapterRequest);
    const findings = continued
      ? []
      : [
          {
            title: "Totals drop the last line",
            file: "shop/cart.py",
            lines: [1, 2],
            failure_case: "A cart of two lines totals the first line only.",
            category: "logic",
            introduced: true,
            impact: "wrong_result",
            reach: "unusual_input_or_timing",
            kind: "product_bug",
          },
        ];
    // A Claude reviewer answers the brief in prose, then a call turns it into findings.
    const output = isConversionCall(request)
      ? ReviewOutputSchema.parse({ findings: findingsInPrompt(request.prompt) })
      : isBriefCall(request)
        ? reviewText(findings)
        : ReviewOutputSchema.parse({
            findings,
            ledger: [{ hunkId: "G01-H01", verdict: "findings", reason: "", areas: ["logic"] }],
          });
    return {
      output,
      model: "claude",
      sessionId: "session",
      tokens: { in: 1, out: 1 },
      usage: [],
      premiumRequests: 0,
      costEstimate: 0,
    };
  };
  return {
    vendor: "claude" as Vendor,
    review: call(false),
    continueReview: call(true),
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

async function find(repo?: string) {
  const requests: AdapterRequest[] = [];
  const { ctx } = await makeRun({
    adapters: { claude: reviewer(requests) },
    request: { depth: "thorough", singleVendor: "claude", continuationCap: 1 },
    ...(repo ? { repo } : {}),
  });
  ctx.state.round = 1;
  ctx.state.roles.reviewer = ["claude"];
  await runFind(ctx, [group]);
  return requests;
}

function repoWithDependencies(): string {
  const repo = buildSampleRepo();
  mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(repo, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  appendFileSync(join(repo, ".git", "info", "exclude"), "\nnode_modules/\n");
  return repo;
}

describe("a file group reviewer's dependencies", () => {
  it("are linked into the checkout it reads, for every call of its session", async () => {
    const repo = repoWithDependencies();
    const all = await find(repo);
    // The call that turns the review into findings reads no code.
    const requests = all.filter((r) => !isConversionCall(r));
    expect(all.length).toBeGreaterThan(requests.length);
    expect(requests.length).toBeGreaterThanOrEqual(1);
    for (const request of requests) {
      expect((request as AdapterRequest & { linked: boolean }).linked).toBe(true);
      // The link points outside the checkout, so the call may read its target.
      expect(request.readDirs).toEqual([join(repo, "node_modules")]);
    }
    expect(requests[0]?.prompt).toMatch(/installed dependencies \(`node_modules`\)/);
    // The read-only policy denies `cd` and `find` pipelines, so the prompt
    // sends library reads to the file tools, as its shared tool rule does.
    expect(requests[0]?.prompt).toMatch(
      /read the library's source there[^\n]*Read, Grep, and Glob tools/,
    );
  });

  it("are left out, with no promise in the prompt, when the checkout under review has none", async () => {
    const requests = await find();
    expect(requests[0]?.readDirs).toBeUndefined();
    expect(requests[0]?.prompt).not.toMatch(/installed dependencies/);
  });
});
