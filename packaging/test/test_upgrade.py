"""Package upgrade behavior through executable stand-ins; never replaces HOME.

The maintainer scripts run with AIO_MAINT_ROOT set to a scratch tree and a
PATH that holds only stand-ins and the few file tools the scripts need, so
they reach no system path and no system command. The tests pass the same in
CI, in a box, and on a host with the package installed.
"""
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / 'packaging/deb/scripts'
SH = shutil.which('sh')
APPS = ('boxes', 'review')
UNIT_SCRIPT = '/usr/share/ai-orchestrator/scripts/install-server-unit.sh'
# Real tools that the scripts use on files under the scratch root.
FILE_TOOLS = ('cat', 'cut', 'rm')
# Stand-ins for the commands that read or change the system. Each logs its
# arguments to $CALLS.
STAND_INS = {
    'getent': "printf 'alice:x:1000:1000::/home/alice:/bin/bash\\nbob:x:1001:1001::/home/bob:/bin/bash\\ncarol:x:1002:1002::/home/carol:/bin/bash\\n'",
    'systemctl': 'echo "systemctl $*" >> "$CALLS"; case "$*" in *carol@*) exit 1;; esac',
    'runuser': 'echo "runuser $*" >> "$CALLS"; echo "Upgrade summary: box restored"; if [ "$FAIL" = 1 ]; then exit 1; fi',
    'update-desktop-database': 'echo "update-desktop-database $*" >> "$CALLS"',
    'gtk-update-icon-cache': 'echo "gtk-update-icon-cache $*" >> "$CALLS"',
    'apparmor_parser': 'echo "apparmor_parser $*" >> "$CALLS"; exit "${PARSER_STATUS:-0}"',
    'chown': 'echo "chown $*" >> "$CALLS"',
    'chmod': 'echo "chmod $*" >> "$CALLS"',
}


class Sandbox:
    """A scratch root and a PATH of stand-ins for maintainer script runs.

    A tool named in `stubbed` gets a logging stand-in instead of the real one.
    """

    def __init__(self, directory, stubbed=()):
        tmp = Path(directory)
        self.root = tmp / 'root'
        self.root.mkdir()
        self.bin = tmp / 'bin'
        self.bin.mkdir()
        self.log = tmp / 'calls'
        programs = dict(STAND_INS, **{name: f'echo "{name} $*" >> "$CALLS"' for name in stubbed})
        for name, body in programs.items():
            path = self.bin / name
            path.write_text('#!/bin/sh\n' + body + '\n')
            path.chmod(0o755)
        for name in FILE_TOOLS:
            if name not in programs:
                (self.bin / name).symlink_to(shutil.which(name))

    def add(self, path, text=''):
        """Creates a file under the scratch root, with its folders."""
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)
        return target

    def mkdir(self, path):
        """Creates a folder under the scratch root."""
        (self.root / path).mkdir(parents=True, exist_ok=True)

    def run(self, script, *args, root=True, **env):
        """Runs a maintainer script with an environment built from nothing.

        With `root` false, AIO_MAINT_ROOT stays unset, as in a package install.
        """
        base = {'PATH': str(self.bin), 'CALLS': str(self.log)}
        if root:
            base['AIO_MAINT_ROOT'] = str(self.root)
        result = subprocess.run(
            [SH, str(SCRIPTS / script), *args], env={**base, **env}, capture_output=True, text=True
        )
        calls = self.log.read_text().splitlines() if self.log.exists() else []
        self.log.unlink(missing_ok=True)
        return result, calls


