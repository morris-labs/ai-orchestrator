// Writes dist/identity: a short content hash of the built engine.
//
// The server compares this hash, not the release number, with the one an
// image carries, so a release that leaves the engine unchanged keeps its
// image. The build scripts run this file after tsc. The engine appends the
// hash to its version, scripts/build-image.sh records it in the image, and
// the server expects it.
//
// The hash covers what decides how the engine behaves:
//
// - Every file under the engine's dist/, except identity.
// - The engine's package.json, without its version field.
// - Each workspace dependency (such as @aio/contracts): the files under its
//   dist/ and its package.json, without its version field.
// - The workspace's pnpm-lock.yaml, which pins every third-party
//   dependency. It names workspace packages by link, not by version.
//
// It leaves out the release number, so a version-only bump keeps the hash.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Lists the files under `dir`, as sorted POSIX-style relative paths. */
function listFiles(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(dir, rel));
    else if (rel !== "identity") out.push(rel);
  }
  return out.sort();
}

/** Adds one named entry to the hash. */
function addEntry(hash, name, content) {
  hash.update(`${name}\0`);
  hash.update(content);
  hash.update("\0");
}

/** Adds the names and contents of the files under `dir`, prefixed with `label`. */
function addDir(hash, label, dir) {
  if (!existsSync(dir)) return;
  for (const rel of listFiles(dir))
    addEntry(hash, `${label}${rel}`, readFileSync(path.join(dir, rel)));
}

/** Reads a package.json without its version field, or null when it's missing. */
function packageWithoutVersion(file) {
  if (!existsSync(file)) return null;
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  delete pkg.version;
  return pkg;
}

/** Finds the workspace root above `dir`: the folder with pnpm-workspace.yaml. */
function workspaceRoot(dir) {
  let current = path.resolve(dir);
  while (true) {
    if (existsSync(path.join(current, "pnpm-workspace.yaml"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Hashes the names and contents of the files under `dir`. */
export function hashDist(dir) {
  const hash = createHash("sha256");
  addDir(hash, "", dir);
  return hash.digest("hex").slice(0, 12);
}

/**
 * Hashes the engine package at `pkgDir`: its dist/, its package.json and
 * those of its workspace dependencies without their version fields, their
 * dist/ folders, and the workspace lockfile.
 */
export function hashEngine(pkgDir) {
  const hash = createHash("sha256");
  addDir(hash, "", path.join(pkgDir, "dist"));
  const pkg = packageWithoutVersion(path.join(pkgDir, "package.json"));
  if (pkg) {
    addEntry(hash, "package.json", JSON.stringify(pkg));
    const deps = { ...pkg.dependencies };
    for (const name of Object.keys(deps).sort()) {
      if (!String(deps[name]).startsWith("workspace:")) continue;
      const link = path.join(pkgDir, "node_modules", ...name.split("/"));
      if (!existsSync(link))
        throw new Error(`The workspace dependency ${name} isn't linked at ${link}.`);
      const dep = realpathSync(link);
      addEntry(
        hash,
        `dep:${name}/package.json`,
        JSON.stringify(packageWithoutVersion(path.join(dep, "package.json"))),
      );
      addDir(hash, `dep:${name}/dist/`, path.join(dep, "dist"));
    }
  }
  const root = workspaceRoot(pkgDir);
  const lock = root && path.join(root, "pnpm-lock.yaml");
  if (lock && existsSync(lock)) addEntry(hash, "pnpm-lock.yaml", readFileSync(lock));
  return hash.digest("hex").slice(0, 12);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  writeFileSync(path.join(pkgDir, "dist", "identity"), `${hashEngine(pkgDir)}\n`);
}
