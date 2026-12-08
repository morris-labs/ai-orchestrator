#!/bin/sh
# Checks the review user's setup at image build time, as root, after the
# Dockerfile's review layer created it. Any failed check fails the build.
#
# Usage: check-review-user.sh USER_NAME REVIEW_UID REVIEW_GID
#
#   USER_NAME   The container user, who runs the engine and the boxes.
#   REVIEW_UID  The uid the review user, aio-review, must have.
#   REVIEW_GID  The gid the review user's group, aio-review, must have.
#
# It checks the user and its groups, the modes of every file the layer
# installs, the sudo rule, the setuid hardening, and what sudo lets each
# user do, with and without a password rule like the one the server's root
# setup step writes. It then checks that the review user can install tools
# into its home with npm, npx, pnpm, and pip, which needs the network, and
# can't write the image's shared tools, and it empties the home again.
set -eu

if [ "$#" -ne 3 ]; then
  echo "Usage: $0 USER_NAME REVIEW_UID REVIEW_GID" >&2
  exit 2
fi
user="$1"
review_uid="$2"
review_gid="$3"
launcher=/usr/local/libexec/aio-review-run
password_rule=/etc/sudoers.d/aio

fail() {
  echo "review user check failed: $*" >&2
  exit 1
}

# Checks that PATH has owner OWNER:GROUP and octal mode MODE.
check_mode() {
  if [ ! -e "$1" ] || [ -L "$1" ]; then fail "$1 is missing or is a link"; fi
  actual="$(stat -c '%U:%G %a' -- "$1")"
  [ "$actual" = "$2 $3" ] || fail "$1 is $actual, not $2 $3"
}

# Prints the groups USER belongs to, one per line.
groups_of() {
  id -nG -- "$1" | tr ' ' '\n'
}

# The user and its group.
[ "$(id -u aio-review)" = "$review_uid" ] || fail "aio-review doesn't have uid $review_uid"
[ "$(id -g aio-review)" = "$review_gid" ] || fail "aio-review doesn't have gid $review_gid"
[ "$(id -G aio-review)" = "$review_gid" ] || fail "aio-review belongs to other groups: $(id -nG aio-review)"
[ "$(getent passwd aio-review | cut -d: -f6)" = /var/lib/aio-review/home ] ||
  fail "aio-review's home isn't /var/lib/aio-review/home"
[ "$(getent passwd aio-review | cut -d: -f7)" = /usr/sbin/nologin ] ||
  fail "aio-review's shell isn't /usr/sbin/nologin"
[ "$(passwd -S aio-review | cut -d' ' -f2)" = L ] || fail "aio-review's password isn't locked"
groups_of "$user" | grep -qx aio-trusted || fail "$user isn't in aio-trusted"
if groups_of aio-review | grep -qx -e aio-trusted -e sudo -e "$user"; then
  fail "aio-review belongs to aio-trusted, sudo, or $user"
fi

# sudo is sudo.ws, not sudo-rs.
[ "$(readlink -f /usr/bin/sudo)" = /usr/bin/sudo.ws ] || fail "/usr/bin/sudo isn't sudo.ws"
[ "$(readlink -f /usr/sbin/visudo)" = /usr/sbin/visudo.ws ] || fail "/usr/sbin/visudo isn't visudo.ws"

# The programs the wrapper and the launcher start, at the fixed paths the
# engine's src/review-run/paths.ts names.
for program in /usr/bin/prlimit /usr/bin/setpriv /usr/bin/node; do
  if [ ! -f "$program" ] || [ ! -x "$program" ]; then
    fail "$program is missing or isn't executable"
  fi
done

# Files and modes.
check_mode /var/lib/aio-review aio-review:aio-review 755
check_mode /var/lib/aio-review/home aio-review:aio-review 700
check_mode /var/lib/aio-review/claude aio-review:aio-review 700
check_mode /var/lib/aio-review/codex aio-review:aio-review 755
check_mode /var/lib/aio-review/runs aio-review:aio-review 755
check_mode /var/lib/aio-review/calls aio-review:aio-review 755
check_mode /var/lib/aio-review/tmp aio-review:aio-review 700
check_mode /etc/aio-review root:root 755
check_mode /etc/aio-review/gitconfig root:root 644
check_mode /etc/sudoers.d/aio-review root:root 440
check_mode /usr/local/libexec root:root 755
check_mode "$launcher" root:root 755
visudo -cqf /etc/sudoers.d/aio-review || fail "visudo rejects /etc/sudoers.d/aio-review"
visudo -cq || fail "visudo rejects the sudo configuration"

# Setuid programs: the container user runs them through aio-trusted, and
# no other user can run any setuid program.
for program in su chsh chfn passwd gpasswd mount umount sudo.ws; do
  path="/usr/bin/$program"
  [ -e "$path" ] || continue
  check_mode "$path" root:aio-trusted 4750
done
for program in su passwd sudo.ws; do
  [ -e "/usr/bin/$program" ] || fail "/usr/bin/$program is missing"
  # Bash's own test, not /usr/bin/test: the uutils test in Ubuntu 26.04
  # ignores supplementary groups, and the user reaches these programs only
  # through aio-trusted. Bash asks the kernel, which counts every group.
  # shellcheck disable=SC2016 # $1 expands in the inner bash, not here.
  runuser -u "$user" -- bash -c '[ -x "$1" ]' _ "/usr/bin/$program" ||
    fail "$user can't run /usr/bin/$program"
done
open="$(find / -xdev -type f -perm -4000 -perm -0001 2>/dev/null)"
[ -z "$open" ] || fail "setuid programs that every user can run: $open"

