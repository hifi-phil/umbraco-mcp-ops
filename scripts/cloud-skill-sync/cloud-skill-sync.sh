#!/bin/bash
# cloud-skill-sync — deliver the Umbraco MCP ops skills AND agents to a Claude Code cloud env.
#
# Don't paste this into a cloud environment's Setup field: paste the two lines in
# env-setup-stub.sh, which clone the repo and run it from there (directly for a
# skills-only environment, or through env-setup.sh). It runs once when the environment builds,
# BEFORE the session starts, and copies:
#   - the listed skills             → the session skills dir  ($HOME/.claude/skills)
#   - every plugin agent definition → the session agents dir  ($HOME/.claude/agents)
#   - Anthropic's pr-review-toolkit code-review agents (used by mcp-review), fetched at a
#     pinned commit from github.com/anthropics/claude-plugins-official → $HOME/.claude/agents
#     (routines can't use the marketplace; locally these come from the installed marketplace)
#   - the self-learning plugin's capture hooks → $HOME/.claude/ops-hooks, then
#     registers them (SubagentStop/SessionEnd) in $HOME/.claude/settings.json so the
#     proto-learning capture that runs locally as a plugin also runs in cloud
#     sessions (installed plugins auto-wire their hooks; a copied skill does not,
#     so the setup script wires them here).
#   - github-ops' pre-push guard → $HOME/.claude/git-hooks/pre-push, set as the global
#     core.hooksPath, so a raw `git push` to the remote is refused and every loop push goes
#     through push-branch.sh (#649).
# Cloud routines in this environment then load/invoke those skills, spawn the agents
# (e.g. the release-reviewer used by auto-release-loop), and fire the capture hooks —
# with no per-repo marketplace marker, no committed skill files, no manual upload, and
# no token (public repo → anonymous clone; the egress proxy stays free for GitHub work).
#
# github-ops is the shared dependency every loop references by name, so keep it listed.
#
# Refreshing: the environment snapshot is cached (~7 days), but this script also registers
# a SessionStart hook (session-refresh.sh) that pulls main and re-runs this script at each
# session start. So a skill, agent, hook or permission change reaches the next session
# with no rebuild. Only a change to the setup itself (env-setup.sh) needs the stub's
# `rebuild:` bump. If the pull fails, the session runs the skills from the build.
#
# Debugging: the run log is written to $HOME/skill-sync.log (readable from inside the
# session); the environment *build* log is not visible to the session.
set -u

VERSION="42"                                  # log marker only: busting the env cache is the stub's `rebuild:`
REPO="https://github.com/hifi-phil/umbraco-mcp-ops"
SKILLS_DEST="$HOME/.claude/skills"
AGENTS_DEST="$HOME/.claude/agents"
HOOKS_ROOT="$HOME/.claude/ops-hooks"          # plugin-root stand-in for the capture hooks
SETTINGS="$HOME/.claude/settings.json"
SKILLS="github-ops loop-dispatch worker-env merge-flow triage-learnings proto-learning-capture dependabot-rollup auto-release-loop release-publish release-and-branching sync-dev rework-loop review-loop agent-outcomes work-log issue-build-loop mcp-review issue-discuss-loop open-work-report branch-housekeeping plain-writing jev-check merge-triage build-triage"
LOG="${SKILL_SYNC_LOG:-$HOME/skill-sync.log}"   # session-refresh.sh logs elsewhere

# Anthropic's pr-review-toolkit code-review agents, used by the mcp-review skill. Routines
# can't use the marketplace and there's no other channel, so we fetch them from the public
# source repo at setup and drop them in AGENTS_DEST. Pinned for reproducibility on a review
# gate — bump REVIEW_REF to update. (Locally these come from the auto-installed marketplace.)
REVIEW_REPO="https://github.com/anthropics/claude-plugins-official"
REVIEW_REF="e5635ad1f03874dbe6862f8b56f8873b8d4035dc"
REVIEW_SUBPATH="plugins/pr-review-toolkit/agents"

# names_in <dir>: the names of the entries in <dir>, sorted, on one line (for the log).
names_in() { find "$1" -mindepth 1 -maxdepth 1 -print 2>/dev/null | sed 's#.*/##' | sort | tr '\n' ' '; }

