// A review runner wired to a fake sudo (`test/review-run/fake-sudo.mjs`) that
// runs the built review launcher as the current user, with a fake vendor CLI
// as both the Claude and the Codex program. The launcher runs as the test's
// user, whose task count a real process cap would see, so the fixture gives
// it a stand-in `prlimit` that records its limits and drops them (see
// `test/review-run/nproc.ts`).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ReviewRunner } from "../../src/adapters/review-runner.js";
import { tempDir } from "../tmp.js";

const FAKE_SUDO = fileURLToPath(new URL("../review-run/fake-sudo.mjs", import.meta.url));

/** A fake vendor CLI: its first argument picks what it does. */
const FAKE_CLI = `#!/bin/bash
case "$1" in
  cat) cat ;;
  lines) printf 'one\\ntwo\\n'; printf 'err-text' >&2 ;;
  token) wc -c <&3 ;;
  exit) echo "out"; exit "$2" ;;
  stubborn) trap '' TERM; echo "pid $$"; while :; do sleep 0.05; done ;;
  leak) echo "key $ANTHROPIC_API_KEY"; echo "key $ANTHROPIC_API_KEY" >&2; exit 2 ;;
  slow) trap 'echo got-TERM; exit 3' TERM; echo "pid $$"; while :; do sleep 0.05; done ;;
  *) echo "unknown fake mode $1" >&2; exit 99 ;;
esac
`;

export interface Fixture {
  root: string;
  base: string;
  cwd: string;
  sudoLog: string;
  killAllLog: string;
  /** The limit options each call's `prlimit` got, one call per item. */
  limits: () => string[][];
  runner: (opts?: Partial<ConstructorParameters<typeof ReviewRunner>[0]>) => ReviewRunner;
  invocations: () => Array<{ argv: string[]; envLeak: boolean; pid: number }>;
}

export interface FixtureOptions {
  /** The fake vendor CLI's script. Default: the one above. */
  cli?: string;
  version?: string;
  refuse?: boolean;
  watch?: string;
  graceMs?: number;
}

export function reviewFixture(opts: FixtureOptions = {}): Fixture {
  const base = tempDir("review-runner-");
  const root = join(base, "aio-review");
  mkdirSync(root, { mode: 0o755 });
  for (const [name, mode] of [
    ["home", 0o700],
    ["claude", 0o700],
    ["codex", 0o755],
    ["runs", 0o755],
    ["calls", 0o755],
    ["tmp", 0o700],
  ] as const) {
    mkdirSync(join(root, name), { mode });
  }
  const cwd = join(base, "work");
  mkdirSync(cwd);
  const fakeCli = join(base, "fake-cli");
  writeFileSync(fakeCli, opts.cli ?? FAKE_CLI, { mode: 0o755 });
  const launcher = join(base, "aio-review-run");
  writeFileSync(launcher, "#!/bin/sh\nexit 69\n", { mode: 0o755 });
  const limitLog = join(base, "prlimit.log");
  const prlimit = join(base, "prlimit");
  // Records the options before `--`, then runs the program without limits.
  writeFileSync(
    prlimit,
    `#!/bin/sh\nopts=\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do opts="$opts $1"; shift; done\nshift\nprintf '%s\\n' "$opts" >> "${limitLog}"\nexec "$@"\n`,
    { mode: 0o755 },
  );
  const sudoLog = join(base, "sudo.log");
  const killAllLog = join(base, "kill-all.log");
  const config = join(base, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      paths: {
        root,
        gitConfig: join(base, "gitconfig"),
        programs: {
          claude: fakeCli,
          codex: fakeCli,
          git: "/usr/bin/git",
          prlimit,
          setpriv: "/usr/bin/setpriv",
        },
      },
      caller: { uid: 1000, user: "prime", home: "/home/prime" },
      graceMs: opts.graceMs ?? 300,
      killAllLog,
      sudoLog,
      launcher,
      version: opts.version ?? "9.9.9+test",
      refuse: opts.refuse ?? false,
      watch: opts.watch ?? "",
    }),
  );
  const sudo = join(base, "sudo");
  writeFileSync(sudo, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SUDO}" "${config}" "$@"\n`, {
    mode: 0o755,
  });
  return {
    root,
    base,
    cwd,
    sudoLog,
    killAllLog,
    limits: () =>
      existsSync(limitLog)
        ? readFileSync(limitLog, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => l.trim().split(" "))
        : [],
    runner: (o = {}) => new ReviewRunner({ sudo, launcher, engineVersion: "9.9.9+test", ...o }),
    invocations: () =>
      existsSync(sudoLog)
        ? readFileSync(sudoLog, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as { argv: string[]; envLeak: boolean; pid: number })
        : [],
  };
}