class UpgradeInstallTest(unittest.TestCase):
    def run_hook(self, previous='1.0.0', fail=False, installed=False):
        with tempfile.TemporaryDirectory() as directory:
            box = Sandbox(directory)
            box.mkdir('run/systemd/system')
            if installed:
                # The layout of a host with the package installed.
                box.mkdir('sys/kernel/security/apparmor')
                for app in APPS:
                    box.add(f'etc/apparmor.d/aio-{app}')
                    box.add(f'usr/lib/ai-orchestrator/{app}/chrome-sandbox')
            result, calls = box.run('postinst', 'configure', previous, FAIL=str(int(fail)))
            return result, calls, str(box.root)

    def test_upgrade_runs_for_each_enabled_user_and_prints_summary(self):
        result, calls, root = self.run_hook()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('systemctl daemon-reload', calls)
        for user in ['alice', 'bob']:
            self.assertIn(f'systemctl --user --machine={user}@ restart aio-server', calls)
            self.assertIn(f'runuser -u {user} -- {root}{UNIT_SCRIPT} --upgrade-finish', calls)
            self.assertIn(f'runuser -u {user} -- {root}{UNIT_SCRIPT} --upgrade-prepare', calls)
        self.assertEqual([c for c in calls if c.startswith('runuser -u carol')], [])
        self.assertIn('box restored', result.stdout)

    def test_upgrade_on_an_installed_layout_stays_in_its_root(self):
        result, calls, root = self.run_hook(installed=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        for app in APPS:
            helper = f'{root}/usr/lib/ai-orchestrator/{app}/chrome-sandbox'
            self.assertIn(f'apparmor_parser -r -T -W {root}/etc/apparmor.d/aio-{app}', calls)
            self.assertIn(f'chown root:root {helper}', calls)
            self.assertIn(f'chmod 0755 {helper}', calls)
        self.assertIn(f'runuser -u alice -- {root}{UNIT_SCRIPT} --upgrade-finish', calls)

    def test_failure_fails_configure_and_retry_runs_again(self):
        for _ in range(2):
            result, calls, root = self.run_hook(fail=True)
            self.assertNotEqual(result.returncode, 0)
            # The run fails because each user's upgrade step failed.
            for user in ['alice', 'bob']:
                self.assertIn(f'Could not record open work for {user}; upgrade failed.', result.stderr)
                self.assertIn(f'runuser -u {user} -- {root}{UNIT_SCRIPT} --upgrade-prepare', calls)
                self.assertNotIn(f'systemctl --user --machine={user}@ restart aio-server', calls)

    def test_fresh_install_keeps_enable_instructions(self):
        result, calls, root = self.run_hook(previous='')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('enable --now aio-server', result.stdout)
        # A fresh install restarts no user's server. It reloads units, so
        # aio.slice loads, and refreshes the desktop caches.
        self.assertEqual(calls, [
            'systemctl daemon-reload',
            f'update-desktop-database -q {root}/usr/share/applications',
            f'gtk-update-icon-cache -q -t -f {root}/usr/share/icons/hicolor',
        ])


class SandboxHelperTest(unittest.TestCase):
    """postinst gives chrome-sandbox the setuid bit only where Chromium needs it."""

    def helper_mode(self, apparmor=True, parser_status=0, userns_off=False):
        with tempfile.TemporaryDirectory() as directory:
            box = Sandbox(directory)
            if apparmor:
                box.mkdir('sys/kernel/security/apparmor')
            if userns_off:
                box.add('proc/sys/user/max_user_namespaces', '0\n')
            helper = box.add('usr/lib/ai-orchestrator/boxes/chrome-sandbox')
            result, calls = box.run('postinst', 'configure', '', PARSER_STATUS=str(parser_status))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f'chown root:root {helper}', calls)
            modes = [c.split()[1] for c in calls if c.startswith('chmod ') and c.endswith(str(helper))]
            self.assertEqual(len(modes), 1, calls)
            return modes[0]

    def test_loaded_profile_needs_no_setuid_bit(self):
        self.assertEqual(self.helper_mode(), '0755')

    def test_host_without_apparmor_sets_the_setuid_bit(self):
        self.assertEqual(self.helper_mode(apparmor=False), '4755')

    def test_profile_that_fails_to_load_sets_the_setuid_bit(self):
        self.assertEqual(self.helper_mode(parser_status=1), '4755')

    def test_user_namespaces_turned_off_set_the_setuid_bit(self):
        self.assertEqual(self.helper_mode(userns_off=True), '4755')


