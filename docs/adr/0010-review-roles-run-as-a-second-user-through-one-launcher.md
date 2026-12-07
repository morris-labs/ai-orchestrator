# Review roles run as a second user through one launcher

Status: accepted

Review roles run the code under review: a pull request's tests and package
scripts, a disprover's reproduction scripts, and any command a prompt
injection talks an agent into. Before this decision, all of it ran as the
container user, the same uid as the engine, the box sessions, the secrets
broker's client, and every account's sign-ins. Any of that code could ask
the broker for every project secret.

Review roles therefore run as a second uid in the project container, the
review user `aio-review`. The container user reaches it through one
passwordless `sudo` rule that names one target user and one root-owned
program, the review launcher `/usr/local/libexec/aio-review-run`:

```
CONTAINER_USER ALL=(aio-review:aio-review) NOPASSWD: /usr/local/libexec/aio-review-run
```

Kernel file modes keep that uid away from the broker socket, the engine
token, the account folders, and the tmux and build sockets, and the engine
adds a peer uid check on its API. The review user writes only to a named
Docker volume per project container, so it never leaves a file with a
foreign uid in a host folder. Each call's credential reaches the launcher on
standard input, and the refresh tokens stay with the container user.

The `reviewIsolation` setting, `auto` by default, decides at the start of
each run whether its review roles run as the review user. `auto` runs them
as the container user only on an image without the launcher, and says so in
the coverage statement. On an image that has the review user, a review role
never falls back to the container user: a launcher that refuses, or that
belongs to another engine build, refuses the run. Fixers and the test and
lint gate stay as the container user, since they write the checkout under
review.

## Considered options

- **A user namespace sandbox, such as bwrap or `unshare`.** Rejected.
  Docker's default seccomp profile and AppArmor profile block the
  unprivileged user namespaces these tools need: `unshare -U` and
  `unshare -Urn` fail with `Operation not permitted` in the project
  container. Allowing them means a custom seccomp profile, an
  `unconfined` AppArmor profile, or extra capabilities for every project
  container, which widens the kernel surface that the container user and
  every agent can reach.
- **`docker exec -u aio-review` from the server.** Rejected. The container
  has no Docker socket, and mounting one gives the container host root.
  The server would have to stream standard input and output, exit codes,
  cancels, and kills over the engine's WebSocket, and a server restart,
  which every package install causes, would kill running calls.
- **`su` with a PAM exception.** Rejected. It's harder to constrain the
  environment, and it opens the PAM configuration as a surface.
- **A custom setuid helper.** Rejected. It's more code to audit than a
  two-line sudoers rule.
- **A root spawner daemon that the server starts.** Rejected. It adds one
  more privileged process with a socket protocol of its own.
- **`setpriv` or `runuser`.** Rejected. Both need `CAP_SETUID`, which the
  container user lacks.
- **ACLs on shared folders.** Rejected. The image has no `setfacl`
  command, and vendor CLIs create files with mode `0600`, which masks a
  named-user ACL entry.

## Consequences

- Becoming the review user isn't an escalation for the container user: the
  review user holds nothing the container user lacks. The rule therefore
  needs no argument filter, and the launcher checks its request for
  correctness, not for privilege.
- `sudo` resets the environment and passes no extra descriptors, so every
  input of a call travels in one JSON request on standard input, and the
  launcher builds the call's environment from nothing.
- sudoers uses the last matching rule. The file name `aio-review` sorts
  after `aio`, which holds the password rule, so the passwordless rule wins
  for the launcher alone.
- What stays exposed: the review user's network egress, the call's own
  short-lived access token in the CLI's memory, the integrity of the call's
  output stream, world-readable files on reachable paths, and one shared
  trust domain for every concurrent review call in a container. Fixers and
  the gate keep the container user's exposure.
- An engine that runs beside another in the same container, such as a
  benchmark engine, must set `AIO_REVIEW_ISOLATION=off`: the launcher's
  `reap` mode kills every process of the review user, including the other
  engine's calls.

For the details, see "Container boundaries" and "The review launcher" in
`docs/architecture.md`, and "Review isolation" in `docs/review-pipeline.md`.
