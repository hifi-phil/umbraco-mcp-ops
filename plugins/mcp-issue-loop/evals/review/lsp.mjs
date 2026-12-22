// Context for call-based reviewers (calls.mjs --context lsp), chosen by code instead of by an
// agent exploring. For changed TypeScript/JavaScript the TypeScript language service (the engine
// behind its LSP) gives: each declaration the diff's added lines fall in, whole; the definitions
// of names those lines use; and the declarations that reference what changed (its callers). For
// changed text (Markdown) it gives the other places in the repo that name what the change named
// or removed: skill and file names, headings, backticked names. Snippets only, never whole repos.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";

const require = createRequire(import.meta.url);
/** @type {typeof import("typescript")} */
const ts = require("typescript");

const CODE = /\.(ts|tsx|mts|cts|js|mjs|cjs)$/;
const TEXT = /\.(md|txt)$/;
const MAX_SNIPPET = 8_000;
const MAX_REFS = 12;

/** Added line numbers per file, from a unified diff. @param {string} diff */
function addedLines(diff) {
  /** @type {Map<string, Set<number>>} */
  const out = new Map();
  let file = "", line = 0;
  for (const row of diff.split("\n")) {
    if (row.startsWith("+++ ")) {
      file = row === "+++ /dev/null" ? "" : row.slice(6);
      if (file) out.set(file, new Set());
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(row);
    if (m) { line = Number(m[1]); continue; }
    if (!file || row.startsWith("---")) continue;
    if (row.startsWith("+")) { out.get(file)?.add(line); line++; }
    else if (row.startsWith(" ")) line++;
  }
  return out;
}

/** The words a removed or added Markdown line names: backticked names, file and skill names, headings. @param {string} diff @param {string} file */
function textNames(diff, file) {
  const section = diff.split(/^diff --git /m).find((s) => s.includes(`b/${file}\n`)) ?? "";
  const names = new Set();
  // The skill or agent the file belongs to: other text names it by that.
  const skill = /(?:^|\/)skills\/([\w-]+)\//.exec(file)?.[1] ?? /(?:^|\/)agents\/([\w-]+)\.md$/.exec(file)?.[1];
  if (skill) names.add(skill);
  for (const row of section.split("\n")) {
    if (!/^[+-][^+-]/.test(row)) continue;
    for (const m of row.matchAll(/`([\w./:-]{4,60})`/g)) names.add(m[1]);
    for (const m of row.matchAll(/\]\(([\w./-]+\.\w+)(?:#[\w-]+)?\)/g)) names.add(m[1].split("/").pop() ?? m[1]);
    const h = /^[+-]#+\s+(.{4,80})$/.exec(row);
    if (h) names.add(h[1].trim());
  }
  return [...names].slice(0, 20);
}

/** @param {string} dir @param {string} diff @returns {{ path: string, text: string }[]} */
export function lspContext(dir, diff) {
  const added = addedLines(diff);
  const files = execFileSync("git", ["-C", dir, "ls-files"], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n").filter((f) => CODE.test(f) && !f.includes("node_modules/") && !f.endsWith(".d.ts"));
  const abs = files.map((f) => join(dir, f));
  /** @type {Map<string, string>} */ const cache = new Map();
  const read = (/** @type {string} */ f) => { if (!cache.has(f)) cache.set(f, existsSync(f) ? readFileSync(f, "utf8") : ""); return /** @type {string} */ (cache.get(f)); };
  const service = ts.createLanguageService({
    getScriptFileNames: () => abs,
    getScriptVersion: () => "1",
    getScriptSnapshot: (f) => (existsSync(f) ? ts.ScriptSnapshot.fromString(read(f)) : undefined),
    getCurrentDirectory: () => dir,
    getCompilationSettings: () => ({ allowJs: true, checkJs: false, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, jsx: ts.JsxEmit.Preserve, noEmit: true }),
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    fileExists: (f) => existsSync(f),
    readFile: (f) => (existsSync(f) ? read(f) : undefined),
  });
  const program = service.getProgram();

  /** @type {Map<string, { path: string, start: number, end: number, why: string, namePos?: number, lines?: boolean }>} */
  const snippets = new Map();
  /** The whole top-level declaration (or method) holding `pos` in `sf`. @param {import("typescript").SourceFile} sf @param {number} pos @param {string} why */
  const keep = (sf, pos, why) => {
    /** @type {import("typescript").Node | undefined} */ let best;
    const visit = (/** @type {import("typescript").Node} */ n) => {
      if (pos < n.getStart(sf) || pos > n.getEnd()) return;
      if (ts.isFunctionLike(n) || ts.isClassDeclaration(n) || ts.isVariableStatement(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n)) {
        if (!best || ts.isSourceFile(best.parent) || (ts.isFunctionLike(n) && !ts.isArrowFunction(n))) best = n;
        if (ts.isSourceFile(n.parent) || ts.isMethodDeclaration(n)) return void (best = n);
      }
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(sf, visit);
    if (!best) return;
    const rel = relative(dir, sf.fileName);
    const key = `${rel}:${best.getStart(sf)}`;
    const named = /** @type {any} */ (best).name ?? (ts.isVariableStatement(best) ? best.declarationList.declarations[0]?.name : undefined);
    if (!snippets.has(key)) snippets.set(key, { path: rel, start: best.getStart(sf), end: best.getEnd(), why, namePos: named?.getStart(sf) });
  };

  for (const [file, lines] of added) {
    const full = join(dir, file);
    if (CODE.test(file)) {
      const sf = program?.getSourceFile(full);
      if (!sf) continue;
      const touched = new Set();
      for (const ln of lines) {
        if (ln > sf.getLineStarts().length) continue;
        const pos = sf.getPositionOfLineAndCharacter(ln - 1, 0);
        keep(sf, pos, "changed");
        // Definitions of the names this line uses.
        const lineEnd = ln < sf.getLineStarts().length ? sf.getPositionOfLineAndCharacter(ln, 0) : sf.getEnd();
        const text = sf.text.slice(pos, lineEnd);
        for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
          const at = pos + (m.index ?? 0);
          for (const d of service.getDefinitionAtPosition(full, at) ?? []) {
            if (d.fileName.includes("node_modules") || d.fileName === full && Math.abs(d.textSpan.start - at) < 200) continue;
            const dsf = program?.getSourceFile(d.fileName);
            if (dsf && d.fileName.startsWith(dir)) keep(dsf, d.textSpan.start, "used by the change");
          }
        }
        touched.add(ln);
      }
      // Callers of the declarations the change touched.
      for (const s of [...snippets.values()].filter((s) => s.path === file && s.why === "changed")) {
        if (s.namePos === undefined) continue;
        let n = 0;
        for (const r of service.getReferencesAtPosition(full, s.namePos) ?? []) {
          if (r.fileName.includes("node_modules") || (r.fileName === full && r.textSpan.start >= s.start && r.textSpan.start <= s.end)) continue;
          const rsf = program?.getSourceFile(r.fileName);
          if (rsf && n++ < MAX_REFS) keep(rsf, r.textSpan.start, "calls or uses what changed");
        }
      }
    } else if (!TEXT.test(file) && existsSync(full)) {
      // No language service for it (a shell script, workflow, config): the whole file.
      const n = readFileSync(full, "utf8").split("\n").length;
      snippets.set(`${file}:whole`, { path: file, start: 0, end: -n, why: "changed, whole file", lines: true });
    } else if (TEXT.test(file) && existsSync(full)) {
      // The changed text's own section, and other places that name what it named.
      const body = readFileSync(full, "utf8").split("\n");
      const lns = [...lines].sort((a, b) => a - b);
      if (lns.length) {
        const from = Math.max(0, lns[0] - 15), to = Math.min(body.length, lns[lns.length - 1] + 15);
        snippets.set(`${file}:text`, { path: file, start: -from, end: -to, why: "changed text", lines: true });
      }
      for (const name of textNames(diff, file)) {
        let hits = "";
        try {
          hits = execFileSync("git", ["-C", dir, "grep", "-n", "-F", "--", name, "--", "*.md", "*.mjs", "*.ts", "*.yml", "*.sh"], { encoding: "utf8", maxBuffer: 1 << 24 });
        } catch { continue; }
        for (const h of hits.split("\n").filter(Boolean).slice(0, 6)) {
          const [p, l] = h.split(":");
          if (p === file) continue;
          snippets.set(`${p}:${l}`, { path: p, start: -Math.max(0, Number(l) - 6), end: -(Number(l) + 6), why: `names \`${name}\``, lines: true });
        }
      }
    }
  }

  // An MCP tool's description is text an LLM acts on: for every code file in the context, the
  // `description` of an object that also has a `name` (a tool definition), whole.
  for (const path of new Set([...snippets.values()].filter((s) => !s.lines && CODE.test(s.path)).map((s) => s.path))) {
    const sf = program?.getSourceFile(join(dir, path));
    if (!sf) continue;
    const visit = (/** @type {import("typescript").Node} */ n) => {
      if (ts.isObjectLiteralExpression(n)) {
        const props = n.properties.filter(ts.isPropertyAssignment);
        const has = (/** @type {string} */ k) => props.find((p) => p.name.getText(sf) === k);
        const d = has("description");
        if (d && has("name")) snippets.set(`${path}:desc:${d.getStart(sf)}`, { path, start: d.getStart(sf), end: d.getEnd(), why: "tool description" });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // Merge snippets of one file that overlap or sit within a few lines of each other, so the
  // context isn't many one-line fragments.
  const RANK = (/** @type {string} */ w) => (w.startsWith("changed") ? 0 : w === "tool description" ? 1 : w.startsWith("used") ? 2 : 3);
  /** @type {Map<string, { path: string, start: number, end: number, why: string, namePos?: number }[]>} */
  const byFile = new Map();
  for (const s of snippets.values()) {
    const k = `${s.path}|${s.lines ? "lines" : "code"}`;
    if (!byFile.has(k)) byFile.set(k, []);
    /** @type {any[]} */ (byFile.get(k)).push(s);
  }
  const merged = [];
  for (const [k, list] of byFile) {
    const lineMode = k.endsWith("|lines");
    // Line-mode snippets store -line numbers; compare them as positive line numbers.
    const lo = (/** @type {any} */ s) => (lineMode ? -s.start : s.start), hi = (/** @type {any} */ s) => (lineMode ? -s.end : s.end);
    const gap = lineMode ? 3 : 300;
    list.sort((a, b) => lo(a) - lo(b));
    let cur = { ...list[0] };
    for (const s of list.slice(1)) {
      if (lo(s) <= hi(cur) + gap) {
        if (lineMode) cur.end = -Math.max(hi(cur), hi(s));
        else cur.end = Math.max(cur.end, s.end);
        if (RANK(s.why) < RANK(cur.why)) cur.why = s.why;
      } else {
        merged.push(cur);
        cur = { ...s };
      }
    }
    merged.push(cur);
  }

  /** @type {{ path: string, text: string }[]} */
  const out = [];
  for (const s of merged) {
    const src = readFileSync(join(dir, s.path), "utf8");
    let text;
    if (s.lines) {
      const lines = src.split("\n");
      const from = -s.start, to = -s.end;
      text = lines.slice(from, to).map((l, i) => `${from + i + 1}: ${l}`).join("\n");
    } else {
      const startLine = src.slice(0, s.start).split("\n").length;
      text = src.slice(s.start, s.end).split("\n").map((l, i) => `${startLine + i}: ${l}`).join("\n");
    }
    out.push({ path: `${s.path} (${s.why})`, text: text.slice(0, MAX_SNIPPET) });
  }
  // Changed code first, then what it uses, then its callers and the text that names it.
  const rank = (/** @type {string} */ p) => RANK(/\(([^)]*)\)$/.exec(p)?.[1] ?? "");
  return out.sort((a, b) => rank(a.path) - rank(b.path));
}
