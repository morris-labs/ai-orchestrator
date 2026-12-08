// Builds the environment of every process the review launcher starts. It
// starts from nothing: sudo already reset the caller's environment, and the
// launcher keeps none of what sudo left either.
import { join } from "node:path";
import type { Caller } from "./identity.js";
import { callTmpDir, reviewHome, vendorDir, REVIEW_USER, type ReviewPaths } from "./paths.js";
import { isAllowedEnvName, type CallRequest } from "./request.js";

/** The system folders on `PATH`, after the caller's toolchains. */
const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * The image's Playwright browsers and the folder that holds the `playwright`
 * package, both root-owned and readable by all (see the Playwright layer in
 * `image/Dockerfile`). With `NODE_PATH`, a script's `require("playwright")`
 * finds the package without an install.
 */
export const PLAYWRIGHT_BROWSERS_PATH = "/opt/ms-playwright";
export const PLAYWRIGHT_NODE_PATH = "/opt/playwright/node_modules";

/**
 * The variables every process gets: the review user's own home, the
 * caller's nvm and SDKMAN `current` folders on `PATH` (the image's
 * toolchains, readable by all), the review user's git configuration, and
 * the image's Playwright browsers and package. A request can't replace any
 * of them.
 */
export function buildBaseEnv(paths: ReviewPaths, caller: Caller): Record<string, string> {
  const nvm = join(caller.home, ".nvm");
  const sdkman = join(caller.home, ".sdkman");
  return {
    HOME: reviewHome(paths),
    USER: REVIEW_USER,
    LOGNAME: REVIEW_USER,
    SHELL: "/bin/bash",
    LANG: "C.UTF-8",
    PATH: `${join(nvm, "current/bin")}:${join(sdkman, "candidates/gradle/current/bin")}:${SYSTEM_PATH}`,
    NVM_DIR: nvm,
    SDKMAN_DIR: sdkman,
    GIT_CONFIG_GLOBAL: paths.gitConfig,
    GIT_TERMINAL_PROMPT: "0",
    PLAYWRIGHT_BROWSERS_PATH,
    NODE_PATH: PLAYWRIGHT_NODE_PATH,
  };
}

/**
 * The environment of a call: the base, the call's `TMPDIR`, the request's
 * allowed variables, then the vendor folder and credential variables. A
 * Claude access token never appears here: it travels on descriptor 3.
 */
export function buildCallEnv(
  request: CallRequest,
  paths: ReviewPaths,
  caller: Caller,
): Record<string, string> {
  const env = buildBaseEnv(paths, caller);
  const fixed = new Set(Object.keys(env));
  for (const [name, value] of Object.entries(request.env)) {
    const overridable = name === "LANG" || !fixed.has(name);
    if (overridable && isAllowedEnvName(name, request.kind)) env[name] = value;
  }
  env.TMPDIR = callTmpDir(paths, request.callId);
  if (request.kind === "claude" && request.account !== undefined) {
    env.CLAUDE_CONFIG_DIR = vendorDir(paths, "claude", request.account);
    if (request.secrets.oauthToken !== undefined) env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR = "3";
    if (request.secrets.apiKey !== undefined) env.ANTHROPIC_API_KEY = request.secrets.apiKey;
  }
  if (request.kind === "codex" && request.account !== undefined) {
    env.CODEX_HOME = vendorDir(paths, "codex", request.account);
    if (request.secrets.apiKey !== undefined) env.OPENAI_API_KEY = request.secrets.apiKey;
  }
  return env;
}
