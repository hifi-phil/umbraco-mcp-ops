#!/usr/bin/env node
// The release smoke test (auto-release-loop, Step 2.4): start or reach an MCP server, initialize,
// list its tools, and call each tool in the smoke set. Over stdio (a command that starts the
// built server) or streamable HTTP (a hosted URL). No dependencies: raw JSON-RPC.
//
//   node smoke-mcp.mjs --stdio "<command>" [--calls <file.json>] [--timeout <s>] [--out <file>]
//   node smoke-mcp.mjs --url <https://…/mcp> [--token-env <NAME>] [--calls …] [--timeout …] [--out …]
//
// The smoke set: the calls in --calls ([{ "tool": "...", "args": {...} }]), else every tool marked
// read-only (annotations.readOnlyHint) whose input needs no arguments. Prints one line; writes
// the full result to --out (default /tmp/smoke-<stdio|hosted>.json). Exit 0 pass, 1 fail, 2 usage.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const PROTOCOL = "2025-06-18";

/** @typedef {{ name: string, inputSchema?: { required?: string[] }, annotations?: { readOnlyHint?: boolean } }} Tool */
/** @typedef {{ tool: string, args: Record<string, unknown> }} Call */
/** @typedef {{ tool: string, ok: boolean, error?: string, ms: number }} CallResult */
/** @typedef {(method: string, params?: unknown) => Promise<any>} Request */

/**
 * The tools to call: the listed calls, else every read-only tool that takes no required argument.
 * @param {Tool[]} tools @param {Call[] | null} listed @returns {{ calls: Call[], missing: string[] }}
 */
export function smokeSet(tools, listed) {
  if (listed) {
    const names = new Set(tools.map((t) => t.name));
    return { calls: listed.filter((c) => names.has(c.tool)), missing: listed.filter((c) => !names.has(c.tool)).map((c) => c.tool) };
  }
  const calls = tools
    .filter((t) => t.annotations?.readOnlyHint === true && !(t.inputSchema?.required?.length))
    .map((t) => ({ tool: t.name, args: {} }));
  return { calls, missing: [] };
}

/**
 * Pass or fail, and why.
 * @param {{ tools: Tool[], missing: string[], results: CallResult[] }} r
 * @returns {{ pass: boolean, failures: string[] }}
 */
export function verdict(r) {
  const failures = [];
  if (r.tools.length === 0) failures.push("the server lists no tools");
  for (const m of r.missing) failures.push(`${m}: in the smoke calls but not listed by the server`);
  for (const c of r.results) if (!c.ok) failures.push(`${c.tool}: ${c.error}`);
  return { pass: failures.length === 0, failures };
}

/** A tool result's error, if it is one. @param {any} res @returns {string | null} */
export function callError(res) {
  if (!res || typeof res !== "object") return "no result";
  if (res.isError) {
    const text = Array.isArray(res.content) ? res.content.map((/** @type {any} */ c) => c?.text ?? "").join(" ").trim() : "";
    return `returned an error${text ? `: ${text.slice(0, 200)}` : ""}`;
  }
  return null;
}

/**
 * initialize, tools/list (every page), then each call in the smoke set.
 * @param {Request} request @param {(method: string) => Promise<void>} notify @param {Call[] | null} listed
 */