mkdir -p "$SKILLS_DEST" "$AGENTS_DEST"
{
  echo "===== cloud-skill-sync v$VERSION ====="
  # Source of truth: if env-setup passed the checkout it was launched from (OPS_SRC), use
  # it — so a branch-pointed env delivers THAT branch's skills (worker-env etc.). Otherwise
  # (this script pasted directly as the Setup field) clone the default branch.
  CLONED=0
  if [ -n "${OPS_SRC:-}" ] && [ -d "$OPS_SRC/plugins" ]; then
    OPS_DIR="$OPS_SRC"; echo "using provided source (no clone): $OPS_DIR"
  else
    rm -rf /tmp/ops
    if git clone --depth 1 "$REPO" /tmp/ops; then OPS_DIR=/tmp/ops; CLONED=1; fi
  fi
  if [ -n "${OPS_DIR:-}" ]; then
    SRC_COMMIT="$(git -C "$OPS_DIR" rev-parse HEAD 2>/dev/null || true)"
    # Skills: copy each listed skill dir into the skills dir.
    for s in $SKILLS; do
      src="$(find "$OPS_DIR/plugins" -type d -path "*/skills/$s" 2>/dev/null | head -1)"
      if [ -n "$src" ]; then
        rm -rf "${SKILLS_DEST:?}/$s"; cp -R "$src" "$SKILLS_DEST/$s"; echo "installed skill: $s"
      else
        echo "NOT FOUND in source: $s"
      fi
    done
    # Specialist agents: the shared specialist-agent skill and every agent-* skill under
    # plugins/specialist-agents/skills, so a new agent is a skill folder plus an agents.json
    # entry and no edit here.
    for src in "$OPS_DIR"/plugins/specialist-agents/skills/specialist-agent "$OPS_DIR"/plugins/specialist-agents/skills/agent-*; do
      [ -d "$src" ] || continue
      s="$(basename "$src")"
      rm -rf "${SKILLS_DEST:?}/$s"; cp -R "$src" "$SKILLS_DEST/$s"; echo "installed skill: $s"
    done
    # Permissions: a routine runs unattended, so a command that would need approval is
    # refused. Allow what every loop has to do, and no more: the work-log skill's script
    # (16-work-log.md), these 15 local git subcommands: add, commit, fetch, ls-remote, switch,
    # checkout, reset, merge, stash (push, pop, apply, drop only), branch, restore, rm, mv, status,
    # rev-parse. Any other subcommand not denied below still needs a person. Not rebase (`-x`/`--exec` runs a
    # command), pull (`--upload-pack` does), log/diff/show (`--output` writes any file) or
    # `stash show`/`stash list` (same diff/log options): use the Read/Grep tools to read, and
    # fetch + merge/reset instead of pull/rebase. `fetch` and `ls-remote` still accept
    # `--upload-pack` (already the case, out of scope here). Also allowed: pushing its own branch
    # through github-ops' push-branch.sh, which pushes only the
    # current branch, never forces and refuses main/dev. NOT `git push` itself: a prefix
    # rule can't rule out `--force` later in the line, a `+ref`, `--delete` or `--mirror`
    # (release 2.2.4's review, #278), so any other push still needs a person, and the
    # pre-push guard below refuses a raw push to the remote outright. Each path is
    # allowed in both spellings (~ and expanded). Idempotent; also removes the broad
    # `git push` rule an earlier version added.
    # No deny rules (#619 tried them in 2.5.0): routines run in auto mode, whose checker reads a
    # `git push` deny rule and refuses to start any build subagent whose job includes pushing,
    # push-branch.sh or not, so every build ended build_blocked. This removes those three rules
    # from settings an earlier sync wrote.
    # denyInsteadOfPrompting: nothing answers a prompt in a routine, and the mode can't be changed
    # (no permission-mode setting on a routine; cloud sessions ignore dontAsk). Auto mode falls
    # back to a prompt for a blocked action, so the session stalled at "Needs permissions". With
    # this key (user scope) such a call is denied and the turn carries on. Side effect: the
    # AskUserQuestion, EnterPlanMode and ExitPlanMode tools are removed (no loop skill or
    # subagent prompt names them). npm ci / npm pack are deliberately not allowed:
    # they run package lifecycle scripts unattended.
    if command -v jq >/dev/null 2>&1; then
      [ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"
      tmp="$(mktemp)"
      if jq --arg a "Bash(bash ~/.claude/skills/work-log/scripts/log-entry.sh:*)" \
            --arg b "Bash(bash $SKILLS_DEST/work-log/scripts/log-entry.sh:*)" \
            --arg c "Bash(bash ~/.claude/skills/github-ops/scripts/push-branch.sh:*)" \
            --arg d "Bash(bash $SKILLS_DEST/github-ops/scripts/push-branch.sh:*)" \
            --arg e "Bash(bash ~/.claude/skills/agent-outcomes/scripts/post-outcome.sh:*)" \
            --arg f "Bash(bash $SKILLS_DEST/agent-outcomes/scripts/post-outcome.sh:*)" \
            --arg g "Bash(bash ~/.claude/skills/review-loop/scripts/earlier-rounds.sh:*)" \
            --arg h "Bash(bash $SKILLS_DEST/review-loop/scripts/earlier-rounds.sh:*)" \
            --arg i "Bash(node ~/.claude/skills/review-loop/scripts/earlier-rounds.mjs:*)" \
            --arg j "Bash(node $SKILLS_DEST/review-loop/scripts/earlier-rounds.mjs:*)" \
            --arg k "Bash(node ~/.claude/skills/jev-check/scripts/jev-check.mjs:*)" \
            --arg l "Bash(node $SKILLS_DEST/jev-check/scripts/jev-check.mjs:*)" \
            --arg m "Bash(node ~/.claude/skills/merge-triage/scripts/merge-triage.mjs:*)" \
            --arg n "Bash(node $SKILLS_DEST/merge-triage/scripts/merge-triage.mjs:*)" \
            --arg o "Bash(node ~/.claude/skills/build-triage/scripts/decide.mjs:*)" \
            --arg p "Bash(node $SKILLS_DEST/build-triage/scripts/decide.mjs:*)" '
            .permissions = (.permissions // {})
            | .permissions.denyInsteadOfPrompting = true
            | .permissions.allow = (((.permissions.allow // []) - ["Bash(git push:*)"] + [$a, $b, $c, $d, $e, $f, $g, $h, $i, $j, $k, $l, $m, $n, $o, $p,
                "Bash(git add:*)", "Bash(git commit:*)", "Bash(git fetch:*)",
                "Bash(git ls-remote:*)", "Bash(git switch:*)", "Bash(git checkout:*)",
                "Bash(git reset:*)", "Bash(git merge:*)",
                "Bash(git stash push:*)", "Bash(git stash pop:*)",
                "Bash(git stash apply:*)", "Bash(git stash drop:*)",
                "Bash(git branch:*)", "Bash(git restore:*)",
                "Bash(git rm:*)", "Bash(git mv:*)", "Bash(git status:*)",
                "Bash(git rev-parse:*)", "Bash(git merge-base:*)"]) | unique)
            | .permissions.deny = ((.permissions.deny // []) - ["Bash(git push:*)", "Bash(git pull:*)", "Bash(git rebase:*)"])
          ' "$SETTINGS" > "$tmp" 2>>"$LOG"; then
        mv "$tmp" "$SETTINGS"; echo "allowed: log-entry.sh, push-branch.sh, post-outcome.sh, earlier-rounds.sh, jev-check.mjs, merge-triage.mjs, decide.mjs, local git (no git push); removed the git push/pull/rebase deny rules"
      else
        rm -f "$tmp"; echo "WARN: could not allow log-entry.sh, push-branch.sh, post-outcome.sh, earlier-rounds.sh, jev-check.mjs, merge-triage.mjs, decide.mjs or local git (jq merge failed)"
      fi
    else
      echo "WARN: jq missing — log-entry.sh, push-branch.sh, post-outcome.sh, earlier-rounds.sh, jev-check.mjs, merge-triage.mjs, decide.mjs and local git NOT allowed; work-log writes, outcome reports, the review round script, the Jev check, the triage script and those git commands will be refused"
    fi
    # Agents: copy every plugin agent definition (e.g. release-reviewer) into the agents dir.
    find "$OPS_DIR/plugins" -type f -path "*/agents/*.md" 2>/dev/null | while read -r a; do
      cp "$a" "$AGENTS_DEST/" && echo "installed agent: $(basename "$a")"
    done
    # Hooks: deliver the self-learning plugin's capture hooks (+ their schema) under a
    # plugin-root stand-in, then register them in settings.json. An installed plugin
    # auto-wires its hooks via ${CLAUDE_PLUGIN_ROOT}; a copied skill does not, so we
    # wire them by hand. Not gated by $SKILLS — capture should run wherever this
    # script runs, regardless of which loop skills a given environment lists.
    plug="$(find "$OPS_DIR/plugins" -maxdepth 1 -type d -name self-learning 2>/dev/null | head -1)"
    if [ -n "$plug" ] && [ -d "$plug/hooks" ]; then
      rm -rf "$HOOKS_ROOT"
      mkdir -p "$HOOKS_ROOT/hooks" "$HOOKS_ROOT/skills/proto-learning-capture/references"
      cp -R "$plug/hooks/." "$HOOKS_ROOT/hooks/"
      schema="$plug/skills/proto-learning-capture/references/proto-learning-schema.md"
      [ -f "$schema" ] && cp "$schema" "$HOOKS_ROOT/skills/proto-learning-capture/references/"
      chmod +x "$HOOKS_ROOT/hooks/"*.sh 2>/dev/null || true
      echo "installed hooks: $(names_in "$HOOKS_ROOT/hooks")"
      # Register SubagentStop + SessionEnd (idempotent). CLAUDE_PLUGIN_ROOT is set inline
      # so the capture script resolves its analyzer prompts + schema under $HOOKS_ROOT.
      if command -v jq >/dev/null 2>&1; then
        [ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"
        for pair in "SubagentStop subagent" "SessionEnd orchestrator"; do
          ev="${pair% *}"; scope="${pair#* }"
          cmd="CLAUDE_PLUGIN_ROOT=$HOOKS_ROOT bash $HOOKS_ROOT/hooks/capture-proto-learning.sh $scope"
          tmp="$(mktemp)"
          if jq --arg ev "$ev" --arg cmd "$cmd" '
                .hooks = (.hooks // {})
                | .hooks[$ev] = (.hooks[$ev] // [])
                | if any(.hooks[$ev][]?; any(.hooks[]?; .command == $cmd)) then .
                  else .hooks[$ev] += [ {"hooks": [ {"type":"command","command":$cmd,"async":true} ]} ] end
              ' "$SETTINGS" > "$tmp" 2>>"$LOG"; then
            mv "$tmp" "$SETTINGS"; echo "registered hook: $ev -> $scope"
          else
            rm -f "$tmp"; echo "WARN: could not register $ev hook (jq merge failed)"
          fi
        done
      else
        echo "WARN: jq missing — hooks copied but NOT registered in settings.json"
      fi
    else
      echo "NOT FOUND in source: self-learning hooks"
    fi
    # The agent-outcomes hooks: report-completion.sh on PostToolUse (a heartbeat naming the
    # step, which pushes the Worker's watchdog back and is what an expiry quotes, so the
    # Worker can tell a run that never started from one that went quiet) and
    # report-early-end.sh on Notification (a permission prompt: blocked), on
    # SessionEnd (ended, when no outcome was delivered for this run) and on Stop (with nothing in
    # flight and no outcome delivered, blocks the stop once per run to ask for one: a routine's
    # session mostly idles rather than ending, so SessionEnd rarely comes). Outcomes themselves go
    # through the skill's post-outcome.sh. They send only when the environment sets
    # AGENT_OUTCOMES_ENDPOINT and AGENT_OUTCOMES_TOKEN: without the endpoint they send
    # nothing; without the token the Worker refuses what they send.
    ao="$(find "$OPS_DIR/plugins" -maxdepth 1 -type d -name agent-outcomes 2>/dev/null | head -1)"
    if [ -n "$ao" ] && [ -f "$ao/hooks/report-completion.sh" ] && [ -f "$ao/hooks/report-early-end.sh" ] && [ -f "$ao/hooks/signal-lib.sh" ]; then
      AO_HOOKS="$HOME/.claude/agent-outcomes-hooks"
      rm -rf "$AO_HOOKS"; mkdir -p "$AO_HOOKS"
      cp "$ao"/hooks/*.sh "$AO_HOOKS/"; chmod +x "$AO_HOOKS"/*.sh
      if command -v jq >/dev/null 2>&1; then
        [ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"
        # register <event> <script> <matcher or ""> <async: true|false>
        # SessionEnd is synchronous: an async one can be torn down with the session
        # before it sends (the send is bounded by curl -m 5).
        register_ao_hook() {
          local ev="$1" cmd="bash $AO_HOOKS/$2" matcher="$3" async="${4:-true}" tmp
          tmp="$(mktemp)"
          if jq --arg ev "$ev" --arg cmd "$cmd" --arg matcher "$matcher" --argjson async "$async" '
                .hooks = (.hooks // {})
                | .hooks[$ev] = (.hooks[$ev] // [])
                | .hooks[$ev] |= map(select(any(.hooks[]?; .command == $cmd) | not))
                | .hooks[$ev] += [ ({"hooks": [ {"type":"command","command":$cmd,"async":$async} ]}
                                          + (if $matcher == "" then {} else {"matcher":$matcher} end)) ]
              ' "$SETTINGS" > "$tmp" 2>>"$LOG"; then
            mv "$tmp" "$SETTINGS"; echo "registered hook: $ev -> $2"
          else
            rm -f "$tmp"; echo "WARN: could not register the $ev agent-outcomes hook (jq merge failed)"
          fi
        }
        register_ao_hook PostToolUse report-completion.sh ""
        register_ao_hook Notification report-early-end.sh "permission_prompt"
        register_ao_hook SessionEnd report-early-end.sh "" false
        register_ao_hook Stop report-early-end.sh "" false
      else
        echo "WARN: jq missing — agent-outcomes hooks copied but NOT registered"
      fi
      [ -n "${AGENT_OUTCOMES_ENDPOINT:-}" ] || echo "NOTE: AGENT_OUTCOMES_ENDPOINT isn't set in this environment: the agent-outcomes hooks will send nothing"
    else
      echo "NOT FOUND in source: agent-outcomes hooks"
    fi
    # The pre-push guard (#649): the harness tells a session to push with a raw `git push`,
    # which skips push-branch.sh's checks, and auto mode approves it. A git hook catches every
    # push form with no command parsing, and isn't a permission rule, so it can't trip the
    # auto-mode checker the way the #619 deny rule did. Git reads core.hooksPath on each run,
    # so this takes effect in the session that runs the refresh. A hooks path someone else
    # set is left alone.
    ppg="$(find "$OPS_DIR/plugins" -type f -path '*/github-ops/scripts/pre-push-guard.sh' 2>/dev/null | head -1)"
    if [ -n "$ppg" ]; then
      GIT_HOOKS="$HOME/.claude/git-hooks"
      mkdir -p "$GIT_HOOKS" && cp "$ppg" "$GIT_HOOKS/pre-push" && chmod +x "$GIT_HOOKS/pre-push"
      cur="$(git config --global --get core.hooksPath 2>/dev/null || true)"
      if [ -z "$cur" ] || [ "$cur" = "$GIT_HOOKS" ]; then
        if git config --global core.hooksPath "$GIT_HOOKS"; then
          echo "installed git hook: pre-push guard (core.hooksPath=$GIT_HOOKS)"
        else
          echo "WARN: could not set core.hooksPath; pre-push guard NOT active"
        fi
      else
        echo "WARN: core.hooksPath is already $cur; pre-push guard NOT installed"
      fi
    else
      echo "NOT FOUND in source: github-ops pre-push-guard.sh"
    fi
    # The session-start refresh: copy session-refresh.sh out of the checkout (it's
    # removed below) and register it on SessionStart, synchronously, so a session's
    # skills are current before its first turn. Idempotent; re-run by the refresh itself.
    if [ -f "$OPS_DIR/scripts/cloud-skill-sync/session-refresh.sh" ]; then
      RF_DIR="$HOME/.claude/ops-refresh"
      mkdir -p "$RF_DIR"
      cp "$OPS_DIR/scripts/cloud-skill-sync/session-refresh.sh" "$RF_DIR/"; chmod +x "$RF_DIR/session-refresh.sh"
      if command -v jq >/dev/null 2>&1; then
        [ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"
        cmd="bash $RF_DIR/session-refresh.sh"
        tmp="$(mktemp)"
        if jq --arg cmd "$cmd" '
              .hooks = (.hooks // {})
              | .hooks.SessionStart = (.hooks.SessionStart // [])
              | if any(.hooks.SessionStart[]?; any(.hooks[]?; .command == $cmd)) then .
                else .hooks.SessionStart += [ {"matcher":"startup","hooks": [ {"type":"command","command":$cmd,"timeout":180} ]} ] end
            ' "$SETTINGS" > "$tmp" 2>>"$LOG"; then
          mv "$tmp" "$SETTINGS"; echo "registered hook: SessionStart -> session-refresh (pulls main)"
        else
          rm -f "$tmp"; echo "WARN: could not register the session refresh (jq merge failed)"
        fi
      else
        echo "WARN: jq missing — session refresh NOT registered; skills stay as built"
      fi
    else
      echo "NOT FOUND in source: session-refresh.sh"
    fi
  else
    echo "ERROR: no source available (clone failed: $REPO, and no OPS_SRC provided)"
  fi
  [ "$CLONED" = "1" ] && rm -rf /tmp/ops   # only remove a checkout WE cloned, not OPS_SRC

  # Anthropic's review agents — fetch the pinned commit shallowly and copy the agent files.
  # A single-commit fetch keeps it light; on failure the loop still runs with our own
  # security-reviewer, just without the pr-review-toolkit code lenses, so this never aborts.
  # Skipped when this commit's agents are already in place (the session refresh re-runs
  # this script at every session start).
  rt="$(mktemp -d)"
  if [ "$(cat "$AGENTS_DEST/.review-ref" 2>/dev/null)" = "$REVIEW_REF" ]; then
    echo "review agents already at ${REVIEW_REF:0:7}"
  elif git -C "$rt" init -q 2>>"$LOG" \
     && git -C "$rt" remote add origin "$REVIEW_REPO" 2>>"$LOG" \
     && git -C "$rt" fetch -q --depth 1 origin "$REVIEW_REF" 2>>"$LOG" \
     && git -C "$rt" checkout -q FETCH_HEAD 2>>"$LOG" \
     && ls "$rt/$REVIEW_SUBPATH"/*.md >/dev/null 2>&1; then
    cp "$rt/$REVIEW_SUBPATH"/*.md "$AGENTS_DEST/" \
      && echo "$REVIEW_REF" > "$AGENTS_DEST/.review-ref" \
      && echo "installed review agents from $REVIEW_REPO@${REVIEW_REF:0:7}: $(for f in "$rt/$REVIEW_SUBPATH"/*.md; do printf '%s ' "$(basename "$f")"; done)"
  else
    echo "WARN: could not fetch review agents ($REVIEW_REPO@${REVIEW_REF:0:7}) — mcp-review will run with security-reviewer only"
  fi
  rm -rf "$rt"

  # The commit delivered, so session-refresh.sh skips a session start when main
  # hasn't moved. Written last: a sync that dies part-way leaves the old one.
  if [ -n "${SRC_COMMIT:-}" ]; then
    mkdir -p "$HOME/.claude/ops-refresh"; echo "$SRC_COMMIT" > "$HOME/.claude/ops-refresh/synced-commit"
    echo "synced commit: ${SRC_COMMIT:0:7}"
  fi
  echo "skills present: $(names_in "$SKILLS_DEST")"
  echo "agents present: $(names_in "$AGENTS_DEST")"
  echo "hooks present:  $(names_in "$HOOKS_ROOT/hooks")"
  echo "===== cloud-skill-sync done ====="
} 2>&1 | tee "$LOG"
exit 0
