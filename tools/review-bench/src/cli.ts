// The review-bench command: score a run, make a case bundle, or start a
// bounded benchmark run.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { RunBudget, RunStopAfter } from "@aio/contracts";
import { makeBundle, prepareCheckout, readCase } from "./bundle.js";
import { formatReport } from "./format.js";
import { loadKey } from "./key.js";
import { planStart } from "./run.js";
import { scoreRun, type Labels } from "./score.js";

/** Where `main` writes and how it runs a command, so tests can watch both. */
export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Runs `cmd` with `args`, attached to the terminal, and returns its exit status. */
  exec(cmd: string, args: string[]): number;
}

export const processIo: Io = {
  stdout: (t) => void process.stdout.write(t),
  stderr: (t) => void process.stderr.write(t),
  exec: (cmd, args) => spawnSync(cmd, args, { stdio: "inherit" }).status ?? 1,
};

/** The `cases` folder that ships with this package. */
export const CASES_DIR = fileURLToPath(new URL("../cases/", import.meta.url));

export const USAGE = `Usage:
  review-bench score (--case ID | --case-dir DIR | --key FILE) [--labels FILE] [--json] RUN_DIR
  review-bench bundle (--case ID | --case-dir DIR) --source REPO
  review-bench run (--case ID | --case-dir DIR) --project PROJECT_ID
      (--budget-tokens N | --budget-calls N | --budget-minutes N)...
      [--stop-after find|verify] [--intent-file FILE] [--work-dir DIR] [--aio PATH]
      [--dry-run] [-- AIO_REVIEW_START_OPTIONS...]

Cases: t4-pipeline, t4-baseline. A run refuses to start without a budget.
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
    },
  });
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
  return 0;
}

function bundle(args: string[], io: Io): number {
  const { values } = parseArgs({
    args,
    options: {
      case: { type: "string" },
      "case-dir": { type: "string" },
      source: { type: "string" },
    },
  });
  if (!values.source) throw new UsageError("Give --source, the case's source repository.");
  const out = makeBundle(caseDirOf(values), values.source);
  io.stdout(`Wrote ${out}.\n`);
  return 0;
}

function run(args: string[], io: Io): number {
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
      aio: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const dir = caseDirOf(values);
  const caseDef = readCase(dir);
  if (!values.project)
    throw new UsageError("Give --project, the aio project that runs the review.");
  const stopAfter = values["stop-after"];
  if (stopAfter !== undefined && stopAfter !== "find" && stopAfter !== "verify") {
    throw new UsageError("--stop-after takes find or verify.");
  }
  const budget: Partial<RunBudget> = {};
  const tokens = count("--budget-tokens", values["budget-tokens"]);
  const calls = count("--budget-calls", values["budget-calls"]);
  const minutes = count("--budget-minutes", values["budget-minutes"]);
  if (tokens !== undefined) budget.weightedTokens = Math.round(tokens);
  if (calls !== undefined) budget.calls = Math.round(calls);
  if (minutes !== undefined) budget.minutes = minutes;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const workDir = resolve(values["work-dir"] ?? join(".aio", "bench", `${caseDef.id}-${stamp}`));
  // Planning first refuses a missing budget before anything is checked out.
  const argv = planStart({
    caseDef,
    workDir,
    project: values.project,
    budget,
    ...(stopAfter ? { stopAfter: stopAfter as RunStopAfter } : {}),
    ...(values["intent-file"] ? { intentFile: resolve(values["intent-file"]) } : {}),
    extra: positionals,
  });
  const aio = values.aio ?? "aio";
  if (values["dry-run"]) {
    io.stdout(`${[aio, ...argv].join(" ")}\n`);
    return 0;
  }
  prepareCheckout(dir, workDir);
  io.stdout(`Checked out ${caseDef.id} in ${workDir}.\n`);
  return io.exec(aio, argv);
}

/** Runs the command in `argv` (without the node and script paths) and returns its exit status. */
export async function main(argv: string[], io: Io = processIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "score":
        return await score(rest, io);
      case "bundle":
        return bundle(rest, io);
      case "run":
        return run(rest, io);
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
