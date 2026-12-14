// The review-bench command: score a run, list or compare the recorded
// results, make a case bundle, or start a bounded benchmark run.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  EngineRunCreateSchema,
  FinderTemplateSchema,
  type FinderTemplate,
  type RunBudget,
  type RunStopAfter,
} from "@aio/contracts";
import { checkCaseBase, makeBundle, prepareCheckout, readCase } from "./bundle.js";
import { formatReport } from "./format.js";
import { formatComparison, formatResultsTable } from "./format-results.js";
import { loadKey } from "./key.js";
import { buildRecord, type BenchRecord } from "./record.js";
import { defaultResultsFile, readResults, RESULTS_ENV, saveResult } from "./results.js";
import { planEngineStart, planStart } from "./run.js";
import { scoreRun, type Labels } from "./score.js";

/** Where `main` writes and how it runs a command, so tests can watch both. */
export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
  /**
   * Runs `cmd` with `args`, attached to the terminal, and returns its exit
   * status. Throws when the command can't start, such as when it doesn't exist.
   */
  exec(cmd: string, args: string[]): number;
  /** The environment, for the engine's port and token file and the results file. */
  env: Readonly<Record<string, string | undefined>>;
  /** The working folder, which picks the default results file. Default: the process's. */
  cwd?: string;
  /** Sends `body` as JSON in a POST request and returns the status and the response text. */
  postJson(
    url: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<{ status: number; text: string }>;
}

export const processIo: Io = {
  stdout: (t) => void process.stdout.write(t),
  stderr: (t) => void process.stderr.write(t),
  exec: (cmd, args) => {
    const result = spawnSync(cmd, args, { stdio: "inherit" });
    if (result.error) {
      throw new Error(
        `can't run ${cmd}: ${result.error.message}. Give the aio command with --aio PATH, or, inside a box, start the run on the box's engine with --engine.`,
      );
    }
    // A command that a signal killed has no status.
    return result.status ?? 1;
  },
  env: process.env,
  postJson: async (url, headers, body) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, text: await response.text() };
  },
};

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A ULID: 48 bits of milliseconds and 80 random bits in Crockford base 32. */
export function ulid(now: number = Date.now()): string {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i += 1) {
    time = ULID_ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = randomBytes(16);
  let random = "";
  for (let i = 0; i < 16; i += 1) random += ULID_ALPHABET[(bytes[i] as number) % 32];
  return time + random;
}

/** The `cases` folder that ships with this package. */
export const CASES_DIR = fileURLToPath(new URL("../cases/", import.meta.url));

export const USAGE = `Usage:
  review-bench score (--case ID | --case-dir DIR | --key FILE) [--labels FILE] [--json]
      [--results FILE | --no-record] RUN_DIR
  review-bench results [--case ID] [--results FILE] [--json]
  review-bench compare [--case ID] [--results FILE] RUN_A RUN_B
      RUN_A and RUN_B are recorded run IDs, or the start of one.
  review-bench bundle (--case ID | --case-dir DIR) --source REPO [--allow-non-ancestor-base]
  review-bench run (--case ID | --case-dir DIR) --project PROJECT_ID
      (--budget-tokens N | --budget-calls N | --budget-minutes N)...
      [--stop-after find|verify] [--intent-file FILE] [--finder-template current|checklist]
      [--work-dir DIR] [--aio PATH] [--dry-run] [--allow-non-ancestor-base]
      [-- AIO_REVIEW_START_OPTIONS...]
      bundle and run refuse a case whose base isn't an ancestor of its tip, and
      name the merge base; --allow-non-ancestor-base goes on with a warning.
  review-bench run ... --engine
      [-- --depth D --tier T --verify-floor S --vendor V --finder-template F
          --thorough-shape lean|full --finder-passes 1|2]
      [--engine-url URL] [--engine-token-file FILE]
      Inside a box: starts the run on the box's engine, without aio or the server.
      --engine-url and --engine-token-file name another engine, such as a
      development engine, in place of AIO_ENGINE_PORT and AIO_ENGINE_TOKEN_FILE.

Cases: t4-pipeline, t4-baseline. A run refuses to start without a budget.
Results: score records each run in the results file: --results FILE, else
REVIEW_BENCH_RESULTS, else .aio/review-bench/results.jsonl in the main checkout.
`;

class UsageError extends Error {}