# What sudo allows. `run_as USER COMMAND...` runs COMMAND as USER with no
# terminal and no input, and prints its exit status.
run_as() {
  who="$1"
  shift
  status=0
  runuser -u "$who" -- "$@" < /dev/null > /tmp/aio-review-check.out 2>&1 || status=$?
  echo "$status"
}

check_sudo() {
  # The launcher runs as aio-review without a password. Before the engine
  # provides the launcher's code, it exits 69; sudo itself fails with 1.
  status="$(run_as "$user" sudo -n -u aio-review "$launcher" probe)"
  [ "$status" = 69 ] || fail "$1: sudo -n -u aio-review $launcher exited $status: $(cat /tmp/aio-review-check.out)"
  grep -q 'has no review launcher' /tmp/aio-review-check.out ||
    fail "$1: the launcher didn't run: $(cat /tmp/aio-review-check.out)"
  # Nothing else runs without a password.
  [ "$(run_as "$user" sudo -n -u aio-review /bin/true)" != 0 ] ||
    fail "$1: $user can run other programs as aio-review"
  [ "$(run_as "$user" sudo -n -u root /bin/true)" != 0 ] ||
    fail "$1: $user can become root without a password"
  # The review user can't run sudo or su at all.
  [ "$(run_as aio-review sudo -n true)" != 0 ] || fail "$1: aio-review can run sudo"
  [ "$(run_as aio-review su "$user" -c true)" != 0 ] || fail "$1: aio-review can run su"
}

[ ! -e "$password_rule" ] || fail "$password_rule exists at build time"
check_sudo "without a password rule"
# The rule the server's root setup step writes when a sudo password is set.
printf '%s ALL=(ALL:ALL) ALL\nDefaults:%s timestamp_timeout=0\n' "$user" "$user" > "$password_rule"
chmod 0440 "$password_rule"
visudo -cqf "$password_rule" || fail "visudo rejects the test password rule"
check_sudo "with a password rule"
rm -f -- "$password_rule"

# Installing tools. A review agent's script can install what it needs into
# the review user's home, over the network, without root, and write nothing
# that the container user or the image shares. `as_review COMMAND...` runs
# COMMAND as aio-review in an environment like the one the review launcher
# builds (packages/engine/src/review-run/environment.ts), and prints its
# exit status.
user_home="$(getent passwd "$user" | cut -d: -f6)"
review_home=/var/lib/aio-review/home
review_path="$user_home/.nvm/current/bin:$user_home/.sdkman/candidates/gradle/current/bin"
review_path="$review_path:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
as_review() {
  status=0
  runuser -u aio-review -- env -i HOME="$review_home" USER=aio-review LOGNAME=aio-review \
    SHELL=/bin/bash LANG=C.UTF-8 PATH="$review_path" TMPDIR="$review_home" \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright NODE_PATH=/opt/playwright/node_modules \
    "$@" < /dev/null > /tmp/aio-review-check.out 2>&1 || status=$?
  echo "$status"
}

# Bash's own test, which asks the kernel, as in the setuid checks.
for path in /opt/ms-playwright /opt/playwright /opt/playwright/node_modules /usr/lib/node_modules \
  /usr/local/bin /usr/local/lib/ai-orchestrator "$user_home" "$user_home/.nvm/current/bin" \
  "$user_home/.nvm/current/lib/node_modules"; do
  [ -e "$path" ] || continue
  # shellcheck disable=SC2016 # $1 expands in the inner bash, not here.
  [ "$(as_review bash -c '[ -w "$1" ]' _ "$path")" != 0 ] || fail "aio-review can write $path"
done
# shellcheck disable=SC2016 # $1 expands in the inner bash, not here.
[ "$(as_review bash -c '[ -w "$1" ]' _ "$review_home")" = 0 ] || fail "aio-review can't write $review_home"

[ "$(as_review npm install --prefix "$review_home/check" --no-audit --no-fund --no-update-notifier \
  is-number@7.0.0)" = 0 ] || fail "npm install failed for aio-review: $(cat /tmp/aio-review-check.out)"
[ "$(as_review node -e "require('$review_home/check/node_modules/is-number')")" = 0 ] ||
  fail "aio-review can't load the package npm installed: $(cat /tmp/aio-review-check.out)"
if [ "$(as_review npx --yes --package=semver@7.6.3 -- semver 1.2.3)" != 0 ] ||
  ! grep -qx 1.2.3 /tmp/aio-review-check.out; then
  fail "npx failed for aio-review: $(cat /tmp/aio-review-check.out)"
fi
[ "$(as_review pnpm --version)" = 0 ] ||
  fail "pnpm (through corepack) failed for aio-review: $(cat /tmp/aio-review-check.out)"
[ "$(as_review python3 -m pip install --user --no-deps --no-warn-script-location six==1.17.0)" = 0 ] ||
  fail "pip install --user failed for aio-review: $(cat /tmp/aio-review-check.out)"
[ "$(as_review python3 -c 'import six')" = 0 ] ||
  fail "aio-review can't import the package pip installed: $(cat /tmp/aio-review-check.out)"
# The installs went to the review user's own home.
[ -d "$review_home/.npm" ] || fail "npm didn't cache in $review_home/.npm"
[ -n "$(find "$review_home/.local/lib" -name six.py -print -quit 2>/dev/null)" ] ||
  fail "pip didn't install into $review_home/.local"
# The image ships an empty review home.
find /var/lib/aio-review/home -mindepth 1 -delete
rm -f -- /tmp/aio-review-check.out

echo "The review user checks passed."
