// Runs the built review launcher as the current user, for tests only.
//
// Usage: node harness.mjs CONFIG_FILE MODE [ARGUMENT...]
//
// CONFIG_FILE is a JSON file with the review paths under a temporary
// folder, the fake caller that stands in for the sudo check, the grace
// period, and a file where `reap` records its kill instead of killing every
// process of the current user. Production runs src/review-run-main.ts,
// which takes none of this: its paths and checks are fixed in the code.
import { appendFileSync, readFileSync } from "node:fs";
import { runLauncher } from "../../dist/review-run/launcher.js";

const [configFile, ...argv] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configFile, "utf8"));

const code = await runLauncher(argv, {
  paths: config.paths,
  uid: process.getuid(),
  version: "0.0.0-test",
  graceMs: config.graceMs,
  verifyCaller: () => config.caller,
  killAll: () => appendFileSync(config.killAllLog, "kill -1 SIGKILL\n"),
});
process.exitCode = code;
