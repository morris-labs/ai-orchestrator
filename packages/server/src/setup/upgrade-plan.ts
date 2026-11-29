// What an upgrade does with the image: keep it, rebuild it with the CLIs it
// already carries, or rebuild it with the latest CLIs.
import fs from "node:fs";
import { engineContentMatches } from "@aio/contracts";

/** How old the image's agent CLIs can get before an upgrade updates them. */
export const CLI_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The file in the data directory that asks the next upgrade to update the
 * agent CLIs. `scripts/upgrade.sh --update-cli` writes it through
 * `install-server-unit.sh --request-cli-update`, before the package
 * install restarts the server.
 */
export const UPGRADE_REQUEST_FILE = "upgrade-request.json";

/** The CLI versions an image carries, or null for one it doesn't name. */
export interface CliVersions {
  claude: string | null;
  codex: string | null;
  copilot: string | null;
}

/** What the upgrade needs to know about the current image. */
export interface ImageUpgradeFacts {
  /**
   * The image's `aio.engine-version` label. An image built before the label
   * existed has none, and its engine reads as differing.
   */
  engineLabel: string | null;
  cli: CliVersions;
  /** When the image's CLIs were built, in milliseconds since the epoch. */
  cliBuiltAt: number | null;
}

export type UpgradePlan =
  /** The image already carries this server's engine and fresh CLIs. */
  | { action: "keep" }
  /** The engine differs: rebuild with the CLI versions the image carries. */
  | { action: "reuse-cli"; cli: CliVersions; cliBuiltAt: number }
  /** Rebuild with the latest CLIs, falling back to the pinned versions. */
  | { action: "update-cli"; reason: "requested" | "stale" | "no-image" };

/**
 * Decides what an upgrade does with the image. The engine counts as the
 * same only when the image's label names the content hash this server
 * expects. The CLIs update when the owner asked or when they're older than
 * `maxCliAgeMs`, or of unknown age.
 */
export function planUpgrade(input: {
  image: ImageUpgradeFacts | null;
  expectedEngine: string;
  updateCliRequested: boolean;
  now: number;
  maxCliAgeMs?: number;
}): UpgradePlan {
  const { image } = input;
  if (!image) return { action: "update-cli", reason: "no-image" };
  if (input.updateCliRequested) return { action: "update-cli", reason: "requested" };
  const maxAge = input.maxCliAgeMs ?? CLI_MAX_AGE_MS;
  if (image.cliBuiltAt === null || input.now - image.cliBuiltAt > maxAge)
    return { action: "update-cli", reason: "stale" };
  if (engineContentMatches(image.engineLabel, input.expectedEngine)) return { action: "keep" };
  return { action: "reuse-cli", cli: image.cli, cliBuiltAt: image.cliBuiltAt };
}

/** The build-arg name of each CLI version in `image/versions.env`. */
const CLI_PIN_KEYS: Record<keyof CliVersions, string> = {
  claude: "CLAUDE_CODE_VERSION",
  codex: "CODEX_VERSION",
  copilot: "COPILOT_VERSION",
};

/**
 * The `scripts/build-image.sh --upgrade` options for a plan. A CLI update
 * needs none, because the upgrade build tries the latest CLIs by default.
 * A rebuild with the image's CLIs pins each version the image names and
 * carries their build time into the new image.
 */
export function upgradeBuildArgs(plan: UpgradePlan): string[] {
  if (plan.action !== "reuse-cli") return [];
  const args = ["--reuse-cli"];
  for (const key of Object.keys(CLI_PIN_KEYS) as (keyof CliVersions)[]) {
    const version = plan.cli[key];
    if (version) args.push("--pin", `${CLI_PIN_KEYS[key]}=${version}`);
  }
  args.push("--cli-built-at", String(Math.floor(plan.cliBuiltAt / 1000)));
  return args;
}

/** Reads the upgrade request. A missing or unreadable file asks for nothing. */
export function readUpgradeRequest(file: string): { updateCli: boolean } {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { updateCli?: unknown };
    return { updateCli: parsed?.updateCli === true };
  } catch {
    return { updateCli: false };
  }
}

/** Removes the upgrade request once an upgrade has carried it out. */
export function clearUpgradeRequest(file: string): void {
  fs.rmSync(file, { force: true });
}