function caseDirOf(v: { case?: string; "case-dir"?: string }): string {
  if (v["case-dir"]) return resolve(v["case-dir"]);
  if (v.case) {
    if (!/^[\w-]+$/.test(v.case)) throw new UsageError(`${v.case} isn't a case name.`);
    return join(CASES_DIR, v.case);
  }
  throw new UsageError("Give --case or --case-dir.");
}

function count(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`${name} takes a positive number.`);
  return n;
}

/** A positive count, rounded to a whole number, refused when it rounds to 0. */
function wholeCount(name: string, value: string | undefined): number | undefined {
  const n = count(name, value);
  if (n === undefined) return undefined;
  if (Math.round(n) < 1) throw new UsageError(`${name} takes a whole number of 1 or more.`);
  return Math.round(n);
}

/** `arg` quoted for a POSIX shell when it holds anything but safe characters. */
export function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

async function score(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      case: { type: "string" },
      "case-dir": { type: "string" },
      key: { type: "string" },
      labels: { type: "string" },
      json: { type: "boolean" },
      results: { type: "string" },
      "no-record": { type: "boolean" },
    },
  });
  if (values.results && values["no-record"]) {
    throw new UsageError("Give --results or --no-record, not both.");
  }
  const runDir = positionals[0];
  if (!runDir || positionals.length > 1) throw new UsageError("Give one run folder.");
  const keyFile = values.key
    ? resolve(values.key)
    : join(caseDirOf(values), readCase(caseDirOf(values)).key);
  const key = loadKey(keyFile);
  const labels = values.labels
    ? (JSON.parse(readFileSync(values.labels, "utf8")) as Labels)
    : undefined;
  const report = await scoreRun(resolve(runDir), key, labels ? { labels } : {});
  io.stdout(values.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report, key));
  if (!values["no-record"]) {
    const file = resultsFileOf(values.results, io);
    saveResult(file, buildRecord(resolve(runDir), report));
    // The note goes to stderr, so that --json output stays one JSON document.
    io.stderr(`Recorded the result in ${file}.\n`);
  }
  return 0;
}

/** The results file: `--results`, else the environment's, else the default for the working folder. */
function resultsFileOf(option: string | undefined, io: Io): string {
  if (option) return resolve(option);
  const fromEnv = io.env[RESULTS_ENV];
  if (fromEnv) return resolve(fromEnv);
  return defaultResultsFile(io.cwd ?? process.cwd());
}

function recordsOf(values: { results?: string; case?: string }, io: Io): BenchRecord[] {
  const file = resultsFileOf(values.results, io);
  const records = readResults(file, (w) => io.stderr(`review-bench: ${w}\n`));
  return values.case ? records.filter((r) => r.case === values.case) : records;
}

function results(args: string[], io: Io): number {
  const { values } = parseArgs({
    args,
    options: {
      case: { type: "string" },
      results: { type: "string" },
      json: { type: "boolean" },
    },
  });
  const records = recordsOf(values, io);
  if (values.json) {
    io.stdout(`${JSON.stringify(records, null, 2)}\n`);
  } else if (records.length === 0) {
    const file = resultsFileOf(values.results, io);
    io.stdout(`No results recorded in ${file}${values.case ? ` for ${values.case}` : ""}.\n`);
  } else {
    io.stdout(formatResultsTable(records));
  }
  return 0;
}

/** The one record whose run ID is `prefix`, or starts with it. */
function findRecord(records: readonly BenchRecord[], prefix: string): BenchRecord {
  const exact = records.filter((r) => r.runId === prefix);
  const matches = exact.length > 0 ? exact : records.filter((r) => r.runId.startsWith(prefix));
  if (matches.length === 0) throw new Error(`No recorded run starts with ${prefix}.`);
  if (matches.length > 1) {
    const names = matches.map((r) => `${r.runId} (${r.case})`).join(", ");
    throw new Error(
      `${prefix} names more than one recorded run: ${names}. Give more of the ID, or --case.`,
    );
  }
  return matches[0] as BenchRecord;
}

function compare(args: string[], io: Io): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      case: { type: "string" },
      results: { type: "string" },
    },
  });
  if (positionals.length !== 2) throw new UsageError("Give two run IDs to compare.");
  const records = recordsOf(values, io);
  const [a, b] = positionals.map((p) => findRecord(records, p)) as [BenchRecord, BenchRecord];
  io.stdout(formatComparison(a, b));
  return 0;
}