export async function run(request, notify, listed) {
  const init = await request("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "release-smoke", version: "1" } });
  await notify("notifications/initialized");
  /** @type {Tool[]} */
  const tools = [];
  let cursor;
  do {
    const page = await request("tools/list", cursor ? { cursor } : {});
    tools.push(...(page?.tools ?? []));
    cursor = page?.nextCursor;
  } while (cursor);
  const { calls, missing } = smokeSet(tools, listed);
  /** @type {CallResult[]} */
  const results = [];
  for (const c of calls) {
    const t0 = Date.now();
    try {
      const err = callError(await request("tools/call", { name: c.tool, arguments: c.args }));
      results.push(err ? { tool: c.tool, ok: false, error: err, ms: Date.now() - t0 } : { tool: c.tool, ok: true, ms: Date.now() - t0 });
    } catch (e) {
      results.push({ tool: c.tool, ok: false, error: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 });
    }
  }
  return { server: init?.serverInfo ?? null, tools, missing, results, ...verdict({ tools, missing, results }) };
}

/** @param {number} ms @param {string} what @returns {Promise<never>} */
const timeout = (ms, what) => new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer in ${ms / 1000}s`)), ms).unref());

/** A stdio server: newline-delimited JSON-RPC over the child's stdin and stdout. @param {string} cmd @param {number} ms */
export function stdioTransport(cmd, ms) {
  const child = spawn("sh", ["-c", cmd], { stdio: ["pipe", "pipe", "pipe"] });
  /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void }>} */
  const waiting = new Map();
  let buf = "";
  let stderr = "";
  /** @type {string | null} */
  let gone = null;
  // A server that died: writing to it raises EPIPE, which 'close' below reports instead.
  child.stdin.on("error", () => {});
  child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-2000)));
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("{")) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const w = waiting.get(msg.id);
      if (!w) continue;
      waiting.delete(msg.id);
      if (msg.error) w.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else w.resolve(msg.result);
    }
  });
  // 'close', not 'exit': it comes once stderr is drained, so the reason is in the message.
  child.on("close", (code) => {
    gone = `server exited (${code})${stderr ? `: ${stderr.trim().split("\n").slice(-3).join(" | ")}` : ""}`;
    for (const w of waiting.values()) w.reject(new Error(gone));
    waiting.clear();
  });
  let id = 0;
  /** @type {Request} */
  const request = (method, params) => {
    if (gone) return Promise.reject(new Error(gone));
    const n = ++id;
    const answer = new Promise((resolve, reject) => waiting.set(n, { resolve, reject }));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
    return Promise.race([answer, timeout(ms, method)]);
  };
  const notify = async (/** @type {string} */ method) => {
    if (!gone) child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  };
  return { request, notify, close: () => child.kill() };
}

/**
 * A hosted server over streamable HTTP: POST each message; the answer is JSON or an SSE stream.
 * @param {string} url @param {string | null} token @param {number} ms @param {typeof fetch} [f]
 */
export function httpTransport(url, token, ms, f = fetch) {
  /** @type {string | null} */
  let session = null;
  let id = 0;
  /** @param {unknown} body */
  const post = async (body) => {
    /** @type {Record<string, string>} */
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (session) headers["Mcp-Session-Id"] = session;
    const res = await f(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
    session = res.headers.get("mcp-session-id") ?? session;
    return res;
  };
  /** @type {Request} */
  const request = async (method, params) => {
    const n = ++id;
    const res = await post({ jsonrpc: "2.0", id: n, method, params });
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
    const text = await res.text();
    const msgs = (res.headers.get("content-type") ?? "").includes("text/event-stream")
      ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).filter(Boolean)
      : [text];
    for (const m of msgs) {
      let msg;
      try {
        msg = JSON.parse(m);
      } catch {
        continue;
      }
      if (msg.id !== n) continue;
      if (msg.error) throw new Error(`${msg.error.code}: ${msg.error.message}`);
      return msg.result;
    }
    throw new Error(`${method}: no answer in the response`);
  };
  const notify = async (/** @type {string} */ method) => {
    await post({ jsonrpc: "2.0", method });
  };
  return { request, notify, close: () => {} };
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const o = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (!k?.startsWith("--") || v === undefined) return null;
    o[k.slice(2)] = v;
  }
  if (!!o.stdio === !!o.url) return null;
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o) {
    console.error('usage: smoke-mcp.mjs (--stdio "<command>" | --url <url> [--token-env NAME]) [--calls file.json] [--timeout s] [--out file]');
    process.exit(2);
  }
  const ms = (Number(o.timeout) || 60) * 1000;
  const kind = o.stdio ? "stdio" : "hosted";
  const listed = o.calls ? /** @type {Call[]} */ (JSON.parse(readFileSync(o.calls, "utf8"))) : null;
  const token = o["token-env"] ? (process.env[o["token-env"]] ?? null) : null;
  const t = o.stdio ? stdioTransport(o.stdio, ms) : httpTransport(o.url, token, ms);
  const out = o.out ?? `/tmp/smoke-${kind}.json`;
  let r;
  try {
    r = await run(t.request, t.notify, listed);
  } catch (e) {
    r = { tools: [], missing: [], results: [], pass: false, failures: [e instanceof Error ? e.message : String(e)] };
  } finally {
    t.close();
  }
  writeFileSync(out, JSON.stringify(r, null, 2));
  const called = r.results.length;
  console.log(
    `smoke (${kind}): ${r.pass ? "PASS" : "FAIL"}; ${r.tools.length} tools listed, ${called} called, ${r.failures.length} failures` +
      (r.failures.length ? `: ${r.failures.slice(0, 3).join("; ")}${r.failures.length > 3 ? "; …" : ""}` : "") +
      `; full result ${out}`,
  );
  process.exit(r.pass ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
