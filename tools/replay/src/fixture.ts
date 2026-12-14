// The replay fixture: a recorded build in a form that the engine's build
// harness can run again with no model call. `export.ts` writes one from a
// build folder and its branch; the engine's replay harness reads one.
//
// Layout, under the fixture folder:
//
//   fixture.json       this file's `Fixture`: what the build was, and the
//                      state a replay must end in
//   plan.json          the frozen build plan the build ran
//   base.bundle        the base tree, as a Git bundle of one commit
//   calls.json         `FixtureCall[]`, in the order the calls ended
//   patches/           each call's changes, `git diff --binary`
//   gates.json         `GatePhase[]`: the recorded command results
//   resolutions.json   `RecordedResolution[]`: how each escalation was resolved
//   reviews.json       `RecordedReview[]`: the build's review runs
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** The fixture format version that this tool writes and reads. */
export const FIXTURE_VERSION = 1;

/** The fixture's own file in the fixture folder. */
export const FIXTURE_FILE = "fixture.json";

/**
 * The repository path that a fixture's records name in place of the source
 * build's host path. A replay puts its own repository path back.
 */
export const REPO_PLACEHOLDER = "/workspace/project";

/** The home folder that a fixture's records name in place of a host user's. */
export const HOME_PLACEHOLDER = "/home/user";

/** The branch the base bundle holds the base commit on. */
export const BASE_BRANCH = "main";

/** How a replay answers the plan's commands. */
export type GateMode = "recorded" | "real";

/** One file of a call's changes, applied in order. */
export interface CallPatch {
  /** The patch file, relative to the fixture folder. */
  file: string;
  /** The commit message the call committed the changes with, or `null` for changes it left uncommitted. */
  commit: string | null;
}

/** One recorded agent call, answered by its call key. */
export interface FixtureCall {
  /** The engine's call key, such as `T3-attempt-1`. */
  key: string;
  vendor: string;
  model?: string;
  /** When the call ended in the source build. */
  at?: string;
  /** The call's answer, as `calls/KEY.json` recorded it. */
  output: unknown;
  /** The call's changes to the worktree, in order. */
  patches: CallPatch[];
  /**
   * True when the patches hold exactly the call's changes. False when the
   * export couldn't tell this call's changes from another call's, such as
   * two calls whose changes the engine committed together: `note` says
   * which call holds them.
   */
  isolated: boolean;
  note?: string;
}

/** One recorded run of a command. */
export interface GateRecord {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  /** The output the record kept, which can be only its tail. */
  output: string;
  /** The record file it came from, relative to the build folder. */
  source: string;
  /**
   * The engine's reading of the full output, when the record kept one: a red
   * check's `failed`, `passed`, or `error`. The output can be only its tail,
   * so a replay makes the output it returns read the same way.
   */
  outcome?: string;
  /** The failure lines the engine took from the full output, when the record kept them. */
  failures?: string[];
}

/**
 * The command results recorded after one call and before the next, in the
 * order they ran. `after` is the call key, or `null` for the results from
 * before the first call, such as preflight's.
 */
export interface GatePhase {
  after: string | null;
  results: GateRecord[];
}

/** The resolution request fields that a replay sends again. */
export interface ResolutionRequest {
  action: string;
  note?: string;
  order?: string[];
  decision?: unknown;
  push?: boolean;
  changes?: unknown[];
  own?: string[];
  setup?: string;
  cause?: string;
}

/** How one escalation of the source build was resolved. */
export interface RecordedResolution {
  /** The escalation's ID in the source build, such as `E2`. */
  id: string;
  kind: string;
  taskId: string | null;
  summary: string;
  /** When the source build raised it. */
  createdAt?: string;
  resolution: ResolutionRequest;
}

/** A review run of the source build, which a replay answers the review step with. */
export interface RecordedReview {
  /** The run's state, as the run manager reported it. */
  state: Record<string, unknown>;
  findings: Record<string, unknown>[];
  /** The commits the run's fixer made, in order. */
  patches: CallPatch[];
}

/** A task's final state. */
export interface ExpectedTask {
  status: string;
  attempts: number;
}

/** The state a replay must end in. A field that is `null` isn't checked. */
export interface ExpectedState {
  status: string;
  step: string | null;
  tasks: Record<string, ExpectedTask> | null;
  /** The kinds of the build's escalations, in the order they were raised. */
  escalations: string[];
  /** The locked tests, as `FILE > NAME`, sorted, or `null` when a replay doesn't check them. */
  lockedTests: string[] | null;
}

/** What `fixture.json` holds. */
export interface Fixture {
  version: typeof FIXTURE_VERSION;
  /** The build's slug, which the replay starts its build under. */
  slug: string;
  title: string;
  /** The repository path the records name: `REPO_PLACEHOLDER`. */
  repoPath: string;
  /** The base commit's tree: a Git bundle, or a folder of files for a hand-written fixture. */
  base: { bundle: string } | { files: string };
  plan: string;
  calls: string;
  /**
   * The pipeline steps the source build ran, in pipeline order, or `null`
   * for every step. A replay runs only these, so a step that an engine adds
   * after the recording doesn't make calls the fixture can't hold.
   */
  steps: string[] | null;
  gates: GateMode;
  /** The recorded command results, for `gates: recorded`. */
  gateResults: string | null;
  resolutions: string;
  reviews: string | null;
  expected: ExpectedState;
  /**
   * For a fixture cut short of the build's end: the call the engine must
   * make next. The replay ends there, and the expected state is the state
   * when the call starts.
   */
  end?: { call: string };
  /**
   * Call keys that an engine renamed after the recording: each key the
   * engine uses now, mapped to the fixture call that answers it, such as
   * `{ "coverage-check-round-2": "coverage-check" }`. A person adds these
   * after checking that the call is the same call under a new key.
   */
  aliases?: Record<string, string>;
  /** What the export could not reconstruct exactly, and what it changed. */
  notes: string[];
}

/** A fixture and its parts, as a replay uses them. */
export interface LoadedFixture {
  dir: string;
  fixture: Fixture;
  plan: unknown;
  calls: FixtureCall[];
  gates: GatePhase[];
  resolutions: RecordedResolution[];
  reviews: RecordedReview[];
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

/** Reads the fixture in `dir`. Throws for a missing file or another format version. */
export async function loadFixture(dir: string): Promise<LoadedFixture> {
  const fixture = await readJson<Fixture>(join(dir, FIXTURE_FILE));
  if (fixture.version !== FIXTURE_VERSION) {
    throw new Error(
      `The fixture in ${dir} has format version ${String(fixture.version)}; this tool reads version ${FIXTURE_VERSION}. Export it again.`,
    );
  }
  return {
    dir,
    fixture,
    plan: await readJson<unknown>(join(dir, fixture.plan)),
    calls: await readJson<FixtureCall[]>(join(dir, fixture.calls)),
    gates: fixture.gateResults ? await readJson<GatePhase[]>(join(dir, fixture.gateResults)) : [],
    resolutions: await readJson<RecordedResolution[]>(join(dir, fixture.resolutions)),
    reviews: fixture.reviews ? await readJson<RecordedReview[]>(join(dir, fixture.reviews)) : [],
  };
}