function bundle(args: string[], io: Io): number {
  const { values } = parseArgs({
    args,
    options: {
      case: { type: "string" },
      "case-dir": { type: "string" },
      source: { type: "string" },
      "allow-non-ancestor-base": { type: "boolean" },
    },
  });
  if (!values.source) throw new UsageError("Give --source, the case's source repository.");
  const out = makeBundle(caseDirOf(values), values.source, {
    allowNonAncestorBase: values["allow-non-ancestor-base"] === true,
    warn: (m) => io.stderr(`review-bench: ${m}\n`),
  });
  io.stdout(`Wrote ${out}.\n`);
  return 0;
}

/**
 * The engine that `run --engine` starts the run on, and its token. `url` is
 * the engine's address, such as `http://127.0.0.1:20500`, and `tokenFile` the
 * file that holds its token; either one that is absent comes from the box's
 * `AIO_ENGINE_PORT` or `AIO_ENGINE_TOKEN_FILE` variable.
 */
function engineTarget(
  io: Io,
  given: { url?: string; tokenFile?: string } = {},
): { url: string; token: string } {
  let base: string | undefined;
  if (given.url !== undefined) {
    base = given.url.replace(/\/+$/, "");
  } else if (io.env.AIO_ENGINE_PORT) {
    base = `http://127.0.0.1:${io.env.AIO_ENGINE_PORT}`;
  }
  const tokenFile = given.tokenFile ?? io.env.AIO_ENGINE_TOKEN_FILE;
  if (!base || !tokenFile) {
    throw new UsageError(
      "--engine needs AIO_ENGINE_PORT and AIO_ENGINE_TOKEN_FILE, which a box sets, or --engine-url and --engine-token-file. Outside a box, leave out --engine or give both options.",
    );
  }
  let token: string;
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch (error) {
    throw new UsageError(
      `Can't read the engine token file ${tokenFile}: ${(error as Error).message}`,
    );
  }
  return { url: `${base}/api/v1/runs`, token };
}

/** Checks an `--engine-url` value: an `http` or `https` address. */
function checkEngineUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UsageError(
      `--engine-url takes an http address, such as http://127.0.0.1:20500; ${url} isn't one.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UsageError(`--engine-url takes an http or https address; ${url} isn't one.`);
  }
}

/** Starts the planned run on the box's engine and prints its ID. */
async function startOnEngine(
  io: Io,
  target: { url: string; token: string },
  body: Record<string, unknown>,
): Promise<number> {
  let response: Awaited<ReturnType<Io["postJson"]>>;
  try {
    response = await io.postJson(target.url, { authorization: `Bearer ${target.token}` }, body);
  } catch (error) {
    const cause = (error as { cause?: { message?: string; code?: string } }).cause;
    const detail = cause?.code ?? cause?.message;
    io.stderr(
      `review-bench: can't reach the engine at ${target.url}: ${(error as Error).message}${detail ? ` (${detail})` : ""}. Check that the engine runs and listens there, or give --engine-url.\n`,
    );
    return 1;
  }
  if (response.status < 200 || response.status >= 300) {
    io.stderr(
      `review-bench: the engine refused the run with status ${response.status}: ${response.text.slice(0, 2000)}\n`,
    );
    return 1;
  }
  io.stdout(
    `Started run ${String(body.runId)} on the engine at ${target.url.replace(/\/api\/v1\/runs$/, "")}.\n`,
  );
  return 0;
}

