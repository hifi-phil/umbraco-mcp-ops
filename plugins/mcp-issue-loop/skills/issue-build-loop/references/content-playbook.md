# The lightweight build playbook

Completing one `ai-ready` issue on a **content repo** — no Umbraco toolchain. This is
the per-issue prompt substituted into each build subagent, in place of the MCP shape's
[`mcp-playbook.md`](mcp-playbook.md).

Before judging dependencies or whether code exists, be on `origin/<base>` (not the default branch), and count a dependency issue as done when its closing PR is merged into `<base>` or it carries `ready-for-release`: see `../SKILL.md` → Step 1.

1. **Checkout.** Work in the session's checkout (`cloud-mode.md`: no `EnterWorktree`).
   **Check `.claude/settings.json` for `WorktreeCreate` hooks** — a repo that has them is
   a strong sign it's actually MCP-shaped (use `mcp-playbook.md` instead). For a repo with
   no hooks (the ops repo, docs repos) nothing else is needed: no DB, no `.env`, no port,
   no `npm install`.
2. **Implement.** Make the change directly — markdown, a skill (`SKILL.md` +
   references), a plugin manifest, a `scripts/` change, a workflow. Follow the repo's
   own conventions:
   - Editing/creating **skills** → follow `skill-creator` conventions; keep
     `CLAUDE.md`-style always-loaded content lean.
   - Editing **plugin/marketplace manifests** → keep them valid JSON (`jq empty`).
   - Editing **bash/scripts** → `bash -n`, and `shellcheck` if available.
   - **No MCP skills, no `npm run test:all`, no Orval/generate.** Those don't apply.
3. **Run whatever checks the repo actually has.** Detect them — don't assume:
   - `umbraco-mcp-ops`: `bash plugins/self-learning/hooks/test/run.sh` if you
     touched the capture hook; validate any JSON/YAML/bash you changed.
   - Other repos: run their documented lint/test (a `package.json` script, a linter)
     if present. A pure-docs change may have nothing to run — that's fine.
4. **Review isn't yours.** Don't run `/security-review` / `/code-review` — see
   `SKILL.md`'s Rules for why they can't run in a subagent. `review-loop` reviews the PR
   independently once CI is green.
5. **Commit, push, open the PR** against the base branch (detect via
   `release-and-branching` — never assume it; these repos don't share one model).
   Link the issue (`SKILL.md` → *Linking the issue*), ready for review, never draft. `umbraco-mcp-ops` runs
   the hook-test workflow when `hooks/**` changes.
6. **Return** as in the MCP playbook (`pr-open`, or `blocked` with the reason). Capture is automatic — do nothing.
