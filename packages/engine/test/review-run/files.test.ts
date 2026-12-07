// The review launcher's file helpers: they never follow a link, never
// overwrite a file in place, and refuse a folder or file another user owns.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  ensureOwnDir,
  readOwnFile,
  replaceFile,
  writeNewFile,
} from "../../src/review-run/files.js";
import { tempDir } from "../tmp.js";

const uid = process.getuid?.() ?? 0;

describe("writeNewFile", () => {
  it("writes a file with the exact mode, whatever the umask", () => {
    const dir = tempDir("review-files-");
    const old = process.umask(0o077);
    try {
      writeNewFile(join(dir, "a.json"), "{}", 0o644);
    } finally {
      process.umask(old);
    }
    expect(readFileSync(join(dir, "a.json"), "utf8")).toBe("{}");
    expect(statSync(join(dir, "a.json")).mode & 0o777).toBe(0o644);
  });

  it("refuses a name that exists, and doesn't follow a planted link", () => {
    const dir = tempDir("review-files-");
    const target = join(dir, "target");
    writeFileSync(target, "keep");
    symlinkSync(target, join(dir, "link"));
    expect(() => writeNewFile(join(dir, "link"), "x", 0o600)).toThrow(/EEXIST/);
    expect(() => writeNewFile(target, "x", 0o600)).toThrow(/EEXIST/);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });
});

describe("replaceFile", () => {
  it("replaces a planted link with a file and leaves the link's target alone", () => {
    const dir = tempDir("review-files-");
    const target = join(dir, "target");
    writeFileSync(target, "keep");
    symlinkSync(target, join(dir, "auth.json"));
    replaceFile(dir, "auth.json", "new", 0o600, "01JF0000000000000000000000");
    expect(lstatSync(join(dir, "auth.json")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(dir, "auth.json"), "utf8")).toBe("new");
    expect(statSync(join(dir, "auth.json")).mode & 0o777).toBe(0o600);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });
});

describe("ensureOwnDir", () => {
  it("creates a missing folder with the mode", () => {
    const dir = join(tempDir("review-files-"), "calls");
    ensureOwnDir(dir, 0o700, uid);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("puts the mode back on a folder it owns", () => {
    const dir = join(tempDir("review-files-"), "codex");
    mkdirSync(dir, { mode: 0o777 });
    chmodSync(dir, 0o777);
    ensureOwnDir(dir, 0o755, uid);
    expect(statSync(dir).mode & 0o777).toBe(0o755);
  });

  it("refuses a link, a file, and a folder of another uid", () => {
    const base = tempDir("review-files-");
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "link"));
    writeFileSync(join(base, "file"), "");
    expect(() => ensureOwnDir(join(base, "link"), 0o700, uid)).toThrow(/link/);
    expect(() => ensureOwnDir(join(base, "file"), 0o700, uid)).toThrow(/isn't a folder/);
    expect(() => ensureOwnDir(join(base, "real"), 0o700, uid + 1)).toThrow(/owned by uid/);
    expect(readlinkSync(join(base, "link"))).toBe(join(base, "real"));
  });
});

describe("readOwnFile", () => {
  it("reads a regular file this uid owns", () => {
    const file = join(tempDir("review-files-"), "t.jsonl");
    writeFileSync(file, "line\n");
    expect(readOwnFile(file, uid, 1024).toString()).toBe("line\n");
  });

  it("refuses a link, another uid's file, a file over the limit, and a FIFO", () => {
    const base = tempDir("review-files-");
    writeFileSync(join(base, "secret"), "token");
    symlinkSync(join(base, "secret"), join(base, "link"));
    expect(() => readOwnFile(join(base, "link"), uid, 1024)).toThrow(/ELOOP|link/);
    expect(() => readOwnFile(join(base, "secret"), uid + 1, 1024)).toThrow(/owned by uid/);
    expect(() => readOwnFile(join(base, "secret"), uid, 2)).toThrow(/larger/);
    execFileSync("mkfifo", [join(base, "fifo")]);
    expect(() => readOwnFile(join(base, "fifo"), uid, 1024)).toThrow(/regular file/);
    expect(existsSync(join(base, "fifo"))).toBe(true);
  });
});
