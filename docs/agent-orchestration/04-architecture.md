# 4. How it fits together

[← Previous: The components](03-components.md) | [Index](00-index.md) | [Next: Technical elements →](05-technical-elements.md)

---

How the system works as built (02-10-2026). Five simple views: the parts,
one run, the labels, the code, and how it's tested.

## The parts

```mermaid
%%{init: {"themeVariables": {"fontSize": "20px"}, "flowchart": {"nodeSpacing": 40, "rankSpacing": 60}}}%%
flowchart TD
    GH["GitHub<br/>issues, PRs, CI"]
    APP["GitHub App<br/>umbraco-agent-orchestrator"]
    W["Worker<br/>(Cloudflare)"]
    R["Claude routine<br/>loop-dispatch + loops"]

    GH -- "webhooks" --> APP
    APP -- "webhooks" --> W
    W -- "labels, comments<br/>(as the App's bot)" --> GH
    W -- "fire" --> R
    R -- "code, PRs, outcome comment" --> GH
    R -. "heartbeats" .-> W
```

- **GitHub** is where the state lives: one label per issue or PR says where
  it is.
- **The GitHub App** is the Worker's identity and its webhook source. A repo
  is connected by installing the App on it.
- **The Worker** decides what happens next and is the only thing that
  changes the labels. Each issue gets its own Durable Object, which handles
  one event at a time. D1 keeps a log of every decision.
- **The routine** does the work: build, rework, merge, release. It reports
  the outcome by commenting on GitHub, which comes back as a webhook.
- **Heartbeats** (dashed) only tell the Worker a run is still alive. They
  never change state.
- **Deployed** with OpenTofu (`worker/terraform/`) to Cloudflare.

## One run

```mermaid
%%{init: {"themeVariables": {"fontSize": "20px"}}}%%
sequenceDiagram
    actor H as Human
    participant GH as GitHub
    participant W as Worker
    participant R as Routine

    H->>GH: add label ai-ready
    GH->>W: webhook
    W->>R: fire issue-build-loop
    R-->>W: heartbeats while working
    R->>GH: open PR, post outcome
    GH->>W: webhook
    W->>GH: swap label to pr-open
```

If the routine goes quiet for its whole timeout, the Worker's watchdog
moves the issue to `ai-stuck` and comments the last step it reported.

## The labels

```mermaid
%%{init: {"themeVariables": {"fontSize": "20px"}, "flowchart": {"nodeSpacing": 40, "rankSpacing": 60}}}%%
flowchart TD
    A[ai-ready] --> B[pr-open]
    A --> C[ai-blocked]
    B -- "PR merged" --> RFR[ready-for-release]
    RFR --> REL2((released))
    V[ai-reviewing] -- "review passed" --> RFV[ready-for-review]
    V -- "findings / CI red" --> RW
    V -- "approach wrong" --> C
    RFV -- "person approves" --> M
    RFV -- "person asks changes" --> RW
    M[auto-merging] --> MD((merged))
    M --> MB[merge-blocked]
    M -- "CI red" --> RW[auto-reworking]
    RW -- "fix pushed" --> M
    RW -- "fix pushed, reviewing" --> V
    REL[auto-releasing] --> P((published))
    D[ai-discussing]
    S[ai-stuck]
```

- **Issues:** `ai-ready` builds. The outcome is `pr-open` (a PR) or
  `ai-blocked`. Once the PR merges, the issue moves to `ready-for-release`
  and waits; the release whose tag contains that merge closes it.
- **Discussion:** `ai-discussing` runs issue-discuss-loop while a human and
  the agent go back and forth; it comes off when the human agrees the plan
  (the Worker then re-triages the issue), when a human swaps it for
  something else (`ai-ready` to build), or after a capped number of rounds. On an issue a specialist agent raised, that agent can be
  the other side, and can end it ([23](23-specialist-agents.md)).
- **The review (on the PR):** `ai-reviewing` is added by the build (or a
  person) once the PR opens. It waits for green CI, then runs the
  adversarial review. Findings or red CI send it to `auto-reworking`; a
  passed review moves to `ready-for-review`, parked for a person to approve
  the merge (`auto-merging`), ask for changes (`auto-reworking`), or re-run
  the review. "The approach is wrong" goes straight to `ai-blocked`.
