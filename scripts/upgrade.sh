#!/usr/bin/env bash
# Build the checked-out revision and install it through the package upgrade.
#
# The upgrade keeps the agent CLIs the image already carries, unless they're
# older than seven days. With --update-cli, it updates them to their latest
# versions: the script leaves a request in the server's data directory,
# which the server's upgrade reads after the package install restarts it.
#
# The script asks for the sudo password first and keeps it fresh while it
# builds, so the package install at the end doesn't wait on a prompt.
#
# The build runs at low CPU and I/O priority, so the desktop stays
# responsive; set AIO_LOW_PRIORITY=0 to build at normal priority. See
# docs/resources.md.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/common.sh
. "$SCRIPT_DIR/lib/common.sh"
lower_priority "$0" "$@"
UPDATE_CLI=0
case "${1:-}" in
  --update-cli) UPDATE_CLI=1; shift ;;
esac
if (($#)); then
  echo 'Usage: scripts/upgrade.sh [--update-cli]' >&2
  exit 1
fi
# Ask for the sudo password before the build, which takes long enough for a
# prompt at the end to go unanswered. A background loop then renews the sudo
# timestamp until the script ends, so the install doesn't ask again. The
# loop's output goes to /dev/null, so its sleep holds no caller's pipe open.
sudo -v
(
  while kill -0 "$$" 2> /dev/null; do
    sleep 50
    sudo -n -v 2> /dev/null || exit 0
  done
) > /dev/null 2>&1 &
SUDO_KEEPALIVE=$!
# A private output directory prevents accidentally installing a stale .deb.
UPGRADE_OUT="$(mktemp -d)"
trap 'kill "$SUDO_KEEPALIVE" 2> /dev/null || true; rm -rf "$UPGRADE_OUT"' EXIT
"$SCRIPT_DIR/build-deb.sh" --out "$UPGRADE_OUT"
FIRST_PACKAGE=0
if [[ "$(dpkg-query -W -f='${Status}' ai-orchestrator 2>/dev/null || true)" != 'install ok installed' ]]; then
  FIRST_PACKAGE=1
  # The old checkout server may still have work open, even on the first
  # package install. The newly built CLI can snapshot its legacy API.
  AIO_UPGRADE_CLI="$SCRIPT_DIR/../packages/cli/dist/main.js" "$SCRIPT_DIR/install-server-unit.sh" --upgrade-prepare
fi
# The request outlives a failed install, so a retry still updates the CLIs.
if ((UPDATE_CLI)); then
  "$SCRIPT_DIR/install-server-unit.sh" --request-cli-update
fi
# Drop the old checkout override before postinst restarts the service.
"$SCRIPT_DIR/install-server-unit.sh" --remove-only
# apt needs to traverse the temporary directory as its sandbox user.
chmod 0755 "$UPGRADE_OUT"
sudo apt install --reinstall "$UPGRADE_OUT"/ai-orchestrator_*.deb

if ((FIRST_PACKAGE)); then
  "$SCRIPT_DIR/install-server-unit.sh"
  systemctl --user restart aio-server.service
  "$SCRIPT_DIR/install-server-unit.sh" --upgrade-finish
fi
