# Drive another project's boxes

You can let the agent in one box, the *driver*, work another project's boxes
for you: create a box there, send it messages, read its screen, stop it, and
start and read review runs. The agent does this with the `aio-drive` command
in its session, through the container's secrets broker. Nothing works until
you grant the driver a project, and you can revoke the grant at any time.

A typical use is a measurement build: a driver box creates a box in a test
project, sends it the prompt, answers and approvals, and
`! aio-build resume SLUG`, and reads its screen, without you typing anything.

## Grant a project

You grant a box one or more projects. Only you can set or change a grant,
through the authenticated server API: the Boxes app or the `aio` CLI. No
broker route changes a grant, so a box can't grant itself a project or widen
its grant.

To grant a project in the Boxes app, follow these steps:

1. Open the driver box's **Edit Box** dialog.
1. Expand **Drive other projects**, and select each project the box may
   drive.
1. Click **Save**. The grant takes effect at once; the box doesn't restart.

To grant projects from the command line, run the following command on the
host:

```bash
aio box drive BOX_ID PROJECT_ID

```

Replace the following:

- `BOX_ID`: the driver box, such as `aio-agent-lab`.
- `PROJECT_ID`: a project the box may drive. To grant several, list them all;
  the list replaces the box's grant. Run `aio project list` for the IDs.

To show a box's grant, run `aio box drive BOX_ID`. To revoke every grant, run
`aio box drive BOX_ID --none`, or clear the projects in the **Edit Box**
dialog. Removing a project removes it from every grant, so a project added
again at the same folder isn't granted by an old grant.

The grant is stored with the box record as `driveProjects`, and the
`PATCH /api/v1/boxes/BOX_ID` route sets it. Each project must exist.

## Drive a project from a box

In the driver box's session, `aio-drive` takes the following requests:

- `aio-drive projects`: lists the projects the box may drive.
- `aio-drive boxes PROJECT_ID`: lists the project's boxes with their status,
  branch, and any review run that holds them.
- `aio-drive new PROJECT_ID --name NAME --layout worktree`: creates a box in
  the project's folder and waits until it's created. It takes `--platform`,
  `--model`, `--effort`, `--layout`, `--no-skip-permissions`, `--no-start`,
  and `--no-wait`, as `aio box new` does. The box starts a new conversation
  and uses the default accounts. The server records the driver in the new
  box, so the box asks its questions as chat text; see
  [A driven box asks in text](#a-driven-box-asks-in-text).
- `aio-drive message BOX_ID TEXT`: types one message into the box's session,
  as `aio box message` does. Everything after `BOX_ID` is the message. The
  server types nothing while the session shows a dialog or holds unsent
  text, so a message can't answer a dialog.
- `aio-drive screen BOX_ID --lines 200`: prints the text of the box's session
  pane with 200 lines of scrollback. The default is 100, and the most is
  2,000. The read changes nothing in the session.
- `aio-drive stop BOX_ID`: stops the box's session.
- `aio-drive review start PROJECT_ID --repo PATH`: starts a review run of a
  repository in the project, as `aio review start` does. `PATH` must be an
  absolute path inside the project's folder. Give `--box BOX_ID` instead to
  review that box's working tree and branch. It takes `--base`, `--tip`,
  `--exact-base`, `--read-only`, `--profile`, `--depth`, `--vendor`,
  `--codex-astra`, and `--wait`. With `--vendor VENDOR`, where `VENDOR` is `claude`, `codex`, or
  `copilot`, every agent call of the run goes to that vendor; see
  [Run on one vendor](review-pipeline.md#run-on-one-vendor). To bound the
  run, add `--budget-tokens`, `--budget-calls`, `--budget-minutes`, or
  `--stop-after`; see [Run budget](review-pipeline.md#run-budget). To give
  the run what the change is meant to do, add `--intent TEXT`,
  `--intent-file FILE`, or `--intent-pr`; see
  [Intent](review-pipeline.md#intent).
- `aio-drive review status RUN_ID`: prints a run of a granted project and its
  confirmed findings. Add `--wait` to wait until the run ends.

Add `--json` to print the server's answer as JSON. Run `aio-drive help` for
every option.

`aio-drive` exits with status 0 on success, 1 for a failed job or run, 2 for
a usage error, 3 when the broker can't be reached, 4 when the server refuses
the request, and 6 when a run waits for a decision in the Review app. A
request for a project that no grant names fails with status 4 and a message
that names the grant to ask for.

## A driven box asks in text

A driver answers a box only with messages, and a message can't answer a
dialog. So a box that `aio-drive new` creates is a *driven* box, and it asks
its questions as chat text:

- The server stores the driver's box ID in the new box's record as
  `drivenBy`. Only the drive create route sets it, and it stays for the
  box's life, so each restart of the box keeps the following two settings.
- The box's session gets the driver's box ID in the `AIO_DRIVEN_BY`
  environment variable.
- The server starts the session's Claude Code with
  `--disallowedTools=AskUserQuestion`, so the agent can't open the question
  dialog.
- The `aio-build` skill reads `AIO_DRIVEN_BY`. When it's set, the Project
  manager still asks every question and asks for plan approval, but in one
  plain-text message, numbered, with a recommended answer for each, and
  waits for the reply. The driver answers with one `aio-drive message`.

A box that you create, or an existing box that a driver messages, isn't
driven, and can still open a dialog. Other dialogs, such as a permission
prompt in a box without `--allow-dangerously-skip-permissions`, still need
you at the Boxes app.

## What a grant allows

A grant reaches only the granted project's boxes and review runs:

- The driver can't read the project's secrets, accounts, or settings through
  the drive routes, and a box it creates uses the default accounts.
- It can't adopt or fork a conversation, choose a target directory, or name
  SSH remotes.
- It can't reach a box or run of a project that its grant doesn't name. The
  server answers such a box as if it didn't exist.

The server logs every drive request in its journal with the driver's
container, the driver box, the target box or project, and the outcome. It
logs the length of a message, not its text. To read the log, run
`journalctl --user -u aio-server`.

## Risks to weigh before you grant

A grant is closer to handing the driver your seat in the granted project than
to a narrow permission. Weigh these points before you grant one:

- A message can run commands in a driven box. Claude Code runs a message that
  starts with `!` as a shell command, and an agent can be asked to do
  anything it can do. So the driver reaches the granted project's secrets,
  files, and repositories through the boxes it drives, and reads the result
  on their screens.
- Every process in the driver's container can use the grant. The broker
  identifies the container, not the box, so any process there can name the
  granted box in `AIO_BOX_ID`, including repository code that a test or a
  review runs.
- Grants chain. When a box in the granted project holds a grant of its own,
  the driver can ask that box to use it.

Grant only projects whose contents you would let the driver's agent see and
change, such as a test project with no production secrets. For the design and
the threat model, see
[ADR 0009](adr/0009-a-box-drives-another-project-by-owner-grant.md).
