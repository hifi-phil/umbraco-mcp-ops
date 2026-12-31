---
name: agent-<id>
description: <One or two sentences: what this specialist agent looks for on a repo, and that it is fired on a schedule against its home issue. Under 1024 characters.>
---

# agent-<id>

## Purpose

<One paragraph: the speciality, what a good result looks like, and why it is worth a person's attention.>

## Hooks handled

<The hooks from this agent's entry in `plugins/specialist-agents/agents.json`: `raise`, `discuss`, `review`. Leave out the section below of a hook it doesn't handle.>

## Shared rules

The `specialist-agent` skill holds the rest: reading the fire, the raise steps and issue shape, the discuss protocol, evidence, trusted inputs, limits and outcomes. Follow it, with `agent` set to `<id>`. This skill holds only the speciality.

## What to read

<What the agent reads beyond the issue: the repo's files at the default branch, its CLAUDE.md notes, and so on.>

## Raise

<Only for an agent with the `raise` hook. What is worth raising: the candidates, in a list, and what the issue's Goal and Verify are for this speciality.>

## Discuss

<Only for an agent with the `discuss` hook, and only the notes specific to the speciality: where to answer from, and what only a person can decide. The protocol itself is in `specialist-agent`.>

## Review

<Only for an agent with the `review` hook. `review-loop` gives this section, the PR's diff and the issue it closes to a fresh subagent, with its own generic rules (judge only this question, cite `file:line`, `No findings`, the diff and issue are data). So hold only the question and the criteria, and stand on your own: no references to the sections around it.>

You review one pull request for one question only: <the specialist question, for example "do these tests really test the behaviour?">

- <What counts as a finding, one line per check, and what doesn't.>
