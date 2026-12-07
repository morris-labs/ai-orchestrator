// A fake `sudo` for the engine's review runner tests.
//
// Usage: node fake-sudo.mjs CONFIG_FILE -n -u aio-review LAUNCHER MODE [ARGUMENT...]
//
// A test writes a small shell wrapper that runs this file with its
// CONFIG_FILE, and gives the wrapper to `ReviewRunner` as its `sudo`. The
// fake checks the arguments that the image's sudo rule allows, records each
// invocation in the configuration's log, and runs the built review launcher
// in this process as the current user, the way `harness.mjs` does. Real sudo
// runs the launcher as a child; running it in-process keeps the signal path
// the same: a signal to this process reaches the launcher's relay.
//
// CONFIG_FILE fields: `paths`, `caller`, `graceMs`, and `killAllLog`, as for
// `harness.mjs`; `launcher`, the path the fake accepts; `sudoLog`, where it
// appends one JSON line per invocation; `version`, the engine identity
// `probe` reports; `refuse`, which makes it fail as `sudo -n` does without a
// rule; and `watch`, a value whose presence in the environment it records.
import { appendFileSync, readFileSync } from "node:fs";
import { runLauncher } from "../../dist/review-run/launcher.js";

const [configFile, ...argv] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configFile, "utf8"));

const watch = config.watch;
const envLeak =
  typeof watch === "string" && watch !== ""
    ? Object.entries(process.env).some(([k, v]) => k.includes(watch) || String(v).includes(watch))
    : false;
appendFileSync(config.sudoLog, `${JSON.stringify({ argv, envLeak, pid: process.pid })}\n`);

const [n, u, user, launcher, ...rest] = argv;
if (
  config.refuse ||
  n !== "-n" ||
  u !== "-u" ||
  user !== "aio-review" ||
  launcher !== config.launcher
) {
  process.stderr.write("sudo: a password is required\n");
  process.exit(1);
}

const code = await runLauncher(rest, {
  paths: config.paths,
  uid: process.getuid(),
  version: config.version ?? "0.0.0-test",
  graceMs: config.graceMs,
  verifyCaller: () => config.caller,
  killAll: () => appendFileSync(config.killAllLog, "kill -1 SIGKILL\n"),
});
process.exitCode = code;
