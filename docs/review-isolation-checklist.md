# Review isolation checklist

Run this checklist after you install a package that changes review
isolation, to confirm that a project container's review roles run as the
review user `aio-review` and that the review user can't reach the
container's credentials. For what review isolation does, see "Review
isolation" in [Review pipeline](review-pipeline.md). For the mechanism, see
"Container boundaries" and "The review launcher" in
[Architecture](architecture.md).

The checks use the following placeholders:

- `CONTAINER`: the project's container name, such as
  `aio-agent-proj-example-0123abcd`. To list the names, run
  `docker ps --filter name=aio-agent-proj- --format '{{.Names}}'`.
- `PROJECT_ID`: the project's ID, as `aio project list` prints it.
- `BOX_ID`: the ID of a box in that project whose branch you can review.
- `RUN_ID`: the ID of the review run that a step starts.

Run every command on the host, as your own user. The container user's home
and uid match yours, so `$HOME` and `$(id -u)` expand on the host to the
right values inside the container.

## Before you start

1. Install the package and rebuild the image. The install restarts the
   server and every box:

   ```bash
   sudo dpkg -i dist/ai-orchestrator_*.deb
   scripts/build-image.sh

   ```

1. Restart the project's container, so it runs the rebuilt image with the
   review volume. In the Boxes app, a container that needs it shows as
   stale with `review isolation off -> on`.

## Check the setting and the launcher

1. Show the setting:

   ```bash
   aio review isolation

   ```

   Expect `reviewIsolation: auto (default)`, unless you changed it.

1. Check the launcher of each project's engine:

   ```bash
   aio doctor

   ```

   Expect `ok` on the `review isolation` row, and `ok` with
   `review roles run as aio-review, uid 64900.` on the
   `review launcher PROJECT_ID` row.

1. Check that `required` passes on the same image, then set the setting
   back:

   ```bash
   aio review isolation required
   aio doctor | grep 'review launcher'
   aio review isolation auto

   ```

   Expect `ok` again. A `fail` row means that the next run refuses to
   start; the row gives the reason.

1. Check that the engine documents its override variable:

   ```bash
   docker exec CONTAINER aio-engine --help | grep -A4 AIO_REVIEW_ISOLATION

   ```

## Check the review user

1. The user exists and can't log in:

   ```bash
   docker exec CONTAINER getent passwd aio-review
   docker exec -u root CONTAINER passwd -S aio-review

   ```

   Expect uid `64900`, the `nologin` shell, and a locked password (`L`).

1. Protected paths refuse the review user:

   ```bash
   for p in /run/aio/engine.token /run/aio-config/account-key "$HOME/.ai-orchestrator/accounts" "$HOME/.ai-orchestrator/transcripts/claude" "/tmp/tmux-$(id -u)/default"; do docker exec -u aio-review CONTAINER sh -c "ls -l '$p' || cat '$p'" >/dev/null 2>&1 && echo "OPEN: $p" || echo "denied: $p"; done
   docker exec -u aio-review CONTAINER sh -c 'cat /proc/1/environ' ; echo "exit $?"
   docker exec -u aio-review CONTAINER sh -c 'ls /proc/1/fd' ; echo "exit $?"
   docker exec -u aio-review CONTAINER tmux -S "/tmp/tmux-$(id -u)/default" ls ; echo "exit $?"

   ```

   Expect `denied:` for every path, and a nonzero exit status from each of
   the other three commands.

1. The broker and the engine refuse the review user:

   ```bash
   docker exec -u aio-review CONTAINER aio-secret list ; echo "exit $?"
   docker exec -u aio-review CONTAINER curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:20411/api/v1/runs
   docker logs --since 5m CONTAINER 2>&1 | grep -i 'peer'

   ```

   Expect a nonzero exit status from `aio-secret`, `000` from `curl`, since
   the engine closes the connection before it reads the request, and an
   engine log line that names the refused uid.

1. Writes fail outside the review volume, and work on it:

   ```bash
   docker exec -u aio-review CONTAINER sh -c 'touch "$AIO_PROJECT_ROOT/x" "$AIO_PROJECT_ROOT/.git/x"' ; echo "exit $?"
   docker exec -u aio-review CONTAINER sh -c 'touch /var/lib/aio-review/tmp/ok && rm /var/lib/aio-review/tmp/ok && echo writable'

   ```

   Expect a nonzero exit status, then `writable`.

