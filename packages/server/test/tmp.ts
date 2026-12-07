// Temporary directories for tests. `setup-tmp.ts` removes every directory
// that `tempDir()` made once the test file that made it finishes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const made = new Set<string>();

/**
 * The longest base folder, in bytes, that keeps every Unix socket a test
 * opens under it within the 107-byte limit. The deepest, a secrets broker
 * socket under a test's data directory, adds about 70 bytes.
 */
export const MAX_SOCKET_BASE_BYTES = 32;

/**
 * The folder that test directories go in: the system temporary folder, or
 * `/tmp` when that folder's path is too long for the sockets that tests
 * open under it, such as in a sandbox that sets a deep `TMPDIR`.
 */
export function tempBase(system: string = os.tmpdir()): string {
  if (Buffer.byteLength(system) <= MAX_SOCKET_BASE_BYTES) return system;
  try {
    fs.accessSync("/tmp", fs.constants.W_OK);
    return "/tmp";
  } catch {
    // No short folder to use: a test that opens a socket fails, and the
    // server's error names the path that is too long.
    return system;
  }
}

/** Makes a directory under `tempBase()` and registers it for removal. */
export function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(tempBase(), prefix));
  made.add(dir);
  return dir;
}

/** Removes every directory `tempDir()` made so far. */
export function removeTempDirs(): void {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  made.clear();
}
