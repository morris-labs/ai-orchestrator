import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { engineIdentity } from "../../src/main/version.js";
import { tempDir } from "../tmp.js";

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../scripts/write-identity.mjs",
);

describe("engineIdentity", () => {
  it("appends the content hash to the version", () => {
    expect(engineIdentity("1.0.0-dev", "0123456789ab\n")).toBe("1.0.0-dev+0123456789ab");
  });

  it("is the plain version without a hash", () => {
    expect(engineIdentity("1.0.0-dev", null)).toBe("1.0.0-dev");
    expect(engineIdentity("1.0.0-dev", " \n")).toBe("1.0.0-dev");
  });
});

describe("scripts/write-identity.mjs", () => {
  // Runs a copy of the script in a scratch package, so it hashes that
  // package's dist/ and not the real one.
  function run(pkg: string): string {
    execFileSync(process.execPath, [path.join(pkg, "scripts", "write-identity.mjs")]);
    return fs.readFileSync(path.join(pkg, "dist", "identity"), "utf8").trim();
  }

  function scratch(): string {
    const pkg = tempDir("engine-identity-");
    fs.mkdirSync(path.join(pkg, "scripts"));
    fs.mkdirSync(path.join(pkg, "dist", "sub"), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(pkg, "scripts", "write-identity.mjs"));
    fs.writeFileSync(path.join(pkg, "dist", "index.js"), "export const a = 1;\n");
    fs.writeFileSync(path.join(pkg, "dist", "sub", "x.js"), "export const b = 2;\n");
    return pkg;
  }

  it("writes a short hex hash that changes with the engine code", () => {
    const pkg = scratch();
    const first = run(pkg);
    expect(first).toMatch(/^[0-9a-f]{12}$/);
    fs.writeFileSync(path.join(pkg, "dist", "sub", "x.js"), "export const b = 3;\n");
    expect(run(pkg)).not.toBe(first);
  });

  it("is the same for the same code, and ignores the identity file itself", () => {
    const pkg = scratch();
    expect(run(pkg)).toBe(run(pkg));
  });

  // A scratch workspace like the real one: pnpm-workspace.yaml and
  // pnpm-lock.yaml at the root, the engine in packages/engine, and a
  // workspace dependency that pnpm links into the engine's node_modules.
  function workspace(): { root: string; engine: string; contracts: string } {
    const root = tempDir("engine-workspace-");
    const engine = path.join(root, "packages", "engine");
    const contracts = path.join(root, "packages", "contracts");
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    fs.writeFileSync(path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nzod: 3.25.76\n");
    fs.mkdirSync(path.join(engine, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(engine, "dist"), { recursive: true });
    fs.copyFileSync(SCRIPT, path.join(engine, "scripts", "write-identity.mjs"));
    fs.writeFileSync(path.join(engine, "dist", "index.js"), "export const a = 1;\n");
    writePackage(engine, "@aio/engine", "1.0.0", { "@aio/contracts": "workspace:*", zod: "^3" });
    fs.mkdirSync(path.join(contracts, "dist"), { recursive: true });
    fs.writeFileSync(path.join(contracts, "dist", "index.js"), "export const c = 1;\n");
    writePackage(contracts, "@aio/contracts", "1.0.0", { zod: "^3" });
    fs.mkdirSync(path.join(engine, "node_modules", "@aio"), { recursive: true });
    fs.symlinkSync(contracts, path.join(engine, "node_modules", "@aio", "contracts"), "dir");
    return { root, engine, contracts };
  }

  function writePackage(
    dir: string,
    name: string,
    version: string,
    dependencies: Record<string, string>,
  ): void {
    fs.writeFileSync(
      path.join(dir, "package.json"),
      `${JSON.stringify({ name, version, type: "module", dependencies }, null, 2)}\n`,
    );
  }

  it("stays the same across a version-only bump", () => {
    const ws = workspace();
    const before = run(ws.engine);
    writePackage(ws.engine, "@aio/engine", "1.0.1", { "@aio/contracts": "workspace:*", zod: "^3" });
    writePackage(ws.contracts, "@aio/contracts", "1.0.1", { zod: "^3" });
    expect(run(ws.engine)).toBe(before);
  });

  it("changes with a workspace dependency's code", () => {
    const ws = workspace();
    const before = run(ws.engine);
    fs.writeFileSync(path.join(ws.contracts, "dist", "index.js"), "export const c = 2;\n");
    expect(run(ws.engine)).not.toBe(before);
  });

  it("changes with the engine's dependencies and the lockfile", () => {
    const ws = workspace();
    const before = run(ws.engine);
    writePackage(ws.engine, "@aio/engine", "1.0.0", { "@aio/contracts": "workspace:*", zod: "^4" });
    const changedSpec = run(ws.engine);
    expect(changedSpec).not.toBe(before);
    fs.writeFileSync(path.join(ws.root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nzod: 4.0.0\n");
    expect(run(ws.engine)).not.toBe(changedSpec);
  });
});
