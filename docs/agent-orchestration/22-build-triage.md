# 22. Build triage: may this issue be built automatically?

[← Index](00-index.md)

---

**Status:** Phase 1 built, off by default on every repo. **Date:** 28-12-2026

Merge triage ([21](21-merge-triage.md)) asks how far a bad PR would spread. Build triage asks the
question before that: **may this issue go straight to a build, and if not, where should it go?**

Today a person decides, by adding `ai-ready` or `ai-discussing`. Most issues are written through
create-issue-local, so they're already shaped for a build. Build triage pays off when issues come
from elsewhere: other people, and later other agents (see [Who answers a discussion](#who-answers-a-discussion)).

The two triages share no vocabulary. Merge triage has tiers a–d; build triage has four verdicts.
Build triage may use merge triage's path rules as one input (question 5), but not its tiers.

## When it runs

- **A repo switch,** `build_triage`, off by default and set on the dashboard like the others.
- **On `issues.opened`.** Re-triaging on `issues.edited` comes later (see [Still to do](#still-to-do)).
- **Only for a trusted author,** checked by the Worker with `trustedAuthor` (write access). An
  outside contributor's issue is never triaged into a build: its text would become a build agent's
  instructions, with push access. This is a GitHub fact, so it belongs in the Worker.
- **Not when a person already chose.** An issue that already has `ai-ready` or `ai-discussing` is
  left alone; a person's label always wins.

## What it judges

Each question is narrow, which is where Jev did well in [21](21-merge-triage.md). The agent checks
the answers against the issue and the code, and may move the verdict towards a person, never away.

**Phase 1 asks questions 1–3,** answered by the build-triage agent alone, with no script or Jev
yet. It doesn't report `hold`. Questions 4–6, `hold` and Jev come after the backtest.

1. **Clear enough to build?** A concrete goal, testable requirements, a way to verify. If not:
   `discuss`.
2. **One problem?** If it holds several, it needs splitting: `discuss`.
3. **Does it need a decision only a person can make?** Scope, preference, policy, pricing,
   anything outward-facing. If so: `person`, naming the decision.
4. **Can it be proven before merge?** If only a live run can show it works: `person`.
5. **How far will the change reach?** Predict the files it will touch and run them through merge
   triage's path rules. Guardrails or core: `person`.
6. **Does it overlap open work?** A duplicate issue, or the same files as an open PR or a build in
   progress: `hold`, naming which. Two builds on the same files conflict.

## Verdicts and labels

| Verdict | Label | When the switch is off |
|---|---|---|
| `build` | `ai-ready` (fires issue-build-loop) | needs `auto_build` on, otherwise a comment recommending it |
| `discuss` | `ai-discussing` (fires issue-discuss-loop) | needs `auto_discuss` on, otherwise a comment recommending it |
| `person` | `ai-blocked`, with a comment saying what needs deciding | — |
| `hold` | `ai-blocked`, with a comment naming the duplicate or overlapping PR | — |

**One new label: `ai-build-triaging`.** It's on the issue while triage runs, named like
`ai-merge-triaging`, `ai-reviewing` and `ai-discussing`: a state, not a command.

**No new labels for "waiting for a person" or "on hold".** `ai-blocked` already means "an agent
can't go on without a person", and the comment says why. Its comment in
`graph/constants/labels.ts` widens from "the build loop gave up" to cover triage. A person moves
the issue on by adding `ai-ready` or `ai-discussing`, which replaces `ai-blocked`. That's two new
reducer rules, and they also let a person retry a build that gave up without first taking
`ai-blocked` off. Keeping `hold` separate from `person` matters only in the comment and the log,
not in the label.

## The orchestrator stays dumb

As with merge triage, the rating is entirely the skill's. The Worker:
- checks the author's write access;
- moves the issue to `ai-build-triaging` and fires the build-triage routine;
- on the outcome, looks the verdict up in the repo's switches and applies the label above;
- on a lost run (watchdog), moves the issue to `ai-blocked` with "triage never reported", not
  `ai-stuck`.

Outcome: `build_triage_rated {verdict, reason, decision?, overlap?}`. Events follow the merge
triage pattern: `build_triage_requested`, `build_triage_rated`, then one event per applied verdict.

**Switches:** `build_triage`, `auto_build`, `auto_discuss`, all off by default. With only
`build_triage` on, every verdict is a recommendation: the shadow phase.

## Who answers a discussion

issue-discuss-loop is one side of a conversation. It writes the plan, asks questions and challenges
the issue. Each reply on the thread fires its next round. Today the other side is a person, or a
local session using the discuss-issue skill.

**Next, the other side will be another agent with a different perspective**, usually the agent
that raised the issue. For example, a test-improvement agent that critiques a repo's tests and
files issues for the gaps it finds would also defend and refine those issues in the discussion.

That agent, its definition and its infrastructure are out of scope here. What build triage needs
to leave room for:
- **The author is recorded.** The issue's author (or an origin marker in the body, for an agent
  posting through a shared account) says who should answer the discussion.
- **A `discuss` verdict doesn't assume a person replies.** When the authoring agent exists, the
  Worker would fire it on each issue-discuss-loop comment, the way a person's reply fires the next
  round today.
- **The round cap still applies,** so two agents can't talk forever. At the cap, the issue goes to
  a person.

## Proving it

The same approach as merge triage: a backtest on past issues whose outcome is known, before any
switch beyond `build_triage` goes on.

- **Should have been `build`:** built, passed review in one or two rounds, merged.
- **Should have been `discuss`:** needed a scope update, hit the review cap, or got stuck.
- **Should have been `person`:** a person overrode the loop, or closed the issue or PR.

The set comes from the issues in umbraco-mcp-ops and the Forms test repo, with outcomes from the D1
transitions log. Compare plain rules, Jev and Sonnet on questions 1–3.

**The bar for `auto_build`:** no issue triaged `build` that later got stuck or hit the review cap.
Recall matters less: a missed `build` only costs a person a label.

## Phases

1. **Shadow:** `build_triage` on for one repo; verdicts are comments only. Compare them with what
   the person then does.
2. **`auto_discuss`:** discussion is cheap and reversible, so it goes first.
3. **`auto_build`:** only once the backtest and the shadow phase meet the bar above.

Start with questions 1–3 and the trust check. Questions 4–6 add the most once issues arrive
without a person writing them.

## Still to do

- The backtest, then questions 4–6, `hold` and Jev.
- Re-triage on `issues.edited` while an issue is untriaged.
- Switch `build_triage` on for one repo for the shadow phase.

## Out of scope

- The agents that raise issues and answer discussions (e.g. a test-improvement agent), their
  definitions and their infrastructure.
- Splitting an issue automatically. Triage only says it needs splitting.
- Any change to merge triage.