class MaintainerRootTest(unittest.TestCase):
    """AIO_MAINT_ROOT is a test hook: unset, the scripts act on host paths."""

    # Each path a maintainer script names, as the script spells it after
    # "$root". With AIO_MAINT_ROOT unset, "$root" is empty, so these are the
    # paths a package install acts on.
    PRODUCTION_PATHS = {
        'postinst': {
            '/sys/kernel/security/apparmor',
            '/proc/sys/kernel/unprivileged_userns_clone',
            '/proc/sys/user/max_user_namespaces',
            '/etc/apparmor.d/aio-$app',
            '/usr/lib/ai-orchestrator/$app/chrome-sandbox',
            '/run/systemd/system',
            '/usr/share/applications',
            '/usr/share/icons/hicolor',
            UNIT_SCRIPT,
        },
        'prerm': {
            '/sys/kernel/security/apparmor',
            '/etc/apparmor.d/aio-$app',
        },
        'postrm': {
            '/var/cache/apparmor/*/',
            '/run/systemd/system',
        },
    }
    # Paths a script can name without "$root": output redirections.
    UNROOTED = {'/dev/null'}

    @staticmethod
    def code(script):
        """The script's commands, without comments or here-documents."""
        lines, heredoc = [], None
        for line in (SCRIPTS / script).read_text().splitlines():
            if heredoc:
                if line.strip() == heredoc:
                    heredoc = None
                continue
            if line.lstrip().startswith('#'):
                continue
            match = re.search(r"<<-?\s*'?(\w+)'?", line)
            if match:
                heredoc = match.group(1)
            lines.append(line)
        return '\n'.join(lines)

    def test_code_finds_commands_outside_comments_and_here_documents(self):
        code = self.code('postinst')
        self.assertIn('chown root:root "$helper"', code)
        self.assertNotIn('sudo loginctl', code)
        self.assertNotIn('Load the AppArmor profiles', code)

    def test_every_path_goes_under_the_root(self):
        for script, expected in self.PRODUCTION_PATHS.items():
            with self.subTest(script=script):
                code = self.code(script)
                self.assertEqual(code.count('AIO_MAINT_ROOT'), 1, 'read AIO_MAINT_ROOT in one place')
                self.assertIn('root="${AIO_MAINT_ROOT:-}"', code)
                self.assertEqual(set(re.findall(r'\$root"?(/[^\s"]*)', code)), expected)
                bare = {
                    match.group(1)
                    for match in re.finditer(r'(?:^|(?<=[\s"\'=(]))(/[^\s"\';)]*)', code, re.M)
                    if not code[:match.start()].endswith('$root"')
                }
                self.assertEqual(bare - self.UNROOTED, set(), 'a path outside the test root')

    def test_unset_root_acts_on_the_production_paths(self):
        # The stand-ins replace every command that changes the system, so this
        # run only reads the host's paths and changes nothing on the host.
        with tempfile.TemporaryDirectory() as directory:
            box = Sandbox(directory)
            result, calls = box.run('postinst', 'configure', '1.0.0', root=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn('update-desktop-database -q /usr/share/applications', calls)
            self.assertIn('gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor', calls)
            self.assertIn(f'runuser -u alice -- {UNIT_SCRIPT} --upgrade-prepare', calls)
            self.assertIn(f'runuser -u alice -- {UNIT_SCRIPT} --upgrade-finish', calls)
            # Whether these run depends on the host; each names a host path.
            for call in calls:
                if call.startswith('apparmor_parser'):
                    self.assertRegex(call, r' /etc/apparmor\.d/aio-(boxes|review)$')
                if call.startswith(('chown', 'chmod')):
                    self.assertRegex(call, r' /usr/lib/ai-orchestrator/(boxes|review)/chrome-sandbox$')

    def test_unset_root_purges_the_production_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            # rm is a stand-in here, so the purge removes nothing on the host.
            box = Sandbox(directory, stubbed=('rm',))
            result, calls = box.run('postrm', 'purge', root=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            removed = [c.split()[2:] for c in calls if c.startswith('rm ')]
            self.assertEqual(len(removed), len(APPS), calls)
            for paths, app in zip(removed, APPS):
                for path in paths:
                    self.assertRegex(path, rf'^/var/cache/apparmor/[^/]+/aio-{app}$')

    def test_root_remove_and_purge_stay_in_the_root(self):
        with tempfile.TemporaryDirectory() as directory:
            box = Sandbox(directory)
            box.mkdir('run/systemd/system')
            box.mkdir('sys/kernel/security/apparmor')
            cached = [box.add(f'var/cache/apparmor/0123abcd.0/aio-{app}') for app in APPS]
            for app in APPS:
                box.add(f'etc/apparmor.d/aio-{app}')
            result, calls = box.run('prerm', 'remove')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(calls, [f'apparmor_parser -R {box.root}/etc/apparmor.d/aio-{app}' for app in APPS])
            result, calls = box.run('postrm', 'remove')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(calls, ['systemctl daemon-reload'])
            self.assertTrue(all(path.exists() for path in cached))
            result, calls = box.run('postrm', 'purge')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(calls, ['systemctl daemon-reload'])
            self.assertFalse(any(path.exists() for path in cached))


class CheckoutUpgradeTest(unittest.TestCase):
    def test_update_cli_records_the_request_before_the_install(self):
        lines = self.upgrade('--update-cli', unit_log='echo "unit $*" >> "$CALLS"')
        self.assertEqual(lines[:4], ['-v', 'build', 'unit --request-cli-update', 'unit --remove-only'])
        self.assertRegex(lines[4], r'^apt install --reinstall /.+/ai-orchestrator_1.0.0_amd64.deb$')

    def test_without_update_cli_records_no_request(self):
        lines = self.upgrade(unit_log='echo "unit $*" >> "$CALLS"')
        self.assertNotIn('unit --request-cli-update', lines)

    def test_stops_before_the_build_when_sudo_fails(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp = Path(directory)
            scripts = tmp / 'scripts'
            scripts.mkdir()
            shutil.copy2(ROOT / 'scripts/upgrade.sh', scripts / 'upgrade.sh')
            shutil.copytree(ROOT / 'scripts/lib', scripts / 'lib')
            log = tmp / 'calls'
            log.touch()
            programs = {
                scripts / 'build-deb.sh': 'echo build >> "$CALLS"',
                scripts / 'install-server-unit.sh': 'echo migrate >> "$CALLS"',
                tmp / 'sudo': 'echo "$*" >> "$CALLS"; exit 1',
                tmp / 'dpkg-query': "printf 'install ok installed'",
            }
            for path, body in programs.items():
                path.write_text('#!/bin/sh\n' + body + '\n')
                path.chmod(0o755)
            env = dict(os.environ, PATH=f'{tmp}:{os.environ["PATH"]}', CALLS=str(log))
            result = subprocess.run([str(scripts / 'upgrade.sh')], env=env, capture_output=True, text=True, timeout=30)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(log.read_text().splitlines(), ['-v'])

    def test_rejects_unknown_options(self):
        with self.assertRaises(AssertionError):
            self.upgrade('--bogus')

    def upgrade(self, *args, unit_log='echo migrate >> "$CALLS"'):
        with tempfile.TemporaryDirectory() as directory:
            tmp = Path(directory)
            scripts = tmp / 'scripts'
            scripts.mkdir()
            import shutil
            shutil.copy2(ROOT / 'scripts/upgrade.sh', scripts / 'upgrade.sh')
            shutil.copytree(ROOT / 'scripts/lib', scripts / 'lib')
            log = tmp / 'calls'
            programs = {
                scripts / 'build-deb.sh': 'echo build >> "$CALLS"; mkdir -p "$2"; touch "$2/ai-orchestrator_1.0.0_amd64.deb"',
                scripts / 'install-server-unit.sh': unit_log,
                tmp / 'sudo': 'echo "$*" >> "$CALLS"',
                tmp / 'dpkg-query': "printf 'install ok installed'",
            }
            for path, body in programs.items():
                path.write_text('#!/bin/sh\n' + body + '\n')
                path.chmod(0o755)
            env = dict(os.environ, PATH=f'{tmp}:{os.environ["PATH"]}', CALLS=str(log))
            result = subprocess.run([str(scripts / 'upgrade.sh'), *args], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            return log.read_text().splitlines()

    def test_builds_then_installs_exact_artifact_without_fetching(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp = Path(directory)
            scripts = tmp / 'scripts'
            scripts.mkdir()
            import shutil
            shutil.copy2(ROOT / 'scripts/upgrade.sh', scripts / 'upgrade.sh')
            shutil.copytree(ROOT / 'scripts/lib', scripts / 'lib')
            log = tmp / 'calls'
            programs = {
                scripts / 'build-deb.sh': 'echo build >> "$CALLS"; mkdir -p "$2"; touch "$2/ai-orchestrator_1.0.0_amd64.deb"',
                scripts / 'install-server-unit.sh': 'echo migrate >> "$CALLS"',
                tmp / 'sudo': 'echo "$*" >> "$CALLS"',
                tmp / 'dpkg-query': "printf 'install ok installed'",
                tmp / 'git': 'echo unexpected-git >> "$CALLS"; exit 1',
            }
            for path, body in programs.items():
                path.write_text('#!/bin/sh\n' + body + '\n')
                path.chmod(0o755)
            env = dict(os.environ, PATH=f'{tmp}:{os.environ["PATH"]}', CALLS=str(log))
            result = subprocess.run([str(scripts / 'upgrade.sh')], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            lines = log.read_text().splitlines()
            # sudo -v asks for the password before the build starts.
            self.assertEqual(lines[:3], ['-v', 'build', 'migrate'])
            self.assertRegex(lines[3], r'^apt install --reinstall /.+/ai-orchestrator_1.0.0_amd64.deb$')
            self.assertEqual(len(lines), 4)
