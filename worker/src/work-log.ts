// The decision log and build log over HTTP (docs/agent-orchestration/16-work-log.md):
// the token a fire carries, POST /log and GET /log, and the export a merged
// PR gets. The routines call these through the work-log skill's
// log-entry.sh; nothing else writes the log.
//
// The token is the fire's own: owner, repo, item (the issue or PR fired
// for), routine, an expiry and a random id, signed with HMAC-SHA256 under
// ROUTINE_SIGNAL_SECRET (no new secret). It lets its holder add entries to
// that one item (at most MAX_ENTRIES_PER_TOKEN) and read any item in the
// same repo, so a review on a PR can read the issue's decisions. A routine
// that read hostile text can at worst add short entries to its own item.
//
// A specialist agent's raise run has no item: its token names the agent
// instead, and is also what lets it report its outcome (index.ts's
// /routine-signal, coordinate/routine-signal.ts).

import { ROUTINES } from "@orchestrator/graph/constants/routines";
import * as logEntries from "./db/log-entries";
import { LOG_CATEGORIES, LOG_KINDS, type LogCategory, type LogEntry, type LogEntryKind } from "./db/log-entries";

export const MAX_BODY_BYTES = 4096;
export const MAX_ENTRIES_PER_TOKEN = 50;

/** merge-flow has no work-log step, so its fire carries no token (and no
 * instruction to use one). */
export const routineGetsLogToken = (routine: string): boolean => routine !== ROUTINES.MERGE_FLOW;

/** What a token is for: an issue or PR, or (a raise run, which has none) a specialist agent. */
export type LogSubject = { item: number; agent?: undefined } | { agent: string; item?: undefined };
export type LogClaims = { owner: string; repo: string; routine: string; exp: number; jti: string } & LogSubject;

/** Where an agent's entries go: 0, the repo's own activity. */
const NO_ITEM = 0;

const enc = new TextEncoder();

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function hmac(secret: string, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

/** A token's own random id. */
export const newTokenId = (): string => b64url(crypto.getRandomValues(new Uint8Array(9)));

/** A token for one fire: valid for `ttlMinutes` from `now`. `jti`: its id, when the caller keeps it. */
export async function mintLogToken(
  secret: string,
  claims: { owner: string; repo: string; routine: string } & LogSubject,
  ttlMinutes: number,
  now = Date.now(),
  jti = newTokenId(),
): Promise<string> {
  const full: LogClaims = { ...claims, owner: claims.owner.toLowerCase(), repo: claims.repo.toLowerCase(), exp: now + ttlMinutes * 60_000, jti };
  const payload = b64url(enc.encode(JSON.stringify(full)));
  return `${payload}.${b64url(await hmac(secret, payload))}`;
}

/** The token's claims, or null if it's malformed, forged or expired. */
export async function verifyLogToken(secret: string, token: string, now = Date.now()): Promise<LogClaims | null> {
  const [payload, sig, ...rest] = token.split(".");
  if (!payload || !sig || rest.length > 0) return null;
  let expected: Uint8Array;
  let given: Uint8Array;
  try {
    expected = await hmac(secret, payload);
    given = fromB64url(sig);
  } catch {
    return null;
  }
  if (given.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < given.length; i++) diff |= (given[i] ?? 0) ^ (expected[i] ?? 0);
  if (diff !== 0) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(payload))) as LogClaims;
    if (typeof claims.exp !== "number" || claims.exp < now) return null;
    if (!claims.owner || !claims.repo || !claims.routine || !claims.jti) return null;
    // One or the other, never both.
    const forAgent = typeof claims.agent === "string" && claims.agent !== "";
    if (forAgent ? claims.item !== undefined : !Number.isInteger(claims.item)) return null;
    return claims;
  } catch {
    return null;
  }
}

type WorkLogEnv = { DB: D1Database; ROUTINE_SIGNAL_SECRET?: string };

async function claimsFrom(request: Request, env: WorkLogEnv): Promise<LogClaims | Response> {
  // No secret, no tokens were minted: the log is off.
  if (!env.ROUTINE_SIGNAL_SECRET) return new Response("not found", { status: 404 });
  const auth = request.headers.get("Authorization") ?? "";
  const claims = auth.startsWith("Bearer ") ? await verifyLogToken(env.ROUTINE_SIGNAL_SECRET, auth.slice(7)) : null;
  return claims ?? new Response("unauthorized: a missing, forged or expired log_token", { status: 401 });
}

