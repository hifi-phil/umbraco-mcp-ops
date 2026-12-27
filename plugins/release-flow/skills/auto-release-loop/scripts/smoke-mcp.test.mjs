import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { callError, httpTransport, parseArgs, run, smokeSet, verdict } from "./smoke-mcp.mjs";

const script = fileURLToPath(new URL("./smoke-mcp.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "smoke-"));

const TOOLS = [
  { name: "list-forms", inputSchema: {}, annotations: { readOnlyHint: true } },
  { name: "get-form", inputSchema: { required: ["id"] }, annotations: { readOnlyHint: true } },
  { name: "delete-form", inputSchema: {}, annotations: { readOnlyHint: false } },
  { name: "broken", inputSchema: {}, annotations: { readOnlyHint: true } },
];

/** A stdio MCP server in a file: lists TOOLS (over two pages), and `broken` returns an error. */
const fakeServer = join(dir, "server.mjs");
writeFileSync(
  fakeServer,
  `import { createInterface } from "node:readline";
const tools = ${JSON.stringify(TOOLS)};
const rl = createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
process.stdout.write("starting up (not JSON)\\n");
rl.on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { serverInfo: { name: "fake", version: "1" }, capabilities: {} } });
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: m.params.cursor ? { tools: tools.slice(2) } : { tools: tools.slice(0, 2), nextCursor: "p2" } });
  if (m.method === "tools/call") return send({ jsonrpc: "2.0", id: m.id, result: m.params.name === (process.env.BROKEN || "broken") ? { isError: true, content: [{ type: "text", text: "401 Unauthorized" }] } : { content: [{ type: "text", text: "ok" }] } });
});`,
);

test("the smoke set: read-only tools with no required argument, or the listed calls", () => {
  assert.deepEqual(smokeSet(TOOLS, null).calls.map((c) => c.tool), ["list-forms", "broken"]);
  const listed = smokeSet(TOOLS, [{ tool: "get-form", args: { id: "x" } }, { tool: "gone", args: {} }]);
  assert.deepEqual(listed.calls, [{ tool: "get-form", args: { id: "x" } }]);
  assert.deepEqual(listed.missing, ["gone"]);
});

test("the verdict: no tools, a listed tool missing, or a failed call fails it", () => {
  assert.equal(verdict({ tools: [], missing: [], results: [] }).pass, false);
  assert.equal(verdict({ tools: TOOLS, missing: ["gone"], results: [] }).pass, false);
  assert.deepEqual(verdict({ tools: TOOLS, missing: [], results: [{ tool: "a", ok: false, error: "boom", ms: 1 }] }).failures, ["a: boom"]);
  assert.equal(verdict({ tools: TOOLS, missing: [], results: [{ tool: "a", ok: true, ms: 1 }] }).pass, true);
  assert.match(String(callError({ isError: true, content: [{ text: "nope" }] })), /nope/);
  assert.equal(callError({ content: [] }), null);
});

test("stdio, end to end: pages the list, calls the set, fails on the tool that errors", () => {
  const out = join(dir, "stdio.json");
  const r = spawnSync("node", [script, "--stdio", `node ${fakeServer}`, "--out", out, "--timeout", "10"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^smoke \(stdio\): FAIL; 4 tools listed, 2 called, 1 failures: broken: returned an error: 401 Unauthorized/);
  const full = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(full.server.name, "fake");
  const ok = spawnSync("node", [script, "--stdio", `BROKEN=none node ${fakeServer}`, "--out", out, "--timeout", "10"], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stdout);
  assert.match(ok.stdout, /PASS; 4 tools listed, 2 called, 0 failures/);
});

test("stdio: a server that won't start fails, with its stderr", () => {
  const r = spawnSync("node", [script, "--stdio", "echo 'no such config' >&2; exit 3", "--out", join(dir, "x.json"), "--timeout", "5"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /server exited \(3\): no such config/);
});

test("http: JSON and SSE answers, the session id carried, the bearer token sent", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const m = JSON.parse(body);
      seen.push({ method: m.method, session: req.headers["mcp-session-id"] ?? null, auth: req.headers.authorization ?? null });
      if (m.id === undefined) return res.writeHead(202).end();
      if (m.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { serverInfo: { name: "hosted" } } }));
      }
      const result = m.method === "tools/list" ? { tools: TOOLS.slice(0, 1) } : { content: [{ type: "text", text: "ok" }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: m.id, result })}\n\n`);
    });
  });
  await new Promise((r) => server.listen(0, () => r(undefined)));
  const port = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
  const t = httpTransport(`http://127.0.0.1:${port}/mcp`, "tok", 5000);
  const r = await run(t.request, t.notify, null);
  server.close();
  assert.equal(r.pass, true);
  assert.deepEqual(r.results.map((x) => x.tool), ["list-forms"]);
  assert.deepEqual(seen.map((s) => s.session), [null, "s1", "s1", "s1"]);
  assert.ok(seen.every((s) => s.auth === "Bearer tok"));
});

test("usage: exactly one of --stdio or --url", () => {
  assert.equal(parseArgs(["--stdio", "x", "--url", "y"]), null);
  assert.equal(parseArgs([]), null);
  assert.deepEqual(parseArgs(["--url", "y", "--token-env", "T"]), { url: "y", "token-env": "T" });
  assert.throws(() => execFileSync("node", [script], { stdio: "pipe" }), (e) => /** @type {any} */ (e).status === 2);
});
