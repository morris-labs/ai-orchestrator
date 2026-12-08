#!/usr/bin/env bash
# Builds the AI Orchestrator container image.
#
# In a source checkout, the script deploys @aio/engine with its
# production dependencies at the versions in pnpm-lock.yaml and packs the
# result, node_modules included, into image/dist/. It then runs `docker
# build` on the image/ directory with every pin from image/versions.env as
# a build argument. The image build only unpacks the tarball, so every host
# gets the dependencies the workspace tests ran against, and none come from
# the npm registry. In an installed package (/usr/share/ai-orchestrator), the
# engine tarball ships in image/dist/ already, so the script skips packing.
#
# The CLI versions come from the pins in image/versions.env. With
# --update-cli, the script first resolves the latest versions from npm,
# builds with them and saves the pins only when the build succeeds. With
# --pin, it builds with the given version for this build only.
#
# Every build labels the image with the engine identity (aio.engine-version),
# the CLI versions (aio.cli.claude, aio.cli.codex, aio.cli.copilot), and the
# time the CLIs were built (aio.cli.built-at, in epoch seconds). The server
# reads them to decide whether an upgrade needs a build at all, and which
# CLI versions a rebuild keeps. Labels set with --label don't change any
# layer, so they never stop Docker's cache from serving one.
#
# The engine build writes a content hash to dist/identity. The image records
# VERSION+HASH in /etc/aio-engine-version, and the server expects the
# same, so an image built from older engine code reads as stale although the
# package version never changes.
#
# The script runs on Linux, and on macOS with the system bash 3.2 and BSD
# tools, so it avoids associative arrays, `sed -i` without a suffix, and
# GNU-only tar options. On Windows it runs under Git for Windows' bash.
#
# Environment:
#   IMAGE_TAG   The image tag. Default: aio-agent. The --tag option
#               overrides it. Set it to build a test image, such as
#               aio-agent:v4test, without retagging the image that
#               running boxes launch from.
#   AIO_LOW_PRIORITY
#               0 runs the script at normal priority; see lower_priority in
#               lib/common.sh. The build steps themselves run in dockerd,
#               not under the script, so AIO_BUILD_CGROUP_PARENT places them.
#   AIO_BUILD_CGROUP_PARENT
#               The cgroup parent of the build's RUN steps. Unset means
#               aio.slice:aio-build: when the package's aio.slice unit is
#               installed and Docker uses the systemd cgroup driver, which
#               puts the steps in that low-weight slice. Empty means
#               Docker's default, system.slice. See docs/resources.md.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source-path=SCRIPTDIR source=lib/common.sh
. "$SCRIPT_DIR/lib/common.sh"
lower_priority "$0" "$@"

ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE_DIR="$ROOT/image"
TAG="${IMAGE_TAG:-aio-agent}"
PACK=auto
PRINT=0
PACK_ONLY=0
UPDATE_CLI=0
UPGRADE=0
REUSE_CLI=0
CLI_BUILT_AT=""
FORWARD_ARGS=()
# The --pin and --cli-built-at options, which an upgrade forwards only to
# its first build, not to the fallback.
PIN_ARGS=()
PIN_KEYS=()
PIN_VALUES=()
USER_NAME=""
USER_UID=""
USER_GID=""
# The review user's uid and gid (see the review layer in image/Dockerfile).
# Neither may belong to a user or group on the host.
REVIEW_UID=64900
REVIEW_GID=64900
BUILD_ARGS=()
VERSIONS="$IMAGE_DIR/versions.env"

