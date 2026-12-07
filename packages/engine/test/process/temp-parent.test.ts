// The engine's temporary parent folder: where it is, what it accepts, and
// what makes the engine refuse to start.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  callTempPrefix,
  engineTempDir,
  engineTempParentPath,
  ensureEngineTempParent,
  makeCallTempDir,
} from "../../src/process/temp-parent.js";
import { readOnlyCheckoutPath, scriptCheckoutsDir } from "../../src/state/checkout.js";
import { baseWorktreePath } from "../../src/verify/verify.js";
import { tempDir } from "../tmp.js";

const uid = process.getuid?.() ?? 0;

describe("engineTempParentPath", () => {
  it("names a folder after the user under the base", () => {
    expect(engineTempParentPath("/tmp", 1000)).toBe("/tmp/aio-1000");
  });

  it("defaults to the system temporary folder and this process's uid", () => {
    expect(engineTempParentPath()).toBe(path.join(tmpdir(), `aio-${uid}`));
  });
});

describe("ensureEngineTempParent", () => {
  it("creates a missing folder with mode 0755", () => {
    const parent = path.join(tempDir("aio-temp-parent-"), "aio-1000");
    expect(ensureEngineTempParent(parent)).toBe(parent);
    const stat = lstatSync(parent);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.mode & 0o7777).toBe(0o755);
  });

  it("accepts an existing folder it owns, and sets its mode to 0755", () => {
    const parent = path.join(tempDir("aio-temp-parent-"), "aio-1000");
    mkdirSync(parent, { mode: 0o700 });
    chmodSync(parent, 0o700);
    expect(ensureEngineTempParent(parent)).toBe(parent);
    expect(lstatSync(parent).mode & 0o7777).toBe(0o755);
  });

  it("refuses a symbolic link, even to a folder it owns", () => {
    const holder = tempDir("aio-temp-parent-");
    const target = path.join(holder, "elsewhere");
    mkdirSync(target);
    const parent = path.join(holder, "aio-1000");
    symlinkSync(target, parent);
    expect(() => ensureEngineTempParent(parent)).toThrow(/symbolic link/);
  });

  it("refuses a folder that another user owns", () => {
    const parent = path.join(tempDir("aio-temp-parent-"), "aio-1000");
    mkdirSync(parent, { mode: 0o755 });
    expect(() => ensureEngineTempParent(parent, { uid: uid + 1 })).toThrow(
      new RegExp(`owned by uid ${uid}`),
    );
  });

  it("refuses a folder that other users can write", () => {
    const parent = path.join(tempDir("aio-temp-parent-"), "aio-1000");
    mkdirSync(parent);
    chmodSync(parent, 0o777);
    expect(() => ensureEngineTempParent(parent)).toThrow(/Other users can write/);
  });

  it("refuses a file in the folder's place", () => {
    const parent = path.join(tempDir("aio-temp-parent-"), "aio-1000");
    writeFileSync(parent, "");
    expect(() => ensureEngineTempParent(parent)).toThrow(/isn't a folder/);
  });
});

describe("engineTempDir", () => {
  it("returns the checked default parent folder", () => {
    const parent = engineTempDir();
    expect(parent).toBe(engineTempParentPath());
    const stat = lstatSync(parent);
    expect(stat.isDirectory()).toBe(true);
    expect(stat.uid).toBe(uid);
  });
});

describe("run checkout paths", () => {
  it("live under the engine's temporary folder", () => {
    const parent = engineTempParentPath();
    expect(readOnlyCheckoutPath("r1")).toBe(path.join(parent, "aio-tip-r1"));
    expect(scriptCheckoutsDir("r1")).toBe(path.join(parent, "aio-scripts-r1"));
    expect(baseWorktreePath("r1")).toBe(path.join(parent, "aio-base-r1"));
  });
});

describe("call temporary folders", () => {
  it("name the process that makes them, so the startup reaper can tell when it's gone", () => {
    expect(callTempPrefix("codex")).toBe(
      path.join(engineTempParentPath(), `aio-codex-${process.pid}-`),
    );
  });

  it("are removed when filling them fails", async () => {
    let made = "";
    await expect(
      makeCallTempDir("brief-base", async (dir) => {
        made = dir;
        writeFileSync(path.join(dir, "partial"), "");
        throw new Error("the copy failed");
      }),
    ).rejects.toThrow("the copy failed");
    expect(made.startsWith(callTempPrefix("brief-base"))).toBe(true);
    expect(existsSync(made)).toBe(false);
  });

  it("are kept, filled, when filling them works", async () => {
    const dir = await makeCallTempDir("brief-tests", async (at) => {
      writeFileSync(path.join(at, "brief.md"), "");
    });
    try {
      expect(existsSync(path.join(dir, "brief.md"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
