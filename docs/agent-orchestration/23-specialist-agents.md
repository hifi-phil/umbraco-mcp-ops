# 23. Specialist agents: work found by agents, one speciality each

[← Index](00-index.md)

---

**Status:** Phases 1a (#701) and 1b (#702) built: the agents config, the switches, the home issue, the daily fire, and the issues an agent raises. Off by default on every repo. **Date:** 28-12-2026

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
| **Raise** | On its schedule | One issue worth doing, or nothing | 1 |
| **Discuss** | A question on an issue it raised | An answer in the discussion | 2 |
| **Review** | A PR touches its speciality | Findings, beside review-loop's | 3 |
| **Triage** | Build triage judges an issue in its area | Advice to build triage | 5 |

Only Raise exists so far.

## The config

Agents are data, in `plugins/specialist-agents/agents.json` in this repo:

```json
{ "agents": [ { "id": "test-improver", "schedule": 6, "hooks": ["raise"],
                "paths": ["**/__tests__/**", "**/*.test.*"],
                "budget": { "raisesPerDay": 1, "openIssues": 1 } } ] }
```

| Field | Meaning |
|---|---|
| `id` | Kebab-case. Its skill is `agent-<id>`. |
| `schedule` | The Copenhagen hour a daily run starts from. Left out: it never runs on a schedule. |
| `hooks` | `raise`, and later `discuss` and `review`. |
| `paths` | Globs, for the later review hook. |
| `budget` | `raisesPerDay` and `openIssues`: how many issues it may raise in a day, and have open at once, on each repo. Whole numbers; one left out is 1. |
| `repos` | Optional. Config for one repo, `"owner/repo": {…}`. It doesn't limit where an agent runs: the switch does. |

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
  `route=agent agent=<id> repo=<o/r> number=<n>`; `post-outcome.sh` and the hooks accept the
  `agent=<id>` part. `loop-dispatch` runs the skill `agent-<id>`, and does nothing if there isn't one.

## The switches

Each agent has one switch per repo: `agent:<id>` in `repo_controls`, listed on the repo's dashboard
page from the agents.json (the Scheduler's cached copy), so a new agent gets a switch with no code
change. All are off by default. The switch is the only way to turn an agent off: closing its home
issue also stops it, but the switch still says on, and every day logs a skip.

## The home issue

Every fire needs an issue: its Durable Object holds the watchdog and the dedupe, and its log shows
what ran. A scheduled agent has no issue of its own, so it gets a permanent one: its **home issue**,
one open per agent per repo.

The Worker creates it on the first daily pass where the agent is due, its switch is on and it has no
home issue: title `Specialist agent: <id>`, the `ai-agent` label, the marker and a line of text. The
pass logs `agent_home_created` under the repo's activity and carries on to the fire. A closed home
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
the sweep. For each agent in the config, and each repo with its switch on, once the agent's hour has passed in Copenhagen and it
hasn't run that date, the Worker:

1. looks up the home issue, or creates it;
2. checks the fire budget (below);
3. hands `agent_scheduled` (carrying `agent: <id>`) to the home issue, which fires `route=agent agent=<id>`.

It counts as today's run only once the home issue accepts it, so a failure is tried again at the
next alarm. On a quiet repo a run can start up to an hour late.

- **Skips are logged** as `agent_skipped` under the repo's activity on the dashboard, once a day per
  reason: `home issue closed`, `home issue #N has lost its label or marker`, `2 or more builds in flight`,
  `a rate-limited fire is still waiting`, or another loop's label on the home issue.
- **The run ends with its outcome** (below). If it reports none, the watchdog ends it:
  a `watchdog_expired` row, with no comment, label change or retry. Tomorrow's fire is the retry.
- **The sweep ignores home issues.** `ai-agent` is not one of its trigger labels.

## The fire budget

A repo has one routine, shared by every lane, and it takes about 30 runs an hour. Work a person is
waiting for comes first, so an agent doesn't fire while:

- **2 or more builds are in flight** (`AUTO_BUILD_CAP`, the same limit build triage uses);
- **any fire on the repo is waiting out a rate limit.**

If the agent's own fire is rate-limited (a 429), it isn't queued like the others. It tries again at
the next alarm, the same day.

## What an agent reports

One outcome per run, on its home issue, by `post-outcome.sh` like any loop:

| Outcome | What the Worker does |
|---|---|
| `agent_issue_proposed {agent, title, body}` | Checks it, creates the issue and sends it to build triage. |
| `agent_noop {agent, reason}` | Ends the run and logs the reason (cut to 500 characters). |

**A proposal is checked** (`parseOutcomeShape`): a known agent, the one this run was fired for; a title of
at most 200 characters; a body of at most 60,000, with no `json` fence, no outcome marker and no
`specialist-agent` marker. One that fails is treated as `agent_noop`, with the reason in the log.

**Then the caps:** the switch is still on, the agent's open issues are under `openIssues`, and its
raises that Copenhagen date are under `raisesPerDay`. Over one, no issue is raised, and a comment on
the home issue names the cap.

**The issue** gets the proposed title, the body, the agent's marker and a "Raised by" line, and no label.

- With the repo's `build_triage` switch on, it goes to build triage ([22](22-build-triage.md)) as a
  trusted author's would, so with `auto_build` on, a `build` verdict starts the build.
- With it off, the issue waits for a person.
- Either way one comment on the home issue links it, and says so if triage didn't start.

**One proposal, one issue.** The Worker keeps one record per agent in the home issue's Durable
Object (`agentRecord:<id>`):

- `date`, `raises` and `openIssues`, for the caps. Each open issue is looked up on GitHub at the next
  proposal, and the closed ones dropped;
- `homeIssue` and `lastOutcome`, for the dashboard (#708). `lastOutcome` is `agent_issue_proposed`,
  `agent_noop`, `agent_cap_refused` or `watchdog_expired`;
- `raise`: how far the last raise got. It says `creating` before the issue is created and has its
  number after. A retry that finds `creating` first looks for the App's own open issue with the same
  title and marker.

## Security

An agent's issue can build itself, so what an agent reads and what the Worker accepts are both limited:

- **An agent reads** only the repo's files at the default branch, plus issues and PRs from authors with
  write access (OWNER, MEMBER or COLLABORATOR, the set build triage trusts). It never takes
  instructions from an issue, a PR or a comment. This is a rule of the skill (#703): the Worker can't check it.
- **The Worker accepts** a proposal only from the agent's own home issue, only as the answer to a fire it
  sent itself, and only from a trusted author.
- Build triage's author check still applies to every issue the Worker didn't create.

## Phases

1. **Raise.** Three issues, in order:
   - **1a, #701:** the config, the switches and the daily fire;
   - **1b, #702:** an agent proposes an issue, the Worker creates it and sends it to build triage;
     the Worker also creates home issues;
   - **1c, #703:** the skill template and the first agent's skill (`agent-test-improver`, already in the config). Until then
     the route matches no skill, so a run does nothing and the watchdog closes it.
2. **Discussion participant:** the agent answers questions on the issues it raised.
3. **Specialist review:** the agent reviews PRs in its area.
4. **line-porter:** a second agent, which carries changes between a repo's version lines.
5. **Triage advisor:** agents advise build triage on issues in their area.
