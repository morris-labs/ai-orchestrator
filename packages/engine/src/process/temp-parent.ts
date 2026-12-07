// The parent folder of every temporary path the engine makes: checkouts,
// index snapshots, patches, clones, and per-call configuration folders.
//
// The shared temporary folder lets every user create names in it. Under
// review isolation, a second user runs untrusted code in the container, and
// it could plant a link or a folder at a name the engine is about to use,
// such as `aio-tip-RUN_ID`. Every engine temporary path therefore lives in
// `aio-UID` under the temporary folder: a folder this user owns, mode 0755,
// that no other user can write. At startup the engine creates it, or checks
// that the existing one is a real folder (not a link) that it owns and that
// other users can't write, and refuses to start otherwise.
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";

/** The mode of the parent folder: others can traverse it and read checkouts. */
const PARENT_MODE = 0o755;

/** This process's uid, or 0 where the platform has none. */
function currentUid(): number {
  return process.getuid?.() ?? 0;
}

/** Where the parent folder lives: `aio-UID` under `base`. */
export function engineTempParentPath(base: string = tmpdir(), uid: number = currentUid()): string {
  return join(base, `aio-${uid}`);
}

export interface EnsureTempParentOptions {
  /** The uid that must own the folder. Default: this process's uid. */
  uid?: number;
}

/**
 * Creates `path` with mode 0755 when it's missing, or checks the existing
 * one: it must be a folder, not a symbolic link, owned by `options.uid`, and
 * not writable by group or others. Returns `path`. Throws an error that
 * names the problem when the folder fails a check.
 */
export function ensureEngineTempParent(
  path: string,
  options: EnsureTempParentOptions = {},
): string {
  const uid = options.uid ?? currentUid();
  try {
    mkdirSync(path, { mode: PARENT_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    throw new Error(`The engine's temporary folder ${path} is a symbolic link.`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`The engine's temporary folder ${path} isn't a folder.`);
  }
  if (stat.uid !== uid) {
    throw new Error(
      `The engine's temporary folder ${path} is owned by uid ${stat.uid}, not uid ${uid}.`,
    );
  }
  if ((stat.mode & 0o022) !== 0) {
    throw new Error(`Other users can write the engine's temporary folder ${path}.`);
  }
  // A folder this user owns: the umask or an earlier `chmod` can leave it
  // 0700, which hides checkouts from the review user.
  if ((stat.mode & 0o7777) !== PARENT_MODE) chmodSync(path, PARENT_MODE);
  return path;
}

let checkedDefault: string | null = null;

/**
 * The checked default parent folder for engine temporary paths. The first
 * call creates and checks it, and throws when it fails a check; the engine
 * makes that call at startup, so later calls return the path.
 */
export function engineTempDir(): string {
  const path = engineTempParentPath();
  if (checkedDefault !== path) {
    ensureEngineTempParent(path);
    checkedDefault = path;
  }
  return path;
}

/**
 * The path prefix of a temporary folder or file that one call uses:
 * `aio-KIND-PID-` in the engine's folder. The process id lets the startup
 * reaper (`temp-reaper.ts`) remove what a process that exited mid-call left.
 * Add a `KIND` to the reaper's list before you use it.
 */
export function callTempPrefix(kind: string, parent: string = engineTempDir()): string {
  return join(parent, `aio-${kind}-${process.pid}-`);
}

/**
 * Creates a call's temporary folder with `callTempPrefix(kind)` and fills it
 * with `fill`. Removes the folder and rethrows when `fill` throws, so a
 * failed fill leaves nothing behind. The caller removes the folder it gets.
 */
export async function makeCallTempDir(
  kind: string,
  fill: (dir: string) => Promise<void>,
  parent?: string,
): Promise<string> {
  const dir = await realpath(await mkdtemp(callTempPrefix(kind, parent)));
  try {
    await fill(dir);
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return dir;
}
