"""Build entry-point behavior with Docker/npm stand-ins and an installed layout."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from host_stand_ins import add_getent

ROOT = Path(__file__).resolve().parents[2]


class ImageUpgradeTest(unittest.TestCase):
    def build(self, mode, args=None, upgrade=True, identity='0123456789ab'):
        with tempfile.TemporaryDirectory() as directory:
            tmp = Path(directory)
            shutil.copytree(ROOT / 'scripts', tmp / 'scripts')
            image = tmp / 'image'
            (image / 'dist').mkdir(parents=True)
            (image / 'keeper').mkdir()
            for name in ['Dockerfile', 'versions.env']:
                shutil.copy2(ROOT / 'image' / name, image / name)
            shutil.copytree(ROOT / 'image' / 'review', image / 'review')
            shutil.copytree(ROOT / 'image' / 'browsers', image / 'browsers')
            before = (image / 'versions.env').read_text()
            version = next(line.split('=', 1)[1] for line in before.splitlines() if line.startswith('AIO_ENGINE_VERSION='))
            (image / 'dist' / f'aio-engine-{version}.tgz').touch()
            if identity is not None:
                (image / 'dist' / 'engine-identity').write_text(identity + '\n')
            self.engine_version = version
            for name in ['keeper.sh', 'start-session.sh']:
                (image / 'keeper' / name).touch()
            bin_dir = tmp / 'bin'
            bin_dir.mkdir()
            docker = bin_dir / 'docker'
            docker.write_text('''#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  'buildx version') exit 0;;
  'image inspect '*previous) echo previous-image;;
  'image inspect previous-image') exit 0;;
  'image inspect '*) if [ -e "$BUILT" ]; then echo new-image; else echo old-image; fi;;
  # Like the containerd image store: moving the last tag deletes the old image.
  'image tag old-image '*) [ -e "$BUILT" ] && { echo "No such image: old-image" >&2; exit 1; };;
  'build '*)
    [ "$MODE" = fail ] && exit 1
    case "$*" in *CLAUDE_CODE_VERSION=99.0.0*) [ "$MODE" = fallback ] && exit 1;; esac
    case "$*" in *CLAUDE_CODE_VERSION=1.2.3*) [ "$MODE" = reusefail ] && exit 1;; esac
    touch "$BUILT";;
esac
exit 0
''')
            npm = bin_dir / 'npm'
            npm.write_text('#!/bin/sh\necho "npm $*" >> "$CALLS"\necho 99.0.0\n')
            for program in [docker, npm]:
                program.chmod(0o755)
            # The host's own users never decide the result: getent is a stand-in.
            add_getent(bin_dir)
            env = dict(os.environ, PATH=f'{bin_dir}:{os.environ["PATH"]}', AIO_DATA_DIR=str(tmp / 'data'), CALLS=str(tmp / 'calls'), BUILT=str(tmp / 'built'), MODE=mode)
            command = [str(tmp / 'scripts/build-image.sh')]
            if upgrade:
                command.append('--upgrade')
            command += ['--no-pack', '--uid', '1000', '--gid', '1000', '--user', 'tester', *(args or [])]
            result = subprocess.run(command, env=env, text=True, capture_output=True)
            calls = (tmp / 'calls').read_text() if (tmp / 'calls').exists() else ''
            return result, calls, before, (image / 'versions.env').read_text()

    def test_latest_build_updates_pins_and_keeps_one_previous(self):
        result, calls, _, pins = self.build('latest')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('AIO_UPGRADE_IMAGE=latest', result.stdout)
        self.assertIn('CLAUDE_CODE_VERSION=99.0.0', pins)
        self.assertLess(calls.index('image tag aio-agent aio-agent-upgrade:pending'), calls.index('build '))
        self.assertIn('image tag aio-agent-upgrade:pending aio-agent-upgrade:previous', calls)
        self.assertIn('image rm previous-image', calls)
        self.assertIn('image rm aio-agent-upgrade:pending', calls)

    def test_failed_latest_uses_pins_without_changing_them(self):
        result, calls, before, after = self.build('fallback')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('AIO_UPGRADE_IMAGE=pinned', result.stdout)
        self.assertIn('falling back', result.stderr)
        self.assertEqual(before, after)
        builds = [line for line in calls.splitlines() if line.startswith('build ')]
        self.assertEqual(len(builds), 2)
        self.assertIn('CLAUDE_CODE_VERSION=99.0.0', builds[0])
        self.assertNotIn('CLAUDE_CODE_VERSION=99.0.0', builds[1])

    def test_failed_pair_preserves_current_and_previous_images_and_pins(self):
        result, calls, before, after = self.build('fail')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('both the latest and the pinned', result.stderr)
        self.assertNotIn('aio-agent-upgrade:previous', calls.replace('image inspect --format {{.Id}} aio-agent-upgrade:previous', ''))
        self.assertNotIn('image rm previous-image', calls)
        self.assertIn('image rm aio-agent-upgrade:pending', calls)
        self.assertEqual(before, after)

    REUSE = ['--reuse-cli', '--pin', 'CLAUDE_CODE_VERSION=1.2.3', '--pin', 'CODEX_VERSION=4.5.6',
             '--pin', 'COPILOT_VERSION=7.8.9', '--cli-built-at', '1795000000']

    def builds(self, calls):
        return [line for line in calls.splitlines() if line.startswith('build ')]

    def test_reuse_builds_once_with_the_image_cli_versions_from_the_cache(self):
        result, calls, before, after = self.build('latest', self.REUSE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('AIO_UPGRADE_IMAGE=reused', result.stdout)
        builds = self.builds(calls)
        self.assertEqual(len(builds), 1)
        for pin in ['CLAUDE_CODE_VERSION=1.2.3', 'CODEX_VERSION=4.5.6', 'COPILOT_VERSION=7.8.9']:
            self.assertIn(f'--build-arg {pin}', builds[0])
        self.assertIn('--label aio.cli.claude=1.2.3', builds[0])
        self.assertIn('--label aio.cli.codex=4.5.6', builds[0])
        self.assertIn('--label aio.cli.copilot=7.8.9', builds[0])
        self.assertIn('--label aio.cli.built-at=1795000000', builds[0])
        self.assertIn(f'--label aio.engine-version={self.engine_version}+0123456789ab', builds[0])
        # Nothing busts the package or CLI layers, so the cache serves them.
        for buster in ['CACHEBUST=', 'CACHEBUST_PACKAGES=', '--no-cache', '--pull']:
            self.assertNotIn(buster, builds[0])
        self.assertNotIn('npm ', calls)
        self.assertEqual(before, after)
        self.assertIn('image tag aio-agent-upgrade:pending aio-agent-upgrade:previous', calls)

    def test_failed_reuse_falls_back_to_pins(self):
        result, calls, before, after = self.build('reusefail', self.REUSE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('AIO_UPGRADE_IMAGE=pinned', result.stdout)
        builds = self.builds(calls)
        self.assertEqual(len(builds), 2)
        self.assertIn('CLAUDE_CODE_VERSION=1.2.3', builds[0])
        self.assertNotIn('CLAUDE_CODE_VERSION=1.2.3', builds[1])
        self.assertEqual(before, after)

    def test_latest_build_labels_the_cli_versions_and_build_time(self):
        result, calls, _, _ = self.build('latest')
        self.assertEqual(result.returncode, 0, result.stderr)
        build = self.builds(calls)[0]
        self.assertIn('--label aio.cli.claude=99.0.0', build)
        self.assertRegex(build, r'--label aio.cli.built-at=[0-9]{10,}')
        self.assertIn(f'--label aio.engine-version={self.engine_version}+0123456789ab', build)

    def test_plain_build_with_pins_saves_nothing(self):
        result, calls, before, after = self.build('latest', ['--pin', 'CODEX_VERSION=4.5.6'], upgrade=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        build = self.builds(calls)[0]
        self.assertIn('--build-arg CODEX_VERSION=4.5.6', build)
        self.assertIn('--label aio.cli.codex=4.5.6', build)
        self.assertEqual(before, after)

    def test_no_engine_label_without_an_identity(self):
        result, calls, _, _ = self.build('latest', [], upgrade=False, identity=None)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('aio.engine-version', self.builds(calls)[0])

    def test_rejects_a_pin_for_anything_but_a_cli(self):
        result, _, _, _ = self.build('latest', ['--pin', 'NVM_VERSION=v1'], upgrade=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('--pin', result.stderr)
