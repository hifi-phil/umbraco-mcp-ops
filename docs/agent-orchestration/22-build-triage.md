# 22. Build triage: may this issue be built automatically?

[← Index](00-index.md)

---

**Status:** Phase 1 built; the evidence rule (`decide.mjs`) and the overlap check added after the backtest. Off by default on every repo. **Date:** 28-12-2026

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
- **Or for an issue the Worker raised** for a specialist agent ([23](23-specialist-agents.md)), which
  it hands over itself after checking the agent's proposal.
- **Not when a person already chose.** An issue that already has `ai-ready` or `ai-discussing` is
  left alone; a person's label always wins.

## What it judges

The agent answers four questions and lists the evidence. A script, `decide.mjs`, then turns that
into the verdict by a fixed rule, because in the backtest the agent alone said `build` while
listing unverified claims in 16 of 23 runs.

1. **Does it need a decision only a person can make?** Scope, preference, policy, pricing,
   anything outward-facing, or guardrails. If so: `person`, naming the decision.
2. **Clear enough to build?** A concrete goal, testable requirements, a way to verify. If not:
   `discuss`.
3. **One problem?** If it holds several, it needs splitting: `discuss`.
4. **Does it overlap open work?** The same files as an open PR: `hold`, naming it. Two builds on
   the same files conflict.

**What the plan rests on.** Every claim about the code, and every assumption about behaviour the
code can't show (a GitHub or MCP API, a branch's protection, what another tool returns, when a hook
or session fires, what the cloud builder can see). Each is marked `verified` (read in the code),
`sample` (the issue quotes a real sample), `checked-first` or `unverified`. `checked-first` is for a
claim only a run can settle: the plan checks it against the real system as its first step, before
anything relies on it, and says the build reports `build_blocked` and stops if it's false. The issue
must state both, and `where` quotes them. Anything `unverified` means `discuss`: settling those is
what the discussion is for. `build` needs everything verified, sampled or checked first.

The order is `person`, then `hold`, then `discuss`, then `build`. Anything malformed or missing
counts against `build`.

The backtest dropped two questions from the first design. "Can it be proven before merge?" is
covered by the evidence list. "How far will the change reach?" is covered by keeping `auto_build`
off on repos whose issues change the orchestrator itself (see [Phases](#phases)).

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

Run on 28-12-2026, with the scripts and labels in `scripts/build-triage-backtest/`.

**What went wrong before triage.** Across umbraco-mcp-ops and the Forms test repo, 139 issues went
through a loop. Of the 107 settled, 78 built cleanly and 29 went wrong (3 or more finding rounds,
stuck, blocked, or closed). A hand check of those 29 found the main cause:
- the issue, in 13;
- the builder, in 6;
- infrastructure, in 5;
- a person's decision, in 4;
- the reviewer, in 1.

The issue's faults were rarely vagueness. They were unchecked claims about runtime behaviour, stated
as fact: GitHub's protection and approval rules, a sync PR's head branch, a transcript's shape, a
file the cloud builder can't see. 12 of the 13 changed the orchestrator itself.

**Judges compared** on the issue as first written:
- **Text only** (Sonnet with no tools, or Jev on the same questions) can't tell them apart.
  Sonnet said `build` on 11 of the 13 issue-fault cases and 12 of 13 matched clean builds. No Jev
  threshold gave zero wrong builds.
- **The skill reading the code** let 5 of the 13 through. Adding the runtime-behaviour check let 4
  through.
- **The skill with `decide.mjs`**, the shipped rule, on 26 ops issues (the 13 plus 13 clean
  builds from the same period) and 37 Forms issues:
  - Forms: 14% `build`, 76% `discuss`, 11% `person`. No wrong build.
  - Ops: 31% `build`, 58% `discuss`, 12% `person`. One wrong build, #503. Its flaw (an item outside
    the diff can't take an inline comment) wasn't a claim in the issue, and the issue changed
    review-loop's own rules.

**Targets,** as a share of new issues:
- 20–30% straight to a build;
- 50–60% discussed, then built;
- the rest, the smallest share, to a person.

Forms is close already. Better-grounded issues at the source (an authoring agent that quotes real
samples) are how `build` rises, not a looser rule.

## Phases

1. **Shadow:** `build_triage` on, with verdicts as comments only. On since 28-12-2026 on the Forms
   test repo.
2. **`auto_discuss`:** discussion is cheap and reversible, so it goes first.
3. **`auto_build`,** on repos like Forms, once these are in place:
   - **re-triage when a discussion ends:** a trusted actor removing `ai-discussing` runs triage
     again on the agreed body, so an agreed plan builds without an `ai-ready` step;
   - **a cap on auto-started builds per repo** (1, then 2), reusing the Worker's fire deferral, so
     a burst of issues can't trip the routine fire limit.
4. **Never on umbraco-mcp-ops.** Its issues change the orchestrator itself, like tier a in merge
   triage.

## Still to do

- Re-triage on `issues.edited` while an issue is untriaged.
- Measure the three shares per repo against the targets.

## Out of scope

- The agents that raise issues and answer discussions (e.g. a test-improvement agent), their
  definitions and their infrastructure.
- Splitting an issue automatically. Triage only says it needs splitting.
- Any change to merge triage.
