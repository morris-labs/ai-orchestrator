import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./tmp.js";
import { describe, expect, it } from "vitest";
import {
  main,
  makeBundle,
  processIo,
  readResults,
  RESULTS_ENV,
  saveResult,
  type Io,
} from "../src/index.js";
import { makeRun, sampleRecord } from "./fixture.js";

/** A results file in a new temporary folder, so that no test writes the real one. */
function resultsFile(): string {
  return join(tempDir("review-bench-results-"), "results.jsonl");
}

interface Posted {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function io(env: Record<string, string> = {}): Io & {
  out: string;
  err: string;
  calls: string[][];
  posts: Posted[];
} {
  const box = {
    out: "",
    err: "",
    calls: [] as string[][],
    posts: [] as Posted[],
    env,
    stdout: (s: string) => void (box.out += s),
    stderr: (s: string) => void (box.err += s),
    exec: (cmd: string, args: string[]) => {
      box.calls.push([cmd, ...args]);
      return 0;
    },
    postJson: (url: string, headers: Record<string, string>, body: unknown) => {
      box.posts.push({ url, headers, body: body as Record<string, unknown> });
      return Promise.resolve({
        status: 201,
        text: JSON.stringify({ id: (body as { runId: string }).runId }),
      });
    },
  };
  return box;
}

function sampleCase(): string {
  const src = tempDir("review-bench-src-");
  const g = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=Bench", "-c", "user.email=bench@example.com", ...a], {
      cwd: src,
      encoding: "utf8",
    }).trim();
  g("init", "-q");
  writeFileSync(join(src, "a.txt"), "a\n");
  g("add", ".");
  g("commit", "-q", "-m", "base");
  const base = g("rev-parse", "HEAD");
  writeFileSync(join(src, "b.txt"), "b\n");
  g("add", ".");
  g("commit", "-q", "-m", "tip");
  const tip = g("rev-parse", "HEAD");
  const dir = tempDir("review-bench-case-");
  writeFileSync(
    join(dir, "case.json"),
    JSON.stringify({
      id: "sample",
      title: "Sample",
      base,
      tip,
      bundle: "repo.bundle",
      key: "key.json",
    }),
  );
  writeFileSync(
    join(dir, "key.json"),
    JSON.stringify({
      case: "sample",
      entries: [
        {
          id: "K-01",
          title: "Bug",
          files: ["b.txt"],
          symbol: "b",
          severity: "P3",
          sources: ["hunt"],
          match: { files: ["b.txt"], all: [["bug"]] },
        },
      ],
    }),
  );
  makeBundle(dir, src);
  return dir;
}

/**
 * A case whose base isn't an ancestor of its tip: the base is a commit on
 * another branch after the fork, so the tip lacks the base's change.
 */
function forkedCase(): { dir: string; src: string; fork: string } {
  const src = tempDir("review-bench-src-");
  const g = (...a: string[]) =>
    execFileSync("git", ["-c", "user.name=Bench", "-c", "user.email=bench@example.com", ...a], {
      cwd: src,
      encoding: "utf8",
    }).trim();
  g("init", "-q", "-b", "main");
  writeFileSync(join(src, "a.txt"), "a\n");
  g("add", ".");
  g("commit", "-q", "-m", "fork");
  const fork = g("rev-parse", "HEAD");
  writeFileSync(join(src, "base-only.txt"), "only on the base\n");
  g("add", ".");
  g("commit", "-q", "-m", "base");
  const base = g("rev-parse", "HEAD");
  g("checkout", "-q", "-b", "feature", fork);
  writeFileSync(join(src, "b.txt"), "b\n");
  g("add", ".");
  g("commit", "-q", "-m", "tip");
  const tip = g("rev-parse", "HEAD");
  const dir = tempDir("review-bench-case-");
  writeFileSync(
    join(dir, "case.json"),
    JSON.stringify({ id: "forked", title: "Forked", base, tip, bundle: "repo.bundle", key: "k" }),
  );
  return { dir, src, fork };
}

