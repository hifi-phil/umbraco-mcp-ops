# Review agents

Spawned by the [`mcp-review`](../skills/mcp-review/SKILL.md) skill, which runs at the
top-level session of the loops. A repo can also have the reviewers share one context: see
[Fork mode](#fork-mode).

## Ours (delivered from this repo)

- `security-reviewer.md` — a lightweight per-PR security reviewer. Delivered to
  `~/.claude/agents` by `cloud-skill-sync` alongside our skills.

## Anthropic's code-review agents (NOT vendored here)

The six `pr-review-toolkit` code-review agents (`code-reviewer`, `silent-failure-hunter`,
`pr-test-analyzer`, `type-design-analyzer`, `comment-analyzer`, `code-simplifier`) are **not
copied into this repo** — they're Anthropic's, so we take them from Anthropic's source in
both environments:

- **Cloud routine:** `cloud-skill-sync` fetches them at env-setup from
  <https://github.com/anthropics/claude-plugins-official> (`plugins/pr-review-toolkit/agents`,
  pinned to a commit — bump the pin in `scripts/cloud-skill-sync/cloud-skill-sync.sh` to
  update) and drops them into `~/.claude/agents`. Routines can't use the marketplace, and
  there's no other fetchable channel, so a pinned git fetch is the mechanism.
- **Local dev:** the official marketplace (`claude-plugins-official`, auto-installed by
  Claude Code) already provides them — nothing to fetch.

They're Apache-2.0 © Anthropic; we redistribute nothing (we fetch at build time), so no
LICENSE copy is kept here.

## Fork mode

By default `mcp-review` spawns each selected reviewer as its own agent, and each builds its own
picture of the change. In fork mode the review builds one shared context first, then forks every
reviewer from it. It costs less, and the reviewers still check the same change. Phase 5 of
[`docs/agent-orchestration/20-review-pipeline.md`](../../../docs/agent-orchestration/20-review-pipeline.md)
has the evidence.

**Turn it on.** Put this line under a `Review` heading in the repo's `CLAUDE.md`:

```
review mode: forks
```

**Turn it off.** Delete the line. The next review spawns its reviewers as before.

**What the routine needs.** The shared context comes from
[`build-context.mjs`](../skills/mcp-review/scripts/build-context.mjs), which `mcp-review` runs from the
repo's root. It needs:

- a shell and Node;
- the two commits of the change (base and head), or a diff file when there is no git;
- for changed TypeScript or JavaScript, TypeScript: the reviewed repo's own copy, or else network
  access to install a pinned copy into the temp directory on first use. Setting
  `REVIEW_CONTEXT_NO_INSTALL` skips that install.

With no TypeScript the script still works. The context is then the diff plus the touched files,
whole.

**When it falls back.** If `mcp-review` can't run the script (no shell) or the script fails, it
doesn't assemble a context by hand. It spawns the reviewers as in the default mode, and the
review says so. A fork that fails counts as a reviewer that didn't run, and the review reports
that too.
