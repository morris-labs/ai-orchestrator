// The project's policy path setting. The server writes it to
// `project-settings.json` in the folder the container mounts read-only
// (`ENGINE_CONFIG_MOUNT`) and rewrites it when the setting changes; the
// engine reads it each time it loads a policy, so a change needs no restart.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ENGINE_PROJECT_SETTINGS_FILE, EngineProjectSettingsSchema } from "@aio/contracts";

/** The project settings file in a folder such as `ENGINE_CONFIG_MOUNT`. */
export function projectSettingsFileIn(configDir: string): string {
  return join(configDir, ENGINE_PROJECT_SETTINGS_FILE);
}

/**
 * A function that reads the policy path in `file` on each call. A missing
 * file gives `undefined`, the default path. A file that can't be read or
 * isn't valid also gives `undefined`, and `warn` hears of it once.
 */
export function policyPathSource(
  file: string,
  warn?: (message: string) => void,
): () => string | undefined {
  const seen = new Set<string>();
  const once = (message: string) => {
    if (seen.has(message)) return;
    seen.add(message);
    warn?.(message);
  };
  return () => {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        once(`Couldn't read ${file}, so runs use the default policy path: ${String(error)}`);
      }
      return undefined;
    }
    try {
      return EngineProjectSettingsSchema.parse(JSON.parse(text)).policyPath;
    } catch {
      once(`${file} isn't valid, so runs use the default policy path.`);
      return undefined;
    }
  };
}
