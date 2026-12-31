# Agent Orchestration: Phased Plan

**Status:** Draft for discussion
**Supersedes:** `agent-orchestration-design.md` (13-08-2026)
**Date:** 23-08-2026

---

This is the original state-machine design, split into one file per topic and
built out with the gaps found in review. Nothing in the original's shape
changed — agent writes a fact, reducer writes the state, labels are
authoritative, build in shadow mode before enforcing. What's new is named
explicitly below instead of living as a footnote.

## How to read this

Files 01–06 are the **design** — what we're building and why. File 07 is the
**plan** — the phases, in order, that get us there. File 08 is what's still
unresolved. If you only read one file, read 07.

## Contents

| File | Section | What changed from the original |
|---|---|---|
| [01-current-state.md](01-current-state.md) | Where we are | Unchanged — still the diagnosis |
| [02-design-principles.md](02-design-principles.md) | The reasoning | Added: which "facts" are actually verifiable and which aren't |
| [03-components.md](03-components.md) | The parts | Added: the event-translation layer; self-trigger loop guard; audit policy for human label edits; the outcome-vs-heartbeat split; the live-status view and dashboard |
| [04-architecture.md](04-architecture.md) | How it fits together | Diagram updated to show the translation layer, the heartbeat as a separate dashed edge, and the current-status table feeding the dashboard |
| [05-technical-elements.md](05-technical-elements.md) | Technical elements | Added: concrete reconciliation sweep design; rework cap default; fire/log ordering; the current-status table |
| [06-platform-alternative.md](06-platform-alternative.md) | Azure alternative | Unchanged |
| [07-build-phases.md](07-build-phases.md) | Build order | Restated as numbered phases with entry/exit criteria; new Phase 8 for the dashboard, heartbeat write-side folded into Phase 6; Phase 11 (05-10-2026) trials the lane on a private copy of an Umbraco MCP repo before any umbraco repo is onboarded |
| [08-open-questions.md](08-open-questions.md) | Open questions | Some resolved by 03/05; new ones added |
| [09-phase-1-real-graph.md](09-phase-1-real-graph.md) | *(new)* Phase 1 in progress | The real transition table, audited against `loop-dispatch` and the loop skills already in this repo — not a sketch |
| [10-label-rename.md](10-label-rename.md) | Label rename | The renames (`ai-ready`→`ai-ready`, `pr-open`→`ai-generated`, and the command→state gerund fix for `auto-releasing`/`ai-discussing`/`auto-reworking`/`auto-merging`) surfaced by collapsing `State` to the literal label string. **Deferred (28-09-2026):** all code, skills and tests are back on the live spelling, so nothing is mismatched. The rename is a later, single cutover once the basic lane works |
| [11-outcome-artifact.md](11-outcome-artifact.md) | The outcome artifacts | `issue-build-loop` and `auto-release-loop` now write structured outcome comments for all four of their events (additive, alongside existing label swaps/closes) — `translate()` reads them for real, each now keyed on the post-swap state, matching for real what `verifiedBy: "deterministic"` already claimed. `rework_pushed` needed no artifact at all (native `pull_request.synchronize`); `merge_gate_failed_soft`/`hard` correctly have no artifact either — their real source is now a live re-check (`coordinate/webhook.ts`'s `handleCheckSuiteCompleted` + `graph/github/merge-gate.ts`), not a self-report, so `merge-flow` needed zero changes. A tested `PostToolUse` hook (`plugins/agent-outcomes/hooks/`) forwards artifacts as a non-authoritative fast path — GitHub stays authoritative throughout. **The fast path now has a real receiving endpoint**: `worker/src/index.ts`'s `POST /routine-signal`, bearer-secret guarded, routing to `coordinate/routine-signal.ts`'s `coordinateRoutineSignal` (extends the watchdog on a heartbeat, cancels it early on completion, never a state transition) — unit tested end to end, but `AGENT_OUTCOMES_ENDPOINT` has never actually been pointed at it, so it's still unconfirmed against a real cloud routine |
| [`../../worker/README.md`](../../worker/README.md) | The real receiver | A Cloudflare Worker + Durable Object exist as code now, importing `graph/` directly — 131 unit tests across `worker/` alone, 223 including `graph/` (`index.ts`/`issue-coordinator.ts` themselves covered: signature verification, DO routing/isolation, the watchdog alarm actually firing, the direct routine→DO heartbeat channel, the real merge-gate aggregation — all via fakes, no `@cloudflare/vitest-pool-workers`), clean type-check. Converged into a **black-box harness**: everything real (Worker, DO, D1, the reducer, the mock's webhook emission) except the five loops, each black-boxed the way it's actually observed — a real `@anthropic-ai/claude-agent-sdk` session vs. verbatim skill text for the two loops that self-report an outcome comment, a direct synthetic webhook for the two loops whose real signal is a native GitHub event, and (new) a direct synthetic webhook *plus* an independently re-verified live gate check for `merge-flow`'s gate-failed cases — no agent for any of the native/re-verified ones, more faithful, not a shortcut. Run for real end to end, every one of these landed correctly against the real Worker + D1, and surfaced real findings along the way: three of the four outcome-artifact rules were keyed on the wrong (pre-swap) state and always dropped — fixed, all four now keyed correctly; `issue-build-loop`'s live skill text was still on the pre-rename label spelling while `graph/` already used the new one — fixed across all 14 referencing files (later reverted: everything is back on the live spelling and the rename is deferred, see [10-label-rename.md](10-label-rename.md)). Deployed with OpenTofu from `worker/terraform/` onto a personal Cloudflare account, with shadow run 1 done (see [13-shadow-results.md](13-shadow-results.md)). **Shadow mode now exists**: `MODE` var, shadow by default (decide and log to D1, write nothing). `MODE = "enforce"` is Phase 4's real-writes mechanism. See [07-build-phases.md](07-build-phases.md)'s Phase 3 status |
| [13-shadow-results.md](13-shadow-results.md) | *(new)* Shadow results | Phase 3's numbers per run. Run 1: 0 fires the table would block; 5 gaps, all fed back. The outcome comment proved unreliable (1 in 4), so the loops' own label swaps were the completion signal until Phase 5, where the required marker is. Run 2: 0 fires the table would block and 0 gaps, with every run-1 fix confirmed — Phase 3 is closed |
| [12-target-graph.md](12-target-graph.md) | *(new)* The end point | The full lifecycle graph (Backlog → … → Release, Rollback, Telemetry, Refactor, Dep upgrades), mapped against today's five loops, with the five edge types the current design doesn't cover. Direction only: the basic lane has to work under the reducer first |
| [14-e2e-testing.md](14-e2e-testing.md) | *(new)* End-to-end testing | Design, not built: one scenario suite run against a sandbox repo on real GitHub, in two modes. Stub agents (a small Worker, no LLM) for every change and the release gate; real routines for the occasional run-through. The stub is always the Fire URL and forwards to the real routine when a scenario asks |
| [15-agent-splits.md](15-agent-splits.md) | *(new)* Agent splits | Phase 10's first two splits, agreed 04-10-2026, not built: build and review become separate nodes (an adversarial `ai-reviewing` routine on a stronger model, fixes by `rework-loop`, decision and build logs in D1, see 16), and the release loop's mechanical tail becomes deterministic code. Driven by long sessions losing context, not by failure data |
| [16-work-log.md](16-work-log.md) | *(new)* The decision log and build log | Part 2 of the build/review split, planned 07-10-2026, not built: each routine keeps a journal of how it decided to do the work (each choice as it's made, with the path it took), derives a one-line decision list from it, and records what it verified, in one D1 table, written with a script over HTTP using a token in the fire text, guided by a `work-log` skill; exported to the PR on merge; and part 4, what people see |
| [17-release-flow.md](17-release-flow.md) | *(new)* The release flow | How an orchestrated release runs, built in 2.1.0: `auto-release-loop` prepares and reviews and reports `release_approved`; the Worker merges as its App, pinned to the reviewed commit; `release-publish` waits for the repo's tag, posts the note and syncs the line back. With the flow and label diagrams |
| [19-deploy.md](19-deploy.md) | *(new)* Deploying from a release | `deploy.yml`, called when a release publishes: tofu plan and apply with the state encrypted in a private repo, then the e2e suite, with the result on the release issue. The one-time setup a person does |
| [20-review-pipeline.md](20-review-pipeline.md) | *(new)* Review pipeline | The phased plan for review and plain writing: fixed checks in CI first, Jev triage per hunk, Claude only for escalations, one `review` check the Worker reads
| [21-merge-triage.md](21-merge-triage.md) | *(new)* Merge triage and auto-merge | A separate agent rates a reviewed PR's blast radius (a to d); the Worker merges the tiers a repo allows, with its own guardrail floor. The backtest that tested Jev against rules and Sonnet
| [22-build-triage.md](22-build-triage.md) | *(new)* Build triage | An agent decides whether an issue may go straight to a build, to discussion, or to a person; the Worker applies the verdict the repo's switches allow. Who answers a discussion next: the agent that raised the issue. |
| [23-specialist-agents.md](23-specialist-agents.md) | *(new)* Specialist agents | Agents that find work themselves, one speciality each: the agents config, a switch per repo, a home issue, a daily fire, the issues an agent raises, and its part in their discussion. The four hooks, the fire budget and the phases. |
| [18-retries.md](18-retries.md) | *(new)* Retries | What recovers from what, as of 2.3.1: the fire call's own retries, the alarm retry, the sweep, the watchdog and its one retry (per repo, off until heartbeats are confirmed), the loop caps and the idempotent steps; how they stay out of each other's way (one `fireWatched`); and what still needs a person |

## The one-paragraph version

Right now an event fires a routine with no check on whether the issue was in
a state where that made sense, and agents self-report the outcome by writing
their own labels. Both are the same failure: nothing owns the transition. The
fix is a pure `reduce(state, event)` function in front of the fire call, a
Durable Object per issue to serialize events and watch for dead runs, and
GitHub labels as the one authoritative state. Build it by measuring the
current system in shadow mode before turning on enforcement — see
[07-build-phases.md](07-build-phases.md) for the order.
