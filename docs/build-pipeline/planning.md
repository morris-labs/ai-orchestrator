# Planning a build

This page describes how the Project manager plans a build with the
`aio-build` command: it calls the planning seats, holds the Critic meeting,
freezes the build plan, and starts the build from the frozen plan. For the design behind it, see
the "Planning" section of [Build pipeline design](design.md).

## Call a planning seat

To ask a planning seat for its answer, write a brief to a file and run the
following command:

```bash
aio-build plan SLUG SEAT BRIEF_FILE [--issue ISSUE] [--single-vendor VENDOR] [--codex-astra] [--owner-brief OWNER_BRIEF_FILE] [--base REF]

```

Replace the following:

- `SLUG`: the build's short kebab-case name, such as `cart-total`.
- `SEAT`: the seat to call. The role library ships `analyst` and
  `architect`. Any read-only role works as a planning seat.
- `BRIEF_FILE`: a file with the owner's request in your words, or the
  changes the owner wants to an earlier answer.
- `ISSUE`: the GitHub issue the build starts from, as `OWNER/NAME#NUMBER`
  or as the issue's link. The build plan links back to it.
- `VENDOR`: `claude`, `codex`, or `copilot`, when the owner wants the
  build on one vendor, such as Claude only. Pass it with the first
  planning request. From then on, every planning seat, consults and the
  Critic meeting included, the build's seats, and its review run make
  every call on that vendor. The planning record keeps the vendor in its
  `singleVendor` field, and the engine refuses another vendor once it's
  set.
