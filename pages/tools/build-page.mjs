#!/usr/bin/env node


import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IDIOMORPH = "https://unpkg.com/idiomorph@0.3.0/dist/idiomorph.min.js";
const SID = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;

const argv = process.argv.slice(2);
const opt = (k) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : null);
const target = argv.find((a, i) => !a.startsWith("--") && !["--media-map", "--update", "--versions"].includes(argv[i - 1]));
if (!target) { console.error("usage: node tools/build-page.mjs <name | dir> [--media-map map.json] [--update <listing dir> --versions <versions.json>]"); process.exit(2); }
if (opt("--update") && !opt("--versions")) { console.error("--update needs --versions <file.json>: {\"meta/page\": 1, \"sections/<sid>\": 3, ...} from the ArtifactData list result"); process.exit(2); }
const asDir = fs.existsSync(target) && fs.statSync(target).isDirectory() && (target.includes("/") || target === ".");
const dir = asDir ? path.resolve(target) : path.join(ROOT, "pages", target);
const name = path.basename(dir).replace(/[^A-Za-z0-9_\-]/g, "-");
const content = JSON.parse(fs.readFileSync(path.join(dir, "content.json"), "utf8"));
const mediaMap = opt("--media-map") ? JSON.parse(fs.readFileSync(path.resolve(opt("--media-map")), "utf8")) : {};
const nowIso = new Date().toISOString();
const nowMs = Date.now();

const list = Array.isArray(content.sections) ? content.sections : Object.entries(content.sections).map(([sid, s]) => ({ sid, ...s }));
const sections = {};
for (const s of list) {
  if (!SID.test(s.sid || "") || sections[s.sid]) throw new Error("bad or duplicate sid: " + s.sid);
  let html = String(s.html || "");
  for (const [from, to] of Object.entries(mediaMap)) html = html.split(from).join(to);
  sections[s.sid] = { title: s.title || "", html, v: s.v || 1, updated_at: s.updated_at || nowIso, note: s.note || "" };
  if (s.fold === true) sections[s.sid].fold = true;

  if (Array.isArray(s.asked) && s.asked.length) sections[s.sid].asked = s.asked.filter((q) => q && q.q).map((q) => ({ q: String(q.q), ...(q.a ? { a: String(q.a) } : {}), ...(q.at ? { at: String(q.at) } : {}) }));
}
let meta = { title: "", subtitle: "", needs: [], removed: [], owner: "", agent_url: "", ...content.meta, order: list.map((s) => s.sid) };

const capabilities = {
  db: { rules: [
    { path: "meta", read: "view", write: "admin" },
    { path: "sections", read: "view", write: "admin" },
    { path: "threads", read: "view", write: "interact" },
    { path: "fields", read: "view", write: "interact" },
  ] },
  user: {},
};
if (meta.wake === "comments") capabilities.comments = {};
if (meta.quick === true) capabilities.sample = {};

const deepEqual = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
function sortKeys(x) {
  if (Array.isArray(x)) return x.map(sortKeys);
  if (x && typeof x === "object") return Object.fromEntries(Object.keys(x).sort().map((k) => [k, sortKeys(x[k])]));
  return x;
}

const readDocShape = (obj) => ({ data: obj || {}, version: null });
function loadCurrent(p, versions) {
  const docs = new Map();
  const st = fs.statSync(p);
  if (st.isDirectory()) {
    const walk = (d) => {
      for (const f of fs.readdirSync(d)) {
        const full = path.join(d, f);
        if (fs.statSync(full).isDirectory()) walk(full);
        else if (f.endsWith(".json")) {

          const key = path.relative(p, full).slice(0, -5).split(path.sep).join("/");
          if (key.split("/").length % 2 === 0) docs.set(key, readDocShape(JSON.parse(fs.readFileSync(full, "utf8"))));
        }
      }
    };
    walk(p);
  } else {
    const raw = JSON.parse(fs.readFileSync(p, "utf8"));
    const arr = Array.isArray(raw) ? raw : raw.documents || raw.docs || raw.writes || [];
    for (const d of arr) {
      const key = d.path || (d.collection && (d.doc_id || d.id) ? d.collection + "/" + (d.doc_id || d.id) : null);
      if (key) docs.set(key, readDocShape(d));
    }
  }
  for (const [key, d] of docs) d.version = versions[key] ?? null;
  const missing = [...docs.keys()].filter((k) => versions[k] == null);
  if (missing.length) console.warn("warning: no version for " + missing.join(", ") + " (their writes go out unpinned and the batch may be refused)");
  return docs;
}

