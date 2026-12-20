# Policy file

A policy file tells the review pipeline what matters in one repository:
which paths are risky, which extra rules reviewers apply, how to run the
tests and lint, and what the reviewers must know about where the code runs.
The pipeline itself stays the same for every repository.

## Location

The project's policy file lives at `PROJECT/.aio/policy.yaml`, where
`PROJECT` is the project root. Git ignores the `.aio/` directory, so the
policy stays local to your machine. To keep it somewhere else, set the
project's policy path. A relative path is relative to the project root. An
absolute path must be inside a folder that the project's container mounts,
such as the project root, or the engine can't read it. To set the policy path
from a terminal, run the following command:

```bash
aio project set PROJECT_ID --policy-path POLICY_PATH

```

Replace the following:

- `PROJECT_ID`: the project's ID, as `aio project list` shows it
- `POLICY_PATH`: the policy file, relative to the project root or absolute

The engine reads the policy path each time it loads a policy, so a change
applies to the next run without a container restart.

A run or build uses the first policy file that exists of the following:

1. The repository's own file, such as `PROJECT/repos/app/.aio/policy.yaml`
   for a repository nested at `PROJECT/repos/app`.
1. For a linked worktree, the `.aio/policy.yaml` file of the repository it
   belongs to.
1. The project's policy file, which the policy path names.

The project root and its worktrees skip the first two steps, so they always
use the project's policy file. When no file exists, the run uses the
defaults.

The globs in a policy file are relative to the repository that the run
reviews, so give a nested repository its own file when the root's globs don't
fit it. A run records the file it uses: the run launcher's preview and the
run's page show it as **Policy file**.

To edit the project's policy file, open the project in **AI Orchestrator
Review** and click **Policy**. To edit the policy of the repository selected
in the run launcher, click **Edit this repository's policy** in the launcher.
For a nested repository, the editor works on the repository's own file, or
for a linked worktree without one, on its repository's file, and saving
creates the file when it doesn't exist. The editor validates the file before
it saves it. You can also edit a policy file in a text editor.

