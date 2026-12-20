// Shared scenario handling for the mock CLIs. A scenario file lists scripted
// responses; each call takes the first one whose `match` fits the prompt and
// whose `times` isn't used up. Use counts persist in a state file, so a
// sequence of separate CLI invocations walks through the script.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Reads all of stdin as text. */
export function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

/** Loads the scenario for `cli` from `MOCK_CLI_SCENARIO`, or a default that answers `{"findings":[]}`. */
export function loadScenario(cli) {
  const path = process.env.MOCK_CLI_SCENARIO;
  if (!path) return { path: null, responses: [{ output: { findings: [] } }] };
  const data = JSON.parse(readFileSync(path, "utf8"));
  const section = data[cli] ?? data;
  return { path, responses: Array.isArray(section.responses) ? section.responses : [] };
}

/** The engine's key for this call, from `AIO_CALL_KEY`, or `null` without one. */
export function callKey() {
  return process.env.AIO_CALL_KEY || null;
}

/**
 * Picks the response for `prompt` and records its use. A response with a
 * `key` answers only the call whose `AIO_CALL_KEY` is that key. Returns
 * `null` when nothing matches.
 */
export function pickResponse(cli, scenario, prompt) {
  return withLock(scenario.path, () => {
    const statePath = statePathFor(scenario.path);
    const state =
      statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
    const used = state[cli] ?? {};
    const key = callKey();
    const index = scenario.responses.findIndex(
      (r, i) =>
        (r.key === undefined || r.key === key) &&
        (r.match === undefined || new RegExp(r.match).test(prompt)) &&
        (r.times === undefined || (used[i] ?? 0) < r.times),
    );
    if (index >= 0 && statePath) {
      used[index] = (used[index] ?? 0) + 1;
      state[cli] = used;
      const tmp = `${statePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(state));
      renameSync(tmp, statePath);
    }
    return index >= 0 ? { index, response: scenario.responses[index] } : null;
  });
}

/**
 * Adds `turn` ({ input, output }) to session `id`'s running total in the
 * state file and returns the new total. Without a state file, the total is
 * the turn alone. The total stays in the state file, not in a vendor folder,
 * so a test never writes into the account folder its environment names.
 */
export function addSessionTotal(cli, scenario, id, turn) {
  const statePath = statePathFor(scenario.path);
  if (!statePath) return { ...turn };
  return withLock(scenario.path, () => {
    const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
    const key = `${cli}:sessions`;
    const sessions = state[key] ?? {};
    const prior = sessions[id] ?? { input: 0, output: 0 };
    const total = { input: prior.input + turn.input, output: prior.output + turn.output };
    sessions[id] = total;
    state[key] = sessions;
    const tmp = `${statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, statePath);
    return total;
  });
}

/** Appends one line describing this invocation to `MOCK_CLI_LOG`, when set. */
export function logCall(cli, entry) {
  const path = process.env.MOCK_CLI_LOG;
  if (!path) return;
  const key = callKey();
  appendFileSync(
    path,
    `${JSON.stringify({ cli, cwd: process.cwd(), pid: process.pid, ...(key ? { callKey: key } : {}), ...entry })}\n`,
  );
}

/** The answer text: `text` verbatim, or `output` as JSON. */
export function answerText(response) {
  if (typeof response.text === "string") return response.text;
  return JSON.stringify(response.output ?? { findings: [] });
}

/** Commits every change in the working directory with `message`, unless it is clean. */
function commitAll(message) {
  if (execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim() === "") return;
  execFileSync("git", ["add", "-A"], { stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Mock Agent",
      "-c",
      "user.email=mock-agent@example.com",
      "commit",
      "-q",
      "--no-verify",
      "-m",
      message,
    ],
    { stdio: "ignore" },
  );
}

/** Runs `git apply` with `args` on `file`; returns null on success, else Git's message. */
function gitApply(file, args) {
  try {
    execFileSync("git", ["apply", "--binary", "--whitespace=nowarn", ...args, file], {
      stdio: ["ignore", "ignore", "pipe"],
      encoding: "utf8",
    });
    return null;
  } catch (err) {
    return String(err?.stderr ?? err?.message ?? err).trim();
  }
}

/**
 * Applies `response.patches` in the working directory, in order: each is
 * `{ "file": PATH, "commit": MESSAGE }`, a `git diff --binary` patch that
 * `git apply` applies, and, with `commit`, a commit of every change after
 * it. A relative `file` is resolved against the scenario file's folder.
 *
 * A patch whose changes the working directory already has, such as locked
 * tests that the engine put back before the call, counts as applied. A
 * patch that applies only in part falls back to a three-way merge. Throws
 * when a patch doesn't apply.
 */
function applyPatches(response) {
  const from = process.env.MOCK_CLI_SCENARIO ? dirname(process.env.MOCK_CLI_SCENARIO) : ".";
  for (const patch of response.patches ?? []) {
    const file = resolve(from, patch.file);
    const failed = gitApply(file, []);
    if (failed !== null && gitApply(file, ["--reverse", "--check"]) !== null) {
      const merged = gitApply(file, ["--3way"]);
      if (merged !== null) {
        logCall("patch", { patchError: `${patch.file}: ${failed}` });
        throw new Error(`mock CLI: the patch ${file} doesn't apply: ${failed}`);
      }
    }
    if (patch.commit) commitAll(patch.commit);
  }
}

/**
 * Writes `response.writeFiles` ({ relative path: content }) under the working
 * directory, then applies `response.patches` (see `applyPatches`). With
 * `response.commit`, commits every change in the working directory with that
 * message afterward, as an agent that commits does. A clean working
 * directory gets no commit.
 *
 * With `confinement`, as for a confined call, it writes only the files that
 * `confinement.allows(absolutePath)` allows, skips the rest as the real CLI
 * denies them, applies no patch, and never commits.
 */
export function writeFiles(response, confinement) {
  for (const [file, content] of Object.entries(response.writeFiles ?? {})) {
    const target = resolve(process.cwd(), file);
    if (confinement && !confinement.allows(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  // A confined call has no shell, so it can't apply a patch or commit.
  if (confinement) return;
  applyPatches(response);
  if (response.commit) commitAll(response.commit);
}

/**
 * Runs `response.run`, a shell command, in the working directory, as an agent
 * runs one: its output goes nowhere, and a process that it starts in the
 * background keeps running. A command that fails fails the call.
 */
export function runCommand(response) {
  if (typeof response.run !== "string") return;
  execFileSync("sh", ["-c", response.run], { stdio: "ignore" });
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function newId() {
  return randomUUID();
}

function statePathFor(scenarioPath) {
  if (process.env.MOCK_CLI_STATE) return process.env.MOCK_CLI_STATE;
  return scenarioPath ? `${scenarioPath}.state.json` : null;
}

// How long a lock without an owner pid file may stand before it counts as
// left behind: the owner writes the file right after mkdir.
const LOCK_PIDLESS_STALE_MS = 2_000;

// Whether process PID is gone. EPERM means it exists under another user.
function processGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
}

// Whether LOCK was left by a mock that died while holding it: its pid file
// names a process that is gone, or it has no pid file and is old.
function lockIsStale(lock) {
  try {
    const pid = Number.parseInt(readFileSync(join(lock, "pid"), "utf8"), 10);
    if (Number.isInteger(pid) && pid > 0) return processGone(pid);
  } catch {
    // No pid file yet, or the lock is already gone: fall back to its age.
  }
  try {
    return Date.now() - statSync(lock).mtimeMs > LOCK_PIDLESS_STALE_MS;
  } catch {
    return false;
  }
}

// A directory lock: mkdir is atomic, so parallel invocations take turns.
// The holder writes its pid into the directory, so a later invocation can
// break a lock that a killed mock left behind instead of waiting it out.
function withLock(scenarioPath, fn) {
  const statePath = statePathFor(scenarioPath);
  if (!statePath) return fn();
  const lock = `${statePath}.lock`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(process.pid));
      break;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      if (lockIsStale(lock)) {
        // Renaming first means only one waiter breaks a given stale lock.
        const aside = `${lock}.stale-${process.pid}-${randomUUID()}`;
        try {
          renameSync(lock, aside);
          rmSync(aside, { recursive: true, force: true });
        } catch {
          // Another waiter broke it first.
        }
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`mock CLI: timed out waiting for ${lock}`, { cause: err });
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