let updateWrites = null;
if (opt("--update")) {
  const cur = loadCurrent(path.resolve(opt("--update")), JSON.parse(fs.readFileSync(path.resolve(opt("--versions")), "utf8")));
  updateWrites = [];

  const listed = (coll) => [...cur.keys()].some((k) => k.startsWith(coll + "/"));
  const notes = [];
  const pin = (key) => (cur.get(key) && cur.get(key).version != null ? { if_version: cur.get(key).version } : {});

  if (!listed("sections")) notes.push("sections not in the listing: not compared");
  for (const [sid, d] of Object.entries(sections)) {
    if (!listed("sections")) break;
    const c = cur.get("sections/" + sid);
    if (c && c.data.title === d.title && c.data.html === d.html && JSON.stringify(c.data.asked || []) === JSON.stringify(d.asked || [])) {
      Object.assign(d, { v: c.data.v, updated_at: c.data.updated_at || d.updated_at, note: c.data.note || "" }); if (c.data.asked) d.asked = c.data.asked; if (c.data.written_at) d.written_at = c.data.written_at;
      if ((c.data.fold === true) !== (d.fold === true)) updateWrites.push({ op: "set", collection: "sections", doc_id: sid, data: d, ...pin("sections/" + sid) });
      continue;
    }
    Object.assign(d, { v: c ? (Number(c.data.v) || 0) + 1 : d.v, updated_at: nowIso, written_at: nowMs, note: d.note || (c ? "Updated" : "New section") });
    updateWrites.push({ op: "set", collection: "sections", doc_id: sid, data: d, ...pin("sections/" + sid) });
  }

  const removed = [...(cur.get("meta/page")?.data.removed || [])];
  for (const r of meta.removed || []) if (!removed.some((x) => x.title === r.title && x.at === r.at)) removed.push(r);
  for (const [key, c] of cur) {
    if (!key.startsWith("sections/") || sections[key.slice(9)]) continue;
    updateWrites.push({ op: "delete", collection: "sections", doc_id: key.slice(9), ...pin(key) });
    removed.push({ title: c.data.title || key.slice(9), at: nowIso, note: "Removed" });
  }
  meta = { ...meta, removed };
  const cm = cur.get("meta/page");
  if (!cm) notes.push("meta/page not in the listing: not compared" + (removed.length > (meta.removed || []).length ? " (removed sections not added to meta.removed)" : ""));
  else if (!deepEqual(cm.data, meta)) updateWrites.unshift({ op: "set", collection: "meta", doc_id: "page", data: meta, ...pin("meta/page") });
  for (const n of notes) console.log("note: " + n);
  updateWrites.notes = notes;
}

if (!meta.state || !meta.state.text) console.log('note: no meta.state: say where the page stands under its title, {kind: "ready" | "working" | "needs_you" | "done", text, at}');

