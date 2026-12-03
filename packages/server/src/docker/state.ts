// The host side of a project container's keeper state:
// `~/.ai-orchestrator/state/<container>/sessions` (live tmux sessions, rewritten
// every second), `mounts` (the mounts the container was created with),
// and `engine.token` (the engine's bearer token, mode 0600). The container can
// write this directory. `account-dirs.json` (each vendor's default account
// folder, for the engine) and `layout.json` live in a separate folder that the
// container mounts read-only.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ENGINE_ACCOUNT_DIRS_FILE,
  ENGINE_ACCOUNT_KEY_FILE,
  ENGINE_PROJECT_SETTINGS_FILE,
  type EngineAccountDirs,
  type EngineProjectSettings,
} from "@aio/contracts";
import { engineConfigDirFor, homePaths, type HostEnv } from "../records/env.js";
import { readRegularFileSync, replaceFileSync } from "../records/regular-file.js";

/** Seconds a sessions file stays trustworthy; an older one means the keeper is gone. */
export const STATE_MAX_AGE_SEC = 6;

export function stateDir(env: HostEnv, container: string): string {
  return path.join(homePaths(env).stateDir, container);
}

export function stateFile(env: HostEnv, container: string): string {
  return path.join(stateDir(env, container), "sessions");
}

export function mountsFile(env: HostEnv, container: string): string {
  return path.join(stateDir(env, container), "mounts");
}

/**
 * The engine token file's name in the state directory. The engine reads it
 * at the path the server passes in `ENGINE_ENV.tokenFile`.
 */
export const ENGINE_TOKEN_FILE_NAME = "engine.token";

export function engineTokenFile(env: HostEnv, container: string): string {
  return path.join(stateDir(env, container), ENGINE_TOKEN_FILE_NAME);
}

/**
 * Writes the engine token for a container about to start, readable by its
 * owner only. The token goes to a file rather than the container's
 * environment because every `docker exec`, and so every tmux session and
 * agent CLI, inherits that environment.
 */
