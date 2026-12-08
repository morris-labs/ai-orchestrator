"""Stand-ins for host commands, for tests that run the build scripts.

scripts/build-image.sh asks getent whether a host user or group holds the
review uid or gid. A test that let it ask the real host would pass or fail
by the host's users, so these tests put a getent stand-in first on PATH.
"""
import pathlib

GETENT = """#!/bin/sh
# A getent whose user and group databases are empty, except for the entries
# that GETENT_TAKEN lists as DATABASE:ID, such as passwd:64950 group:64951.
for entry in ${GETENT_TAKEN:-}; do
  if [ "$entry" = "$1:$2" ]; then
    echo "taken:x:$2:$2::/nonexistent:/usr/sbin/nologin"
    exit 0
  fi
done
exit 2
"""


def add_getent(bin_dir):
    """Writes the getent stand-in to BIN_DIR, creating it, and returns BIN_DIR."""
    bin_dir = pathlib.Path(bin_dir)
    bin_dir.mkdir(parents=True, exist_ok=True)
    path = bin_dir / "getent"
    path.write_text(GETENT)
    path.chmod(0o755)
    return bin_dir


def with_getent(env, bin_dir):
    """Returns ENV with the getent stand-in in BIN_DIR first on its PATH."""
    add_getent(bin_dir)
    return {**env, "PATH": f"{bin_dir}:{env.get('PATH', '')}"}