{
  const words = (h) => (String(h || "").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").match(/[\p{L}\p{N}][\p{L}\p{N}'’.,:\/-]*/gu) || []).length;
  let all = 0, shown = 0;
  for (const s of list) { const w = words(s.title) + words(s.html); all += w; if (s.fold !== true) shown += w; }
  if (shown > 600) console.log(`note: ${shown} words show unfolded (${all} in all); the rule is about 500: fold what is set aside (fold: true) or move a second subject to its own page, linked both ways`);
}
const snapshot = { page: name, built_at: nowIso, meta, sections };
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const safeJson = (o) => JSON.stringify(o).replace(/</g, "\\u003c");
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const noClose = (js) => js.replace(/<\/script/gi, "<\\/script");
const css = read("kit/livepage.css");
const title = `<title>${esc(meta.title || name)}</title>`;
const description = `<meta name="description" content="${esc(meta.subtitle || "")}">`;
const style = `<style>\n${css}\n</style>`;

const pageFile = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), "utf8") : "");
const extraCss = pageFile("extra.css"), extraJs = pageFile("extra.js");
const extraStyle = extraCss ? `\n<style>\n${extraCss}\n</style>` : "";
const body = (local) => `<div id="lp-root"></div>
<script type="application/json" id="lp-snapshot">${safeJson(snapshot)}</script>
${local ? "<!--lp-local-->\n" : ""}<script src="${IDIOMORPH}" async></script>
<script>
${noClose(read("kit/adapters.js"))}
</script>
<script>
${noClose(read("kit/livepage.js"))}
</script>
<script>LivePage.boot(${JSON.stringify({ page: name })});</script>${extraJs ? `\n<script>\n${noClose(extraJs)}\n</script>` : ""}`;

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${title}
${description}
${style}${extraStyle}
</head>
<body>
${body(true)}
</body>
</html>
`;

const sides = /max\(16px,\s*env\(safe-area-inset-left/.test(css) ? '\n<meta name="claude:viewport-fit-sides" content="cover">' : "";
const artifact = `${title}${sides}\n${description}\n${style}${extraStyle}\n${body(false)}\n`;

fs.writeFileSync(path.join(dir, "page.html"), html);
fs.writeFileSync(path.join(dir, "artifact.html"), artifact);

const writes = [{ op: "set", collection: "meta", doc_id: "page", data: meta }];
for (const [sid, d] of Object.entries(sections)) writes.push({ op: "set", collection: "sections", doc_id: sid, data: d });
const seedDir = path.join(dir, "seed");
fs.mkdirSync(seedDir, { recursive: true });
for (const f of fs.readdirSync(seedDir)) if (/__.+\.json$/.test(f)) fs.rmSync(path.join(seedDir, f));
const withFiles = (ws, sub) => ws.map(({ data, ...w }) => {
  if (w.op === "delete") return w;
  const fp = path.join(sub, `${w.collection.replace(/\//g, "_")}__${w.doc_id}.json`);
  fs.writeFileSync(fp, JSON.stringify(data, null, 1));
  return { ...w, file_path: fp };
});
const batch = withFiles(writes, seedDir);
fs.writeFileSync(path.join(seedDir, "batch.json"), JSON.stringify({ page: name, built_at: nowIso, capabilities, writes: batch }, null, 1));
fs.writeFileSync(path.join(dir, "seed.json"), JSON.stringify({ page: name, built_at: nowIso, capabilities, writes }, null, 1));
if (writes.length > 50) console.warn(`warning: ${writes.length} writes, more than one ArtifactData batch (50)`);

let msg = `built ${path.relative(process.cwd(), dir) || "."}: page.html (${(html.length / 1024).toFixed(1)} KiB), artifact.html, seed/ (${writes.length} docs)`;
if (updateWrites) {
  const upDir = path.join(seedDir, "update");
  fs.rmSync(upDir, { recursive: true, force: true });
  fs.mkdirSync(upDir, { recursive: true });
  const ups = withFiles(updateWrites, upDir);
  fs.writeFileSync(path.join(seedDir, "update.json"), JSON.stringify({ page: name, built_at: nowIso, notes: updateWrites.notes, writes: ups }, null, 1));
  msg += `; update: ${ups.length} write(s) in seed/update.json` + (ups.length ? " (" + ups.map((w) => w.op + " " + w.collection + "/" + w.doc_id).join(", ") + ")" : "");
  if (ups.length > 50) console.warn("warning: update has more than 50 writes; split it into several batches");
}
console.log(msg);
