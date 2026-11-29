#!/usr/bin/env node
// The `aio-drive` entry point. See `src/drive/cli.ts`.
import { driveMain } from "./drive/cli.js";

const code = await driveMain(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
});
process.exitCode = code;