- **PRs:**
  - `auto-merging` merges once CI is green.
  - A conflict or requested changes → `merge-blocked`, for a human.
  - Red CI → `auto-reworking` to fix it, then back to `auto-merging` (or
    `ai-reviewing`, if the fix was for the review). After three tries at
    either CI-fix cycle, or three review-rework rounds, it goes to
    `ai-stuck` instead of looping forever.
- **Releases:** `auto-releasing` prepares and reviews; once the Worker
  merges it, `release-publish` (a routine, not a label — the issue stays
  labelled `auto-releasing`) posts the note and syncs `dev`; the Worker
  then closes the issue.
- **`ai-stuck`:** reached when a fired run goes quiet past its timeout
  (the watchdog), a CI-fix / review-rework cycle hits its cap, or a PR trigger
  label lands on a PR into the repo's default branch, or a build's PR into it is handed to review (#578). Re-adding
  the relevant trigger label retries it with a fresh count, whether `ai-stuck`
  is still on or a person has taken it off first (#580).
- **`ai-agent`:** the state of a specialist agent's own record
  ([23](23-specialist-agents.md)), not a label on any issue. It never changes: the agent's daily fire,
  its outcomes and the watchdog's expiry all leave it, so it has no row below.

The diagram shows the main paths. Every label change the rules make, with the
events that cause it:

<!-- transitions:start (generated from graph/graph.ts by graph/transitions.test.ts) -->
| From | To | On |
|---|---|---|
| `ai-blocked` | `ai-discussing` | `labelled_ai_discussing` |
| `ai-blocked` | `ai-ready` | `labelled_ai_ready` |
| `ai-blocked` | `ai-reviewing` | `labelled_ai_reviewing` |
| `ai-blocked` | `ai-stuck` | `wrong_base` |
| `ai-build-triaging` | (none) | `build_triage_recommended` |
| `ai-build-triaging` | `ai-blocked` | `build_triage_held`, `watchdog_expired` |
| `ai-build-triaging` | `ai-discussing` | `build_triage_discuss`, `labelled_ai_discussing` |
| `ai-build-triaging` | `ai-ready` | `build_triage_build`, `labelled_ai_ready` |
| `ai-discussing` | (none) | `discussion_capped`, `discussion_agreed`, `agent_plan_agreed` |
| `ai-discussing` | `ai-blocked` | `agent_discuss_capped`, `agent_needs_person` |
| `ai-merge-triaging` | (closed) | `merged` |
| `ai-merge-triaging` | `ai-reviewing` | `labelled_ai_reviewing` |
| `ai-merge-triaging` | `ai-stuck` | `wrong_base` |
| `ai-merge-triaging` | `auto-merging` | `merge_triage_allowed`, `labelled_auto_merging` |
| `ai-merge-triaging` | `auto-reworking` | `labelled_auto_reworking` |
| `ai-merge-triaging` | `ready-for-review` | `merge_triage_held`, `watchdog_expired` |
| `ai-ready` | `ai-blocked` | `build_blocked` |
| `ai-ready` | `ai-stuck` | `watchdog_expired` |
| `ai-ready` | `pr-open` | `build_succeeded` |
| `ai-reviewing` | `ai-blocked` | `review_blocked` |
| `ai-reviewing` | `ai-merge-triaging` | `review_passed_merge_triage` |
| `ai-reviewing` | `ai-stuck` | `rework_cap_reached`, `watchdog_expired` |
| `ai-reviewing` | `auto-reworking` | `review_ci_failed`, `review_findings` |
| `ai-reviewing` | `ready-for-review` | `review_passed` |
| `ai-stuck` | (closed) | `release_published`, `merged` |
| `ai-stuck` | (none) | `rework_no_change`, `release_blocked`, `rework_pushed` |
| `ai-stuck` | `ai-blocked` | `build_blocked`, `review_blocked` |
| `ai-stuck` | `ai-merge-triaging` | `review_passed_merge_triage` |
| `ai-stuck` | `ai-ready` | `labelled_ai_ready` |
| `ai-stuck` | `ai-reviewing` | `labelled_ai_reviewing` |
| `ai-stuck` | `auto-merging` | `labelled_auto_merging` |
| `ai-stuck` | `auto-releasing` | `labelled_auto_releasing` |
| `ai-stuck` | `auto-reworking` | `labelled_auto_reworking` |
| `ai-stuck` | `pr-open` | `build_succeeded` |
| `ai-stuck` | `ready-for-review` | `review_passed` |
| `auto-merging` | (closed) | `merged` |
| `auto-merging` | `ai-stuck` | `watchdog_expired` |
| `auto-merging` | `auto-reworking` | `merge_gate_failed_soft` |
| `auto-merging` | `merge-blocked` | `merge_gate_failed_hard`, `merge_blocked` |
| `auto-releasing` | (closed) | `release_published` |
| `auto-releasing` | (none) | `release_blocked` |
| `auto-releasing` | `ai-stuck` | `watchdog_expired` |
| `auto-reworking` | (none) | `rework_pushed`, `rework_no_change` |
| `auto-reworking` | `ai-reviewing` | `review_fix_pushed` |
| `auto-reworking` | `ai-stuck` | `rework_cap_reached`, `watchdog_expired` |
| `auto-reworking` | `auto-merging` | `ci_fix_pushed` |
| `merge-blocked` | `ai-stuck` | `wrong_base` |
| `merge-blocked` | `auto-merging` | `labelled_auto_merging` |
| (none) | `ai-build-triaging` | `build_triage_requested` |
| (none) | `ai-discussing` | `labelled_ai_discussing` |
| (none) | `ai-ready` | `labelled_ai_ready` |
| (none) | `ai-reviewing` | `labelled_ai_reviewing` |
| (none) | `ai-stuck` | `wrong_base` |
| (none) | `auto-merging` | `labelled_auto_merging` |
| (none) | `auto-releasing` | `labelled_auto_releasing` |
| (none) | `auto-reworking` | `labelled_auto_reworking` |
| (none) | `ready-for-release` | `pr_merged` |
| `pr-open` | `ready-for-release` | `pr_merged` |
| `ready-for-release` | (closed) | `released` |
| `ready-for-review` | (closed) | `merged` |
| `ready-for-review` | `ai-reviewing` | `labelled_ai_reviewing` |
| `ready-for-review` | `ai-stuck` | `wrong_base` |
| `ready-for-review` | `auto-merging` | `labelled_auto_merging` |
| `ready-for-review` | `auto-reworking` | `labelled_auto_reworking` |
<!-- transitions:end -->

## The code

```mermaid
%%{init: {"themeVariables": {"fontSize": "20px"}, "flowchart": {"nodeSpacing": 40, "rankSpacing": 60}}}%%
flowchart TD
    G["graph/<br/>the rules (pure)"]
    W["worker/<br/>Worker + Durable Object + tofu"]
    E["e2e/<br/>stub agent + scenarios"]
    P["plugins/<br/>loop skills + agent-outcomes hook"]

    W --> G
    E --> W
    E --> G
```

- **`graph/`**: what each label plus event leads to (`graph.ts`), and how a
  webhook becomes an event. No I/O.
- **`worker/`**: the Worker, the per-issue Durable Object, the GitHub App
  client, the D1 log and the OpenTofu deploy.
- **`e2e/`**: the stub agent and the scenario suite.
- **`plugins/`**: the skills the routines run (loop-dispatch, the loops,
  merge-flow), plus the hook that sends heartbeats. They're released through
  the marketplace.

## How it's tested

```mermaid
%%{init: {"themeVariables": {"fontSize": "20px"}, "flowchart": {"nodeSpacing": 40, "rankSpacing": 60}}}%%
flowchart TD
    D["e2e driver"] -- "issues, PRs, labels" --> SB["sandbox repo"]
    SB -- "webhooks (App)" --> W["Worker"]
    W -- "fire" --> ST["stub agent"]
    ST -- "scripted outcome" --> SB
    D -. "checks labels + D1 log" .-> W
```

- **The stub** stands in for the routines and does no AI work. The driver
  runs the scenarios against a real GitHub sandbox through the real Worker.
- **The audit** at the end checks every webhook the Worker answered against
  its D1 log.
- **Unit tests** cover `graph/` and `worker/`. Evals check the real agents
  follow their skills. See [14-e2e-testing.md](14-e2e-testing.md).

## Not built yet

These are in the design but not in the diagrams:
- the live-status view and dashboard (Phase 8)
- the reconciliation sweep (Phase 7)

---

[Next: 05 — Technical elements →](05-technical-elements.md)