/** POST /log: one entry, on the token's own item (an agent's: {@link NO_ITEM}, under its own name). */
export async function handleLogAdd(request: Request, env: WorkLogEnv): Promise<Response> {
  const claims = await claimsFrom(request, env);
  if (claims instanceof Response) return claims;
  let input: { kind?: unknown; category?: unknown; refs?: unknown; body?: unknown };
  try {
    input = await request.json();
  } catch {
    return new Response("invalid JSON body", { status: 400 });
  }
  const { category, refs, body } = input;
  const kind = input.kind as LogEntryKind;
  if (!LOG_KINDS.includes(kind)) return new Response(`kind must be one of: ${LOG_KINDS.join(", ")}`, { status: 400 });
  const categorised = kind !== "build";
  if (categorised && !LOG_CATEGORIES.includes(category as LogCategory)) {
    return new Response(`a ${kind} entry needs a category: ${LOG_CATEGORIES.join(", ")}`, { status: 400 });
  }
  if (refs !== undefined && (kind !== "decision" || !Array.isArray(refs) || !refs.every((r) => Number.isInteger(r) && r > 0))) {
    return new Response("refs: a decision's journal entry ids", { status: 400 });
  }
  if (typeof body !== "string" || body.trim() === "") return new Response("body is required", { status: 400 });
  if (kind === "decision" && body.trim().includes("\n")) return new Response("a decision is one line", { status: 400 });
  if (enc.encode(body).length > MAX_BODY_BYTES) return new Response(`body over ${MAX_BODY_BYTES} bytes`, { status: 413 });
  if ((await logEntries.countForToken(env.DB, claims.jti)) >= MAX_ENTRIES_PER_TOKEN) {
    return new Response(`this run has added ${MAX_ENTRIES_PER_TOKEN} entries, the most it may`, { status: 429 });
  }
  const id = await logEntries.add(env.DB, {
    owner: claims.owner,
    repo: claims.repo,
    item: claims.item ?? NO_ITEM,
    kind,
    category: categorised ? (category as LogCategory) : null,
    refs: (refs as number[] | undefined) ?? [],
    routine: claims.agent ? `${claims.routine}-${claims.agent}` : claims.routine,
    body,
    tokenId: claims.jti,
  });
  return Response.json({ id });
}

/** GET /log?item=<n>: an item's entries, any item in the token's repo. */
export async function handleLogRead(request: Request, env: WorkLogEnv, url: URL): Promise<Response> {
  const claims = await claimsFrom(request, env);
  if (claims instanceof Response) return claims;
  const item = Number(url.searchParams.get("item"));
  if (!Number.isInteger(item) || item <= 0) return new Response("item is required", { status: 400 });
  return Response.json({ entries: await logEntries.forItems(env.DB, claims.owner, claims.repo, [item]) });
}

/** The comment a merged PR gets instead of its work log when an
 * orchestrated build made it and nothing was logged: the build, review and
 * rework skipped the work log (16-work-log.md). */
export function missingLogComment(builtIssues: number[]): string {
  return (
    `⚠️ **No work log recorded.** An orchestrated build finished ${builtIssues.map((n) => `#${n}`).join(", ")}, ` +
    `but no journal, decision or build entries reached the log for this PR or the issues it closes. ` +
    `The routines may have skipped the \`work-log\` skill, or every write failed. (Automatic, from the orchestrator.)`
  );
}

/** The comment a merged PR gets: its entries and those of the issues it
 * closes, as a permanent copy (D1 goes with the deployment): the decision
 * list first, then the build log, then the journal behind them. Null when
 * there's nothing to export. */
export function exportComment(pr: number, entries: LogEntry[]): string | null {
  if (entries.length === 0) return null;
  const of = (kind: LogEntryKind) => entries.filter((e) => e.kind === kind);
  const where = (e: LogEntry) => (e.item === pr ? "this PR" : `#${e.item}`);
  const refs = (e: LogEntry) => (e.refs.length ? ` · from journal ${e.refs.map((r) => `#${r}`).join(", ")}` : "");
  const decision = (e: LogEntry) => `- **${e.category}** · ${e.body.trim()} _(${e.routine}, ${where(e)}${refs(e)})_`;
  const block = (e: LogEntry) =>
    `**${e.kind === "build" ? "build" : `#${e.id} ${e.category}`}** · ${e.routine} · ${where(e)} · ${e.created_at} UTC\n\n` +
    e.body
      .trim()
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n");
  const decisions = of("decision");
  const section = (title: string, list: LogEntry[]) => (list.length === 0 ? [] : [`### ${title} (${list.length})`, ...list.map(block)]);
  return [
    `📒 **Work log** for this PR and the issues it closes, as the routines recorded it. (Automatic, from the orchestrator.)`,
    ...(decisions.length === 0 ? [] : [`### Decisions (${decisions.length})`, decisions.map(decision).join("\n")]),
    ...section("Build log", of("build")),
    ...section("Journal", of("journal")),
  ].join("\n\n");
}
