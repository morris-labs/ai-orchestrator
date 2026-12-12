// The review launcher's file helpers when a write fails part way, as on a
// full disk: no partial copy of the content stays behind.
import { readdirSync } from "node:fs";
import type * as FS from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { replaceFile, writeNewFile } from "../../src/review-run/files.js";
import { tempDir } from "../tmp.js";

const failing = vi.hoisted(() => ({ after: -1 }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof FS>();
  return {
    ...fs,
    // Writes `failing.after` bytes, then fails as a full disk does.
    writeSync: (fd: number, data: Buffer, off: number, len: number) => {
      if (failing.after < 0) return fs.writeSync(fd, data, off, len);
      if (failing.after === 0) {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        });
      }
      const n = fs.writeSync(fd, data, off, Math.min(len, failing.after));
      failing.after -= n;
      return n;
    },
  };
});

describe("a failed write", () => {
  it("leaves no file from writeNewFile or replaceFile", () => {
    const dir = tempDir("aio-files-fail-");
    try {
      failing.after = 20;
      expect(() => writeNewFile(`${dir}/a.json`, "x".repeat(100), 0o600)).toThrow(/ENOSPC/);
      failing.after = 20;
      expect(() =>
        replaceFile(dir, "auth.json", "x".repeat(100), 0o600, "01JF0000000000000000000000"),
      ).toThrow(/ENOSPC/);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      failing.after = -1;
    }
  });
});
