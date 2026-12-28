// Which specialist agents exist: plugins/specialist-agents/agents.json in the
// ops repo's `main`, the same ref the skills are released from, so an agent's
// config and its skill go live together (23-specialist-agents.md). Read
// through the contents API and cached by the Scheduler DO for an hour. The
// Worker never names an agent: this file is the only place one exists.

import { parseAgents, type Agent } from "@orchestrator/graph/agents";
import { getFile, type GitHubEnv } from "./github-client";

export const AGENTS_FILE = "plugins/specialist-agents/agents.json";
export const AGENTS_REF = "main";
export const DEFAULT_AGENTS_REPO = "hifi-phil/umbraco-mcp-ops";
export const AGENTS_CACHE_MS = 60 * 60 * 1000;

export type AgentsEnv = GitHubEnv & { AGENTS_CONFIG_REPO?: string };

export type AgentsConfig = { agents: Agent[]; errors: string[] };
export type CachedAgents = AgentsConfig & { at: number };

/** The file as it is now: a missing file means no agents, an invalid entry is skipped and named in `errors`. Throws if GitHub can't be read. */
export async function fetchAgentsConfig(env: AgentsEnv): Promise<AgentsConfig> {
  const [owner, repo] = (env.AGENTS_CONFIG_REPO ?? DEFAULT_AGENTS_REPO).split("/");
  if (!owner || !repo) throw new Error("AGENTS_CONFIG_REPO must be owner/repo");
  const text = await getFile(env, owner, repo, AGENTS_FILE, AGENTS_REF);
  return text === null ? { agents: [], errors: [] } : parseAgents(text);
}

/** `cached` if it is under an hour old; else a fresh read. A failed read falls back to the stale copy, if there is one, and is thrown if not. */
export async function agentsConfig(
  env: AgentsEnv,
  cached: CachedAgents | undefined,
  now: number,
): Promise<{ config: CachedAgents; fresh: boolean; readError?: string }> {
  if (cached && now - cached.at < AGENTS_CACHE_MS) return { config: cached, fresh: false };
  try {
    return { config: { ...(await fetchAgentsConfig(env)), at: now }, fresh: true };
  } catch (e) {
    if (!cached) throw e;
    return { config: cached, fresh: false, readError: e instanceof Error ? e.message : String(e) };
  }
}
