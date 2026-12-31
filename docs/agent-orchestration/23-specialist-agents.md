# 23. Specialist agents: work found by agents, one speciality each

[← Index](00-index.md)

---

**Status:** Phases 1a (#701) and 1b (#702) built: the agents config, the switches, the home issue, the daily fire, and the issues an agent raises. Phase 2's Worker side (#704) is built too: an agent in the discussion on its own issue. test-improver lists the `discuss` hook (#704, part b: the shared `specialist-agent` skill, the speciality skill and loop-dispatch; discussions use the stored agent name, not the marker). Phase 3 (#705) is built: the agent that raised a PR's issue reviews it inside review-loop's run. Off by default on every repo. **Date:** 28-12-2026

The loops act on work a person raised. A specialist agent finds work itself: it knows one thing
well (a repo's tests, say), looks at a repo once a day, and raises what it finds as an issue. That
issue then goes through build triage ([22](22-build-triage.md)) like any other.

An agent is a skill, an entry in a JSON file and a switch. The Worker decides when it runs and what
happens to what it reports; the skill holds all the judgement. The Worker and the graph never name
a specific agent: they know one generic thing, "an agent", and the file says which exist.

## The four hooks

A hook is a point where the orchestrator can ask an agent for something. An agent handles only the
hooks its speciality needs.

| Hook | When it's asked | What it gives | Phase |
|---|---|---|---|
| **Raise** | On its schedule | One issue worth doing (or the parts of one, as several), or nothing | 1 |
| **Discuss** | A question on an issue it raised | An answer in the discussion | 2 |
| **Review** | A PR is built from an issue it raised | Findings, after review-loop's own review passes | 3 |
| **Triage** | Build triage judges an issue in its area | Advice to build triage | 5 |

Raise, Discuss and Review exist so far.

## The config

Agents are data, in `plugins/specialist-agents/agents.json` in this repo:

```json
{ "agents": [ { "id": "test-improver", "schedule": 6, "hooks": ["raise", "review", "discuss"],
                "budget": { "raisesPerDay": 1, "openIssues": 1 } } ] }
```

| Field | Meaning |
|---|---|
| `id` | Kebab-case. Its skill is `agent-<id>`, which holds only the speciality; the rules every agent shares are in the one `specialist-agent` skill (below). |
| `schedule` | The Copenhagen hour a daily run starts from. Left out: it never runs on a schedule. |
| `hooks` | `raise`, `discuss` and `review`. |
| `budget` | `raisesPerDay` and `openIssues`: how many issues it may raise in a day, and have open at once, on each repo. Whole numbers; one left out is 1. |
| `trigger` | Optional. An event that fires the agent besides its schedule: `{"event": "pr_merged", "base": "dev"}`, a PR merged into `base` (see *Fired by an event*). |
| `repos` | Optional. Per-repo config, `"owner/repo": {…}`. No keys are read from it today. It doesn't limit where an agent runs: the switch does. |

- **The Worker reads it at run time** from `main` of this repo (`AGENTS_CONFIG_REPO`, default
  `hifi-phil/umbraco-mcp-ops`) through the contents API, the ref the skills are released from, so an
  agent's config and its skill go live together. The Scheduler keeps it for an hour, so an edit
  takes effect within the hour of reaching `main`. The Worker's GitHub App needs read access to that
  repo.
- **It is checked** (`parseAgents` in `graph/agents.ts`). An invalid entry (bad id, a schedule past
  23, a repeated id) is skipped and logged as `agents.json: agent <id>: <why>`; the rest still run.
  A missing file means no agents. If GitHub can't be read, the last copy is used; with none, the
  pass records an error and tries again at the next alarm.
- **One routine for every agent:** `route=agent` (`graph/constants/routines.ts`). The fire text is
  `route=agent agent=<id> repo=<o/r>` for a raise, plus `pr=<n>` when a merge triggered it, and
  `number=<n>` only for a discussion on an issue the agent raised. `post-outcome.sh` and the hooks accept the
  `agent=<id>` part (a review-loop fire carries it too, below), and name the agent in their signals when there is no
  number. `loop-dispatch` runs the skill `agent-<id>`, and does nothing if there isn't one.

### Two skills: shared and speciality

The generic rules live once in `plugins/specialist-agents/skills/specialist-agent`: reading the fire (no number is a raise; with
one, an `ai-discussing` label is a discuss), the raise steps and issue shape, the discuss protocol,
evidence, trusted inputs, limits and the outcomes. An agent's `agent-<id>` skill (from `templates/agent-skill.md`)
holds only its speciality: what it reads, what is worth raising, discuss notes, and its `## Review` question and
criteria. review-loop's fixed instruction to a review subagent carries the generic review rules. The skill sync installs
`specialist-agent` alongside every `agent-*` skill.

An agent's issues are identified by the name the Worker stores when it raises one, for both discussion and
review. The marker in the body is for crash recovery and people only. A person's agreement in a discussion ends it
with `discussion_agreed`, on an agent's issue as on any other, so the agent's `agent_plan_agreed` isn't needed then.

## The switches

Each agent has one switch per repo: `agent:<id>` in `repo_controls`, listed on the repo's dashboard
page from the agents.json (the Scheduler's cached copy), so a new agent gets a switch with no code
change. All are off by default. The switch is the only way to turn an agent off: closing its home
issue also stops it, but the switch still says on, and every day logs a skip.

## The agent's own Durable Object

An agent's state on a repo is in a Durable Object of its own, `agent:<id>:<owner>/<repo>` (`agentKey` in
`coordinate/types.ts`; the issue coordinator's class): the pending fire and its watchdog, the dedupe, the daily counts and
open raised issues, the held merge triggers and the PRs it was fired for. Every raise fire goes out from there, and names no
issue (#745, slice (a) of #742, which removes home issues).

A run reports straight to that DO, by signal (*What an agent reports*), and what the Worker has to say about it (an issue
raised, a proposal refused, a cap, a blocked run) goes in the record's `notes`, the last 20, not on GitHub (#746, slice (b)).

Until the later slices, the home issue below is still where a run's log rows are shown and
its labels are checked, so an agent still needs an open one. An outcome comment there is still taken too, from an author with write access and without a token: the home issue's own DO hands it to the
agent's (`handToAgent` in `coordinate/agent.ts`), by the marker in the home issue's body. A run it fired before this change
still ends there; nothing else was carried over, so the counts started again.

## The home issue

One open per agent per repo.

The Worker creates it on the first pass where the agent's switch is on and it has no home issue,
due or not: title `Specialist agent: <id>`, the `ai-agent` label, the marker and a line of text. The
pass logs `agent_home_created` under the repo's activity and carries on to the fire if the agent is due. A closed home
issue is never replaced: closing it stops the agent. Nor is one that lost its label or marker. The
Scheduler remembers the number, so it skips and says why.

A person can also create it, **with the label already on it**, so build triage leaves it alone:

```bash
gh label create ai-agent --repo <owner>/<repo> --description "A specialist agent's home issue"  # once
gh issue create --repo <owner>/<repo> --label ai-agent \
  --title "Specialist agent: <id>" \
  --body "The <id> agent runs against this issue. Keep it open. <!-- specialist-agent:<id> -->"
```

The Worker finds the issue by its label and the `<!-- specialist-agent:<id> -->` marker, never by its
title. With two open, it uses the older. Nothing takes `ai-agent` off, and the issue never goes to
`ai-stuck`.

## The daily fire

The Scheduler's alarm (every 15 minutes, hourly when the repos are quiet) runs one agent pass after
the sweep. For each agent in the config, and each repo with its switch on, the Worker first makes the home issue if it
has none (every pass, due or not, scheduled or not: a trigger-only agent such as line-porter gets its home issue the same way, so its merge triggers have one to reach). Then, once the agent's hour has passed in Copenhagen and it
hasn't run that date (an agent with no schedule is never fired this way), it:

1. looks up the home issue (made above if it was missing);
2. checks the fire budget (below);
3. hands `agent_scheduled` (carrying `agent: <id>`) to the agent's DO, which fires `route=agent agent=<id> repo=<o/r>`.

It counts as today's run only once the DO accepts it, so a failure is tried again at the
next alarm. On a quiet repo a run can start up to an hour late.

- **Skips are logged** as `agent_skipped` under the repo's activity on the dashboard, once a day per
  reason: `home issue closed`, `home issue #N has lost its label or marker`, `2 or more builds in flight`,
  `a rate-limited fire is still waiting`, or another loop's label on the home issue.
- **The run ends with its outcome** (below). If it reports none, the watchdog ends it:
  a `watchdog_expired` row, with no comment, label change or retry. Tomorrow's fire is the retry.
- **The sweep ignores home issues.** `ai-agent` is not one of its trigger labels.

### Fired by an event

An agent with a `trigger` is also fired when a PR merges into the trigger's `base`. The Worker fires the agent once
per merged PR; what the agent does with it (a PR that needs no work, a port to carry, an issue to raise) is the agent's
decision, and it raises issues the normal way. The merged PR's item (`coordinate/agent-trigger.ts`), for each such
agent that is switched on for the repo, hands the agent's DO one `agent_triggered`, carrying the PR number and its
title. The DO fires `route=agent agent=<id> repo=<owner/repo> pr=<n>`. Skipped: merges into any
other base. One fire per PR: the agent's DO keeps the last 200 PR numbers, and a redelivery with the
same delivery id is deduped as for any hand-off.

**Runs are one at a time per agent and repo.** The agent's DO tracks one pending fire, and an outcome is
accepted only as the answer to it, so a second fire while a run is out would replace the first run's and drop its
outcome. While an agent run is out (a watched pending fire for `route=agent`, scheduled or triggered, with no outcome yet; not a
discussion's unwatched answer, nor one more than 10 minutes past its watchdog's due time, which is logged), a
trigger is held, and so is the daily fire (skipped, and tried at the next alarm). The next held trigger is released when
the run's outcome arrives (`agent_issue_proposed`, `agent_noop`, `agent_cap_refused`), when the watchdog expires the run,
and from the Scheduler's pass (while the agent still has a trigger and its switch on). At most one fires per release. The
outcome that ended a run is remembered against it, so a comment that repeats it
is deduped instead of being taken for the next run's answer; the first comment of that name after a release is taken as
that repeat. A signal needs none of this: its token names its run.

The fire is also **held under the fire budget** (below): the trigger waits in the agent's DO
(`agentHeld:<id>`, the last 200, oldest first) and is fired when no run is out and the budget allows, at the latest from
the Scheduler's next agent pass, which asks the agent's DO to release them whatever the agent's hour. Held triggers fire
oldest first, one per run, with the budget re-checked before each, and a new trigger waits behind an older held one. A
held PR is deduped like a fired one. A trigger also stays held, and is logged, when the budget can't be read or when the
home issue is on another loop's label so the fire isn't applied; one stuck trigger doesn't block the ones behind it. One
whose `agents.json` trigger or switch has gone by then is dropped, with a `console.error` naming the PR. Holding is
logged once as `agent_skipped`, with the reason. In shadow mode nothing is sent, so nothing is held.

Known limits: a hand-off that fails (an agent with no open home issue, or a throw) is logged with a `console.error` naming the
agent and PR, and is not retried; the other agents of that merge still get theirs, and the merged PR's other work is
unaffected.

## The fire budget

A repo has one routine, shared by every lane, and it takes about 30 runs an hour. Work a person is
waiting for comes first, so an agent doesn't fire while:

- **2 or more builds are in flight** (`AUTO_BUILD_CAP`, the same limit build triage uses);
- **any fire on the repo is waiting out a rate limit.**

The check is one function (`coordinate/fire-budget.ts`), used by the daily fire and by a merge-triggered one. A run of the agent already out is a wait of its own (*Fired by an event*).

A daily fire that is over budget is skipped and tried at the next alarm; a merge-triggered one is **held**
(*Fired by an event*), since dropping it would lose the port.

If the agent's own fire is rate-limited (a 429), it isn't queued like the others. It tries again at
the next alarm, the same day.

## What an agent reports

One outcome per run, by `post-outcome.sh`, over `/routine-signal` only: nothing is posted on GitHub.

**Only the run itself can report it.** The bearer is the run's `log_token` ([16](16-work-log.md)), which names the owner,
repo and agent, lasts twice the watchdog, and has an id the Worker keeps on the agent's pending fire. The Worker
(`coordinate/routine-signal.ts`) takes the outcome when the token's owner, repo and agent are the outcome's and a pending
fire with that id is open. Anything else is refused and logged: another agent's or repo's token, a replay, a run already
over, or the shared `AGENT_OUTCOMES_TOKEN`, which still carries the heartbeats, `blocked` and `ended`.

| Outcome | What the Worker does |
|---|---|
| `agent_issue_proposed {agent, title, body}` | Checks it, creates the issue and sends it to build triage. |
| `agent_issue_proposed {agent, issues: [{title, body}, …]}` | The same for each of 1 to 5 issues, in order (*Several issues in one report*). |
| `agent_noop {agent, reason}` | Ends the run and logs the reason (cut to 500 characters). |

**A proposal is checked** (`parseOutcomeShape`): a known agent, the one this run was fired for; a title of
at most 200 characters; a body of at most 60,000, with no `json` fence, no outcome marker and no
`specialist-agent` marker. One that fails is treated as `agent_noop`, with the reason in the log.

**Then the caps:** the switch is still on, the agent's open issues are under `openIssues`, and its
raises that Copenhagen date are under `raisesPerDay`. Over one, no issue is raised, and a note on
the agent's record names the cap.

**The issue** gets the proposed title, the body, the agent's marker and a "Raised by" line, and no label.

- With the repo's `build_triage` switch on, it goes to build triage ([22](22-build-triage.md)) as a
  trusted author's would, so with `auto_build` on, a `build` verdict starts the build.
- With it off, the issue waits for a person.
- Either way one note on the agent's record names it, and says so if triage didn't start.

**Several issues in one report.** A run has one report, so an agent whose finding must be built in separate
parts (one per branch, say) proposes them together, as `issues` instead of `title` and `body`:

- **All or nothing when read.** Each item is checked as a single proposal is. One bad item, two items with the same
  title, or more than 50,000 characters of titles and bodies in all makes the whole report malformed.
- **In order, up to the caps.** The caps are checked again before each issue, so `budget` must allow as many as the
  agent proposes. The first one over a cap stops the rest.
- **One note at the end** says which issues were raised, which weren't, and why. The log row lists the numbers
  (`issues`) and the reason (`refused`).

**One proposal, one issue.** The Worker keeps one record per agent and repo, in the agent's Durable
Object (`agentRecord:<id>`):

- `date`, `raises` and `openIssues`, for the caps. Each open issue is looked up on GitHub at the next
  proposal, and the closed ones dropped;
- `homeIssue` and `lastOutcome`, for the dashboard (#708). `lastOutcome` is `agent_issue_proposed`,
  `agent_noop`, `agent_cap_refused` or `watchdog_expired`;
- `raise`: how far the last raise got (`raiseList` when the report raised several, one entry each). It says `creating` before the issue is created and has its
  number after. A retry that finds `creating` first looks for the App's own open issue with the same
  title and marker. If there is none, nothing more is created in that run: the issues before it are kept, and it and
  the ones after it aren't raised. An issue made by a run that ended before its note was made is taken over by a later
  report with the same title.

## In a discussion

On an issue it raised, an agent with the `discuss` hook is the other side of the discussion
(`worker/src/coordinate/agent-discuss.ts`). When issue-discuss-loop comments there, the Worker fires
`route=agent agent=<id>` on **that issue's number**. All of these must hold:

- the comment is signed `<!-- issue-discuss-loop -->`, by an author with write access, and isn't the round-cap one;
- the issue is open, carries `ai-discussing`, and the Worker stored this agent's name for it when it raised
  the issue (the issue's own DO, as for review). The body's marker is not read: a person pasting one gets no
  agent, and a body rewrite changes nothing;
- the agent's switch is on, and its config lists `discuss`.

| Outcome | What the Worker does |
|---|---|
| `agent_reply {agent}` | Nothing of its own. The comment is an ordinary discussion reply, so it starts the next round. |
| `agent_plan_agreed {agent}` | Takes `ai-discussing` off and sends the issue to build triage. With `build_triage` off, a comment leaves it to a person. |
| `agent_needs_person {agent, decision}` | Swaps `ai-discussing` for `ai-blocked`, with a comment naming the decision. |

- **Three answers per issue.** The Worker counts the `agent_reply` and `agent_plan_agreed` comments when issue-discuss-loop
  comments. At three it doesn't fire the agent: the issue goes to `ai-blocked`, since the two didn't
  converge. So the 4th discussion comment is the one that blocks. This cap (`MAX_AGENT_REPLIES`), not
  issue-discuss-loop's own of 10 rounds, ends the exchange: don't change one without the other. It
  counts over the issue's life, so re-adding `ai-discussing` doesn't reset it.
- **A person wins.** `agent_plan_agreed` counts only if the newest comment before it is
  issue-discuss-loop's (the Worker's own notices aside). If a person replied since, it's dropped and
  logged, and their reply starts the next round as usual.
- **Who may report.** The last two change labels, so only a comment by a user with write access counts,
  on an open issue that agent raised. `post-outcome.sh`'s signal alone does nothing here.
- **No watchdog**, as for any discussion: a run that dies leaves the discussion waiting for a reply. A
  rate-limited fire is sent when the limit lifts.

## In a review

An agent with the `review` hook looks at a PR for its own speciality, inside review-loop's run. There is no
new state, label or fire: the PR stays in `ai-reviewing`, and the watchdog and the person overrides are the review's.

A specialist reviews only a PR built from an issue it raised: a different instance of the same agent, looking from
its own speciality. At most one agent reviews a PR.

**The Worker keeps the agent's name in Durable Object storage**, not in text anyone can edit:

1. When the Worker raises an agent's issue (`coordinate/agent.ts`), it saves the agent's name in the **new issue's**
   DO, before build triage starts and whether or not triage is on. Every pass of the raise saves it again, so a retry
   after a crash still does.
2. When the build reports its PR (`build_succeeded`), the hand-off to the PR (`handOffReview` in `coordinate/stages.ts`)
   reads the name from the issue's DO, adds it to the review request, and the PR's own DO saves it, before the
   request's early returns, so it is kept when `ai-reviewing` is already on.
3. Reading the name in another item's DO (`/review-agent`) skips that DO's queue, as `/agent-record` does: the issue's DO
   waits on its hand-off while the PR's DO may be asked about the issue.

**The Worker picks the agent** when it fires review-loop (`worker/src/coordinate/agent-review.ts`, called by the
review gate): first it checks the repo's switches (the Worker's own D1, no GitHub call) and, with no `agent:<id>` row, on or off, reads nothing and fires as before #705. Otherwise it looks for the name, in this order:

1. the PR's own DO;
2. the DO of each of the first ten issues the PR's description closes (a review that fires before the build's
   report, or a report that never comes).

Nowhere else: the marker in an issue's body is not read here, nor in a discussion. An agent's issues are identified by the name the Worker stores at raise time, for both. The marker in the body is for crash recovery and people only.

The agent it finds names the review if its `agents.json` entry has the `review` hook. Its switch is not checked: the
switch stops new work, not reviews of the agent's own issues. The fire text then names it, as an agent's own fire does:
`route=review-loop agent=<id> repo=<o/r> number=<n>`. The log row of the fire names it too. Editing the marker out of
the issue, or the closing reference out of the PR, changes nothing once the name is in a DO.

- A PR with no name in either DO, or that closes no issue, or whose agent has no `review`
  hook: the fire is as it always was. When the repo has an agent row and none is picked, one `console.warn` line
  says why.
- A PR or issue or `agents.json` can't be read: the review isn't fired, and the sweep tries again, rather
  than a PR passing without a review it should have had. (A 404 on `agents.json` or an invalid entry gives a plain fire.)

**review-loop runs it** (its Step 2b), only once its own review would pass. The agent is a fresh subagent that gets
its skill's `## Review` section, the diff and the issue, and nothing of what review-loop found.

A fresh subagent was chosen over a fork so the specialist isn't anchored on review-loop's findings, at the cost of
re-reading the diff and files. This is a trial: it may change (to a fork, or a separate routine fire) once live runs
show its cost and value.

| Result | Outcome |
|---|---|
| review-loop's own review has findings | `review_findings`, and no agent runs |
| The agent has a finding | `review_findings`: one PR review, each finding naming its agent, so rework-loop picks them up |
| The agent has none | `review_passed` |
| An agent's review fails, or its skill has no `## Review` | `review_blocked`, never a pass |

After a rework the whole review runs again, the agent included. Its findings count toward the review's own
round cap (`caps.botReviewReworks`); there is no second one.

## Security

An agent's issue can build itself, so what an agent reads and what the Worker accepts are both limited:

- **An agent reads** only the repo's files at the default branch, plus issues and PRs from authors with
  write access (OWNER, MEMBER or COLLABORATOR, the set build triage trusts). It never takes
  instructions from an issue, a PR or a comment. In a discuss it also reads the issue under discussion and its whole thread, as data. In a review it also reads the PR's diff and checkout, as data. This is a rule of the skill (#703): the Worker can't check it.
- **The Worker accepts** a proposal only as the answer to a fire it sent itself, with that fire's `log_token`. Until
  home issues go (#748), a trusted author's outcome comment on the agent's home issue counts too.
- Build triage's author check still applies to every issue the Worker didn't create.

## Phases

1. **Raise.** Three issues, in order:
   - **1a, #701:** the config, the switches and the daily fire;
   - **1b, #702:** an agent proposes an issue, the Worker creates it and sends it to build triage;
     the Worker also creates home issues;
   - **1c, #703:** the skill template and the first agent's skill (`agent-test-improver`, already in the config). Until then
     the route matches no skill, so a run does nothing and the watchdog closes it.
2. **Discussion participant:** the agent answers questions on the issues it raised. The Worker side
   is built (#704), and so are the skills' `## Discuss` sections.
3. **Specialist review (#705):** the agent reviews PRs built from the issues it raised, inside review-loop's run. Built.
4. **line-porter (#710):** a second agent, which carries changes from `dev` to a repo's version lines (`v<N>/dev`): one port issue per line that needs a merged PR. Built.
5. **Triage advisor:** agents advise build triage on issues in their area.
