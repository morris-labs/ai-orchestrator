// A review runner wired to a fake sudo (`test/review-run/fake-sudo.mjs`)
// that runs the built review launcher as the current user, for the verify
// stage's isolated scratch, clones, setup commands, and script reruns.
//
// The launcher runs as the test's user, so the "review user" is the test's
// uid, and the volume is a temporary folder. A real `RLIMIT_NPROC` cap
// would count every task of that uid, so the fixture gives the launcher a
// stand-in `prlimit` that drops its limits and runs the program (the
// approach of `test/review-run/nproc.ts` on the Codex isolation branch).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ReviewRunner } from "../../src/adapters/review-runner.js";
import type { ReviewPaths } from "../../src/review-run/paths.js";
import { tempDir } from "../tmp.js";

const FAKE_SUDO = fileURLToPath(new URL("../review-run/fake-sudo.mjs", import.meta.url));

export interface ReviewUserFixture {
  /** The review volume, which stands in for `/var/lib/aio-review`. */
  root: string;
  paths: ReviewPaths;
  /** A runner whose probe reports isolation available. */
  runner: () => ReviewRunner;
  /** The launcher modes and arguments each sudo invocation got, in order. */
  invocations: () => string[][];
}

export function reviewUserFixture(
  opts: { refuse?: boolean; git?: string } = {},
): ReviewUserFixture {
  const base = tempDir("review-user-");
  const root = join(base, "aio-review");
  mkdirSync(root, { mode: 0o755 });
  const prlimit = join(base, "prlimit");
  writeFileSync(
    prlimit,
    '#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
    { mode: 0o755 },
  );
  const launcher = join(base, "aio-review-run");
  writeFileSync(launcher, "#!/bin/sh\nexit 69\n", { mode: 0o755 });
  const sudoLog = join(base, "sudo.log");
  const paths: ReviewPaths = {
    root,
    gitConfig: join(base, "gitconfig"),
    programs: {
      claude: "/bin/false",
      codex: "/bin/false",
      git: opts.git ?? "/usr/bin/git",
      prlimit,
      setpriv: "/usr/bin/setpriv",
    },
  };
  const config = join(base, "config.json");
  writeFileSync(
    config,
    JSON.stringify({
      paths,
      caller: { uid: 1000, user: "prime", home: "/home/prime" },
      graceMs: 300,
      killAllLog: join(base, "kill-all.log"),
      sudoLog,
      launcher,
      version: "9.9.9+test",
      refuse: opts.refuse ?? false,
      watch: "",
    }),
  );
  const sudo = join(base, "sudo");
  writeFileSync(sudo, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_SUDO}" "${config}" "$@"\n`, {
    mode: 0o755,
  });
  return {
    root,
    paths,
    runner: () => new ReviewRunner({ sudo, launcher, engineVersion: "9.9.9+test" }),
    invocations: () =>
      existsSync(sudoLog)
        ? readFileSync(sudoLog, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => (JSON.parse(l) as { argv: string[] }).argv.slice(4))
        : [],
  };
}