usage() {
  cat <<USAGE
Usage: $(basename "$0") [OPTIONS]

Builds the AI Orchestrator image from $IMAGE_DIR.

Options:
  --tag TAG              Tag the image TAG. Default: the IMAGE_TAG variable, else aio-agent.
  --user NAME            Create the image's user as NAME. Default: \$(id -un). The
                         server passes the name it runs containers with on
                         Windows, where the account name isn't a Linux one.
  --uid UID              Give the image's user uid UID. Default: \$(id -u) on Linux,
                         else 1000. On Linux the uid must match the host user's,
                         so the container can read files such as sign-ins that
                         only their owner can read.
  --gid GID              Give the image's user gid GID. Default: \$(id -g) on Linux,
                         else 1000.
  --review-uid UID       Give the review user, aio-review, uid UID. Default: 64900.
                         No host user may have it.
  --review-gid GID       Give the review user's group gid GID. Default: 64900.
                         No host group may have it.
  --upgrade              Build latest CLIs, fall back to pins on failure, and keep one previous image.
  --reuse-cli            With --upgrade, build with the --pin versions instead of
                         the latest CLIs. Nothing busts the CLI layer, so Docker's
                         cache serves it when the versions match the last build.
  --pin KEY=VERSION      Build with VERSION for KEY (CLAUDE_CODE_VERSION,
                         CODEX_VERSION, or COPILOT_VERSION) instead of its pin,
                         for this build only. Repeat it for each CLI.
  --cli-built-at SECONDS Record SECONDS (epoch seconds) as the CLIs' build time in
                         the aio.cli.built-at label. Default: now. An upgrade
                         that keeps the CLIs passes their original build time.
  --update-cli           Update the agent CLIs to their latest versions. Resolves
                         the latest Claude Code, Codex, and Copilot versions from
                         npm, saves them to $VERSIONS after a successful build
                         (when the file is writable), and builds with them. Also
                         rebuilds the CLI and engine layers
                         (--build-arg CACHEBUST=<now>). Without this option, the
                         build uses the versions pinned in that file.
  --update-packages      Rebuild every layer after the base image
                         (--build-arg CACHEBUST_PACKAGES=<now>).
  --no-cache             Pass --no-cache --pull to docker build.
  --cache-from SPEC      Pass --cache-from SPEC to docker build, such as
                         type=gha in GitHub Actions. Needs a buildx builder
                         that supports the cache type.
  --cache-to SPEC        Pass --cache-to SPEC to docker build, such as
                         type=gha,mode=max.
  --no-pack              Use the tarball already in image/dist/.
  --pack-only            Pack the engine into image/dist/ and stop.
  --print                Print the docker build command instead of running it.
  -h, --help             Show this help.
USAGE
}

while (($#)); do
  case "$1" in
    --upgrade | --reuse-cli | --pin | --cli-built-at) ;;
    *) FORWARD_ARGS+=("$1") ;;
  esac
  case "$1" in
    --tag) FORWARD_ARGS+=("$2"); TAG="${2:?--tag needs a value}"; shift ;;
    --user) FORWARD_ARGS+=("$2"); USER_NAME="${2:?--user needs a value}"; shift ;;
    --uid) FORWARD_ARGS+=("$2"); USER_UID="${2:?--uid needs a value}"; shift ;;
    --gid) FORWARD_ARGS+=("$2"); USER_GID="${2:?--gid needs a value}"; shift ;;
    --review-uid) FORWARD_ARGS+=("$2"); REVIEW_UID="${2:?--review-uid needs a value}"; shift ;;
    --review-gid) FORWARD_ARGS+=("$2"); REVIEW_GID="${2:?--review-gid needs a value}"; shift ;;
    --upgrade) UPGRADE=1 ;;
    --reuse-cli) REUSE_CLI=1 ;;
    --pin)
      pin="${2:-}"
      [[ "$pin" =~ ^(CLAUDE_CODE_VERSION|CODEX_VERSION|COPILOT_VERSION)=[A-Za-z0-9._+-]+$ ]] ||
        die "--pin takes CLAUDE_CODE_VERSION, CODEX_VERSION, or COPILOT_VERSION=VERSION, not: $pin"
      PIN_ARGS+=(--pin "$pin")
      PIN_KEYS+=("${pin%%=*}")
      PIN_VALUES+=("${pin#*=}")
      shift ;;
    --cli-built-at)
      CLI_BUILT_AT="${2:-}"
      [[ "$CLI_BUILT_AT" =~ ^[0-9]+$ ]] || die "--cli-built-at takes epoch seconds, not: $CLI_BUILT_AT"
      PIN_ARGS+=(--cli-built-at "$CLI_BUILT_AT")
      shift ;;
    --update-cli) UPDATE_CLI=1; BUILD_ARGS+=(--build-arg "CACHEBUST=$(date +%s)") ;;
    --update-packages) BUILD_ARGS+=(--build-arg "CACHEBUST_PACKAGES=$(date +%s)") ;;
    --no-cache) BUILD_ARGS+=(--no-cache --pull) ;;
    --cache-from | --cache-to)
      [[ -n "${2:-}" ]] || die "$1 needs a value"
      FORWARD_ARGS+=("$2"); BUILD_ARGS+=("$1" "$2"); shift ;;
    --no-pack) PACK=no ;;
    --pack-only) PACK_ONLY=1 ;;
    --print) PRINT=1 ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
  shift