describe("a case base that isn't an ancestor of the tip", () => {
  it("makes bundle refuse and name the merge base, unless allowed", async () => {
    const { dir, src, fork } = forkedCase();
    const refused = io();
    expect(await main(["bundle", "--case-dir", dir, "--source", src], refused)).toBe(2);
    expect(refused.err).toMatch(/isn't an ancestor of the tip/);
    expect(refused.err).toContain(`merge base is ${fork}`);
    expect(refused.err).toContain("--allow-non-ancestor-base");
    expect(existsSync(join(dir, "repo.bundle"))).toBe(false);

    const allowed = io();
    const args = ["bundle", "--case-dir", dir, "--source", src, "--allow-non-ancestor-base"];
    expect(await main(args, allowed)).toBe(0);
    expect(allowed.err).toContain(`merge base is ${fork}`);
    expect(existsSync(join(dir, "repo.bundle"))).toBe(true);
  });

  it("makes run refuse before it starts the review, unless allowed", async () => {
    const { dir, src, fork } = forkedCase();
    makeBundle(dir, src, { allowNonAncestorBase: true });
    const run = (work: string, ...extra: string[]) => [
      "run",
      "--case-dir",
      dir,
      "--project",
      "p",
      "--work-dir",
      work,
      "--budget-calls",
      "30",
      ...extra,
    ];
    const refused = io();
    expect(await main(run(join(tempDir("review-bench-work-"), "w")), refused)).toBe(2);
    expect(refused.err).toContain(`merge base is ${fork}`);
    expect(refused.calls).toEqual([]);

    const allowed = io();
    const work = join(tempDir("review-bench-work-"), "w");
    expect(await main(run(work, "--allow-non-ancestor-base"), allowed)).toBe(0);
    expect(allowed.err).toContain(`merge base is ${fork}`);
    expect(allowed.calls).toHaveLength(1);
    expect(allowed.calls[0]).not.toContain("--allow-non-ancestor-base");
  });

  it("lets a case whose base is an ancestor of its tip through without a warning", async () => {
    const dir = sampleCase();
    const box = io();
    const work = join(tempDir("review-bench-work-"), "w");
    const args = ["run", "--case-dir", dir, "--project", "p", "--work-dir", work];
    expect(await main([...args, "--budget-calls", "30"], box)).toBe(0);
    expect(box.err).toBe("");
  });
});

describe("main", () => {
  it("refuses a run without a budget before it checks anything out or calls aio", async () => {
    const dir = sampleCase();
    const work = join(tempDir("review-bench-work-"), "w");
    const box = io();
    const code = await main(["run", "--case-dir", dir, "--project", "p", "--work-dir", work], box);
    expect(code).toBe(2);
    expect(box.err).toMatch(/needs a budget/);
    expect(existsSync(work)).toBe(false);
    expect(box.calls).toEqual([]);
  });

  it("checks the case out and starts aio review with the budget", async () => {
    const dir = sampleCase();
    const work = join(tempDir("review-bench-work-"), "w");
    const box = io();
    const code = await main(
      [
        "run",
        "--case-dir",
        dir,
        "--project",
        "p",
        "--work-dir",
        work,
        "--budget-calls",
        "30",
        "--stop-after",
        "find",
        "--",
        "--depth",
        "standard",
      ],
      box,
    );
    expect(code).toBe(0);
    expect(existsSync(join(work, ".git"))).toBe(true);
    expect(box.calls).toHaveLength(1);
    const call = box.calls[0] as string[];
    expect(call[0]).toBe("aio");
    expect(call).toEqual(
      expect.arrayContaining(["--budget-calls", "30", "--stop-after", "find", "--depth"]),
    );
  });

  it("prints the aio command without running it on a dry run", async () => {
    const dir = sampleCase();
    const work = join(tempDir("review-bench-work-"), "w");
    const box = io();
    const code = await main(
      [
        "run",
        "--case-dir",
        dir,
        "--project",
        "p",
        "--work-dir",
        work,
        "--budget-tokens",
        "1000",
        "--dry-run",
      ],
      box,
    );
    expect(code).toBe(0);
    expect(box.calls).toEqual([]);
    expect(box.out).toContain("aio review start --project p");
    expect(existsSync(work)).toBe(false);
  });

  it("quotes the printed command's arguments for a shell", async () => {
    const dir = sampleCase();
    const work = join(tempDir("review-bench-work-"), "my work");
    const box = io();
    const code = await main(
      [
        "run",
        "--case-dir",
        dir,
        "--project",
        "p",
        "--work-dir",
        work,
        "--budget-tokens",
        "1000",
        "--dry-run",
      ],
      box,
    );
    expect(code).toBe(0);
    expect(box.out).toContain(`--repo '${work}'`);
  });

  it("refuses a call budget that rounds to 0 before it checks anything out", async () => {
    const dir = sampleCase();
    const work = join(tempDir("review-bench-work-"), "w");
    const box = io();
    const code = await main(
      ["run", "--case-dir", dir, "--project", "p", "--work-dir", work, "--budget-calls", "0.4"],
      box,
    );
    expect(code).toBe(2);
    expect(box.err).toContain("--budget-calls takes a whole number of 1 or more");
    expect(existsSync(work)).toBe(false);
  });

  describe("the finder template", () => {
    const base = (dir: string) => [
      "run",
      "--case-dir",
      dir,
      "--project",
      "p",
      "--budget-tokens",
      "1000",
      "--dry-run",
    ];

    it("goes to aio review start from the flag or after --", async () => {
      const dir = sampleCase();
      const flag = io();
      expect(await main([...base(dir), "--finder-template", "checklist"], flag)).toBe(0);
      expect(flag.out).toContain("--finder-template checklist");
      const after = io();
      expect(await main([...base(dir), "--", "--finder-template", "checklist"], after)).toBe(0);
      expect(after.out).toContain("--finder-template checklist");
      const bad = io();
      expect(await main([...base(dir), "--finder-template", "fancy"], bad)).toBe(2);
      expect(bad.err).toMatch(/--finder-template takes current or checklist/);
    });

    it("goes into the engine's run request from the flag or after --", async () => {
      const dir = sampleCase();
      const flag = io();
      expect(await main([...base(dir), "--engine", "--finder-template", "checklist"], flag)).toBe(
        0,
      );
      expect(JSON.parse(flag.out)).toMatchObject({ finderTemplate: "checklist" });
      const after = io();
      expect(
        await main([...base(dir), "--engine", "--", "--finder-template", "checklist"], after),
      ).toBe(0);
      expect(JSON.parse(after.out)).toMatchObject({ finderTemplate: "checklist" });
      const none = io();
      expect(await main([...base(dir), "--engine"], none)).toBe(0);
      expect(JSON.parse(none.out)).not.toHaveProperty("finderTemplate");
    });
  });

  describe("the thorough shape", () => {
    const base = (dir: string) => [
      "run",
      "--case-dir",
      dir,
      "--project",
      "p",
      "--budget-tokens",
      "1000",
      "--dry-run",
      "--engine",
    ];

    it("goes into the engine's run request after --, so a run can compare lean and full", async () => {
      const full = io();
      const args = [...base(sampleCase()), "--", "--depth", "thorough", "--thorough-shape", "full"];
      expect(await main(args, full)).toBe(0);
      expect(JSON.parse(full.out)).toMatchObject({ depth: "thorough", thoroughShape: "full" });
      const none = io();
      expect(await main(base(sampleCase()), none)).toBe(0);
      expect(JSON.parse(none.out)).not.toHaveProperty("thoroughShape");
    });
  });

  describe("the finder passes", () => {
    const base = (dir: string) => [
      "run",
      "--case-dir",
      dir,
      "--project",
      "p",
      "--budget-tokens",
      "1000",
      "--dry-run",
      "--engine",
    ];

    it("go into the engine's run request after -- as a number, so a run can compare one and two", async () => {
      const two = io();
      expect(await main([...base(sampleCase()), "--", "--finder-passes", "2"], two)).toBe(0);
      expect(JSON.parse(two.out)).toMatchObject({ finderPasses: 2 });
      const none = io();
      expect(await main(base(sampleCase()), none)).toBe(0);
      expect(JSON.parse(none.out)).not.toHaveProperty("finderPasses");
    });

    it("take only 1 or 2", async () => {
      const bad = io();
      expect(await main([...base(sampleCase()), "--", "--finder-passes", "3"], bad)).toBe(2);
      expect(bad.err).toMatch(/--finder-passes takes 1 or 2/);
    });
  });

  describe("the requirements inventory", () => {
    const base = (dir: string) => [
      "run",
      "--case-dir",
      dir,
      "--project",
      "p",
      "--budget-tokens",
      "1000",
      "--dry-run",
    ];

    it("goes to aio review start after --", async () => {
      const box = io();
      expect(await main([...base(sampleCase()), "--", "--requirements-inventory"], box)).toBe(0);
      expect(box.out).toContain("--requirements-inventory");
    });

    it("goes into the engine's run request after --, as a flag with no value", async () => {
      const box = io();
      const args = [...base(sampleCase()), "--engine", "--", "--requirements-inventory"];
      expect(await main([...args, "--depth", "standard"], box)).toBe(0);
      expect(JSON.parse(box.out)).toMatchObject({
        requirementsInventory: true,
        depth: "standard",
      });
      const none = io();
      expect(await main([...base(sampleCase()), "--engine"], none)).toBe(0);
      expect(JSON.parse(none.out)).not.toHaveProperty("requirementsInventory");
    });
  });

  describe("a run's own accounts", () => {
    const base = (dir: string) => [
      "run",
      "--case-dir",
      dir,
      "--project",
      "p",
      "--budget-tokens",
      "1000",
      "--dry-run",
    ];

    it("goes to aio review start after --", async () => {
      const box = io();
      expect(await main([...base(sampleCase()), "--", "--account", "claude=work"], box)).toBe(0);
      expect(box.out).toContain("--account claude=work");
    });

    it("goes into the engine's run request after --, one account per vendor", async () => {
      const box = io();
      const args = [...base(sampleCase()), "--engine", "--"];
      expect(
        await main([...args, "--account", "claude=work", "--account=codex/personal"], box),
      ).toBe(0);
      expect(JSON.parse(box.out)).toMatchObject({
        accounts: { claude: "claude/work", codex: "codex/personal" },
      });
      const twice = io();
      expect(
        await main([...args, "--account", "claude=work", "--account", "claude=personal"], twice),
      ).toBe(2);
      expect(twice.err).toContain("Two claude accounts given");
      const none = io();
      expect(await main([...base(sampleCase()), "--engine"], none)).toBe(0);
      expect(JSON.parse(none.out)).not.toHaveProperty("accounts");
    });
  });

  it("scores a run folder against a case's key, as text or JSON", async () => {
    const dir = sampleCase();
    const run = makeRun({ findings: [{ id: "F-0001", file: "b.txt", title: "A bug" }] });
    const text = io({ [RESULTS_ENV]: resultsFile() });
    expect(await main(["score", "--case-dir", dir, run], text)).toBe(0);
    expect(text.out).toContain("Recall (found / total): all 1/1");
    const json = io({ [RESULTS_ENV]: resultsFile() });
    expect(await main(["score", "--case-dir", dir, "--json", run], json)).toBe(0);
    expect(JSON.parse(json.out).entries[0]).toMatchObject({ id: "K-01", status: "found" });
  });

  describe("the result records", () => {
    const scoreInto = async (file: string, run: string, ...more: string[]) => {
      const box = io();
      const code = await main(
        ["score", "--case-dir", sampleCase(), "--results", file, ...more, run],
        box,
      );
      return { code, box };
    };

    it("records each scored run once, and replaces the record when the run is scored again", async () => {
      const file = resultsFile();
      const run = makeRun({ findings: [{ id: "F-0001", file: "b.txt", title: "A bug" }] });
      const first = await scoreInto(file, run);
      expect(first.code).toBe(0);
      expect(first.box.err).toContain(`Recorded the result in ${file}.`);
      await scoreInto(file, run);
      const records = readResults(file);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ case: "sample", keys: { "K-01": "found" } });
    });

    it("takes the results file from the environment, and records nothing with --no-record", async () => {
      const file = resultsFile();
      const run = makeRun({ findings: [] });
      const box = io({ [RESULTS_ENV]: file });
      expect(await main(["score", "--case-dir", sampleCase(), run], box)).toBe(0);
      expect(readResults(file)).toHaveLength(1);
      const other = resultsFile();
      const quiet = io({ [RESULTS_ENV]: other });
      expect(await main(["score", "--case-dir", sampleCase(), "--no-record", run], quiet)).toBe(0);
      expect(existsSync(other)).toBe(false);
      expect(quiet.err).not.toContain("Recorded");
    });

    it("prints a table of the recorded runs, filtered by case", async () => {
      const file = resultsFile();
      saveResult(file, sampleRecord());
      saveResult(file, sampleRecord({ runId: "01RUNB", case: "other" }));
      const box = io({ [RESULTS_ENV]: file });
      expect(await main(["results", "--case", "sample"], box)).toBe(0);
      const lines = box.out.trimEnd().split("\n");
      expect(lines[0]).toMatch(/^Run\s+Date\s+Case\s+Settings/);
      expect(box.out).toContain("01RUNA");
      expect(box.out).not.toContain("01RUNB");
      expect(box.out).toContain("9/15");
      expect(box.out).toContain("thorough-lean checklist offload");
    });

    it("says so when no run is recorded", async () => {
      const box = io({ [RESULTS_ENV]: resultsFile() });
      expect(await main(["results"], box)).toBe(0);
      expect(box.out).toMatch(/No results recorded in .*results\.jsonl\./);
    });

    it("compares two runs: key changes, metric deltas, settings, and prompt identity", async () => {
      const file = resultsFile();
      saveResult(file, sampleRecord());
      saveResult(
        file,
        sampleRecord({
          runId: "01RUNB",
          keys: { "K-01": "found", "K-02": "found", "K-03": "missed" },
          settings: { ...sampleRecord().settings, verifyFloor: "P3" },
          prompt: { id: "bbbbbbbbbbbb", kinds: { verify: { prompts: 18, hash: "222222222222" } } },
          metrics: { ...sampleRecord().metrics, found: 10, weightedTokens: 20_000_000 },
        }),
      );
      const box = io({ [RESULTS_ENV]: file });
      expect(await main(["compare", "01RUNA", "01RUNB"], box)).toBe(0);
      expect(box.out).toContain("K-02: missed -> found (gained)");
      expect(box.out).toContain("K-03: - -> missed (added to the key)");
      expect(box.out).not.toContain("K-01:");
      expect(box.out).toMatch(/Found\s+9\s+10\s+\+1/);
      expect(box.out).toMatch(/Weighted tokens\s+21,500,000\s+20,000,000\s+-1,500,000/);
      expect(box.out).toMatch(/verifyFloor\s+P2\s+P3/);
      expect(box.out).toMatch(/verify\s+111111111111\s+222222222222/);
    });

    it("finds a run by an ID prefix, and refuses a prefix that names two runs", async () => {
      const file = resultsFile();
      saveResult(file, sampleRecord());
      saveResult(file, sampleRecord({ runId: "01RUNB" }));
      const ok = io({ [RESULTS_ENV]: file });
      expect(await main(["compare", "01RUNA", "01RUNB"], ok)).toBe(0);
      const ambiguous = io({ [RESULTS_ENV]: file });
      expect(await main(["compare", "01RUN", "01RUNB"], ambiguous)).toBe(2);
      expect(ambiguous.err).toContain("01RUN names more than one recorded run");
      const missing = io({ [RESULTS_ENV]: file });
      expect(await main(["compare", "01RUNA", "01NONE"], missing)).toBe(2);
      expect(missing.err).toContain("No recorded run starts with 01NONE");
    });
  });

  it("says why when the aio command can't start", async () => {
    const dir = sampleCase();
    const work = join(tempDir("review-bench-work-"), "w");
    const box = io();
    box.exec = () => processIo.exec(join(work, "no-such-aio"), ["review"]);
    const code = await main(
      ["run", "--case-dir", dir, "--project", "p", "--work-dir", work, "--budget-calls", "3"],
      box,
    );
    expect(code).toBe(2);
    expect(box.err).toMatch(/can't run .*no-such-aio/);
    expect(box.err).toMatch(/--aio PATH|--engine/);
  });

  describe("--engine", () => {
    function engineEnv() {
      const tokenFile = join(tempDir("review-bench-token-"), "engine.token");
      writeFileSync(tokenFile, "SYNTHETIC_TOKEN\n");
      return { AIO_ENGINE_PORT: "20599", AIO_ENGINE_TOKEN_FILE: tokenFile };
    }

    it("starts the run on the box's engine with the same bounds and a run ID it mints", async () => {
      const dir = sampleCase();
      const work = join(tempDir("review-bench-work-"), "w");
      const intent = join(work, "..", "brief.md");
      writeFileSync(intent, "Chores rotate between members.\n");
      const box = io(engineEnv());
      const code = await main(
        [
          "run",
          "--case-dir",
          dir,
          "--project",
          "p",
          "--work-dir",
          work,
          "--engine",
          "--budget-calls",
          "30",
          "--budget-minutes",
          "45",
          "--stop-after",
          "verify",
          "--intent-file",
          intent,
          "--",
          "--depth",
          "thorough",
          "--vendor",
          "claude",
        ],
        box,
      );
      expect(box.err).toBe("");
      expect(code).toBe(0);
      expect(box.calls).toEqual([]);
      expect(box.posts).toHaveLength(1);
      const post = box.posts[0] as Posted;
      expect(post.url).toBe("http://127.0.0.1:20599/api/v1/runs");
      expect(post.headers.authorization).toBe("Bearer SYNTHETIC_TOKEN");
      const caseDef = JSON.parse(readFileSync(join(dir, "case.json"), "utf8")) as { base: string };
      expect(post.body).toMatchObject({
        projectId: "p",
        repoPath: work,
        base: caseDef.base,
        exactBase: true,
        tip: "bench-tip",
        readOnly: true,
        roundCap: 1,
        budget: { calls: 30, minutes: 45 },
        stopAfter: "verify",
        intent: { source: "owner", text: "Chores rotate between members.\n" },
        depth: "thorough",
        singleVendor: "claude",
        crossVendor: false,
      });
      expect(post.body.runId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(box.out).toContain(`Started run ${post.body.runId as string}`);
    });

    it("refuses without a budget, and refuses options that would lift the bounds", async () => {
      const dir = sampleCase();
      const work = join(tempDir("review-bench-work-"), "w");
      const none = io(engineEnv());
      expect(
        await main(
          ["run", "--case-dir", dir, "--project", "p", "--work-dir", work, "--engine"],
          none,
        ),
      ).toBe(2);
      expect(none.err).toMatch(/needs a budget/);
      const lift = io(engineEnv());
      expect(
        await main(
          [
            "run",
            "--case-dir",
            dir,
            "--project",
            "p",
            "--work-dir",
            work,
            "--engine",
            "--budget-calls",
            "3",
            "--",
            "--round-cap",
            "4",
          ],
          lift,
        ),
      ).toBe(2);
      expect(lift.err).toMatch(/--round-cap/);
      expect(none.posts).toEqual([]);
      expect(lift.posts).toEqual([]);
      expect(existsSync(work)).toBe(false);
    });

    it("says what is missing outside a box", async () => {
      const dir = sampleCase();
      const work = join(tempDir("review-bench-work-"), "w");
      const box = io({});
      const code = await main(
        [
          "run",
          "--case-dir",
          dir,
          "--project",
          "p",
          "--work-dir",
          work,
          "--engine",
          "--budget-calls",
          "3",
        ],
        box,
      );
      expect(code).toBe(2);
      expect(box.err).toMatch(/AIO_ENGINE_PORT/);
      expect(existsSync(work)).toBe(false);
    });

    describe("--engine-url and --engine-token-file", () => {
      function args(dir: string, work: string, ...extra: string[]): string[] {
        return [
          "run",
          "--case-dir",
          dir,
          "--project",
          "p",
          "--work-dir",
          work,
          "--budget-calls",
          "3",
          ...extra,
        ];
      }

      it("start the run on another engine, outside a box", async () => {
        const dir = sampleCase();
        const work = join(tempDir("review-bench-work-"), "w");
        const tokenFile = join(tempDir("review-bench-token-"), "dev.token");
        writeFileSync(tokenFile, "SYNTHETIC_DEV_TOKEN\n");
        const box = io({});
        const code = await main(
          args(
            dir,
            work,
            "--engine",
            "--engine-url",
            "http://127.0.0.1:20777/",
            "--engine-token-file",
            tokenFile,
          ),
          box,
        );
        expect(box.err).toBe("");
        expect(code).toBe(0);
        expect(box.posts).toHaveLength(1);
        const post = box.posts[0] as Posted;
        expect(post.url).toBe("http://127.0.0.1:20777/api/v1/runs");
        expect(post.headers.authorization).toBe("Bearer SYNTHETIC_DEV_TOKEN");
        expect(box.out).toContain("http://127.0.0.1:20777");
      });

      it("take precedence over the box's engine, one at a time", async () => {
        const dir = sampleCase();
        const tokenFile = join(tempDir("review-bench-token-"), "dev.token");
        writeFileSync(tokenFile, "SYNTHETIC_DEV_TOKEN\n");
        const byUrl = io(engineEnv());
        expect(
          await main(
            args(
              dir,
              join(tempDir("review-bench-work-"), "w"),
              "--engine",
              "--engine-url",
              "http://127.0.0.1:20777",
            ),
            byUrl,
          ),
        ).toBe(0);
        expect(byUrl.posts[0]?.url).toBe("http://127.0.0.1:20777/api/v1/runs");
        expect(byUrl.posts[0]?.headers.authorization).toBe("Bearer SYNTHETIC_TOKEN");
        const byToken = io(engineEnv());
        expect(
          await main(
            args(
              dir,
              join(tempDir("review-bench-work-"), "w"),
              "--engine",
              "--engine-token-file",
              tokenFile,
            ),
            byToken,
          ),
        ).toBe(0);
        expect(byToken.posts[0]?.url).toBe("http://127.0.0.1:20599/api/v1/runs");
        expect(byToken.posts[0]?.headers.authorization).toBe("Bearer SYNTHETIC_DEV_TOKEN");
      });

      it("refuse to work without --engine, and refuse a URL that isn't http", async () => {
        const dir = sampleCase();
        const work = join(tempDir("review-bench-work-"), "w");
        const noEngine = io(engineEnv());
        expect(
          await main(args(dir, work, "--engine-url", "http://127.0.0.1:20777"), noEngine),
        ).toBe(2);
        expect(noEngine.err).toMatch(/--engine-url.*--engine/);
        const badUrl = io(engineEnv());
        expect(
          await main(args(dir, work, "--engine", "--engine-url", "ftp://example.com"), badUrl),
        ).toBe(2);
        expect(badUrl.err).toMatch(/--engine-url/);
        expect(noEngine.calls).toEqual([]);
        expect(noEngine.posts).toEqual([]);
        expect(badUrl.posts).toEqual([]);
        expect(existsSync(work)).toBe(false);
      });
    });

    it("names the engine's address when it can't reach the engine", async () => {
      const dir = sampleCase();
      const work = join(tempDir("review-bench-work-"), "w");
      const box = io(engineEnv());
      box.postJson = () =>
        Promise.reject(
          Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }),
        );
      const code = await main(
        [
          "run",
          "--case-dir",
          dir,
          "--project",
          "p",
          "--work-dir",
          work,
          "--engine",
          "--budget-calls",
          "3",
        ],
        box,
      );
      expect(code).toBe(1);
      expect(box.err).toMatch(
        /can't reach the engine at http:\/\/\S+: fetch failed \(ECONNREFUSED\)/,
      );
    });

    it("reports the engine's refusal", async () => {
      const dir = sampleCase();
      const work = join(tempDir("review-bench-work-"), "w");
      const box = io(engineEnv());
      box.postJson = () => Promise.resolve({ status: 400, text: '{"error":"bad base"}' });
      const code = await main(
        [
          "run",
          "--case-dir",
          dir,
          "--project",
          "p",
          "--work-dir",
          work,
          "--engine",
          "--budget-calls",
          "3",
        ],
        box,
      );
      expect(code).toBe(1);
      expect(box.err).toMatch(/400.*bad base/);
    });
  });
});
