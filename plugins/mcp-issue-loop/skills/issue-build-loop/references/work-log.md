# The build's work log

Only when the fire text has a `log_token=` (each run's token is its own; never retype it; `log-entry.sh` looks for it itself). Load the `work-log` skill: it has the
templates, the categories and the `log-entry.sh` calls. The entries are required: only a write that fails (`not logged: …`) may be skipped, quoting that line in the summary; `post-outcome.sh` refuses `build_succeeded` without the build entry.

1. **The build subagent's journal.** Add this to its prompt, after the playbook (the one
   place it's said, for both playbooks): "Load the `work-log` skill. Don't type any token: `log-entry.sh` finds it itself (from the newest transcript). If it says `not logged: no log_token`, set `WORK_LOG_TRANSCRIPT` to this session's transcript.
   For each design decision in the change (where it assumes something the issue doesn't say,
   departs from the issue or a convention, works around a problem, or picks between real
   alternatives), add a **journal** entry when you make it: what the change does, the
   alternatives, and the evidence from the code, tests or issue. Return the entry ids with your
   result. Not the decision list or the build entry: the orchestrator writes those."
2. **Your own journal.** Add journal entries for the design decisions you make here too, when
   you make them (how you resolved a pre-PR check finding, say).
3. **The decision list, by a fresh subagent.** Once the pre-PR checks are done, spawn a
   decision-list subagent on `haiku` (not the build subagent, and not on its tier: it reads
   and judges, it doesn't code; the work-log eval passes on Haiku) with the
   issue and the PR's diff (no token: `log-entry.sh` finds it itself; if it says no log_token, set `WORK_LOG_TRANSCRIPT`). It follows the `work-log` skill's *The decision list*: it reads
   the journal, writes one **decision** line for each choice a person should know about (with
   `--refs`), adds a `(not journalled)` decision for any such choice the diff shows that
   nobody wrote down, and returns what it wrote. Don't write the list yourself: you made the
   choices, so fresh eyes judge them better.
4. **The build entry**, before the outcome comment: the commit, the local tests and their
   counts, what the pre-PR checks found and fixed, what wasn't verified, and the `jev-check` line with what you did about each `not met` item.
