"""Checks for the review user in the image.

Run from the repository root:

    python3 -m unittest discover -s packaging/test -v

The image runs review agents as a second user, `aio-review`, which the
container user reaches through one passwordless sudo rule for one root-owned
launcher. These tests cover the build script's review uid and gid options,
the Dockerfile's review layer, the sudo rule, the git configuration, the
launcher, and the packaging of the files the layer copies. The image build
itself runs the check script in `image/review/`, which needs root.
"""

import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

from host_stand_ins import with_getent

ROOT = pathlib.Path(__file__).resolve().parents[2]
DOCKERFILE = ROOT / "image/Dockerfile"
VERSIONS = ROOT / "image/versions.env"
REVIEW = ROOT / "image/review"
REVIEW_FILES = ("aio-review-run", "check-review-user.sh", "gitconfig", "sudoers")
LAUNCHER_MAIN = "/usr/local/lib/ai-orchestrator/engine/dist/review-run-main.js"
# The request the image build sends the launcher; the engine's
# test/review-run/launcher.test.ts runs the same line from the Dockerfile.
CALL_CHECK_HEADER = (
    '{"v":1,"callId":"01JF0000000000000000000000","kind":"command","argv":["/bin/cat"],'
    '"cwd":"/var/lib/aio-review","timeoutMs":60000}'
)
# The browser check's request: node runs the image's check script, with the
# process limit that review calls get.
BROWSER_CHECK_HEADER = (
    '{"v":1,"callId":"01JF0000000000000000000001","kind":"command",'
    '"argv":["node","/usr/local/lib/ai-orchestrator/check-browsers.cjs","chromium"],'
    '"cwd":"/var/lib/aio-review","timeoutMs":180000,"nproc":4096}'
)
SUDOERS_LINES = [
    "Defaults!/usr/local/libexec/aio-review-run env_reset, !setenv, !use_pty, !log_output, "
    "closefrom=3, umask=0077, umask_override",
    "Defaults:aio-review !mail_no_user, !mail_badpass",
    "USER_NAME ALL=(aio-review:aio-review) NOPASSWD: /usr/local/libexec/aio-review-run",
]


def engine_version():
    for line in VERSIONS.read_text().splitlines():
        if line.startswith("AIO_ENGINE_VERSION="):
            return line.split("=", 1)[1]
    raise AssertionError("versions.env has no AIO_ENGINE_VERSION")


def render_sudoers(user):
    """Renders the sudoers template the way the Dockerfile does."""
    return (REVIEW / "sudoers").read_text().replace("@USER_NAME@", user)


def rule_lines(text):
    return [line for line in text.splitlines() if line.strip() and not line.startswith("#")]


class InstalledLayout:
    """An installed image context: scripts/ and image/ side by side, no workspace."""

    def __init__(self, tmp):
        self.tmp = pathlib.Path(tmp)
        shutil.copytree(ROOT / "scripts", self.tmp / "scripts")
        image = self.tmp / "image"
        (image / "keeper").mkdir(parents=True)
        (image / "dist").mkdir()
        shutil.copytree(REVIEW, image / "review")
        shutil.copytree(ROOT / "image/browsers", image / "browsers")
        shutil.copy(DOCKERFILE, image)
        shutil.copy(VERSIONS, image)
        for name in ("keeper.sh", "start-session.sh"):
            (image / "keeper" / name).write_text("#!/bin/sh\n")
        (image / f"dist/aio-engine-{engine_version()}.tgz").write_bytes(b"")
        # The host's own users never decide the result: getent is a stand-in.
        self.env = with_getent({**os.environ, "AIO_DATA_DIR": str(self.tmp / "data")}, self.tmp / "bin")

    def run(self, *args):
        return subprocess.run(
            [str(self.tmp / "scripts/build-image.sh"), "--print", *args],
            capture_output=True, text=True, env=self.env,
        )