async function run(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      case: { type: "string" },
      "case-dir": { type: "string" },
      project: { type: "string" },
      "work-dir": { type: "string" },
      "budget-tokens": { type: "string" },
      "budget-calls": { type: "string" },
      "budget-minutes": { type: "string" },
      "stop-after": { type: "string" },
      "intent-file": { type: "string" },
      "finder-template": { type: "string" },
      aio: { type: "string" },
      engine: { type: "boolean" },
      "engine-url": { type: "string" },
      "engine-token-file": { type: "string" },
      "dry-run": { type: "boolean" },
      "allow-non-ancestor-base": { type: "boolean" },
    },
  });
  const engineUrl = values["engine-url"];
  const engineTokenFile = values["engine-token-file"];
  if (!values.engine && (engineUrl !== undefined || engineTokenFile !== undefined)) {
    throw new UsageError("--engine-url and --engine-token-file work only with --engine.");
  }
  if (engineUrl !== undefined) checkEngineUrl(engineUrl);
  const dir = caseDirOf(values);
  const caseDef = readCase(dir);
  if (!values.project)
    throw new UsageError("Give --project, the aio project that runs the review.");
  const stopAfter = values["stop-after"];
  if (stopAfter !== undefined && stopAfter !== "find" && stopAfter !== "verify") {
    throw new UsageError("--stop-after takes find or verify.");
  }
  const template = values["finder-template"];
  if (template !== undefined && !FinderTemplateSchema.safeParse(template).success) {
    throw new UsageError("--finder-template takes current or checklist.");
  }
  const finderTemplate = template as FinderTemplate | undefined;
  const budget: Partial<RunBudget> = {};
  const tokens = wholeCount("--budget-tokens", values["budget-tokens"]);
  const calls = wholeCount("--budget-calls", values["budget-calls"]);
  const minutes = count("--budget-minutes", values["budget-minutes"]);
  if (tokens !== undefined) budget.weightedTokens = tokens;
  if (calls !== undefined) budget.calls = calls;
  if (minutes !== undefined) budget.minutes = minutes;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const workDir = resolve(values["work-dir"] ?? join(".aio", "bench", `${caseDef.id}-${stamp}`));
  /** Checks the case's base in its new checkout, before the review starts. */
  const checkBase = () =>
    checkCaseBase(workDir, caseDef, {
      allowNonAncestorBase: values["allow-non-ancestor-base"] === true,
      warn: (m) => io.stderr(`review-bench: ${m}\n`),
    });
  // Planning first refuses a missing budget before anything is checked out.
  const argv = planStart({
    caseDef,
    workDir,
    project: values.project,
    budget,
    ...(stopAfter ? { stopAfter: stopAfter as RunStopAfter } : {}),
    ...(values["intent-file"] ? { intentFile: resolve(values["intent-file"]) } : {}),
    ...(finderTemplate ? { finderTemplate } : {}),
    extra: positionals,
  });
  if (values.engine) {
    if (values.aio) throw new UsageError("Give --aio or --engine, not both.");
    const intentFile = values["intent-file"] ? resolve(values["intent-file"]) : undefined;
    let intentText: string | undefined;
    if (intentFile) {
      try {
        intentText = readFileSync(intentFile, "utf8");
      } catch (error) {
        throw new UsageError(
          `Can't read the intent file ${intentFile}: ${(error as Error).message}`,
        );
      }
    }
    let body: Record<string, unknown>;
    try {
      body = planEngineStart({
        caseDef,
        workDir,
        project: values.project,
        budget,
        ...(stopAfter ? { stopAfter: stopAfter as RunStopAfter } : {}),
        ...(intentText !== undefined ? { intentText } : {}),
        ...(finderTemplate ? { finderTemplate } : {}),
        extra: positionals,
        runId: ulid(),
      });
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    const checked = EngineRunCreateSchema.safeParse(body);
    if (!checked.success) {
      throw new UsageError(
        `The run request isn't valid: ${checked.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
      );
    }
    if (values["dry-run"]) {
      io.stdout(`${JSON.stringify(body, null, 2)}\n`);
      return 0;
    }
    const target = engineTarget(io, {
      ...(engineUrl !== undefined ? { url: engineUrl } : {}),
      ...(engineTokenFile !== undefined ? { tokenFile: resolve(engineTokenFile) } : {}),
    });
    prepareCheckout(dir, workDir);
    io.stdout(`Checked out ${caseDef.id} in ${workDir}.\n`);
    checkBase();
    return startOnEngine(io, target, body);
  }
  const aio = values.aio ?? "aio";
  if (values["dry-run"]) {
    io.stdout(`${[aio, ...argv].map(shellQuote).join(" ")}\n`);
    return 0;
  }
  prepareCheckout(dir, workDir);
  io.stdout(`Checked out ${caseDef.id} in ${workDir}.\n`);
  checkBase();
  return io.exec(aio, argv);
}

/** Runs the command in `argv` (without the node and script paths) and returns its exit status. */
export async function main(argv: string[], io: Io = processIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "score":
        return await score(rest, io);
      case "results":
        return results(rest, io);
      case "compare":
        return compare(rest, io);
      case "bundle":
        return bundle(rest, io);
      case "run":
        return await run(rest, io);
      case undefined:
      case "help":
      case "--help":
        io.stdout(USAGE);
        return command === undefined ? 2 : 0;
      default:
        throw new UsageError(`${command} isn't a command.`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`review-bench: ${message}\n`);
    if (error instanceof UsageError) io.stderr(USAGE);
    return 2;
  }
}