done

# Jobs stop the script at their deadline. Forward that signal through the
# upgrade wrapper and its build child so Docker cannot outlive the upgrade.
run_build() {
  "$@" &
  build_pid=$!
  trap 'kill -TERM "$build_pid" 2>/dev/null || true; wait "$build_pid" 2>/dev/null || true; exit 143' TERM INT
  local result=0
  wait "$build_pid" || result=$?
  trap - TERM INT
  return "$result"
}

[[ -f "$IMAGE_DIR/Dockerfile" ]] || die "no Dockerfile in $IMAGE_DIR"

# The same entry point serves package installs, startup recovery and CLI updates.
# Retag only after a successful build; a failed pair leaves the current image intact.
if ((UPGRADE)); then
  previous_repo="${TAG%:*}-upgrade"
  pending="$previous_repo:pending"
  old_current="$(docker image inspect --format '{{.Id}}' "$TAG" 2>/dev/null || true)"
  old_previous="$(docker image inspect --format '{{.Id}}' "$previous_repo:previous" 2>/dev/null || true)"
  # Hold the current image by a tag while the build moves $TAG. Docker's
  # containerd image store deletes an image when its last tag goes, so the
  # old image ID alone doesn't survive the build.
  [[ -z "$old_current" ]] || docker image tag "$TAG" "$pending"
  # By default the first build takes the latest CLIs. With --reuse-cli it
  # takes the --pin versions, which the server reads from the current image,
  # and busts no layer, so only the layers after a change rebuild.
  if ((REUSE_CLI)); then
    first=(${PIN_ARGS[@]+"${PIN_ARGS[@]}"})
    first_label=reused
    first_name="The current agent CLI versions"
  else
    first=(--update-cli)
    first_label=latest
    first_name="Latest agent CLIs"
  fi
  if run_build "$0" "${FORWARD_ARGS[@]}" ${first[@]+"${first[@]}"}; then
    echo "AIO_UPGRADE_IMAGE=$first_label"
  else
    log "$first_name failed; falling back to pinned versions"
    if ! run_build "$0" "${FORWARD_ARGS[@]}"; then
      [[ -z "$old_current" ]] || docker image rm "$pending" >/dev/null 2>&1 || true
      die "the image build failed with both the $first_label and the pinned agent CLIs"
    fi
    echo 'AIO_UPGRADE_IMAGE=pinned'
  fi
  current="$(docker image inspect --format '{{.Id}}' "$TAG")"
  if [[ -n "$old_current" && "$old_current" != "$current" ]]; then
    docker image tag "$pending" "$previous_repo:previous"
    # The containerd store already deleted the old previous image when its
    # tag moved; the classic store keeps it untagged.
    if [[ -n "$old_previous" && "$old_previous" != "$old_current" && "$old_previous" != "$current" ]] &&
      docker image inspect "$old_previous" >/dev/null 2>&1; then
      # A container or another tag can still use the older image. Keeping it
      # costs disk space only, so the upgrade goes on.
      docker image rm "$old_previous" >/dev/null 2>&1 ||
        log "Kept the older image $old_previous; a container or tag still uses it"
    fi
  fi
  # Removes only the tag: the image stays as $TAG or as the previous image.
  [[ -z "$old_current" ]] || docker image rm "$pending" >/dev/null 2>&1 || true
  exit 0
fi


# --update-cli: resolve the latest CLI versions from npm. OVERRIDE_KEYS and
# OVERRIDE_VALUES hold them for this build (two plain arrays, since macOS
# bash 3.2 has no associative arrays); the pins file records them when it's
# writable. In an installed package the file belongs to root, so the build
# still uses the new versions and the script says it can't save them.
OVERRIDE_KEYS=()
OVERRIDE_VALUES=()
if ((!UPDATE_CLI)) && [[ ! -w "$VERSIONS" ]]; then
  saved_pins="${AIO_DATA_DIR:-$HOME/.ai-orchestrator}/cli-versions.env"
  if [[ -f "$saved_pins" ]]; then
    OVERRIDE_KEYS=(CLAUDE_CODE_VERSION CODEX_VERSION COPILOT_VERSION)
    for key in "${OVERRIDE_KEYS[@]}"; do
      OVERRIDE_VALUES+=("$(version_of "$saved_pins" "$key")")
    done
  fi
