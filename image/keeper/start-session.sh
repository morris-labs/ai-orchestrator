#!/usr/bin/env bash
# Starts one conversation as a tmux session in the shared container.
#
# Usage: start-session.sh SESSION WORK_DIR COMMAND
#
#   SESSION   The tmux session name, the box's session.
#   WORK_DIR  The directory the session starts in.
#   COMMAND   The command line to run, already shell-quoted.
#
# Exits 3 when the session already runs, 4 when WORK_DIR isn't a directory,
# 5 when the tmux server grants the review user access and the grant can't
# be revoked, 1 when tmux can't start it, and 2 when the program ended
# within two seconds of starting.
S="$1"; D="$2"; CMD="$3"
REVIEW_USER=aio-review
# tmux silently starts in the home directory when -c names a missing
# directory, and the agent would then work in the wrong tree.
[ -d "$D" ] || { echo "work directory $D doesn't exist in the container" >&2; exit 4; }
tmux has-session -t "=$S" 2>/dev/null && { echo "session $S is already running" >&2; exit 3; }
# tmux refuses a client of another uid unless `server-access` grants it, and
# only a client of this user can add a grant. Revoke any grant to the review
# user, which also detaches its clients, before a session starts. A server
# that isn't running has no grants, and `server-access -l` then fails.
review_granted() {
  tmux server-access -l 2>/dev/null | awk -v u="$REVIEW_USER" '$1 == u { f = 1 } END { exit !f }'
}
if review_granted; then
  echo "revoking the tmux server-access grant to $REVIEW_USER" >&2
  tmux server-access -d "$REVIEW_USER" 2>/dev/null
  if review_granted; then
    echo "the tmux server still grants $REVIEW_USER access" >&2
    exit 5
  fi
fi
tmux new-session -d -s "$S" -c "$D" -- "$CMD" || exit 1
sleep 2
tmux has-session -t "=$S" 2>/dev/null || { echo "$S ended right after starting" >&2; exit 2; }