export function writeEngineTokenFile(env: HostEnv, container: string, token: string): void {
  const dir = stateDir(env, container);
  fs.mkdirSync(dir, { recursive: true });
  const file = engineTokenFile(env, container);
  const tmp = `${file}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}

/** The names in a sessions file's content, one per line. */
export function parseSessions(content: string): string[] {
  return content
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

/**
 * The live sessions of a container according to its state file, or `[]`
 * when the file is missing, older than `STATE_MAX_AGE_SEC`, or not a regular
 * file. The container writes this directory, so a FIFO or a link there is
 * refused rather than read: a FIFO would block the server until a writer
 * appears.
 */
export function liveSessions(env: HostEnv, container: string): string[] {
  const file = stateFile(env, container);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return [];
  }
  if (!stat.isFile()) return [];
  if ((env.now().getTime() - stat.mtimeMs) / 1000 > STATE_MAX_AGE_SEC) return [];
  const content = readRegularFileSync(file);
  return content === null ? [] : parseSessions(content);
}

/** Live sessions of every container with a state directory. */
export function allLiveSessions(env: HostEnv): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(homePaths(env).stateDir);
  } catch {
    return [];
  }
  return names.flatMap((c) => liveSessions(env, c));
}

/**
 * Creates the state directory and removes a sessions file (or a directory at
 * its path) left by an earlier container of the same name, so it cannot pass for a live one. Returns the
 * bind `HOST:/run/aio`.
 */
export function prepareStateDir(env: HostEnv, container: string, mountPoint: string): string {
  const dir = stateDir(env, container);
  fs.mkdirSync(dir, { recursive: true });
  // The container can write this directory and might leave a directory at
  // the file's path; `recursive` removes that too and never follows a link.
  fs.rmSync(stateFile(env, container), { recursive: true, force: true });
  return `${dir}:${mountPoint}`;
}

/**
 * Records the mounts a container was created with, one `HOST:CONTAINER` per
 * line. The container can write the state directory, so the file is
 * replaced rather than written through: a link left at that path is
 * replaced, not followed, and a directory there is removed.
 */
export function writeMountsFile(env: HostEnv, container: string, mounts: readonly string[]): void {
  fs.mkdirSync(stateDir(env, container), { recursive: true });
  replaceFileSync(mountsFile(env, container), mounts.map((m) => `${m}\n`).join(""));
}

/**
 * The recorded mounts, or `null` when the container predates the file or
 * the path holds something other than a regular file.
 */
export function readMountsFile(env: HostEnv, container: string): string[] | null {
  const content = readRegularFileSync(mountsFile(env, container));
  return content === null ? null : parseSessions(content);
}

export function accountDirsFile(env: HostEnv, container: string): string {
  return path.join(engineConfigDirFor(env, container), ENGINE_ACCOUNT_DIRS_FILE);
}

export function projectSettingsFile(env: HostEnv, container: string): string {
  return path.join(engineConfigDirFor(env, container), ENGINE_PROJECT_SETTINGS_FILE);
}

/**
 * Writes the project settings the engine reads, such as the policy path as
 * the container sees it. The file is replaced rather than written through,
 * so the engine never reads half of it.
 */
export function writeProjectSettingsFile(
  env: HostEnv,
  container: string,
  settings: EngineProjectSettings,
): void {
  fs.mkdirSync(engineConfigDirFor(env, container), { recursive: true, mode: 0o700 });
  replaceFileSync(projectSettingsFile(env, container), `${JSON.stringify(settings)}\n`);
}

/** What a container was launched with, which a settings change can't alter. */
export interface ContainerLayout {
  /** True when the container mounts the accounts folder and has home links. */
  accounts: boolean;
  /** The Claude account folders with a `sessions` mount, as the container sees them. */
  claudeDirs: string[];
  /** The targets of account links that lead outside the account folder. */
  accountLinkTargets: string[];
}

function layoutFile(env: HostEnv, container: string): string {
  return path.join(engineConfigDirFor(env, container), "layout.json");
}

/** Records a container's layout, in the folder the container can't write. */
export function writeContainerLayout(
  env: HostEnv,
  container: string,
  layout: ContainerLayout,
): void {
  fs.mkdirSync(engineConfigDirFor(env, container), { recursive: true, mode: 0o700 });
  replaceFileSync(layoutFile(env, container), `${JSON.stringify(layout)}\n`);
}

/** A container's recorded layout, or `null` for one from before the record. */
export function readContainerLayout(env: HostEnv, container: string): ContainerLayout | null {
  const content = readRegularFileSync(layoutFile(env, container));
  if (content === null) return null;
  try {
    return JSON.parse(content) as ContainerLayout;
  } catch {
    return null;
  }
}

/**
 * Writes the default account folder of each vendor, as the container sees
 * it, for the engine's vendor calls. An empty object means no folder is
 * known, as in `host` mode. The file is replaced rather than written
 * through, for the same reason as `writeMountsFile()`.
 */
export function writeAccountDirsFile(
  env: HostEnv,
  container: string,
  dirs: EngineAccountDirs,
): void {
  fs.mkdirSync(stateDir(env, container), { recursive: true });
  fs.mkdirSync(engineConfigDirFor(env, container), { recursive: true, mode: 0o700 });
  replaceFileSync(accountDirsFile(env, container), `${JSON.stringify(dirs)}\n`);
  writeAccountKeyFile(env, container);
}

/** `DATA_DIR/account-key`: the host's account key secret. */
export function hostAccountKeyFile(env: HostEnv): string {
  return path.join(homePaths(env).dataDir, ENGINE_ACCOUNT_KEY_FILE);
}

/**
 * The host's account key secret, created once with 32 random bytes and
 * readable by its owner only. See `ENGINE_ACCOUNT_KEY_FILE`.
 */
export function hostAccountKey(env: HostEnv): string {
  const file = hostAccountKeyFile(env);
  const existing = readRegularFileSync(file)?.trim();
  if (existing && /^[0-9a-f]{64}$/.test(existing)) return existing;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const secret = crypto.randomBytes(32).toString("hex");
  replaceFileSync(file, `${secret}\n`, 0o600);
  return secret;
}

/**
 * Copies the host's account key secret into a container's engine config
 * folder, which the container mounts read-only, so every project's engine
 * keys usage samples alike.
 */
export function writeAccountKeyFile(env: HostEnv, container: string): void {
  const secret = hostAccountKey(env);
  const file = path.join(engineConfigDirFor(env, container), ENGINE_ACCOUNT_KEY_FILE);
  if (readRegularFileSync(file)?.trim() === secret) return;
  fs.mkdirSync(engineConfigDirFor(env, container), { recursive: true, mode: 0o700 });
  replaceFileSync(file, `${secret}\n`, 0o600);
}