- `--codex-astra`: when the owner wants Astra and Sol for Codex, in place
  of Sol and Terra. From that request on, Codex seats use `gpt-6.3-astra` at
  the large tier and `gpt-6.1-sol` at the medium tier, in planning, in the
  build, and in its review run. The planning record keeps the choice in its
  `codexAstra` field. See [Use Astra and Sol for
  Codex](../review-pipeline.md#use-astra-and-sol-for-codex).
- `OWNER_BRIEF_FILE`: a file with the owner's request word for word, as
  the owner wrote it. The planning record and the build plan keep it in
  their `ownerBrief` field, every planning seat reads it, and the Brief
  tester writes tests from it beside the owner's criteria. A later request
  with the option replaces it.
- `REF`: the branch, tag, or commit the build starts from, such as your
  box's branch. Without it, planning keeps the base it has, or takes the
  project checkout's `HEAD` on the first request.

The engine runs the call under a lease that names the build, the seat, and
the `planning` step, so planning usage counts by seat.

The seats read the code that the build starts from, not the project
checkout, which can be at another commit. The engine resolves the base to a
commit, records it as `base` and `baseRef` in the planning record, and runs
each seat in a checkout at that commit, in
`.worktrees/plan-SLUG` under the project's repository. Each seat's brief
names the commit and the checkout. Before each turn, the engine resets the
checkout to the base, so a seat's change to a file doesn't reach the next
seat. The engine refuses a base that isn't a commit. The command waits
for the answer, which can take many minutes.

The seats answer as follows:

- The Analyst writes the spec: stories, edge cases, numbered acceptance
  criteria with a verification method for each, a size, a usage estimate,
  the secrets and services the build needs, a recommended flow, the
  owner's criteria word for word, and the open questions. Each question has
  a recommended answer and a flag for whether another answer would change a
  criterion. The draft plan's `defaultedAnswers` list takes the recommended
  answer for each question that changes no criterion, and the Project
  manager asks the owner only the rest. A question whose honest answer
  departs from an owner's criterion names it in `conflictsWith` and has no
  recommended answer: ask the owner whether to keep the criterion or change
  it. See [Owner's criteria](design.md#owners-criteria).
- The Architect writes the design: the architecture, the shared files, the
  milestones, and the task graph. Each task names its specialties, from
  the list of specialties that the engine gives the Architect, and lists
  the contract files that it implements. No task writes only contracts:
  in a medium or large build, the Contracts step writes them, with stubs,
  before tests first; see [Contracts](design.md#contracts).

A plan ID, such as a criterion, task, or milestone ID, uses letters,
digits, `_`, `.`, and `-`, starts with a letter or digit, and has at most
32 characters. When a seat's answer holds an ID with another character,
such as `#3-AC1` from an issue number, the engine normalizes it before it
checks the answer, instead of refusing the answer: each run of other
characters becomes `-`, and leading and trailing separators go, so
`#3-AC1` becomes `3-AC1`. The engine changes every field that names the ID
the same way, and lists each changed ID in the `renamedIds` field of the
seat's call file, `planning/SEAT-N.json`.

Each seat hears the issue, the owner's criteria with their precedence, the
defaulted answers, the spec and the design so far, and the specialties a
task can name. To let the engine check the owner's criteria, paste them
into the Analyst's brief word for word. After both the Analyst and the Architect
answer, the engine drafts the full build plan in
`.aio/builds/SLUG/planning/draft.json`. The Architect states the project's
setup, test, type check, and lint commands in its design's `commands`, with
a format check in `lint`. The draft takes each of those lists from the
project's policy file when the policy sets it, and from the Architect's
`commands` when the policy leaves it empty, such as for a repository with
no code yet. The engine rewrites the draft
after each answer, unless you edited it: then it keeps your edits and writes
its own draft from the latest answers to `planning/draft.engine.json`.

## Hold the Critic meeting

For a medium or large build, open a meeting on the Architect's design after
the Architect answers. Write a brief to a file and run the following
command:

```bash
aio-build meet SLUG BRIEF_FILE [--members SEATS] [--proposer SEAT] [--rounds N] [--base REF]

```

Replace the following:

- `BRIEF_FILE`: a file with what the meeting must settle, such as "Attack
  the design for the cart total."
- `SEATS`: the seats that reply, separated by commas. The default is
  `critic`.
- `SEAT`: the seat whose latest answer the meeting discusses. The default
  is `architect`.
- `REF`: the build's base, as for `aio-build plan`.
- `N`: the round cap, from 1 to 10. The default comes from the size in
  the Analyst's spec: 1 for a small or medium build and 3 for a large build
  or a build with no spec yet.

Code takes the turns:

1. The proposer's latest answer is the proposal. A proposer that hasn't
   answered yet answers the brief first.
2. Each member replies once per round with a position (`object`,
   `concern`, or `no_objection`), a severity (`major` or `minor`) for each
   point, and the reasons. A reply that breaks this structure goes back to
   the member once, with the errors; a second broken reply fails the
   meeting.
3. While a major objection remains, the proposer revises from the replies.
   The revision is a planning call like any other, so the draft plan
   follows it.
4. The meeting ends as `agreed` when no major objection remains, or as
   `round_cap` at the round cap, with the open objections in its answer and
   in `STATUS.md`. Report the outcome and the open objections to the owner.

The Critic runs on a vendor other than the proposer's: Codex by default,
against the Architect on Claude. When a repository places the Critic on the
proposer's vendor, the engine refuses the meeting before any call. With the
single-vendor setting, the Critic runs as a fresh agent on the proposer's
vendor instead.

The command waits until the meeting ends, which can take hours. Run it in
the background. Planning takes no other request for the build while the
meeting runs.

To pass the owner's words to a running meeting, write them to a file and
run the following command:

```bash
aio-build meeting-post SLUG MEETING POST_FILE

```

Replace `MEETING` with the meeting's ID, such as `meeting-1`. Every member
reads the post at its next turn, ahead of every other input.

To end a running meeting early, such as once you froze the plan it
discusses, run the following command:

```bash
aio-build meeting-end SLUG MEETING

```

The engine stops the turn under way and ends the meeting as `ended`, with
the major objections of its last full round, the last round in which every
member replied, as its open objections. The command returns once the
meeting has ended, and planning then takes requests again, such as the
start.

## Freeze the build plan

When the owner approves the plan, ask the owner whether the build can push
its branch and open its pull request, and which flow the build runs, and
then run the following command:

```bash
aio-build freeze SLUG [PLAN_FILE] --push ANSWER --flow FLOW

```

Replace the following:

- `PLAN_FILE`: the plan to freeze. Leave it out to freeze the draft.
- `ANSWER`: `yes` when the owner allows the push, or `no`.
- `FLOW`: `pipeline` for a build through the full build team, or
  `single-session` for one Developer session and one review run. The
  Analyst's spec recommends one, and the owner can choose either. For more
  information, see [Flow](design.md#flow).

The engine refuses a freeze without the push answer or the flow choice, and
names the Analyst's recommendation in the refusal.

The engine also refuses a plan with a gap in its ownership or order that
would fail a task's gate on every attempt, and lists each gap with how to
close it:

- A shared file that no task owns. After the Contracts step, no task can
  change it, such as to add an entry to a route list or a contract index.
- A task that lists a contract file that another task owns, but doesn't
  depend on that task, so it can start before that task's changes.
- A task whose test file another task owns.
- A task's test that exists at the build's base and imports a file that
  another task owns, without a dependency on that task.
- In a medium or large build, an existing test that enumerates a contract
  file's export, such as a route catalog test that runs
  `Object.entries(serverRoutes)` against its list of cases, when no task
  lists the test in its `contracts`. The Contracts step adds an entry and
  can't change a test path, so the test fails on every attempt. To close
  the gap, add the test to the `contracts` of the task that lists the
  contract file; the Contracts step can then add the case. The engine
  searches the JavaScript and TypeScript test files at the build's base
  for a named import from the contract file, by a relative path or by its
  package's name, that the test passes to `Object.keys`, `Object.entries`,
  or `Object.values`, or loops over with `for ... in`.

The freeze and the start also run the plan-approval check, so that a plan
that can't finish fails in seconds instead of at release ready, hours
later. The check reads what each step proves from the step's own code, for
the plan's flow, and refuses a plan with every problem in one message. Each
problem starts with the name of its rule:

- `unproven-method`: no step of the plan's flow proves a criterion's
  verification method. In the pipeline flow, tests first proves the `test`
  criteria, harden proves the `ui` criteria with its UI check, and release
  ready hands the `owner` criteria to the owner. In the single-session flow, the
  Developer writes the tests for the `test` and `ui` criteria. Release ready
  proves the `command` criteria in both flows.
- `test-without-task`: no task serves a `test` criterion.
- `test-without-test-path`: in the pipeline flow, no task that serves a
  `test` criterion lists a test path, so tests first has nowhere to write
  its test.
- `ui-without-browser-test`: the plan has a `ui` criterion, but no test
  command, test path, or test file that a task owns can hold a browser
  test, such as a Playwright command, a `tests/e2e/**` path, or a component
  test in a `.tsx` file.
- `command-without-proof`: a `command` criterion has no proof.
- `proof-without-command`, `proof-bad-output`, and `proof-ready-and-exit`:
  a criterion of another method has a proof, a proof's output pattern isn't
  a valid regular expression, or a proof has both a ready probe and an exit
  status or output pattern.
- `command-without-setup`: the plan has no setup commands for the fresh
  clone that runs a `command` criterion's proof.
- `empty-writable-set`: a step that writes gets no file from the plan, such
  as tests first in a plan whose tasks list no test path.
- `unsupported-feature`: the plan uses a feature that a step lists as not
  supported yet.

The check has no override. Change the plan, or make the criterion an owner
check. A build that an earlier engine started doesn't run the check again
when it resumes.

The Architect and the Critic hear the gaps and the plan-approval problems
in the draft plan with their next call, so ask the Architect to close them,
or close them in the draft yourself. A test that doesn't exist yet can't show what it needs: when a
task's attempt passes the tests but changes a file it doesn't own, the
engine raises an `unowned_files` escalation. See
[Escalations](escalations.md). The frozen version, the
build plan's `flow` field, and the `STATUS.md` file record the choice. It writes each plan
that changed since the last freeze as the next version, in
`.aio/builds/SLUG/plans/vN.json`, and never changes a frozen version. To
change a frozen plan, freeze the changed plan; it becomes the next version.
For a small build, write the plan yourself and freeze it without calling
any seat.

When planning has the single-vendor setting, the freeze writes its vendor
into the plan's `singleVendor` field, and refuses a plan that names
another vendor there. A plan for a small build sets the field itself.

When planning has `--codex-astra`, the freeze writes `codexAstra: true` into
a plan that doesn't set the field. A plan that sets the field keeps its own
value, and a plan for a small build sets the field itself.

The build size sets how deeply the build's review run reads the diff. To
change it, such as to keep a large build's review cheaper, add a `review`
field to the plan file before the freeze. For the settings and their
defaults, see [Build review](design.md#build-review).

## Start the build

To start the build from its latest frozen plan, run the following command:

```bash
aio-build start SLUG

```

The build keeps the id that its planning calls used. The build branch
starts from the commit that the planning seats read. The engine refuses a
start with `--base` at another commit, because the plan describes the code
at the planning base, and it removes the planning checkout once the build
starts. It also refuses a start with a plan file that differs from the
frozen plan, or a plan that fails the plan-approval check, and refuses
planning requests once the build runs.

## Files

The engine keeps planning's files beside the build's other files in
`.aio/builds/SLUG/`:

| File | Contents |
|---|---|
| `planning.json` | The planning record: the issue, the base, each seat call, each meeting, and each frozen version |
| `planning/SEAT-N.json` | Each seat call's brief, and its answer or error |
| `planning/draft.json` | The plan drafted from the latest spec and design, with your edits |
| `planning/draft.engine.json` | The engine's own draft from the latest spec and design |
| `meetings/meeting-N.json` | Each meeting: its rounds, the replies, the owner posts, and the open objections |
| `messages/MN.json` | Each meeting turn and owner post, as a team chat message |
| `plans/vN.json` | Each frozen version of the build plan, read-only |
| `STATUS.md` | The planning status, until execution rewrites it |
