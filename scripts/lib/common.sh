# shellcheck shell=bash
# Shared helpers for the AI Orchestrator build scripts. Source this file; don't
# run it.
#
# The scripts that source it set `set -euo pipefail` themselves.

# Prints an error message to stderr and exits with status 1.
die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

# Prints a progress message to stderr.
log() {
  printf '==> %s\n' "$*" >&2
}

# Exits with a clear message when the command NAME isn't on PATH.
# HINT tells the reader how to install it.
require_tool() {
  local name="$1" hint="$2"
  command -v "$name" > /dev/null 2>&1 || die "$name is not installed. $hint"
}

# Prints the command that runs pnpm: `pnpm` when it's on PATH, otherwise
# `corepack pnpm`. Exits when neither is available.
pnpm_cmd() {
  if command -v pnpm > /dev/null 2>&1; then
    echo pnpm
  elif command -v corepack > /dev/null 2>&1; then
    echo "corepack pnpm"
  else
    die "pnpm is not installed. Install Node.js 22, then run: corepack enable"
  fi
}

# Prints the KEY=VALUE lines of a versions file, without comments or blank
# lines. Exits when a line isn't a plain KEY=VALUE pair.
read_versions() {
  local file="$1" line
  [[ -f "$file" ]] || die "versions file not found: $file"
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    [[ "$line" =~ ^[A-Z][A-Z0-9_]*=[^[:space:]\"\']+$ ]] ||
      die "$file: expected KEY=VALUE without quotes or spaces, got: $line"
    printf '%s\n' "$line"
  done < "$file"
}

# Prints the value of KEY from a versions file. Exits when KEY is missing.
version_of() {
  local file="$1" key="$2" value
  value="$(read_versions "$file" | sed -n "s/^${key}=//p")"
  [[ -n "$value" ]] || die "$file has no $key"
  printf '%s\n' "$value"
}

# Runs the sed EXPRESSION on FILE in place. GNU sed takes `-i` alone and
# BSD sed (macOS) needs a suffix argument, so this writes a backup with
# `-i.bak`, which both accept, and removes it.
sed_inplace() {
  local expression="$1" file="$2"
  sed -i.bak "$expression" "$file" && rm -f -- "$file.bak"
}

# Replaces the value of KEY in the versions file FILE. Exits when FILE has no
# KEY line.
set_pin() {
  local file="$1" key="$2" value="$3"
  grep -q "^${key}=" "$file" || die "$file has no $key line"
  sed_inplace "s|^${key}=.*|${key}=${value}|" "$file"
  log "$key=$value"
}

# Prints the latest version of the npm package PKG. Exits when npm can't
# resolve it.
npm_latest() {
  local pkg="$1" v
  v="$(npm view "$pkg" version 2> /dev/null)" || die "npm view $pkg failed; check your network and the npm registry"
  [[ -n "$v" ]] || die "npm returned no version for $pkg"
  printf '%s\n' "$v"
}

# Re-runs the calling script at a low CPU and I/O priority, so a build
# yields to the desktop and still uses idle CPU. Call it first, as
# `lower_priority "$0" "$@"`. The script runs again under:
#
# - a transient systemd user scope with CPUWeight=20 and IOWeight=20, when
#   the user's systemd manager answers. A weight is what separates the build
#   from the desktop: under cgroup v2, a nice value counts only against
#   processes in the same cgroup, and the desktop runs in cgroups of its own.
# - `nice -n 19`, which puts the build behind the other processes in its
#   cgroup, and works where no user manager runs.
# - `ionice -c 3`, the idle I/O class, which the BFQ I/O scheduler honors.
#
# AIO_LOW_PRIORITY chooses: unset or 1 for all three, `nice` for nice and
# ionice only (the server sets it, so its builds stay in aio-server.service),
# and 0 for normal priority. Nested scripts inherit AIO_PRIORITY_LOWERED and
# don't run again. Only Linux has these tools; other systems run at normal
# priority.
lower_priority() {
  local mode="${AIO_LOW_PRIORITY:-1}"
  [[ "$mode" != 0 && -z "${AIO_PRIORITY_LOWERED:-}" ]] || return 0
  [[ "$(uname -s)" == Linux ]] || return 0
  export AIO_PRIORITY_LOWERED=1
  local cmd=()
  if [[ "$mode" != nice ]] && command -v systemd-run > /dev/null 2>&1 &&
    systemd-run --user --scope --quiet --collect -- true > /dev/null 2>&1; then
    cmd+=(systemd-run --user --scope --quiet --collect -p CPUWeight=20 -p IOWeight=20 --)
  fi
  if command -v nice > /dev/null 2>&1; then
    cmd+=(nice -n 19)
  fi
  if command -v ionice > /dev/null 2>&1 && ionice -c 3 true > /dev/null 2>&1; then
    cmd+=(ionice -c 3)
  fi
  ((${#cmd[@]})) || return 0
  # Through bash, so a script without the execute bit runs too.
  exec "${cmd[@]}" "$BASH" "$@"
}

# Succeeds when the package's aio.slice systemd unit is installed.
aio_slice_installed() {
  local dir
  for dir in /etc/systemd/system /usr/lib/systemd/system /lib/systemd/system; do
    [[ -f "$dir/aio.slice" ]] && return 0
  done
  return 1
}
