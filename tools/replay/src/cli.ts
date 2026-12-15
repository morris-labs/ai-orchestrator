// The replay command: export a recorded build as a replay fixture, or cut a
// fixture short. The engine's replay harness runs fixtures; see
// `packages/engine/test/replay/`.
import { parseArgs } from "node:util";
import { cutFixture } from "./cut.js";
import { exportFixture } from "./export.js";
import { SecretFound } from "./strip.js";

/** Where `main` writes, so tests can read it. */
export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
}

export const processIo: Io = {
  stdout: (t) => void process.stdout.write(t),
  stderr: (t) => void process.stderr.write(t),
};

export const USAGE = `Usage:
  replay export BUILD_DIR REPO OUT_DIR [--branch BRANCH] [--allow-secret TEXT]...
                [--alias KEY=RECORDED_KEY]...
  replay cut FIXTURE_DIR OUT_DIR (--at-escalation ID | --before-call KEY)

export   Writes a replay fixture of the build in BUILD_DIR, whose branch is in
         the repository REPO, to OUT_DIR. OUT_DIR must not exist, or be empty.
         The export refuses to write a fixture that holds a secret.
cut      Writes the fixture in FIXTURE_DIR, cut at an escalation of the build
         or before one of its calls, to OUT_DIR. The cut fixture ends at the
         call the engine must make next.

Options:
  --branch BRANCH         The branch to read. Default: the build's branch.
  --allow-secret TEXT     Let through a match of the secret rules whose
                          redacted line contains TEXT, after you checked
                          that it isn't a secret. The export prints each
                          match with its value redacted. Repeatable.
  --alias KEY=RECORDED_KEY
                          Answer the engine's call KEY with the recorded call
                          RECORDED_KEY, for a call that an engine renamed
                          after the recording. Repeatable.
  --at-escalation ID      Cut where the build raised escalation ID, such as E2.
  --before-call KEY       Cut before the call KEY, such as release-ui-check-1.
  -h, --help              Show this help.
`;

function kib(bytes: number): string {
  return `${Math.round(bytes / 1024)} KiB`;
}

/** Runs the command with `argv`, without the program name, and returns the exit status. */
export async function main(argv: string[], io: Io = processIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        branch: { type: "string" },
        "at-escalation": { type: "string" },
        "before-call": { type: "string" },
        "allow-secret": { type: "string", multiple: true },
        alias: { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    io.stderr(`replay: ${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...args] = positionals;
  if (values.help || command === undefined) {
    io.stdout(USAGE);
    return values.help ? 0 : 2;
  }
  try {
    if (command === "export" && args.length === 3) {
      const [buildDir, repo, outDir] = args as [string, string, string];
      const aliases: Record<string, string> = {};
      for (const entry of values.alias ?? []) {
        const at = entry.indexOf("=");
        if (at <= 0 || at === entry.length - 1) {
          io.stderr(`replay: --alias takes KEY=RECORDED_KEY, not ${entry}.\n\n${USAGE}`);
          return 2;
        }
        aliases[entry.slice(0, at)] = entry.slice(at + 1);
      }
      const report = exportFixture({
        buildDir,
        repo,
        outDir,
        ...(values.branch ? { branch: values.branch } : {}),
        ...(values["allow-secret"] ? { allowSecrets: values["allow-secret"] } : {}),
        ...(Object.keys(aliases).length > 0 ? { aliases } : {}),
      });
      io.stdout(
        [
          `Wrote the fixture ${report.outDir}: ${report.calls} calls, ${report.patches} patches, ${kib(report.bytes)}.`,
          ...report.notes.map((n) => `- ${n}`),
          "",
        ].join("\n"),
      );
      return 0;
    }
    if (command === "cut" && args.length === 2) {
      const [fixtureDir, outDir] = args as [string, string];
      const escalation = values["at-escalation"];
      const call = values["before-call"];
      if ((escalation === undefined) === (call === undefined)) {
        io.stderr(`replay: cut needs one of --at-escalation and --before-call.\n\n${USAGE}`);
        return 2;
      }
      const report = await cutFixture(
        fixtureDir,
        escalation !== undefined ? { escalation } : { call: call! },
        outDir,
      );
      io.stdout(
        `Wrote the fixture ${report.outDir}: ${report.calls} calls and ${report.resolutions} resolutions, ending at call ${report.end}.\n`,
      );
      return 0;
    }
  } catch (error) {
    io.stderr(
      `replay: ${error instanceof SecretFound ? error.message : String((error as Error).message ?? error)}\n`,
    );
    return 1;
  }
  io.stderr(`replay: unknown command or wrong arguments: ${argv.join(" ")}\n\n${USAGE}`);
  return 2;
}