A repository without a policy file gets the defaults: no risk paths, no
extra rules, no test or lint commands, and a group size limit from the run's
[depth](review-pipeline.md#depth): 1500 changed lines at either depth, and 400
for a `thorough` run of the `full` shape, which only a run saved before 3.18.0
uses.

## Example

The following file is a policy for a web service with a payments module:

```yaml
version: 1

# Files that always count as major, so they get the deepest review.
riskPaths:
  - "src/payments/**"
  - "src/auth/**"
  - "migrations/**"

# Rules that every reviewer and disprover reads in its prompt.
rules:
  - id: no-card-data-in-logs
    text: >-
      Never log card numbers, CVV codes, or full billing addresses. Flag any
      logger call that receives a payment request object.
    appliesTo:
      - "src/payments/**"
  - id: parameterized-sql
    text: Build every SQL statement with bound parameters, never by string concatenation.

# Commands that install dependencies in a fresh build worktree.
setup:
  - command: npm ci

# Commands the gate runs before the first round and after every fix.
tests:
  - command: npm test
lint:
  - command: npm run lint
  - command: npx tsc --noEmit
    cwd: packages/api

# Facts the reviewers can't see from the code.
environmentLimits:
  - The service runs on Linux only; ignore Windows path handling.
  - Production has no outbound internet access.

# A file group with more changed lines than this splits into smaller groups.
groupSizeLimit: 300

# Files that no run groups or reviews.
excludePaths:
  - fixtures/**
```

## Fields

The policy file has the following fields. Field names are case-sensitive,
and the engine rejects a file with an unknown field, so a misspelled field
fails the run's preflight instead of being ignored. The engine also rejects
a malformed glob, such as `src/{auth,api` without its closing brace, and
names the field that holds it.

| Field | Type | Default | Description |
|---|---|---|---|
| `version` | Integer | Required | The file format version. Must be `1`. |
| `riskPaths` | List of globs | `[]` | Paths whose file groups always count as major. |
| `rules` | List of rules | `[]` | Extra review rules. Each rule has an `id`, a `text`, and an optional `appliesTo` list of globs. A rule without `appliesTo` applies to every file. |
| `setup` | List of commands | Absent | Commands that make a fresh checkout ready, such as a dependency install, in the same form as `tests`. A build plan's setup commands start from this list. A review run runs them in its own checkout before it reruns a disprover's script, so the script can run the project's code; see [Executed verification](review-pipeline.md#executed-verification). |
| `tests` | List of commands | `[]` | Test commands for the gate. Each has a `command` and an optional `cwd` relative to the repository root. |
| `typecheck` | List of commands | Absent | Type check commands, in the same form as `tests`. A build plan's type check commands start from this list. |
| `lint` | List of commands | `[]` | Lint commands for the gate, in the same form as `tests`. |
| `environmentLimits` | List of strings | `[]` | Facts about where the code runs, added to every reviewer and disprover prompt. |
| `groupSizeLimit` | Positive integer | Set by the run's depth | The changed-line count above which a file group splits. A value in the file wins at every depth. The **Policy** editor writes this field when it saves, so a file it saved names a limit. |
| `excludePaths` | List of globs | Absent | Files that no run groups or reviews, at every scope. The launcher's preview shows how many files a run excludes, and a run can add its own globs. |
| `commentAuthors` | List of strings | Absent | GitHub logins whose pull request comments the post-push loop imports. The loop always imports Copilot's comments. When you set this field, the loop imports comments from these logins instead of from the repository's collaborators. Logins are case-insensitive. |
| `tierModels` | Map | Absent | Models per vendor and tier, such as `claude: { small: claude-haiku-5-5 }`, over the built-in mappings. The engine refuses a model that [review runs must not use](review-pipeline.md#blocked-models). |
| `tierPaths` | List of rules | Absent | Model tiers for paths. Each rule has a `paths` list of globs and a `tier` of `small`, `medium`, or `large`. The first rule that matches a file wins. A `small` rule gives a file that holds code the `medium` tier. |
| `sessions` | Map | Absent | When a build resumes an agent's session for a team chat message, and when it starts a fresh agent instead. `freshAboveTokens` (default `100000`) is the session size above which a cold session gets a fresh agent. `cacheWindowMinutes` sets how long each vendor's prompt cache lasts after a turn: `claude` (default `60`), `codex` (default `30`), and `copilot` (default `5`). For details, see [Session resume](build-pipeline/sessions.md). |
| `calls` | Map | Absent | Limits on each agent call. `timeoutMinutes` maps a build seat, such as `developer`; a build call kind, `dispute` or `final-gate-fix`; or a review run role, `reviewer`, `disprover`, `confirmer`, `fixer`, or `sweeper`, to the whole minutes, from 1 to 1,440, that one call can run before the engine stops it. For a build call, the entry for its kind wins over the entry for its seat. Without an entry, a `dispute` call gets 15 minutes, a `final-gate-fix` call 30, another build call its role's `turnTimeoutMinutes`, and a review role the engine's default. `maxTurns` maps a review run role to the most model turns, from 1 to 10,000, that one call of the role can take; without an entry, the role gets the engine's default. For details, see [Call limits](#call-limits). |

## How the pipeline uses the policy

- **Group stage**: a file that matches a `riskPaths` glob makes its group
  major, whatever its size, and `groupSizeLimit` decides when a group
  splits. A file that matches an `excludePaths` glob never joins a group, so
  no reviewer gets it in a diff. Reviewers can still read it in the checkout.
- **Find and verify stages**: each reviewer and disprover prompt includes
  the `rules` that apply to the files under review and every
  `environmentLimits` entry.
- **Preflight and gate stages**: the engine runs `tests` and `lint` inside
  the container before the first round to record a baseline, and again
  after each fix. A command that passed at the baseline and fails after a
  fix sends the round back to the fix stage. A command that already failed
  at the baseline doesn't block the run unless it fails in a new way: a test
  command with a new failure line, or a type check or lint command with a new
  output line, such as another file that Prettier reports. The commands run in your checkout, and
  the engine never deletes files there: untracked files that appear while
  they run stay, and the engine log lists them.

When a repository has no `tests` or `lint` commands, the gate has nothing to
run and passes.

### Setup commands in a build

A build works in a fresh worktree that has no installed dependencies. The
build's preflight runs the plan's `setup` commands there once, before every
other command, so agents never install dependencies or rebuild native
modules themselves. A setup command fails the preflight with an escalation
that holds its output tail.

The engine puts the leading `NAME=value` assignments of the plan's test
commands in front of each setup command, so the install uses the same
Node.js or interpreter as the tests. For example, with this policy, the
engine runs `PATH=/usr/bin:$PATH corepack pnpm install --frozen-lockfile`:

```yaml
setup:
  - command: corepack pnpm install --frozen-lockfile
tests:
  - command: PATH=/usr/bin:$PATH corepack pnpm test
```

When the plan has no setup commands, preflight runs none. When the
worktree's root holds a lockfile, such as `package-lock.json`, preflight
warns the Project manager and names the lockfile. The engine never guesses a
package manager.

## Call limits

Each agent call has a time limit. When a call runs past it, the engine stops
the call, and the call fails with a reason that names the limit. A vendor
can also stop a call at the model's output limit, such as Codex's
`max_output_tokens`, and the call fails the same way. The engine retries a
failed call once. The retry, and any later call under the same call key,
such as the call after a retry of the build's `agent_call` escalation, gets
a note that asks the model for a short answer, so it doesn't repeat the same
unbounded turn.

The engine's default limits are these:

| Calls | Default time limit |
| :--- | :--- |
| A build's test dispute call (`dispute`) | 15 minutes |
| A build's fix call after a failed final gate (`final-gate-fix`) | 30 minutes |
| Any other build call, planning seat calls and meeting turns included | The seat's role file, `turnTimeoutMinutes` |
| A review run's `reviewer` | 20 minutes |
| A review run's `fixer` | 30 minutes |
| A review run's `disprover`, `confirmer`, and `sweeper` | 10 minutes each |

To change a limit, set it in whole minutes under `calls.timeoutMinutes`.
A seat's entry covers its planning calls and its turns in a planning
meeting too, such as a `critic` entry for the Critic meeting. For example,
this policy gives a dispute call 10 minutes, every other Test engineer call
45 minutes, and each reviewer 30 minutes:

```yaml
calls:
  timeoutMinutes:
    dispute: 10
    test-engineer: 45
    reviewer: 30
```

### Turn caps

Each Claude call in a review run also has a turn cap: the most model
turns, each one model response, that the call can take. Claude Code stops
a call at its cap, the call fails with a reason that names the cap, and
the engine retries it once with the short-answer note, as it does for a
time limit. The engine's caps sit well above the turns that real calls
take, so a cap stops a call that loops, not one that works:

| Review role | Default turn cap | 99th percentile of real calls |
| :--- | :--- | :--- |
| `reviewer` | 100 | 22 |
| `disprover` | 50 | 10 |
| `confirmer` | 50 | 7 |
| `fixer` | 200 | 46 |
| `sweeper` | 150 | 57 |

To change a cap, set it under `calls.maxTurns`. For example, this policy
gives each fixer call up to 300 turns:

```yaml
calls:
  maxTurns:
    fixer: 300
```

Build calls have no turn cap. The Codex and Copilot CLIs have no turn
cap, so their calls are bounded by the time limit only.

One build call also has a cap on its input tokens: the call that uses the
finished product in the harden step stops at 3 million, cache reads
included, on every vendor. See
[Use and fix](build-pipeline/design.md#use-and-fix).

The Codex CLI has no setting for the model's output limit, so the engine
can't lower it; the time limit bounds a Codex call instead. For the CLI
facts, see [Vendor CLI facts](build-pipeline/vendor-cli-facts.md).
