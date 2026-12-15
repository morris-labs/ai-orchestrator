# Build replay fixtures

This package exports a recorded build as a replay fixture: the base tree,
the frozen plan, and each agent call's answer and changes, in order. The
engine's replay harness in `packages/engine/test/replay/` runs a fixture
through the real build engine with no model call, so an engine change that
breaks a build that once worked fails a test.

Fixtures hold a project's code. Keep them out of this repository: write them
to a folder that Git ignores, or to a private fixtures checkout.

## Export a build

To export a build, build this package and run `replay export` on the build
folder and the repository that holds its branch:

```sh
corepack pnpm --filter @aio/replay build
node tools/replay/dist/main.js export REPO/.aio/builds/SLUG REPO OUT_DIR

```

Replace the following:

- `REPO`: the repository the build ran in.
- `SLUG`: the build's slug.
- `OUT_DIR`: the fixture folder to write. It must not exist, or be empty.

The export only reads the build folder and the repository. It does these
things:

- Writes the base tree as a Git bundle of one commit, with a synthetic
  author and date, so the fixture carries no history.
- Rebuilds each call's patch from the branch history and the start and end
  commits in the step records and `sessions.json`. When the engine committed
  the changes of several calls together, such as two tests first rounds, the
  first call holds them, and each call's `note` says so.
- Gives a review fixer's commits to the review run whose time window holds
  them, and records the run's state and findings.
- Records each plan command's result with the call it ran after, and each
  resolved escalation's resolution.
- Replaces host paths, account folders, and session IDs, and drops the
  fields that name them.
- Refuses to write a fixture that matches the repository's secret rules
  (`redactSecretText` in `@aio/contracts`), and lists each match with its
  value redacted. After you check that a match isn't a secret, such as an
  HTML `autocomplete` value, pass `--allow-secret TEXT`, where `TEXT` is
  part of the redacted line. The fixture's notes list each match it let
  through.

When a later engine renamed a call key, pass
`--alias KEY=RECORDED_KEY` so the engine's call `KEY` gets the recorded
call's answer.

## Cut a fixture

To check a past engine defect, cut the fixture where the defect stopped the
build. The cut fixture ends at the call that the engine must make next:

```sh
node tools/replay/dist/main.js cut OUT_DIR CUT_DIR --at-escalation E2

```

Replace `CUT_DIR` with the folder to write, and `E2` with the escalation
the defect raised. Use `--before-call KEY` to cut before a call instead.

## Run fixtures

To run every fixture in a folder through the engine, set
`AIO_REPLAY_FIXTURES` and run the replay suite:

```sh
cd packages/engine
AIO_REPLAY_FIXTURES=FIXTURES_DIR corepack pnpm exec vitest run test/replay/fixtures.test.ts

```

Replace `FIXTURES_DIR` with a folder of fixtures, or one fixture folder.
Without the variable, the suite skips with a message.

A replay checks the final build status and step, each task's attempt
count, the escalation kinds, and the locked tests. A call that the fixture
doesn't hold fails the replay and names its key. When an engine change
alters the outcome on purpose, set `AIO_REPLAY_UPDATE=1` to write the new
final state into the fixture as its expected state; the fixture's notes
record what changed.

The plan's commands answer with their recorded results by default
(`"gates": "recorded"` in `fixture.json`), since a fixture's repository
doesn't install offline. Set `"gates": "real"` to run them.