class ReviewIdsTest(unittest.TestCase):
    def test_passes_the_default_review_ids(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = InstalledLayout(tmp).run("--uid", "1000", "--gid", "1000")
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertIn("--build-arg AIO_REVIEW_UID=64900", out.stdout)
            self.assertIn("--build-arg AIO_REVIEW_GID=64900", out.stdout)

    def test_passes_the_given_review_ids(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = InstalledLayout(tmp).run(
                "--uid", "1000", "--gid", "1000", "--review-uid", "64901", "--review-gid", "64902"
            )
            self.assertEqual(out.returncode, 0, out.stderr)
            self.assertIn("--build-arg AIO_REVIEW_UID=64901", out.stdout)
            self.assertIn("--build-arg AIO_REVIEW_GID=64902", out.stdout)

    def test_refuses_bad_review_ids(self):
        cases = {
            "root uid": ["--review-uid", "0"],
            "root gid": ["--review-gid", "0"],
            "not a number": ["--review-uid", "x"],
            "the user's uid": ["--uid", "64900"],
            "the user's gid": ["--gid", "64900"],
        }
        with tempfile.TemporaryDirectory() as tmp:
            layout = InstalledLayout(tmp)
            for name, args in cases.items():
                with self.subTest(name):
                    base = {"--uid": "1000", "--gid": "1000"}
                    for i in range(0, len(args), 2):
                        base[args[i]] = args[i + 1]
                    flat = [part for pair in base.items() for part in pair]
                    out = layout.run(*flat)
                    self.assertNotEqual(out.returncode, 0, name)
                    self.assertIn("review", out.stderr)

    def test_refuses_review_ids_the_host_uses(self):
        with tempfile.TemporaryDirectory() as tmp:
            layout = InstalledLayout(tmp)
            # The stand-in getent reports one host user and one host group.
            layout.env["GETENT_TAKEN"] = "passwd:64950 group:64951"
            ids = ("--uid", "1000", "--gid", "1000")
            out = layout.run(*ids, "--review-uid", "64950", "--review-gid", "64952")
            self.assertNotEqual(out.returncode, 0)
            self.assertRegex(out.stderr, r"uid 64950 .*host")
            out = layout.run(*ids, "--review-uid", "64952", "--review-gid", "64951")
            self.assertNotEqual(out.returncode, 0)
            self.assertRegex(out.stderr, r"gid 64951 .*host")
            out = layout.run(*ids, "--review-uid", "64952", "--review-gid", "64952")
            self.assertEqual(out.returncode, 0, out.stderr)

    def test_refuses_a_missing_review_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            layout = InstalledLayout(tmp)
            (layout.tmp / "image/review/sudoers").unlink()
            out = layout.run("--uid", "1000", "--gid", "1000")
            self.assertNotEqual(out.returncode, 0)
            self.assertIn("review/sudoers is missing", out.stderr)


class ReviewLayerTest(unittest.TestCase):
    def setUp(self):
        text = DOCKERFILE.read_text()
        self.text = text
        self.layer = text[text.index("ARG AIO_REVIEW_UID"):text.index("COPY dist/")]

    def test_layer_sits_between_the_cli_and_engine_layers(self):
        # The engine layer changes with every release, so the review layer
        # comes before it; it comes after every package install, so its
        # setuid sweep sees every program.
        order = [self.text.index(s) for s in ("ARG CACHEBUST=", "ARG AIO_REVIEW_UID", "COPY dist/")]
        self.assertEqual(order, sorted(order))
        self.assertNotIn("apt-get install", self.text[self.text.index("ARG AIO_REVIEW_UID"):])

    def test_creates_a_locked_user_that_cant_log_in(self):
        self.assertIn('groupadd -g "${AIO_REVIEW_GID}" aio-review', self.layer)
        # -l keeps a high uid from making huge sparse lastlog and faillog files.
        self.assertRegex(self.layer, r'useradd -l -u "\$\{AIO_REVIEW_UID\}" -g aio-review')
        self.assertIn("-s /usr/sbin/nologin", self.layer)
        self.assertIn("usermod -p '!' aio-review", self.layer)
        self.assertNotRegex(self.layer, r"usermod [^\n]*-a?G [^\n]*aio-review")

    def test_container_user_joins_the_trusted_group(self):
        self.assertIn("groupadd -r aio-trusted", self.layer)
        self.assertIn('usermod -aG aio-trusted "${USER_NAME}"', self.layer)

    def test_pins_sudo_ws(self):
        self.assertIn("update-alternatives --set sudo /usr/bin/sudo.ws", self.layer)

    def test_installs_the_rule_the_launcher_and_the_git_config(self):
        self.assertIn("visudo -cf /etc/sudoers.d/aio-review", self.layer)
        self.assertIn("/usr/local/libexec/aio-review-run", self.layer)
        self.assertIn("/etc/aio-review/gitconfig", self.layer)
        self.assertIn("/var/lib/aio-review", self.layer)

    def test_strips_world_execute_from_setuid_programs(self):
        self.assertIn("-perm -4000", self.layer)
        self.assertIn("chgrp aio-trusted", self.layer)

    def test_runs_the_check_script_last(self):
        check = self.layer.rindex("check-review-user.sh")
        self.assertGreater(check, self.layer.index("update-alternatives"))
        self.assertGreater(check, self.layer.index("-perm -4000"))
        self.assertIn('"${USER_NAME}" "${AIO_REVIEW_UID}" "${AIO_REVIEW_GID}"', self.layer[check:])

    def test_review_files_reach_every_build_context(self):
        ignore = (ROOT / "image/.dockerignore").read_text().splitlines()
        deb = (ROOT / "scripts/build-deb.sh").read_text()
        stage = (ROOT / "scripts/stage-runtime.mjs").read_text()
        for name in REVIEW_FILES:
            with self.subTest(name):
                self.assertTrue((REVIEW / name).is_file())
                self.assertIn(f"!review/{name}", ignore)
                self.assertIn(f"image/review/{name}", deb)
        self.assertIn('copyDir(path.join(ROOT, "image", "review"), path.join(image, "review"))', stage)


class SudoRuleTest(unittest.TestCase):
    def test_rule_is_the_planned_one(self):
        self.assertEqual(rule_lines(render_sudoers("USER_NAME")), SUDOERS_LINES)

    def test_only_passwordless_rule_targets_the_review_user_and_one_program(self):
        rules = [line for line in rule_lines(render_sudoers("dev")) if "NOPASSWD" in line]
        self.assertEqual(len(rules), 1)
        target, command = re.fullmatch(r"dev ALL=\(([^)]*)\) NOPASSWD: (.*)", rules[0]).groups()
        self.assertEqual(target, "aio-review:aio-review")
        self.assertEqual(command, "/usr/local/libexec/aio-review-run")

    def test_visudo_accepts_the_rule(self):
        # The image pins sudo.ws, so check with its visudo when this host
        # has one: a host whose visudo is sudo-rs rejects settings the image
        # relies on, such as log_output.
        visudo = next(
            (path for path in (shutil.which("visudo.ws"), "/usr/sbin/visudo.ws")
             if path and os.access(path, os.X_OK)),
            None,
        ) or shutil.which("visudo") or (
            "/usr/sbin/visudo" if os.access("/usr/sbin/visudo", os.X_OK) else None
        )
        if visudo is None:
            self.skipTest("visudo is missing")
        with tempfile.TemporaryDirectory() as tmp:
            rule = pathlib.Path(tmp) / "aio-review"
            rule.write_text(render_sudoers("dev"))
            rule.chmod(0o440)
            result = subprocess.run([visudo, "-cf", str(rule)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_dockerfile_has_no_other_passwordless_rule(self):
        text = DOCKERFILE.read_text()
        self.assertNotIn("NOPASSWD", text)


class GitConfigTest(unittest.TestCase):
    def test_trusts_every_checkout_and_runs_no_hooks(self):
        git = shutil.which("git")
        if git is None:
            self.skipTest("git is missing")
        config = str(REVIEW / "gitconfig")

        def get(key):
            return subprocess.run(
                [git, "config", "--file", config, "--get-all", key],
                check=True, capture_output=True, text=True,
            ).stdout.strip()

        self.assertEqual(get("safe.directory"), "*")
        self.assertEqual(get("core.hooksPath"), "/dev/null")
        self.assertEqual(get("protocol.file.allow"), "always")


class LauncherTest(unittest.TestCase):
    def launcher(self, tmp, main):
        text = (REVIEW / "aio-review-run").read_text()
        self.assertIn(LAUNCHER_MAIN, text)
        path = pathlib.Path(tmp) / "aio-review-run"
        path.write_text(text.replace(LAUNCHER_MAIN, str(main)))
        path.chmod(0o755)
        return path

    def test_is_a_posix_shell_script(self):
        self.assertTrue((REVIEW / "aio-review-run").read_text().startswith("#!/bin/sh\n"))
        self.assertTrue(os.access(REVIEW / "aio-review-run", os.X_OK))

    def test_refuses_to_run_until_the_engine_provides_its_main(self):
        with tempfile.TemporaryDirectory() as tmp:
            launcher = self.launcher(tmp, pathlib.Path(tmp) / "missing.js")
            result = subprocess.run([str(launcher), "probe"], capture_output=True, text=True)
            self.assertEqual(result.returncode, 69)
            self.assertEqual(result.stdout, "")
            self.assertIn("has no review launcher", result.stderr)

    @unittest.skipUnless(
        os.access("/usr/bin/node", os.X_OK) and os.access("/usr/bin/setpriv", os.X_OK),
        "needs /usr/bin/node and /usr/bin/setpriv",
    )
    def test_runs_the_engine_main_with_its_arguments(self):
        with tempfile.TemporaryDirectory() as tmp:
            main = pathlib.Path(tmp) / "main.js"
            main.write_text("console.log(JSON.stringify(process.argv.slice(2)));\nprocess.exit(7);\n")
            launcher = self.launcher(tmp, main)
            result = subprocess.run(
                [str(launcher), "kill", "CALL 1"], capture_output=True, text=True
            )
            self.assertEqual(result.returncode, 7, result.stderr)
            self.assertEqual(result.stdout.strip(), '["kill","CALL 1"]')


class EngineLauncherTest(unittest.TestCase):
    """The engine side of the launcher: its entry point and the build-time probe."""

    def setUp(self):
        text = DOCKERFILE.read_text()
        self.engine_layer = text[text.index("COPY dist/"):text.index("COPY --chmod=0755 keeper/")]

    def test_engine_builds_the_main_the_wrapper_runs(self):
        # tsc maps packages/engine/src/X.ts to dist/X.js.
        rel = LAUNCHER_MAIN.removeprefix("/usr/local/lib/ai-orchestrator/engine/dist/")
        self.assertTrue((ROOT / "packages/engine/src" / rel).with_suffix(".ts").is_file())

    def test_engine_layer_requires_the_main_and_probes_it_through_sudo(self):
        self.assertIn('test -f "${engine_pkg}/dist/review-run-main.js"', self.engine_layer)
        self.assertIn(
            'runuser -u "${USER_NAME}" -- sudo -n -u aio-review /usr/local/libexec/aio-review-run probe',
            self.engine_layer,
        )
        # The probe must report the engine the layer installed.
        self.assertIn('\\"engine\\":\\"${engine_ver}+${engine_hash}\\"', self.engine_layer)
        self.assertLess(
            self.engine_layer.index("aio-review-run probe"),
            self.engine_layer.index("rm -rf /tmp/aio-dist"),
        )

    def test_engine_layer_runs_one_real_call_through_the_launcher(self):
        # A command call exercises prlimit, setpriv, the request checks, and
        # the stdin and stdout relay, on the image's /var/lib/aio-review.
        layer = self.engine_layer
        self.assertIn(
            "'" + CALL_CHECK_HEADER + "'",
            layer,
        )
        self.assertIn(
            '| runuser -u "${USER_NAME}" -- sudo -n -u aio-review /usr/local/libexec/aio-review-run call)',
            layer,
        )
        self.assertIn('test "${call_out}" = review-call-ok', layer)
        # The call leaves no record or temporary folder in the image.
        # `ls -A` on two folders prints a header for each, so its output is
        # never empty; `find -mindepth 1` prints only what's inside them.
        self.assertIn(
            'test -z "$(find /var/lib/aio-review/calls /var/lib/aio-review/tmp -mindepth 1 -print -quit)"',
            layer,
        )
        self.assertNotIn("ls -A /var/lib/aio-review", layer)
        order = [
            layer.index(s)
            for s in ("aio-review-run probe", "aio-review-run call)", "rm -rf /tmp/aio-dist")
        ]
        self.assertEqual(order, sorted(order))

    def test_engine_layer_launches_chromium_through_the_launcher(self):
        # A command call that launches headless Chromium through Playwright
        # proves that the launcher's environment reaches the image's browsers
        # and package, as the review user, under the call's limits.
        layer = self.engine_layer
        self.assertIn("'" + BROWSER_CHECK_HEADER + "'", layer)
        self.assertIn('test "${browser_out}" = "chromium ok"', layer)
        self.assertLess(layer.index("aio-review-run call)"), layer.index("browser_out="))
        # The call leaves nothing behind, and the image ships an empty home.
        self.assertLess(
            layer.index("browser_out="),
            layer.index('test -z "$(find /var/lib/aio-review/calls /var/lib/aio-review/tmp -mindepth 1 -print -quit)"'),
        )
        self.assertIn("find /var/lib/aio-review/home -mindepth 1 -delete", layer)


class CheckScriptTest(unittest.TestCase):
    def test_checks_what_the_plan_requires(self):
        text = (REVIEW / "check-review-user.sh").read_text()
        for needle in (
            "/usr/sbin/nologin",
            "/usr/bin/sudo.ws",
            "aio-trusted",
            "/etc/sudoers.d/aio-review",
            "/usr/local/libexec/aio-review-run",
            "/etc/aio-review/gitconfig",
            "/var/lib/aio-review/home",
            "-perm -4000",
            "sudo -n -u aio-review",
        ):
            self.assertIn(needle, text)
        for program in ("su", "chsh", "chfn", "passwd", "gpasswd", "mount", "umount", "sudo.ws"):
            self.assertRegex(text, rf"\b{re.escape(program)}\b")

    def test_checks_that_the_review_user_can_install_tools(self):
        # The review user installs into its own home with npm, corepack's
        # pnpm, and pip, over the network, without root.
        text = (REVIEW / "check-review-user.sh").read_text()
        for needle in (
            "npm install",
            "pnpm --version",
            "pip install --user",
            "sudo -n true",
        ):
            self.assertIn(needle, text)
        # It can write nowhere outside the review volume that the image
        # shares: not the browsers, the Playwright package, or the toolchains.
        for path in ("/opt/ms-playwright", "/opt/playwright", "/usr/lib/node_modules", "/usr/local/bin"):
            self.assertIn(path, text)
        # The checks leave the image's review home empty.
        self.assertIn("find /var/lib/aio-review/home -mindepth 1 -delete", text)

    def test_is_executable(self):
        self.assertTrue(os.access(REVIEW / "check-review-user.sh", os.X_OK))

    def test_requires_the_programs_the_launcher_starts(self):
        text = (REVIEW / "check-review-user.sh").read_text()
        self.assertIn("for program in /usr/bin/prlimit /usr/bin/setpriv /usr/bin/node; do", text)
        self.assertIn('if [ ! -f "$program" ] || [ ! -x "$program" ]; then', text)


if __name__ == "__main__":
    unittest.main()
