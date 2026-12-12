// File helpers for the review launcher, and for the engine when it reads
// files the review user wrote.
//
// Any process of the review user can plant a link or a file in the review
// volume. These helpers never follow a link at the last path component,
// never write into an existing file, and check owner and type on the open
// descriptor, not on the path.
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

const { O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = constants;

/**
 * Creates `path` with `content` and exactly `mode`. Fails with `EEXIST` when
 * anything, a link included, already has the name. When a later step fails,
 * such as a write on a full disk, it removes the file it created, so no
 * part of `content`, which can be a sign-in, stays behind.
 */
export function writeNewFile(path: string, content: string | Buffer, mode: number): void {
  const fd = openSync(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode);
  let written = false;
  try {
    fchmodSync(fd, mode);
    const data = typeof content === "string" ? Buffer.from(content) : content;
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
    written = true;
  } finally {
    closeSync(fd);
    if (!written) rmSync(path, { force: true });
  }
}

/**
 * Puts `content` at `dir/name` with exactly `mode`: writes a new temporary
 * file named after `tag`, then renames it over the name. A link at the name
 * is replaced, never followed.
 */
export function replaceFile(
  dir: string,
  name: string,
  content: string | Buffer,
  mode: number,
  tag: string,
): void {
  const temp = join(dir, `.${name}.${tag}.tmp`);
  rmSync(temp, { force: true });
  writeNewFile(temp, content, mode);
  try {
    renameSync(temp, join(dir, name));
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Creates folder `path` with `mode`, or checks the existing one: a real
 * folder, not a link, owned by `uid`. Sets `mode` when it differs. Throws an
 * error that names the problem.
 */
export function ensureOwnDir(path: string, mode: number, uid: number): void {
  try {
    mkdirSync(path, { mode });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error(`${path} is a symbolic link.`);
  if (!stat.isDirectory()) throw new Error(`${path} isn't a folder.`);
  if (stat.uid !== uid) throw new Error(`${path} is owned by uid ${stat.uid}, not uid ${uid}.`);
  if ((stat.mode & 0o7777) !== mode) chmodSync(path, mode);
}

/**
 * Reads at most the first `maxBytes` of `path`, which must be a regular
 * file that `uid` owns. Opens it as `readOwnFile` does.
 */
export function readOwnFilePrefix(path: string, uid: number, maxBytes: number): Buffer {
  const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${path} isn't a regular file.`);
    if (stat.uid !== uid) throw new Error(`${path} is owned by uid ${stat.uid}, not uid ${uid}.`);
    const buf = Buffer.alloc(Math.min(stat.size, maxBytes));
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads `path`, which must be a regular file of at most `maxBytes` that
 * `uid` owns. Opens it without following a link at the last component and
 * without blocking on a FIFO, and checks the open descriptor.
 */
export function readOwnFile(path: string, uid: number, maxBytes: number): Buffer {
  const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${path} isn't a regular file.`);
    if (stat.uid !== uid) throw new Error(`${path} is owned by uid ${stat.uid}, not uid ${uid}.`);
    if (stat.size > maxBytes) throw new Error(`${path} is larger than ${maxBytes} bytes.`);
    const buf = Buffer.alloc(stat.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}
