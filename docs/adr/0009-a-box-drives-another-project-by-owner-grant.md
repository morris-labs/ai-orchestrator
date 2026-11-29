# A box drives another project by owner grant

Status: accepted

A box can drive the boxes and review runs of another project when the owner
grants it that project. The grant is a list of project IDs stored with the
box record as `driveProjects`. Only the owner's authenticated server API sets
it, from the Boxes app or `aio box drive`. The secrets broker gains drive
routes, and the `aio-drive` command in the image is their client. The routes
list, create, message, read, and stop the granted project's boxes, and start
and read its review runs. They work only for a project the asking box's grant
names.

This widens what a sandboxed box can do. Until now a container reached only
its own project through the broker: its secrets, and review runs of a box's
own branch. A driver reaches into another project's containers.

## Considered options

- **The owner keeps typing:** the owner sends each prompt, answer, and
  approval of a measurement build by hand. Rejected: the purpose is builds
  that run without the owner at the keyboard.
- **Give the box the host API token:** rejected. The token reaches every
  project, the settings, the secrets view, and host terminals.
- **A grant per project container instead of per box:** this matches what the
  broker can verify, since it identifies the container. Rejected in favor of
  the owner's model of "this box drives project X". The threat model records
  that the enforcement is container-wide.
- **A finer grant per action, such as read-only screens:** deferred. The
  measurement builds need every action, and messages already allow the rest.

## Threat model

Assets: the granted project's secrets, files, repositories, accounts, and
sessions; every other project; the host.

What holds:

- A box can't create or widen a grant. No broker route writes a box record,
  and the record's `driveProjects` field changes only through
  `PATCH /api/v1/boxes/BOX_ID`, which needs the server token or the app's
  session cookie. A box never holds either.
- The driver must be a box of the broker socket's or token's project. A box
  of another project, even one with a grant, gets `not_found` from this
  container.
- Every target is checked against the grant on each request. A box or run of
  an ungranted project answers as if it didn't exist, so a driver learns
  nothing about other projects. A revoked grant hides a creation job too.
- The drive routes carry no secret values, account choices, SSH remotes,
  target directories, mounts, adoption, or forks. A created box runs in the
  project's folder with the default accounts. A review's repository must be
  inside the project's folder.
- The screen read uses `tmux capture-pane`, which only reads the pane.
- The server logs every drive request with the container, the driver box,
  the target, and the outcome, and never the text of a message.
- Removing a project removes it from every grant, because a project's ID
  comes from its folder and would otherwise come back with the folder.

What doesn't hold, and why the owner accepts it:

- **Messages are commands.** A message types into a Claude Code session,
  which runs a line that starts with `!` as a shell command and follows
  instructions in any other line. The driver therefore reaches everything the
  driven boxes reach: the granted project's secrets through `aio-secret`, its
  files, and its repositories, and it reads the output on the screen. The
  "no access to secrets" rule covers the drive routes, not what a driven
  agent does. The owner grants only projects whose contents the driver may
  see, such as a test project.
- **The grant is container-wide.** The broker identifies the container, and
  the driver box is the self-reported `AIO_BOX_ID`, as for `aio-box-review`.
  Any process in the driver's container, including repository code a test or
  a review runs, can use the grant.
- **Grants chain.** A driver can ask a driven box to use that box's own
  grant, and so reach a third project. The owner checks the grants of the
  boxes in a project before granting it.
- **Containers already share account folders.** Every container mounts
  `DATA_DIR/accounts`, so a box can already read and change sign-ins that
  other projects use. A grant doesn't add to that exposure, and doesn't fix
  it.
- **Approvals.** The server types nothing while a session shows a dialog, so
  a driver can't press a dialog's keys. A driven box that runs with bypass
  permissions shows few dialogs; others wait for the owner. A box that the
  drive create route makes records its driver as `drivenBy`, and its session
  runs without the `AskUserQuestion` tool, so its agent asks questions as
  chat text that a driver's message can answer.

## Consequences

- The engine package and the image gain the `aio-drive` command, so the
  engine's content hash changes and the next upgrade rebuilds the image.
- The broker's log names drive requests, which the owner can audit with
  `journalctl --user -u aio-server`.
- A finer grant, or a host-side confirmation for some actions, can come later
  without changing the record: the field stays a list of project IDs.
