#!/usr/bin/env node
// The review launcher's entry point. The image's wrapper,
// /usr/local/libexec/aio-review-run, runs this file as the review user
// through sudo, under `setpriv --pdeathsig TERM`. See
// `src/review-run/launcher.ts` for the modes.
//
// Everything here is fixed: the paths come from `REVIEW_PATHS`, the caller
// check reads system files and the parent's status, and no argument,
// variable, or request field can change either.
import { runLauncher } from "./review-run/launcher.js";
import { REVIEW_PATHS } from "./review-run/paths.js";
import { processIdentitySources, verifyCaller } from "./review-run/identity.js";
import { readPackageVersion } from "./main/version.js";

/** Time between relaying a stop signal and SIGKILL to a call's group. */
const GRACE_MS = 5000;

const code = await runLauncher(process.argv.slice(2), {
  paths: REVIEW_PATHS,
  uid: process.getuid?.() ?? -1,
  version: readPackageVersion(),
  graceMs: GRACE_MS,
  verifyCaller: () => verifyCaller(processIdentitySources()),
  killAll: () => process.kill(-1, "SIGKILL"),
});
process.exitCode = code;
