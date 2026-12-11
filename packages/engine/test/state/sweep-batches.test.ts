// The pattern sweep in batches: one sweeper call per batch of at most four
// patterns, one merge of every batch's findings, and resume by call key.
import type { Severity, Vendor } from "@aio/contracts";
import { describe, expect, it } from "vitest";
import { ReviewOutputSchema, type VendorAdapter } from "../../src/core.js";
import { RunController } from "../../src/state/controller.js";
import {
  filesInArea,
  mergeInto,
  runSweep,
  sweepAreas,
  sweepBatchKey,
  sweepBatches,
  sweepPatternSet,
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

describe("sweepPatternSet", () => {
  it("searches for a cluster member under its representative, as a known instance", () => {
    const rep = { id: "F-0001" };
    const member = { id: "F-0002", duplicateOf: "F-0001" };
    const orphan = { id: "F-0003", duplicateOf: "F-0009" };
    const { patterns, known } = sweepPatternSet([rep, member, orphan]);
    // A member whose representative isn't a pattern stays a pattern itself.
    expect(patterns.map((f) => f.id)).toEqual(["F-0001", "F-0003"]);
    expect(known.get("F-0001")).toEqual([member]);
    expect(known.has("F-0009")).toBe(false);
  });
});

describe("sweepAreas", () => {
  const pattern = (id: string, file: string | null) => ({ id, file });
  /** An area fits when it lies within one of `fitting`. */
  const fitsWithin =
    (...fitting: string[]) =>
    (area: string) =>
      Promise.resolve(fitting.some((f) => area === f || area.startsWith(`${f}/`)));
  const ids = (areas: Map<string, Array<{ id: string }>>) =>
    Object.fromEntries([...areas].map(([a, list]) => [a, list.map((p) => p.id)]));

  it("gives each pattern the largest folder around its file that fits", async () => {
    const areas = await sweepAreas(
      [
        pattern("F-0001", "pkg/engine/src/build/steps/a.ts"),
        pattern("F-0002", "pkg/engine/src/build/b.ts"),
        pattern("F-0003", "pkg/server/src/usage/c.ts"),
      ],
      fitsWithin("pkg/engine/src/build", "pkg/server/src"),
    );
    expect(ids(areas)).toEqual({
      "pkg/engine/src/build": ["F-0001", "F-0002"],
      "pkg/server/src": ["F-0003"],
    });
  });

  it("keeps a pattern's own folder when even that doesn't fit, and the root for no file", async () => {
    const areas = await sweepAreas(
      [pattern("F-0001", "big/huge/a.ts"), pattern("F-0002", null)],
      fitsWithin("other"),
    );
    expect(ids(areas)).toEqual({ "": ["F-0002"], "big/huge": ["F-0001"] });
  });

  it("joins an area to an outer area that another pattern chose, when the outer one fits", async () => {
    const areas = await sweepAreas(
      [pattern("F-0001", "lib/a.ts"), pattern("F-0002", "lib/deep/b.ts")],
      (area) => Promise.resolve(area === "lib" || area === "lib/deep"),
    );
    expect(ids(areas)).toEqual({ lib: ["F-0001", "F-0002"] });
  });

  it("keeps an area apart from an outer area that doesn't fit", async () => {
    // big/huge doesn't fit, but its child does, so the child's calls still read their diff inline.
    const areas = await sweepAreas(
      [pattern("F-0001", "big/huge/a.ts"), pattern("F-0002", "big/huge/small/b.ts")],
      fitsWithin("big/huge/small"),
    );
    expect(ids(areas)).toEqual({ "big/huge": ["F-0001"], "big/huge/small": ["F-0002"] });
  });

  it("asks once per folder", async () => {
    const asked: string[] = [];
    await sweepAreas([pattern("F-0001", "a/b/c.ts"), pattern("F-0002", "a/b/d.ts")], (area) => {
      asked.push(area);
      return Promise.resolve(area !== "a");
    });
    expect(asked.sort()).toEqual(["a", "a/b"]);
  });
});

describe("filesInArea and sweepBatchKey", () => {
  it("lists the files under an area, and every file for the root", () => {
    const files = ["src/a.ts", "src/lib/b.ts", "srcx/c.ts", "d.ts"];
    expect(filesInArea(files, "src")).toEqual(["src/a.ts", "src/lib/b.ts"]);
    expect(filesInArea(files, "")).toEqual(files);
  });

  it("keys a batch by its area and patterns", () => {
    const key = sweepBatchKey("src", [{ id: "F-0001" }, { id: "F-0002" }]);
    expect(key).toMatch(/^sweep-[0-9a-f]{8}$/);
    expect(sweepBatchKey("src", [{ id: "F-0001" }, { id: "F-0002" }])).toBe(key);
    expect(sweepBatchKey("lib", [{ id: "F-0001" }, { id: "F-0002" }])).not.toBe(key);
    expect(sweepBatchKey("src", [{ id: "F-0001" }, { id: "F-0003" }])).not.toBe(key);
  });
});

describe("the sweep's patterns and findings", () => {
  it("searches for a cluster member once, under its representative", async () => {
    const { ctx, prompts } = await sweepRun(3);
    const [rep, member] = ctx.findings;
    member!.duplicateOf = rep!.id;
    await runSweep(ctx, []);
    expect(prompts.flatMap(patternIds).sort()).toEqual(["F-0001", "F-0003"]);
    expect(prompts.join("\n")).toContain("Also reported at: shop/module2.py:11-12.");
  });

  it("leaves out a nit the sweeper reports", async () => {
    const { ctx } = await sweepRun(2, () => [
      instance("Refund total skips the fee", 40),
      { ...instance("Variable name is unclear", 80), severity: "nit" },
    ]);
    const out = (await runSweep(ctx, [])) as MergeOutput;
    const titles = ctx.findings.filter((f) => f.origin === "sweep").map((f) => f.title);
    expect(titles).toEqual(["Refund total skips the fee"]);
    expect(out.created).toHaveLength(1);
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
    // Each batch's key comes from its patterns, so a resumed stage replays
    // a saved answer only for the same batch.
    const keys = sweepKeys();
    expect(new Set(keys).size).toBe(3);
    for (const key of keys) expect(key).toMatch(/^sweep-[0-9a-f]{8}$/);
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
