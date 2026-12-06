# Saved review run compatibility

`RunStore.saveState` writes `stateVersion` into each run's `state.json`.
The first version is 1. Files saved before versioning existed also mean
version 1. The version belongs to the saved format, independently of the
package version. The engine validates the version before reading the run's
fields or loading its bookkeeping.

`packages/engine/src/run/state-version.ts` holds the ordered, forward-only
State adaptations. Its first entry converts version
1 to version 2, its next entry converts version 2 to version 3, and so on.
Loading applies each required step before validating the current contract.
Loading alone never rewrites the saved file; the next normal save writes
the current version.

Findings use the same state version and ordered adaptation steps. The
`findings.json` file stores a version beside its findings, independently of the
`state.json` file. This keeps a checkpoint interruption from advancing the run
version while leaving unadapted findings behind. A findings array without a
version means version 1. Version 2 reopens the retired `pre-existing` verdict as
`confirmed` with `introduced: false` and retains the verdict trail. The next
save writes the versioned findings envelope.

Version 3 moves a build run's flow reviewers from the request's
`build.flowReviews` field to the request's own `flowReviews` field, where a
stand-alone run can set them too. Findings don't change at version 3.

Version 4 adds a run's budget and its stop-after stage to the request, the
`budget` decision, and the `stopped_after_stage` stop reason. Older runs load
unchanged. An engine that knows only version 3 refuses a version 4 run, so it
can't resume a run without the budget that bounds it.

Version 5 adds the request's `deriveFlows` field and the run's `derivedFlows`
field, which holds the flow reviewers that the run derived from shared state.
Older runs load unchanged and derive no flows when they resume past the group
stage. An engine that knows only version 4 refuses a version 5 run, so it
can't drop a run's choice to turn derived flows off.

Version 6 adds the request's `intent`, the findings' `severityFields` and
`intentQuestion` fields, and the history entries' `severityChange` and
`intentAnswer` fields. Older runs and findings load unchanged: a finding
without fields keeps its label. An engine that knows only version 5 refuses a version 6 run, so it
can't strip the fields and intent questions from its findings.

Version 7 adds the request's `yieldRules` field. A new run has every yield
rule on unless it turns one off. A run saved at version 6 or earlier loads
with every rule off, so it resumes with the reviews, continuations, sweep, and
disprover calls it started with. An engine that knows only version 6 refuses
a version 7 run, so it can't drop the run's choice of rules. The find stage's
`find.json` file adds an optional `continuation` field to each reviewer, and
a skipped sweep's `sweep.json` file adds a `reason` field. Both are optional,
so older files load unchanged.

Version 8 adds the findings' `evidenceKind` field, and the disprover
answer's `script.runsCode`, `disproofBasis`, and `designCitation` fields in
saved calls. Older findings load unchanged, and `evidenceKindOf()` reads
their kind from `verification`: `script` counts as `static-script`, and
`code-reading` as `reading`. A script rerun in a round's `verify.json` file
can carry an `environmentError` field. An engine that knows only version 7
refuses a version 8 run, so it can't strip the evidence kinds from its
findings.

Version 9 adds the request's `finderTemplate` field. A run saved earlier
has no template and loads with the `current` one, so it resumes with the
reviewer prompt it started with. Under the `checklist` template, each ledger
entry in a round's `find.json` and `ledger.json` files carries an `areas`
field; it's optional, so older files load unchanged. An engine that knows
only version 8 refuses a version 9 run, so it can't resume a checklist run
with the current template and mix two prompts in one run.

Version 10 adds the request's `thoroughShape` field and the
`findings_reported` stop reason. A `thorough` run that starts at version 10
has the `lean` shape unless it names `full`. A `thorough` run saved earlier, including one without a
depth, loads with `full`, so it resumes with the groups, tiers, verification
floor, and finder template it started with; a `standard` run loads unchanged.
Token samples follow the same rule: a sample counts as lean only when its
`state.json` file has version 10 or later, a `thorough` depth, and no `full`
shape, and a stored `token-sample.json` file without `leanThorough` comes from
the full shape. An engine that knows only version 9 refuses a version 10 run,
so it can't resume a lean run with the full shape.

Each agent call's rendered prompt goes to a `rounds/N/calls/KEY.prompt.txt`
file beside the call's record. Readers of the `calls` folder read only its
`.json` files, so the prompt files change no saved format.

The cluster step before verify adds the `clusters`, `clustered`, `split`, and
`answeredBy` fields to a round's `verify-batches.json` and
`sweep-verify-batches.json` files, and records each member's representative
in the finding's existing `duplicateOf` field. These fields are optional, so the state version doesn't change: a plan
saved without them resumes with the duplicates and batches it holds, and the
cluster step places only the findings that plan doesn't name.

The coverage statement adds optional fields and files, so the state version
doesn't change. Each reviewer in a round's `find.json` file can carry a
`question` field, the kinds of a low-yield group whose reviewer answered a
focused question, and a `diffOmitted` field, set when a flow's diff didn't
fit its prompt. Each round saves the changed files that exclude globs left
out in a `rounds/N/excluded.json` file. A run saved without them still gets a
statement: the engine takes the focused-question groups from the yield rule
and the policy, and the excluded files from the saved review range of the
latest round.

The engine saves the review range for the round and tip in the `engine.json` file.
When an interrupted run lacks that range, the engine restores the comparison
commits and any recorded working-tree snapshot from the saved fields.

When changing the saved state format:

1. Append one State adaptation for the next version. Preserve every earlier
   step, and avoid mutating the input. The current version follows the list's
   length automatically. Extend the adaptation boundary if the change also
   requires converting other run files before the controller reads them.
2. Add a representative saved `v<N>.json` example to
   `packages/engine/test/run/fixtures/`. Keep all earlier examples, including
   `unversioned.json`. Examples should contain the actual old format, rather
   than being regenerated by the current serializer.
3. Update the new-save version expectation in `test/run/store.test.ts`.
   Run the store and `test/state/saved-state.test.ts` tests: every saved example
   must load and resume through the pipeline. Add behavior checks for the
   fields or progress the new adaptation preserves.
4. Run the newer-version manager test to check rollback behavior remains safe.

A newer state version raises `NewerRunStateError` and cannot create a run
controller or resume work. Startup skips it without saving a failed state.
When the saved fields still fit the older display contract, the run list and
run detail expose a paused view with an error notice naming the saved state
version and asking the owner to upgrade. This view is never written back.
If the newer format cannot be displayed at all, loading reports the same
version error and the list logs why it skipped that run. No backward
State adaptations are performed; all saved files remain untouched.
