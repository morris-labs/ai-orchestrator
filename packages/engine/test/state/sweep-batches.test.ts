// The pattern sweep in batches: one sweeper call per batch of at most four
// patterns, one merge of every batch's findings, and resume by call key.
import type { Severity, Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { ReviewOutputSchema, type VendorAdapter } from "../../src/core.js";
import { RunController } from "../../src/state/controller.js";
import {
  mergeInto,
  runSweep,
  sweepBatches,
  toCandidates,
  type MergeOutput,
} from "../../src/state/steps.js";
import { contextOf, makeRun } from "./harness.js";

/** What a sweeper answers for one prompt. */
type Answer = (prompt: string) => unknown[];

/** A sweeper that records each prompt and answers with `answer`. */
function sweeper(prompts: string[], answer: Answer = () => []): VendorAdapter {
  return {
    vendor: "codex" as Vendor,
    sweep: async (request: { prompt: string; model?: string }) => {
      prompts.push(request.prompt);
      return {
        output: { findings: answer(request.prompt) },
        model: request.model ?? "codex",
        sessionId: null,
        tokens: { in: 1, out: 1 },
        usage: [],
        premiumRequests: 0,
        costEstimate: 0,
      };
    },
    detectLimit: () => null,
  } as unknown as VendorAdapter;
}

/** The pattern ids a sweep prompt lists, in order. */
function patternIds(prompt: string): string[] {
  return [...prompt.matchAll(/^- (F-\d+) /gm)].map((m) => m[1] as string);
}

/** Another instance that a sweeper reports, as a sweeper sends it. */
function instance(title: string, line: number) {
  return {
    severity: "P2",
    title,
    file: "shop/orders.py",
    lines: [line, line + 1],
    failure_case: "An order total skips the refund.",
    category: "correctness",
    introduced: true,
    verdict: "pending",
  };
}

/**
 * A round with `count` confirmed P3 product bugs, each a pattern, and a
 * sweeper only on Codex.
 */
async function sweepRun(count: number, answer?: Answer) {
  const prompts: string[] = [];
  const harness = await makeRun({ adapters: { codex: sweeper(prompts, answer) } });
  const { ctx } = harness;
  ctx.state.round = 1;
  ctx.state.roles.reviewer = ["codex"];
  const raws = Array.from({ length: count }, (_, i) => ({
    finding: ReviewOutputSchema.parse({
      findings: [
        {
          title: `Pattern number ${i + 1} drops input ${"abcdefghijklmn"[i]}`,
          file: `shop/module${i + 1}.py`,
          lines: [i * 10 + 1, i * 10 + 2],
          failure_case: `Case ${i + 1} fails.`,
          category: "correctness",
          introduced: true,
          impact: "wrong_result",
          reach: "unusual_input_or_timing",
          kind: "product_bug",
        },
      ],
    }).findings[0]!,
    vendor: "claude" as const,
    model: "claude",
    groupId: null,
  }));
  await mergeInto(ctx, await toCandidates(ctx, raws, "reviewer", []), "merge");
  for (const f of ctx.findings) {
    await ctx.setVerdict(
      f,
      "confirmed",
      { kind: "agent", vendor: "codex", role: "disprover" },
      "Seen.",
    );
  }
  const sweepKeys = () =>
    (ctx.state.tasks ?? []).filter((t) => t.role === "sweeper").map((t) => t.key);
  return { ...harness, prompts, sweepKeys };
}

describe("sweepBatches", () => {
  const pattern = (id: string, severity: Severity = "P3") => ({ id, severity });
  const ids = (batches: Array<Array<{ id: string }>>) => batches.map((b) => b.map((p) => p.id));

  it("makes batches that differ in size by one at most", () => {
    const sizes = (n: number) =>
      sweepBatches(Array.from({ length: n }, (_, i) => pattern(`F-${1000 + i}`))).map(
        (b) => b.length,
      );
    expect(sizes(4)).toEqual([4]);
    expect(sizes(5)).toEqual([3, 2]);
    expect(sizes(9)).toEqual([3, 3, 3]);
    expect(sizes(14)).toEqual([4, 4, 3, 3]);
  });

  it("orders the patterns by severity, then by finding id", () => {
    const batches = sweepBatches([
      pattern("F-0001"),
      pattern("F-0002", "P1"),
      pattern("F-0003"),
      pattern("F-0004", "P2"),
      pattern("F-0005", "P1"),
    ]);
    expect(ids(batches)).toEqual([
      ["F-0002", "F-0005", "F-0004"],
      ["F-0001", "F-0003"],
    ]);
  });
});

describe("the sweep in batches", () => {
  it("sends 9 patterns in 3 calls of 3, in id order", async () => {
    const { ctx, prompts, sweepKeys } = await sweepRun(9);
    await runSweep(ctx, []);
    expect(prompts.map(patternIds).sort()).toEqual([
      ["F-0001", "F-0002", "F-0003"],
      ["F-0004", "F-0005", "F-0006"],
      ["F-0007", "F-0008", "F-0009"],
    ]);
    expect(sweepKeys().sort()).toEqual(["sweep-1", "sweep-2", "sweep-3"]);
  });

  it("sends 4 patterns in one call under the key `sweep`", async () => {
    const { ctx, prompts, sweepKeys } = await sweepRun(4);
    await runSweep(ctx, []);
    expect(prompts.map(patternIds)).toEqual([["F-0001", "F-0002", "F-0003", "F-0004"]]);
    expect(sweepKeys()).toEqual(["sweep"]);
  });

  it("merges every batch's findings once, so an instance two batches report is one finding", async () => {
    const { ctx, prompts } = await sweepRun(5, (prompt) =>
      patternIds(prompt).includes("F-0001")
        ? [instance("Refund total skips the fee", 40), instance("Order export drops tax", 80)]
        : [instance("Refund total skips the fee", 40)],
    );
    const out = (await runSweep(ctx, [])) as MergeOutput;
    expect(prompts).toHaveLength(2);
    expect(out.created).toHaveLength(2);
    expect(out.duplicates).toHaveLength(1);
    expect(out.raisedByVendor).toEqual({ codex: 3 });
    const titles = ctx.findings.filter((f) => f.origin === "sweep").map((f) => f.title);
    expect(titles.sort()).toEqual(["Order export drops tax", "Refund total skips the fee"]);
    expect(await ctx.store.readJson(ctx.store.roundFile(1, "sweep"))).toEqual(out);
  });

  it("keeps the other batches' findings when one batch's call fails, and says so", async () => {
    const { ctx } = await sweepRun(9, (prompt) => {
      const ids = patternIds(prompt);
      if (ids.includes("F-0004")) throw new Error("The sweeper broke.");
      return ids.includes("F-0001")
        ? [instance("Refund total skips the fee", 40)]
        : [instance("Order export drops tax", 80)];
    });
    const out = (await runSweep(ctx, [])) as MergeOutput;
    expect(out.created).toHaveLength(2);
    const titles = ctx.findings.filter((f) => f.origin === "sweep").map((f) => f.title);
    expect(titles.sort()).toEqual(["Order export drops tax", "Refund total skips the fee"]);
    expect(ctx.state.notices?.join(" ")).toContain(
      "A sweep call failed, so the sweep didn't search for 3 patterns: F-0004, F-0005, F-0006.",
    );
  });

  it("replays every batch's saved answer when the stage resumes", async () => {
    const { ctx, deps, repo, prompts } = await sweepRun(9, (prompt) =>
      patternIds(prompt).includes("F-0001") ? [instance("Refund total skips the fee", 40)] : [],
    );
    await ctx.persist();
    // The engine stops after every call answered, before the stage file.
    const writeJson = ctx.store.writeJson.bind(ctx.store);
    ctx.store.writeJson = (name, value) =>
      name === ctx.store.roundFile(1, "sweep")
        ? Promise.reject(new Error("engine stopped"))
        : writeJson(name, value);
    await expect(runSweep(ctx, [])).rejects.toThrow("engine stopped");
    expect(prompts).toHaveLength(3);

    const reloaded = contextOf(await RunController.load(ctx.state.id, { projectRoot: repo }, deps));
    const out = (await runSweep(reloaded, [])) as MergeOutput;
    expect(prompts).toHaveLength(3);
    expect(out.created).toHaveLength(1);
    expect(reloaded.findings.filter((f) => f.origin === "sweep")).toHaveLength(1);
  });

  it("replays a sweep that an older engine saved as one call under the key `sweep`", async () => {
    const { ctx, prompts } = await sweepRun(9, () => [instance("Refund total skips the fee", 40)]);
    // The older engine's single call, for every pattern, answered before it stopped.
    await ctx.callAgent({
      key: "sweep",
      role: "sweeper",
      vendor: "codex",
      method: "sweep",
      request: {
        prompt: "Every pattern.",
        repoPath: ctx.state.request.repoPath,
        toolPolicy: "read-only",
      },
      groupId: null,
      estimateTokens: 1000,
    });
    expect(prompts).toHaveLength(1);
    const out = (await runSweep(ctx, [])) as MergeOutput;
    expect(prompts).toHaveLength(1);
    expect(out.created).toHaveLength(1);
  });

  it("names a pattern that doesn't fit a sweeper's context window in a notice", async () => {
    const { ctx, prompts } = await sweepRun(5);
    ctx.findingById("F-0005")!.failureCase = "x ".repeat(130_000);
    await runSweep(ctx, []);
    expect(prompts.map(patternIds).sort()).toEqual([["F-0001", "F-0002", "F-0003"], ["F-0004"]]);
    expect(ctx.state.notices).toContain(
      "The sweep left out the pattern F-0005, since it doesn't fit a sweeper's context window.",
    );
  });

  it("fails the stage when every batch's call fails", async () => {
    const { ctx } = await sweepRun(5, () => {
      throw new Error("The sweeper broke.");
    });
    await expect(runSweep(ctx, [])).rejects.toThrow();
    expect(await ctx.store.readJson(ctx.store.roundFile(1, "sweep"))).toBeUndefined();
  });
});
