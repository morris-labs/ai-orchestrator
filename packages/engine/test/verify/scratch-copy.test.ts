// Copying a review user's scratch folder back into the run record: only
// regular files the review user owns, read without following a link.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { copyScratchBack } from "../../src/verify/review-user.js";
import { tempDir } from "../tmp.js";

const uid = process.getuid?.() ?? 0;

function volume(): { root: string; scratch: string; record: string; secret: string } {
  const base = tempDir("aio-scratch-copy-");
  const root = join(base, "aio-review");
  const scratch = join(root, "runs", "RUN", "scratch", "F-0001");
  mkdirSync(scratch, { recursive: true });
  const secret = join(base, "engine.token");
  writeFileSync(secret, "not-for-the-record\n", { mode: 0o600 });
  return { root, scratch, record: join(base, "record", "F-0001"), secret };
}

describe("copyScratchBack", () => {
  it("copies the scratch folder's regular files, subfolders included", async () => {
    const v = volume();
    writeFileSync(join(v.scratch, "repro.py"), "print(1)\n", { mode: 0o755 });
    mkdirSync(join(v.scratch, "lib"));
    writeFileSync(join(v.scratch, "lib", "helper.js"), "module.exports = 1;\n");
    const report = await copyScratchBack(v.scratch, v.record, { root: v.root, uid });
    expect(report.refused).toEqual([]);
    expect([...report.copied].sort()).toEqual(["lib/helper.js", "repro.py"]);
    expect(readFileSync(join(v.record, "repro.py"), "utf8")).toBe("print(1)\n");
    expect(readFileSync(join(v.record, "lib", "helper.js"), "utf8")).toBe("module.exports = 1;\n");
    // The record's copy is data: never executable.
    expect(statSync(join(v.record, "repro.py")).mode & 0o111).toBe(0);
  });

  it("refuses a link planted in the scratch folder and never copies its target", async () => {
    const v = volume();
    writeFileSync(join(v.scratch, "repro.sh"), "exit 1\n");
    symlinkSync(v.secret, join(v.scratch, "token"));
    mkdirSync(join(v.scratch, "sub"));
    symlinkSync(v.secret, join(v.scratch, "sub", "token"));
    symlinkSync(join(v.secret, ".."), join(v.scratch, "outside"));
    const report = await copyScratchBack(v.scratch, v.record, { root: v.root, uid });
    expect(report.copied).toEqual(["repro.sh"]);
    expect(report.refused.map((r) => r.path).sort()).toEqual(["outside", "sub/token", "token"]);
    expect(existsSync(join(v.record, "token"))).toBe(false);
    expect(existsSync(join(v.record, "sub", "token"))).toBe(false);
    expect(existsSync(join(v.record, "outside"))).toBe(false);
  });

  it("refuses a FIFO and a file over the size limit", async () => {
    const v = volume();
    execFileSync("mkfifo", [join(v.scratch, "pipe")]);
    writeFileSync(join(v.scratch, "big.bin"), Buffer.alloc(2048));
    writeFileSync(join(v.scratch, "ok.txt"), "ok\n");
    const report = await copyScratchBack(v.scratch, v.record, {
      root: v.root,
      uid,
      maxFileBytes: 1024,
    });
    expect(report.copied).toEqual(["ok.txt"]);
    expect(report.refused.map((r) => r.path).sort()).toEqual(["big.bin", "pipe"]);
  });

  it("refuses files owned by another uid", async () => {
    const v = volume();
    writeFileSync(join(v.scratch, "repro.py"), "print(1)\n");
    const report = await copyScratchBack(v.scratch, v.record, { root: v.root, uid: uid + 1 });
    expect(report.copied).toEqual([]);
    expect(report.refused).toEqual([
      { path: "", reason: expect.stringContaining(`not uid ${uid + 1}`) },
    ]);
  });

  it("copies nothing when the scratch folder itself is a link or lies outside the volume", async () => {
    const v = volume();
    const elsewhere = tempDir("aio-scratch-elsewhere-");
    writeFileSync(join(elsewhere, "x.txt"), "x\n");
    const linked = join(v.root, "runs", "RUN", "scratch", "F-0002");
    symlinkSync(elsewhere, linked);
    const viaLink = await copyScratchBack(linked, v.record, { root: v.root, uid });
    expect(viaLink.copied).toEqual([]);
    expect(viaLink.refused[0]?.reason).toMatch(/link|outside/);
    const outside = await copyScratchBack(elsewhere, v.record, { root: v.root, uid });
    expect(outside.copied).toEqual([]);
    expect(outside.refused[0]?.reason).toMatch(/outside/);
  });

  it("reports nothing to copy for a missing scratch folder", async () => {
    const v = volume();
    const report = await copyScratchBack(join(v.scratch, "..", "F-0404"), v.record, {
      root: v.root,
      uid,
    });
    expect(report).toEqual({ copied: [], refused: [] });
  });
});