fi

# Prints the override of KEY, or nothing. A --pin wins over the others.
override_of() {
  local i
  for ((i = 0; i < ${#PIN_KEYS[@]}; i++)); do
    [[ "${PIN_KEYS[i]}" == "$1" ]] && { printf '%s' "${PIN_VALUES[i]}"; return; }
  done
  for ((i = 0; i < ${#OVERRIDE_KEYS[@]}; i++)); do
    [[ "${OVERRIDE_KEYS[i]}" == "$1" ]] && { printf '%s' "${OVERRIDE_VALUES[i]}"; return; }
  done
  return 0
}

if ((UPDATE_CLI && !PACK_ONLY)); then
  # The macOS and Windows packages bundle npm in the runtime that holds this
  # script's share folder, and the host might have no Node.js. The
  # runtime.json file marks such a runtime.
  if [[ -f "$ROOT/../runtime.json" ]]; then
    for dir in "$ROOT/../node/bin" "$ROOT/../node"; do
      if [[ -f "$dir/npm" ]]; then
        PATH="$(cd "$dir" && pwd):$PATH"
        break
      fi
    done
  fi
  require_tool npm "Install Node.js 22, which includes npm."
  OVERRIDE_KEYS=(CLAUDE_CODE_VERSION CODEX_VERSION COPILOT_VERSION)
  # npm_latest exits only its command substitution when it fails. A simple
  # assignment passes that failure to set -e; an array assignment hides it.
  claude_code_version="$(npm_latest @anthropic-ai/claude-code)"
  codex_version="$(npm_latest @openai/codex)"
  copilot_version="$(npm_latest @github/copilot)"
  OVERRIDE_VALUES=("$claude_code_version" "$codex_version" "$copilot_version")

fi
ENGINE_VERSION="$(version_of "$VERSIONS" AIO_ENGINE_VERSION)"
ENGINE_TARBALL="$IMAGE_DIR/dist/aio-engine-$ENGINE_VERSION.tgz"

if ((PACK_ONLY)) && [[ ! -f "$ROOT/pnpm-workspace.yaml" ]]; then
  die "--pack-only needs a source checkout with pnpm-workspace.yaml"
fi
if [[ "$PACK" == auto && -f "$ROOT/pnpm-workspace.yaml" ]]; then
  [[ -f "$ROOT/packages/engine/package.json" ]] || die "packages/engine is missing from the workspace"
  read -r -a PNPM <<< "$(pnpm_cmd)"
  log "Building @aio/engine and its workspace dependencies"
  (cd "$ROOT" && "${PNPM[@]}" --filter "@aio/engine..." build)
  log "Packing the engine and its locked dependencies into $IMAGE_DIR/dist"
  rm -rf "$IMAGE_DIR/dist"
  mkdir -p "$IMAGE_DIR/dist"
  DEPLOY="$(mktemp -d)"
  # A failed deploy or tar under set -e must not leave a node_modules tree
  # behind in the temporary directory.
  trap 'rm -rf -- "$DEPLOY"' EXIT
  # pnpm deploy installs from pnpm-lock.yaml and copies workspace packages,
  # such as @aio/contracts, into node_modules. Its symlinks are
  # relative, so the tree works wherever the Dockerfile unpacks it.
  (cd "$ROOT" && "${PNPM[@]}" --filter @aio/engine deploy --legacy --prod --frozen-lockfile "$DEPLOY/engine" > /dev/null)
  [[ -d "$DEPLOY/engine/node_modules" ]] || die "pnpm deploy left no node_modules in $DEPLOY/engine"
  # The box user, not root, runs the engine, so every file must be readable
  # by all. pnpm deploy can leave folders at mode 0700.
  chmod -R u=rwX,go=rX "$DEPLOY/engine"
  # GNU tar and bsdtar (macOS, Windows) name the owner options differently.
  if grep -q 'GNU tar' < <(tar --version 2> /dev/null); then
    tar -C "$DEPLOY" --owner=0 --group=0 --numeric-owner -czf "$ENGINE_TARBALL" engine
  else
    tar -C "$DEPLOY" --uid 0 --gid 0 --numeric-owner -czf "$ENGINE_TARBALL" engine
  fi
  # The server in an installed package expects the engine's content hash, and
  # reads it from here. The Dockerfile reads the same hash from the tarball.
  [[ -s "$DEPLOY/engine/dist/identity" ]] ||
    die "the engine build wrote no dist/identity; check the build script of packages/engine"
  cp "$DEPLOY/engine/dist/identity" "$IMAGE_DIR/dist/engine-identity"
  rm -rf -- "$DEPLOY"
  trap - EXIT
fi

[[ -f "$ENGINE_TARBALL" ]] ||
  die "$ENGINE_TARBALL is missing. Its version must match AIO_ENGINE_VERSION in $VERSIONS; run scripts/set-version.sh to align them."
((PACK_ONLY)) && { log "Packed $ENGINE_TARBALL"; exit 0; }
for f in keeper/keeper.sh keeper/start-session.sh review/aio-review-run review/check-review-user.sh \
  review/gitconfig review/sudoers browsers/check-browsers.cjs; do
  [[ -f "$IMAGE_DIR/$f" ]] || die "$IMAGE_DIR/$f is missing"
done

[[ -n "$USER_NAME" ]] || USER_NAME="$(id -un)"
# Docker Desktop on macOS and Windows maps bind mount ownership itself, so
# the uid and gid stay 1000 there.
if [[ "$(uname -s)" == Linux ]]; then
  [[ -n "$USER_UID" ]] || USER_UID="$(id -u)"
  [[ -n "$USER_GID" ]] || USER_GID="$(id -g)"
fi
[[ -n "$USER_UID" ]] || USER_UID=1000
[[ -n "$USER_GID" ]] || USER_GID=1000
[[ "$USER_UID" =~ ^[0-9]+$ && "$USER_GID" =~ ^[0-9]+$ ]] || die "--uid and --gid take numbers."
[[ "$USER_UID" != 0 && "$USER_GID" != 0 ]] ||
  die "The image's user can't be root. Run this script as the user who runs the server, or pass --uid and --gid."
[[ "$REVIEW_UID" =~ ^[0-9]+$ && "$REVIEW_GID" =~ ^[0-9]+$ ]] || die "--review-uid and --review-gid take numbers."
[[ "$REVIEW_UID" != 0 && "$REVIEW_GID" != 0 ]] || die "The review user can't be root (uid or gid 0)."
[[ "$REVIEW_UID" != "$USER_UID" && "$REVIEW_GID" != "$USER_GID" ]] ||
  die "The review user needs a uid and gid of its own: pass --review-uid and --review-gid that differ from the image user's."
# A file the review user makes, such as one on its Docker volume, must not
# belong to anyone on the host. macOS has no getent; Docker Desktop maps
# ownership itself there.
if command -v getent > /dev/null 2>&1; then
  if owner="$(getent passwd "$REVIEW_UID")"; then
    die "The review uid $REVIEW_UID belongs to ${owner%%:*} on this host. Pass --review-uid with a uid no host user has."
  fi
  if owner="$(getent group "$REVIEW_GID")"; then
    die "The review gid $REVIEW_GID belongs to group ${owner%%:*} on this host. Pass --review-gid with a gid no host group has."
  fi
fi
CMD=(docker build -t "$TAG" --build-arg "USER_NAME=$USER_NAME"
  --build-arg "USER_UID=$USER_UID" --build-arg "USER_GID=$USER_GID"
  --build-arg "AIO_REVIEW_UID=$REVIEW_UID" --build-arg "AIO_REVIEW_GID=$REVIEW_GID")
while IFS= read -r pair; do
  override="$(override_of "${pair%%=*}")"
  [[ -n "$override" ]] && pair="${pair%%=*}=$override"
  CMD+=(--build-arg "$pair")
  case "${pair%%=*}" in
    CLAUDE_CODE_VERSION) CMD+=(--label "aio.cli.claude=${pair#*=}") ;;
    CODEX_VERSION) CMD+=(--label "aio.cli.codex=${pair#*=}") ;;
    COPILOT_VERSION) CMD+=(--label "aio.cli.copilot=${pair#*=}") ;;
  esac
done < <(read_versions "$VERSIONS")
CMD+=(--label "aio.cli.built-at=${CLI_BUILT_AT:-$(date +%s)}")
# The engine identity the Dockerfile writes to /etc/aio-engine-version,
# from the same packed engine. Without the identity file the image gets no
# label, and the server reads its engine as differing.
ENGINE_HASH=""
[[ -f "$IMAGE_DIR/dist/engine-identity" ]] &&
  ENGINE_HASH="$(tr -d '[:space:]' < "$IMAGE_DIR/dist/engine-identity")"
if [[ "$ENGINE_HASH" =~ ^[0-9a-f]{8,64}$ ]]; then
  CMD+=(--label "aio.engine-version=$ENGINE_VERSION+$ENGINE_HASH")
fi
# Bash 3.2 treats an empty array as unset under `set -u`.
CMD+=(${BUILD_ARGS[@]+"${BUILD_ARGS[@]}"})

# BuildKit runs the RUN steps in dockerd's cgroup tree, not under this
# script, so nice doesn't reach them. Under the systemd cgroup driver,
# BuildKit reads a parent of the form SLICE:PREFIX: and runs each step in a
# PREFIX-ID.scope unit in SLICE.
PARENT_ARGS=()
BUILD_CGROUP_PARENT="${AIO_BUILD_CGROUP_PARENT-auto}"
if [[ "$BUILD_CGROUP_PARENT" == auto ]]; then
  BUILD_CGROUP_PARENT=""
  if aio_slice_installed && command -v docker > /dev/null 2>&1 &&
    [[ "$(docker info --format '{{.CgroupDriver}}' 2> /dev/null || true)" == systemd ]]; then
    BUILD_CGROUP_PARENT="aio.slice:aio-build:"
  fi
fi
[[ -z "$BUILD_CGROUP_PARENT" ]] || PARENT_ARGS=(--cgroup-parent "$BUILD_CGROUP_PARENT")

if ((PRINT)); then
  printf '%q ' "${CMD[@]}" ${PARENT_ARGS[@]+"${PARENT_ARGS[@]}"} "$IMAGE_DIR"
  printf '\n'
  exit 0
fi

require_tool docker "Install Docker Engine (docker.io or docker-ce) and add your user to the docker group."
# The Dockerfile uses COPY --chmod, which the legacy builder rejects.
docker buildx version > /dev/null 2>&1 ||
  die "The image build needs BuildKit. Install the docker-buildx or docker-buildx-plugin package."
log "Building image $TAG for user $USER_NAME (uid $USER_UID, gid $USER_GID)"
# Keep the process stoppable while retaining the successful pins afterward.
if ((${#PARENT_ARGS[@]})); then
  log "Running the build steps in $BUILD_CGROUP_PARENT"
  # An engine that refuses the parent fails at the first RUN step. The
  # retry without it costs little, since the cache holds every step before.
  if ! run_build "${CMD[@]}" "${PARENT_ARGS[@]}" "$IMAGE_DIR"; then
    log "The build failed with --cgroup-parent $BUILD_CGROUP_PARENT; retrying in Docker's default cgroup. Set AIO_BUILD_CGROUP_PARENT= to skip the parent."
    run_build "${CMD[@]}" "$IMAGE_DIR"
  fi
else
  run_build "${CMD[@]}" "$IMAGE_DIR"
fi
# A failed build must leave the known working pins intact. Installed packages
# are root-owned: keep successful CLI pins in the user's data directory too.
if ((UPDATE_CLI)); then
  if [[ -w "$VERSIONS" ]]; then
    pin_target="$VERSIONS"
  else
    pin_dir="${AIO_DATA_DIR:-$HOME/.ai-orchestrator}"
    mkdir -p "$pin_dir"
    log "warning: $VERSIONS isn't writable; saving successful CLI pins in $pin_dir"
    saved_pin_target="$pin_dir/cli-versions.env"
    pin_target="$saved_pin_target.tmp"
    cp "$VERSIONS" "$pin_target"
    chmod u+w "$pin_target"
  fi
  for ((i = 0; i < ${#OVERRIDE_KEYS[@]}; i++)); do
    set_pin "$pin_target" "${OVERRIDE_KEYS[i]}" "${OVERRIDE_VALUES[i]}"
  done
fi

if [[ -n "${saved_pin_target:-}" ]]; then
  mv -f "$pin_target" "$saved_pin_target"
fi
