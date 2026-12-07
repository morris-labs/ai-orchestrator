// The recorder for replay: what each seat call that can write changed in the
// build worktree, as a patch next to the call's record. A replay harness
// applies the patch in place of the agent's work, so a recorded build can
// run through the engine with no model call.
//
// The recorder only reads the worktree. Each snapshot is a commit that Git
// builds in a temporary index (`Git.snapshotWorktree`), so the worktree's
// files, its index, and the build branch stay as the call left them, and
// the engine goes on with the call exactly as it would without the recorder.
//
// Layout, under the build directory:
//
//   calls/patches/KEY.patch.gz   the call's changes, `git diff --binary`, gzip
//   calls/patches/KEY.json       the record: start and end, sizes, and a note
//                                when the patch is missing or over the cap
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { Git } from "../range/git.js";
import type { BuildStore } from "./store.js";
import { engineTempDir } from "../process/temp-parent.js";

const gzipAsync = promisify(gzip);

/** The most bytes a stored, compressed call patch can take. */
export const CALL_PATCH_CAP_BYTES = 8 * 1024 * 1024;

/**
 * The most bytes of uncompressed patch the recorder reads into memory. A
 * larger patch is recorded as over the cap without being compressed.
 */
export const CALL_PATCH_READ_LIMIT_BYTES = 256 * 1024 * 1024;

/** The worktree when a call starts: its `HEAD` and a commit of its whole tree. */
export interface CallPatchStart {
  head: string;
  /** A commit whose tree is the worktree, uncommitted and untracked files included. */
  snapshot: string;
}

/** What `calls/patches/KEY.json` holds. */
export interface CallPatchRecord {
  key: string;
  /** `HEAD` when the call started. */
  startHead: string;
  /** The worktree snapshot the patch applies to. */
  start: string;
  /** `HEAD` when the call ended, which differs from `startHead` when the agent committed. */
  endHead: string;
  /** The worktree snapshot that applying the patch to `start` gives. */
  end: string;
  /** The files the patch changes. */
  files: number;
  /** The patch's size before compression. */
  bytes: number;
  /** The stored file's size, or `null` when no patch file was stored. */
  storedBytes: number | null;
  /** The patch file's name in `calls/patches/`, or `null` when none was stored. */
  patch: string | null;
  /** Why no patch file was stored, such as a patch over the cap. Absent when one was. */
  note?: string;
  recordedAt: string;
}

/** Options for `recordCallPatch`. */
export interface CallPatchOptions {
  /** The cap on the compressed patch. Default: `CALL_PATCH_CAP_BYTES`. */
  capBytes?: number;
  /** The time the record names. */
  now: () => Date;
}

/** A snapshot of the worktree, built in a temporary index file. */
function snapshot(git: Git): Promise<string> {
  return git.snapshotWorktree(join(engineTempDir(), `aio-index-call-${randomUUID()}`));
}

/** Records the worktree before a call that can write. */
export async function callPatchStart(git: Git): Promise<CallPatchStart> {
  const head = await git.head();
  return { head, snapshot: await snapshot(git) };
}

/**
 * Saves the patch from `start` to the worktree as it stands now, with its
 * record, as `calls/patches/KEY.patch.gz` and `calls/patches/KEY.json`. A
 * patch whose compressed size is over the cap isn't stored; its record says
 * so. Returns the record.
 */
export async function recordCallPatch(
  git: Git,
  store: BuildStore,
  key: string,
  start: CallPatchStart,
  options: CallPatchOptions,
): Promise<CallPatchRecord> {
  const cap = options.capBytes ?? CALL_PATCH_CAP_BYTES;
  const endHead = await git.head();
  const end = await snapshot(git);
  const patchFile = store.callPatchPath(key);
  const recordFile = store.callPatchRecordPath(key);
  const files = (await git.run(["diff", "--no-renames", "--name-only", "-z", start.snapshot, end]))
    .split("\0")
    .filter((p) => p !== "").length;
  const base = { key, startHead: start.head, start: start.snapshot, endHead, end, files };
  // Git writes the patch to a file, so a large one never passes through a
  // pipe buffer; the recorder reads it only when it's under the read limit.
  const raw = join(engineTempDir(), `aio-call-patch-${randomUUID()}.patch`);
  let record: CallPatchRecord;
  try {
    await git.run([
      "diff",
      "--binary",
      "--full-index",
      "--no-renames",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      `--output=${raw}`,
      start.snapshot,
      end,
    ]);
    const bytes = (await stat(raw)).size;
    const at = options.now().toISOString();
    const skipped = (note: string): CallPatchRecord => ({
      ...base,
      bytes,
      storedBytes: null,
      patch: null,
      note,
      recordedAt: at,
    });
    await mkdir(dirname(patchFile), { recursive: true });
    await rm(patchFile, { force: true });
    if (bytes === 0) {
      record = skipped("The call changed no file.");
    } else if (bytes > CALL_PATCH_READ_LIMIT_BYTES) {
      record = skipped(
        `The patch is ${bytes} bytes before compression, over the read limit of ${CALL_PATCH_READ_LIMIT_BYTES} bytes, so it wasn't stored.`,
      );
    } else {
      const packed = await gzipAsync(await readFile(raw));
      if (packed.length > cap) {
        record = skipped(
          `The compressed patch is ${packed.length} bytes, over the cap of ${cap} bytes, so it wasn't stored.`,
        );
      } else {
        await store.writeBytes(patchFile, packed);
        record = {
          ...base,
          bytes,
          storedBytes: packed.length,
          patch: patchFile.slice(dirname(patchFile).length + 1),
          recordedAt: at,
        };
      }
    }
  } finally {
    await rm(raw, { force: true });
  }
  await store.writeJson(recordFile, record);
  return record;
}