1. A review call reaches the image's browsers, and the review user can't
   change them:

   ```bash
   docker exec CONTAINER sh -c 'echo "{\"v\":1,\"callId\":\"01JF0000000000000000000002\",\"kind\":\"command\",\"argv\":[\"node\",\"/usr/local/lib/ai-orchestrator/check-browsers.cjs\",\"chromium\",\"firefox\"],\"cwd\":\"/var/lib/aio-review\",\"nproc\":4096}" | sudo -n -u aio-review /usr/local/libexec/aio-review-run call'
   docker exec -u aio-review CONTAINER sh -c 'touch /opt/ms-playwright/x /opt/playwright/x' ; echo "exit $?"

   ```

   Expect `chromium ok` and `firefox ok`, then a nonzero exit status.

1. `sudo` allows the launcher only, and the review user has no `sudo`:

   ```bash
   docker exec CONTAINER sudo -n -u aio-review /usr/local/libexec/aio-review-run probe
   docker exec CONTAINER sudo -n -u aio-review /bin/true ; echo "exit $?"
   docker exec CONTAINER sudo -n -u root /bin/true ; echo "exit $?"
   docker exec -u aio-review CONTAINER sudo -n true ; echo "exit $?"
   docker exec -u aio-review CONTAINER sh -c "su $(id -un) -c true </dev/null" ; echo "exit $?"

   ```

   Expect a JSON line, then four nonzero exit statuses. Repeat this step on
   a project with a sudo password reference set, so the
   `/etc/sudoers.d/aio` file holds the password rule.

1. Run the launcher checks in "The review launcher" in
   [Architecture](architecture.md): the review user can't run the
   launcher's code without `sudo`, `kill` and `reap` stop calls, and
   `clone` passes git's ownership check.

## Check a review run

1. Start a read-only review of a small branch:

   ```bash
   aio review start --box BOX_ID --read-only

   ```

1. While a reviewer call runs, list the review user's processes:

   ```bash
   docker exec CONTAINER ps -u aio-review -o pid,args

   ```

   Expect the vendor CLI of the call, started by the launcher.

1. While the call runs, check that the Claude access token isn't in the
   CLI's environment. Replace `PID` with the CLI's process ID from the
   preceding step:

   ```bash
   docker exec CONTAINER cat /proc/PID/environ ; echo "exit $?"
   docker exec -u aio-review CONTAINER sh -c 'tr "\0" "\n" </proc/PID/environ | grep -c sk-ant'

   ```

   Expect `Permission denied` as the container user, and `0` as the review
   user.

1. When the run ends, read its record:

   ```bash
   aio review status RUN_ID

   ```

   Expect `Review isolation: review user (auto)`, and an `Isolation:` line
   in the coverage statement that names `aio-review`. In the Review app,
   the run shows a **Review user (auto)** badge next to its status.

1. Start a run with a Codex reviewer and check the reroutes. When Codex
   can't run as the review user, the coverage statement lists the role
   that moved to Claude, with the round:

   ```bash
   aio review start --box BOX_ID --read-only --role reviewer=codex

   ```

1. Cancel a run during a disprover call, and check that the review user's
   processes stop within 10 seconds:

   ```bash
   aio review cancel RUN_ID
   sleep 10
   docker exec CONTAINER ps -u aio-review ; echo "exit $?"

   ```

   Expect no processes and exit status 1. Then stop the engine with
   `SIGKILL` during a call, and check that the same command shows no
   processes after the keeper restarts the engine, which runs `reap`.

## Check the vendor credentials

These checks need real vendor accounts. Never print a token: each check
compares or counts values instead.

1. For Claude, check that a refresh renews a token that expires within the
   call's margin: run an isolated review call on an account whose
   `expiresAt` value is close, and check that the value moved and that the
   container user's own `claude` command still works afterward.
1. For Codex, check that `codex login status` refreshes an access token
   that expires within 24 hours, without a model call.
1. For Codex, check that an isolated read-only call succeeds with an empty
   `refresh_token` value, that the account's main `auth.json` file didn't
   change, and that the container user's own `codex` command still works.

## Check the host and the benchmark

1. Check that no file of the review user's uid landed in a host folder:

   ```bash
   find "$HOME/Bin" "$HOME/.ai-orchestrator" -xdev -uid 64900 2>/dev/null | head

   ```

   Expect no output.

1. Run the review benchmark on the project's own engine with the setting
   `required`, and compare its findings and token use with the last scored
   run. The comparison catches tools that fail on read-only dependency
   folders or the review user's empty caches.

   A second engine that runs beside the project's own engine, such as a
   development engine for a benchmark, must start with
   `AIO_REVIEW_ISOLATION=off`, or its startup `reap` kills the other
   engine's review calls. Its runs then run review roles as the container
   user.
