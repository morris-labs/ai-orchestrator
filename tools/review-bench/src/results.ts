// The results file: one result record per line, one record per case and run.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { BenchRecord } from "./record.js";

/** The results file's place under a project root. Git ignores `.aio/`. */
export const RESULTS_PATH = join(".aio", "review-bench", "results.jsonl");

/** The environment variable that overrides the results file. */
export const RESULTS_ENV = "REVIEW_BENCH_RESULTS";

/**
 * The default results file for work in `cwd`: under the main checkout of the
 * Git repository that holds `cwd`, so that every linked worktree shares one
 * file, or under `cwd` outside a repository.
 */
export function defaultResultsFile(cwd: string): string {
  let common: string;
  try {
    common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return join(cwd, RESULTS_PATH);
  }
  // A bare repository has no checkout to hold the file.
  if (basename(common) !== ".git") return join(cwd, RESULTS_PATH);
  return join(dirname(common), RESULTS_PATH);
}

/** Reads the records in `file`, or none when it doesn't exist. Calls `warn` for a line it skips. */
export function readResults(
  file: string,
  warn: (message: string) => void = () => {},
): BenchRecord[] {
  if (!existsSync(file)) return [];
  const out: BenchRecord[] = [];
  readFileSync(file, "utf8")
    .split("\n")
    .forEach((line, i) => {
      if (line.trim() === "") return;
      try {
        const record = JSON.parse(line) as BenchRecord;
        if (typeof record.runId !== "string" || typeof record.case !== "string") {
          throw new Error("it has no case or run ID");
        }
        out.push(record);
      } catch (error) {
        warn(`Skipped line ${i + 1} of ${file}: ${(error as Error).message}`);
      }
    });
  return out;
}

/**
 * Saves `record` in `file`: in place of the record of the same case and run,
 * or at the end. Writes a temporary file and renames it, so a reader never
 * sees half a file.
 */
export function saveResult(file: string, record: BenchRecord): void {
  const records = readResults(file);
  const at = records.findIndex((r) => r.case === record.case && r.runId === record.runId);
  if (at >= 0) records[at] = record;
  else records.push(record);
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, records.map((r) => `${JSON.stringify(r)}\n`).join(""));
  renameSync(temp, file);
}
