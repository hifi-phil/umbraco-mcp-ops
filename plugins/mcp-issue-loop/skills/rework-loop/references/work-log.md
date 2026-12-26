# The rework's work log

Only when the fire text has a `log_token=` (each run's token is its own; never retype it, `log-entry.sh` finds it). Load the `work-log` skill: it has the
templates, the categories and the `log-entry.sh` calls. The entries are required: only a write that fails (`not logged: …`) may be skipped, quoting that line in the summary; `post-outcome.sh --done` is refused without the build entry (a rework that pushed nothing included). A failed read never stops the run.

## Before changing anything (Step 1)

Read the journal for the PR and the issue it closes. A finding that challenges a journal
entry is a choice between two reasoned positions: keep the choice (reply on the thread with
its reason) or change it. Either way, write a **journal** entry of your own with the options and rationale, and a **decision** line for it with `--refs` to both entries: a challenged choice is
always one a person should know about.

## After pushing (Step 4)

- A **journal** entry for each choice you made fixing it, as you made it.
- A **decision** line for any a person should know about.
- One **build** entry: the commit, the tests and counts, which findings were fixed or
  answered, which journal entries you relied on (`Journal used: #7`, or `none`), and what
  wasn't verified.
