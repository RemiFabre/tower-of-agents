#!/usr/bin/env node


import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = parseArgs(process.argv.slice(2));
const PORT = Number(args.port || process.env.LP_PORT || 8790);
const DATA = path.resolve(ROOT, args.data || process.env.LP_DATA || "local/data");
const LOGS = path.resolve(ROOT, args.logs || process.env.LP_LOGS || "local/logs");
const IDIOMORPH_CDN = "https://unpkg.com/idiomorph@0.3.0/dist/idiomorph.min.js";
const IDIOMORPH_LOCAL = path.join(ROOT, "kit/vendor/idiomorph-0.3.0.min.js");
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(LOGS, { recursive: true });

function parseArgs(argv) {
  const out = { page: [] };
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) continue;
    const k = argv[i].slice(2), v = argv[i + 1]?.startsWith("--") ? true : argv[++i];
    if (k === "page") out.page.push(v); else out[k] = v;
  }
  return out;
}

const PAGE_DIRS = new Map(args.page.map((x) => { const i = x.indexOf("="); return [x.slice(0, i), path.resolve(x.slice(i + 1))]; }));

const SITE = args.site ? path.resolve(String(args.site).replace(/^~/, process.env.HOME)) : "";
if (SITE) fs.mkdirSync(SITE, { recursive: true });
const sitePage = (name) => !!SITE && /^[A-Za-z0-9_\-]{1,80}$/.test(name) && fs.existsSync(path.join(SITE, name, "page.json"));
const pageDir = (name) => (sitePage(name) ? path.join(SITE, name) : PAGE_DIRS.get(name) || path.join(ROOT, "pages", name));
const storeFile = (page) => (sitePage(page) ? path.join(SITE, page, "db.json") : path.join(DATA, page + ".json"));

function log(ev, fields = {}) {
  const at = Date.now();
  const file = path.join(LOGS, new Date(at).toISOString().slice(0, 10) + ".jsonl");
  fs.appendFile(file, JSON.stringify({ at, ev, ...fields }) + "\n", () => {});
  if (process.env.LP_VERBOSE) console.log(at, ev, JSON.stringify(fields).slice(0, 200));
}

const SEG = /^(?!\.\.?$)[A-Za-z0-9_\-.~:@+]{1,200}$/;
const PAGE_RE = /^[A-Za-z0-9_\-]{1,80}$/;
const stores = new Map();

function checkPath(p, wantDoc) {
  const segs = String(p || "").split("/");
  if (!segs.every((s) => SEG.test(s)) || segs.length > 16) throw httpError(400, "bad path: " + p);
  if (wantDoc !== undefined && (segs.length % 2 === 0) !== wantDoc) throw httpError(400, (wantDoc ? "not a doc path: " : "not a collection path: ") + p);
  return segs;
}
function httpError(status, message) { return Object.assign(new Error(message), { status }); }
const parentOf = (p) => p.split("/").slice(0, -1).join("/");
const idOf = (p) => p.split("/").pop();

function seedDocs(page) {
  const docs = new Map();
  const seedFile = path.join(pageDir(page), "seed.json");
  if (fs.existsSync(seedFile)) {
    const seed = JSON.parse(fs.readFileSync(seedFile, "utf8"));
    for (const w of seed.writes || []) docs.set(w.collection + "/" + w.doc_id, { data: w.data, version: 1 });
  }
  return docs;
}

function store(page) {
  if (!PAGE_RE.test(page)) throw httpError(400, "bad page: " + page);
  let s = stores.get(page);
  if (s) return s;
  const file = storeFile(page);
  let docs;
  if (fs.existsSync(file)) {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    docs = new Map(Object.entries(raw.docs || {}));
  } else docs = seedDocs(page);
  s = { docs, timer: null };
  stores.set(page, s);
  return s;
}

function persist(page) {
  const s = stores.get(page);
  clearTimeout(s.timer);

  s.timer = setTimeout(() => {
    const out = { page, saved_at: new Date().toISOString(), docs: Object.fromEntries(s.docs) };
    const file = storeFile(page);
    fs.writeFile(file + ".tmp", JSON.stringify(out, null, 1), (e) => { if (!e) fs.rename(file + ".tmp", file, () => {}); });
  }, 150);
}

const docOut = (p, d) => (d ? { id: idOf(p), data: d.data, version: d.version } : null);
function getDoc(page, p) { checkPath(p, true); return docOut(p, store(page).docs.get(p)); }
function getCol(page, p) {
  checkPath(p, false);
  const out = [];
  for (const [k, d] of store(page).docs) if (parentOf(k) === p) out.push(docOut(k, d));
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function merge(base, patch) {
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === "object" && !Array.isArray(v) && v.__delete__ === true) delete out[k];
    else if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) out[k] = merge(out[k], v);
    else out[k] = v;
  }
  return out;
}

function write(page, op, p, data, ifVersion, src) {
  checkPath(p, true);
  const s = store(page);
  const cur = s.docs.get(p);
  if (ifVersion != null && (cur?.version || 0) !== Number(ifVersion)) throw Object.assign(httpError(409, "version: " + p + " is at " + (cur?.version || 0) + ", not " + ifVersion), { current: cur?.version || 0 });
  if (op !== "remove" && (!data || typeof data !== "object" || Array.isArray(data))) throw httpError(400, "data must be an object");
  if (op === "set") s.docs.set(p, { data, version: (cur?.version || 0) + 1 });
  else if (op === "update") {
    if (!cur) throw httpError(404, "update on a missing doc: " + p);
    s.docs.set(p, { data: merge(cur.data, data), version: cur.version + 1 });
  } else if (op === "remove") s.docs.delete(p);
  const after = s.docs.get(p);
  persist(page);
  log("write", { page, op, path: p, version: after?.version ?? null, bytes: data ? JSON.stringify(data).length : 0 });
  notify(page, p);
  if (SITE && op !== "remove" && src !== "agent") wakeFor(page, p, data, src === "probe" ? "probe" : "user");
  if (SITE && /^needs\/[^/]+$/.test(p)) needsSync(page);
  return { ok: true, path: p, version: after?.version ?? null, t: Date.now() };
}

function batch(page, writes, src) {
  if (!Array.isArray(writes) || !writes.length || writes.length > 50) throw httpError(400, "writes: 1 to 50");
  const s = store(page);
  const ops = writes.map((w) => ({ op: w.op === "delete" ? "remove" : w.op, path: w.path || (w.collection + "/" + w.doc_id), data: w.data, if_version: w.if_version }));
  for (const w of ops) {
    if (!["set", "update", "remove"].includes(w.op)) throw httpError(400, "bad op " + w.op);
    checkPath(w.path, true);
    const cur = s.docs.get(w.path);
    if (w.if_version != null && (cur?.version || 0) !== Number(w.if_version)) throw Object.assign(httpError(409, "version: " + w.path + " is at " + (cur?.version || 0) + ", not " + w.if_version), { current: cur?.version || 0 });
    if (w.op === "update" && !cur) throw httpError(404, "update on a missing doc: " + w.path);
  }
  return { ok: true, results: ops.map((w) => write(page, w.op, w.path, w.data, null, src)) };
}

function reset(page) {
  const s = store(page);
  const old = [...s.docs.keys()];
  s.docs = seedDocs(page);
  persist(page);
  log("reset", { page, docs: s.docs.size });
  for (const p of new Set([...old, ...s.docs.keys()])) notify(page, p);
  return { ok: true, docs: s.docs.size };
}

function sseOpen(req, res) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    connection: "keep-alive",
    ...corsOf(res),
  });
  res.socket?.setNoDelay(true);
  res.write("retry: 1000\n\n");
  const beat = setInterval(() => res.write(": beat\n\n"), 15000);
  req.on("close", () => clearInterval(beat));
}
const sseSend = (res, obj) => res.write("data: " + JSON.stringify(obj) + "\n\n");

const watchers = new Set();
function watchMessage(page, p) {
  const isDoc = p.split("/").length % 2 === 0;
  return isDoc ? { path: p, doc: getDoc(page, p) } : { path: p, docs: getCol(page, p) };
}
function notify(page, docPath) {
  const parent = parentOf(docPath);
  for (const w of watchers) {
    if (w.page !== page) continue;
    if (w.paths.has(docPath)) sseSend(w.res, watchMessage(page, docPath));
    if (w.paths.has(parent)) sseSend(w.res, watchMessage(page, parent));
  }
}

const pageClients = new Set();
const outClients = new Set();
const lastFocus = new Map();

function toPage(page, events) {
  let delivered = 0;
  for (const c of pageClients) {
    if (page && c.page !== page) continue;
    for (const ev of events) sseSend(c.res, ev);
    delivered++;
  }
  for (const ev of events) log("bridge_in", { page: page || "*", type: ev.type, tid: ev.tid, utterance_id: ev.utterance_id, clients: delivered });
  return { ok: true, delivered, t: Date.now() };
}

function fromPage(page, ev) {
  if (ev.type === "focus") lastFocus.set(page, ev);
  for (const c of outClients) if (!c.page || c.page === page) sseSend(c.res, ev);
  log("bridge_out", { page, type: ev.type, kind: ev.kind, sid: ev.sid, name: ev.name, quote: ev.quote?.slice(0, 60) });
  return { ok: true, t: Date.now() };
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".mp4": "video/mp4", ".webm": "video/webm", ".vtt": "text/vtt", ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf",
};

function sendFile(req, res, file) {
  let st;
  try { st = fs.statSync(file); } catch { return sendJson(res, 404, { error: "not found" }); }
  if (!st.isFile()) return sendJson(res, 404, { error: "not found" });
  const type = MIME[path.extname(file).toLowerCase()] || "application/octet-stream";
  const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");

  if (range) {
    const start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) { res.writeHead(416, { "content-range": `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { "content-type": type, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${st.size}`, "accept-ranges": "bytes", "cache-control": "no-cache" });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "content-type": type, "content-length": st.size, "accept-ranges": "bytes", "cache-control": "no-cache" });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(file).pipe(res);
}

function safeJoin(base, rel) {
  const p = path.resolve(base, "." + path.sep + decodeURIComponent(rel));
  if (p !== base && !p.startsWith(base + path.sep)) throw httpError(403, "outside root");
  return p;
}

const FONTS_CSS = process.env.LP_FONTS_CSS || "https://fonts.googleapis.com";
const FONTS_FILES = process.env.LP_FONTS_FILES || "https://fonts.gstatic.com";
const FONTS_DIR = () => path.join(SITE || path.join(ROOT, "runtime"), ".fonts");

const FONT_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const fontJobs = new Map();
const escRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
async function fontGet(url, ms) {
  const r = await fetch(url, { headers: { "user-agent": FONT_UA }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error("HTTP " + r.status + " for " + url);
  return Buffer.from(await r.arrayBuffer());
}
function keepAs(file, buf) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file + ".tmp", buf); fs.renameSync(file + ".tmp", file); }
function once(key, make) { if (!fontJobs.has(key)) fontJobs.set(key, make().finally(() => fontJobs.delete(key))); return fontJobs.get(key); }

function fontFile(rel) {
  const [p0, qs] = [rel.split("?")[0], rel.includes("?") ? rel.slice(rel.indexOf("?") + 1) : ""];
  if (!/^[sl]\//.test(p0)) return Promise.reject(httpError(404, "not a font"));
  const base = safeJoin(FONTS_DIR(), qs ? p0 + "@" + crypto.createHash("sha1").update(qs).digest("hex").slice(0, 16) : p0);
  const have = qs ? [".woff2", ".woff", ".ttf", ".otf"].map((e) => base + e).find((f) => fs.existsSync(f)) : fs.existsSync(base) && base;
  if (have) return Promise.resolve(have);
  return once(base, async () => {
    const b = await fontGet(FONTS_FILES + "/" + rel, 10000);
    const head = b.subarray(0, 4).toString("latin1");
    const file = qs ? base + (head === "wOF2" ? ".woff2" : head === "wOFF" ? ".woff" : head === "OTTO" ? ".otf" : ".ttf") : base;
    keepAs(file, b); return file;
  });
}
async function fontCss(kind, query) {

  let norm = query.replace(/&amp;/g, "&"); try { norm = decodeURIComponent(norm.replace(/\+/g, "%2B")); } catch {}
  const key = crypto.createHash("sha1").update(kind + "?" + norm).digest("hex").slice(0, 24);
  const file = path.join(FONTS_DIR(), "css", key + ".css");
  if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
  return once(file, async () => {
    const css = (await fontGet(`${FONTS_CSS}/${kind}?${query}`, 3000)).toString("utf8");
    const rels = [];
    const local = css.replace(new RegExp(escRe(FONTS_FILES) + "/([sl]/[^)\"'\\s]+)", "g"), (_, rel) => { rels.push(rel); return "/fonts/" + rel; });

    Promise.allSettled(rels.map(fontFile)).then((rs) => {
      if (rs.every((r) => r.status === "fulfilled")) keepAs(file, Buffer.from(local));
      else log("fonts_partial", { query: query.slice(0, 120), failed: rs.filter((r) => r.status !== "fulfilled").length });
    });
    return local;
  });
}
async function serveFontCss(res, kind, query) {
  let css, kept = true;
  try { css = await fontCss(kind, query); } catch (e) { kept = false; css = `/* fonts not kept on this Mac yet and not reachable (${String(e.message || e).slice(0, 80)}): the page uses its fallback fonts */\n`; }
  res.writeHead(200, { "content-type": MIME[".css"], "cache-control": kept ? "no-cache" : "no-store" });
  res.end(css);
}
async function serveFontFile(req, res, rel) {
  let file;
  try { file = await fontFile(rel); } catch (e) { return sendJson(res, 504, { error: "font not kept on this Mac yet and not reachable" }); }
  return sendFile(req, res, file);
}

function localFonts(html) {
  return html
    .replace(/<link\b[^>]*\bhref=["']https:\/\/fonts\.(?:googleapis|gstatic)\.com\/?["'][^>]*>/gi, "")
    .replace(/https:\/\/fonts\.googleapis\.com\/(css2?)\?/g, "/fonts/$1?");
}

function servePage(res, name) {
  const file = path.join(pageDir(name), "page.html");
  if (!PAGE_RE.test(name) || !fs.existsSync(file)) return sendJson(res, 404, { error: "no built page " + name + " (run tools/build-page.mjs)" });
  let html = fs.readFileSync(file, "utf8");

  html = html.replace("<!--lp-local-->", `<script>window.LP_LOCAL=${JSON.stringify({ page: name })}</script>`);
  if (fs.existsSync(IDIOMORPH_LOCAL)) html = html.split(IDIOMORPH_CDN).join("/vendor/idiomorph-0.3.0.min.js");
  html = localFonts(html);
  res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
  res.end(html);
}

function indexPage(res) {
  const dir = path.join(ROOT, "pages");
  const names = [...(fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => fs.existsSync(path.join(dir, n, "page.html"))) : []), ...PAGE_DIRS.keys()];
  res.writeHead(200, { "content-type": MIME[".html"] });
  res.end(`<!doctype html><meta charset="utf-8"><title>Live pages</title><body style="font:16px system-ui;margin:40px">
<h1>Live pages</h1><ul>${names.map((n) => `<li><a href="/pages/${n}/">${n}</a></li>`).join("")}</ul></body>`);
}

const siteClients = new Set();
const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return dflt; } };
function siteEvent(ev) {
  ev = { at: new Date().toISOString(), ...ev };
  for (const c of siteClients) sseSend(c.res, ev);
  fs.appendFile(path.join(SITE, "events.jsonl"), JSON.stringify(ev) + "\n", () => {});
  log("site_event", { type: ev.type, page: ev.page });
}

const retired = (m) => !!(m && ((m.retired_at && Date.parse(m.retired_at) <= Date.now()) || (m.retire_at && Date.parse(m.retire_at) <= Date.now())));
function listSite(all) {
  const out = [];
  for (const n of fs.readdirSync(SITE)) {
    const m = readJson(path.join(SITE, n, "page.json"), null);
    if (m && (all || !retired(m))) out.push({ ...m, ...pageStatus(n, m), name: n, path: "/p/" + n + "/", ...(retired(m) ? { retired: true } : {}) });
  }
  return out.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
}

const UPDATE_MAX = 90;
const STATE_PREFIX = { needs_you: "Needs you: ", working: "Working: ", done: "Done: ", ready: "Ready: " };
const capLine = (t) => { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > UPDATE_MAX ? t.slice(0, UPDATE_MAX - 1).trimEnd() + "…" : t; };
const countWords = (t) => (String(t || "").match(/[\p{L}\p{N}][\p{L}\p{N}'’.,:\/-]*/gu) || []).length;
const sizeCache = new Map();
function pageStatus(name, m) {
  const r = { update: m.update || "", needs: m.needs === true, update_at: m.update_at || null, words: null, words_shown: null };
  try {
    const docs = store(name).docs;
    const kit = m.kind === "kit" || docs.has("meta/page");
    if (kit) {
      const meta = (docs.get("meta/page") || {}).data || {}, st = meta.state;
      const stAt = st && st.at ? Date.parse(st.at) || Number(st.at) || 0 : 0;
      if (st && st.text && (!r.update_at || stAt >= Date.parse(r.update_at))) {
        const text = String(st.text).trim();
        let pre = STATE_PREFIX[st.kind] || "";
        if (st.kind === "done" && /^\d\d?:\d\d\b/.test(text)) pre = "Done at ";
        r.update = pre && !text.toLowerCase().startsWith(pre.trim().replace(/:$/, "").toLowerCase()) ? pre + text : text;
        r.needs = st.kind === "needs_you";
        r.update_at = st.at ? new Date(stAt).toISOString() : r.update_at;
      }
      let words = 0, shown = 0;
      for (const [p, d] of docs) if (/^sections\/[^/]+$/.test(p)) { const x = (d && d.data) || {}; const w = countWords(x.title) + countWords(plainText(x.html)); words += w; if (x.fold !== true) shown += w; }
      r.words = words; r.words_shown = shown;
    } else {
      const file = path.join(SITE, name, "index.html");
      const key = (m.version || 0) + ":" + (fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0);
      let c = sizeCache.get(name);
      if (!c || c.key !== key) {
        const html = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
        const open = html.replace(/<details\b(?![^>]*\sopen\b)[^>]*>([\s\S]*?)<\/details>/gi, (all, inner) => { const sm = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(inner); return sm ? " " + sm[1] + " " : " "; });
        c = { key, words: countWords(plainText(html)), words_shown: countWords(plainText(open)) };
        sizeCache.set(name, c);
      }
      r.words = c.words; r.words_shown = c.words_shown;
    }
    if (r.needs) {
      const ans = answeredAt(name, [m.owner, ((docs.get("meta/page") || {}).data || {}).owner], m.replaces || []);
      if (ans > (r.update_at ? Date.parse(r.update_at) || 0 : 0)) { r.needs = false; r.answered_at = new Date(ans).toISOString(); r.update_agent = r.update; r.update = "Answered at " + clock(ans) + "; the agent is on it"; }
    }
  } catch (e) { log("page_status_error", { page: name, error: String(e.message || e) }); }
  r.update = capLine(r.update);
  const open = needsOf(name).filter((x) => x.done !== true);
  r.needs_open = open.length; r.needs_first = open.length ? capLine(open[0].text) : null;
  return r;
}

const DELIVERIES = process.env.LP_DELIVERIES || path.join(process.env.HOME, "tower-of-agents/secretary/runtime/secretary/dictation_deliveries.log");
const TOWER_STATE = process.env.LP_TOWER_STATE || path.join(process.env.HOME, "tower-of-agents/tower/state");
const dictatedTo = new Map();
let delivPos = 0;
function readDeliveries() {
  try {
    const size = fs.statSync(DELIVERIES).size;
    if (size < delivPos) delivPos = 0;
    if (size === delivPos) return;
    const start = delivPos === 0 ? Math.max(0, size - 400000) : delivPos;
    const buf = Buffer.alloc(size - start), fd = fs.openSync(DELIVERIES, "r");
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const text = buf.toString("utf8"), end = text.lastIndexOf("\n") + 1;
    delivPos = start + Buffer.byteLength(text.slice(0, end));
    for (const line of text.slice(0, end).split("\n")) {
      const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) deliver_dictation: \S+ -> ([A-Za-z0-9_.\-]+) \(.*\bdelivered\b/.exec(line);
      if (m) { const t = new Date(m[1] + "T" + m[2]).getTime(); if (t > (dictatedTo.get(m[3]) || 0)) dictatedTo.set(m[3], t); }
    }
  } catch (e) {}
}
let chains = { at: 0, known: {}, links: {} };
function ownerNames(owners) {
  if (Date.now() - chains.at > 30000) chains = { at: Date.now(), known: readJson(path.join(TOWER_STATE, "known.json"), {}), links: (readJson(path.join(TOWER_STATE, "successions.json"), {}) || {}).links || {} };
  const out = new Set(owners.filter(Boolean));
  let sids = Object.keys(chains.known).filter((sid) => chains.known[sid] && out.has(chains.known[sid].name));
  for (let i = 0; i < 20 && sids.length; i++) {
    const next = [];
    for (const sid of sids) { const l = chains.links[sid]; if (l && l.new) { next.push(l.new); const n = chains.known[l.new] && chains.known[l.new].name; if (n) out.add(n); } }
    sids = next;
  }
  return [...out];
}

const ROOM = process.env.LP_ROOM || path.join(process.env.HOME, "tower-of-agents/state/room");
let room = { key: "", byOwner: new Map(), byPage: new Map() };
function readRoom() {
  try {
    const mf = path.join(ROOM, "marks.json"), itf = path.join(ROOM, "items.json");
    const key = fs.statSync(mf).mtimeMs + ":" + fs.statSync(itf).mtimeMs;
    if (key === room.key) return;
    const marks = readJson(mf, {}) || {}, items = readJson(itf, {}) || {};
    const byOwner = new Map(), byPage = new Map(), later = (map, k, t) => { if (k && t > (map.get(k) || 0)) map.set(k, t); };
    for (const [id, mk] of Object.entries(marks)) {
      if (!mk || !(mk.verdict || String(mk.comment || "").trim())) continue;
      const t = Date.parse(mk.updated_at) || 0, it = items[id] || {};
      if (!t) continue;
      if (it.page) later(byPage, String(it.page).replace(/\/+$/, ""), t);
      else later(byOwner, it.owner_session || String(it.owner || "").split(/\s/)[0], t);
    }
    room = { key, byOwner, byPage };
  } catch (e) {}
}
function answeredAt(name, owners, urls) {
  let t = 0;
  try { t = fs.statSync(path.join(SITE, name, "inbox.jsonl")).mtimeMs; } catch (e) {}
  for (const n of ownerNames(owners)) t = Math.max(t, dictatedTo.get(n) || 0, room.byOwner.get(n) || 0);
  const mine = new Set((urls || []).map((u) => String(u).replace(/\/+$/, "")));
  for (const [k, v] of room.byPage) if (mine.has(k) || k.endsWith("/p/" + name)) t = Math.max(t, v);
  return t;
}
const clock = (ms) => { const d = new Date(ms); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
if (SITE) { readDeliveries(); readRoom(); setInterval(() => { readDeliveries(); readRoom(); }, 2000).unref(); }

function setState(name, b) {
  if (!sitePage(name)) throw httpError(404, "no page " + name);
  const file = path.join(SITE, name, "page.json"), m = readJson(file, {});
  m.update = capLine(b.update);
  m.needs = b.needs === true;
  m.update_at = new Date().toISOString();
  fs.writeFileSync(file + ".tmp", JSON.stringify(m, null, 1));
  fs.renameSync(file + ".tmp", file);
  const st = pageStatus(name, m);
  siteEvent({ type: "state", page: name, path: "/p/" + name + "/", owner: m.owner || "", title: m.title || name, update: st.update, needs: st.needs });
  return { ok: true, page: name, ...st };
}

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", hellip: "…", ndash: "–", mdash: "—", middot: "·", deg: "°" };
function plainText(html) {
  return String(html || "")
    .replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENT[e.toLowerCase()] ?? m))
    .replace(/\s+/g, " ").trim();
}
function idChunks(html) {
  html = String(html || "").replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
  const out = [], re = /<[a-zA-Z][^>]*?\sid\s*=\s*["']([^"']+)["'][^>]*>/g;
  let last = 0, sid = null, m;
  while ((m = re.exec(html))) { out.push({ sid, html: html.slice(last, m.index) }); sid = m[1]; last = m.index; }
  out.push({ sid, html: html.slice(last) });
  return out.map((c) => ({ sid: c.sid, text: plainText(c.html) })).filter((c) => c.text);
}

function foldText(text) {
  let f = "";
  const at = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i].normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
    for (let k = 0; k < c.length; k++) { f += c[k]; at.push(i); }
  }
  return { f, at };
}
const foldWord = (w) => w.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const isoAt = (v) => (v == null || v === "" ? null : typeof v === "number" ? new Date(v).toISOString() : String(v));
function siteSearch(query, limit = 60) {
  const words = foldWord(String(query || "")).split(/\s+/).filter(Boolean);
  if (!SITE || !words.length || words.join("").length < 2) return [];
  const hits = [];
  for (const name of fs.readdirSync(SITE)) {
    const m = sitePage(name) && readJson(path.join(SITE, name, "page.json"), null);
    if (!m) continue;
    const places = [];
    const add = (where, sid, text, at) => { text = String(text || "").replace(/\s+/g, " ").trim(); if (text) places.push({ where, sid: sid || null, text, at: isoAt(at) }); };
    const docs = store(name).docs;
    const kit = m.kind === "kit" || [...docs.keys()].some((k) => k.startsWith("sections/"));
    add("title", null, m.title, m.updated_at);
    for (const [p, d] of docs) {
      const x = (d && d.data) || {};
      let r;
      if (p.startsWith("data/users/")) continue;
      if ((r = /^sections\/([^/]+)$/.exec(p))) add("section", r[1], (x.title || "") + " · " + plainText(x.html), x.updated_at || x.written_at);
      else if ((r = /^threads\/([^/]+)\/msgs\/[^/]+$/.exec(p))) {
        const th = docs.get("threads/" + r[1]);
        add("comment", th && th.data && th.data.anchor && th.data.anchor.sid, x.text || plainText(x.html), x.at);
      } else if ((r = /^threads\/([^/]+)$/.exec(p))) add("comment", x.anchor && x.anchor.sid, [x.title, x.summary].filter(Boolean).join(" · "), x.updated_at);
      else if (p.startsWith("fields/")) add("box", x.sid || x.key, x.text, x.at);
      else if (p === "meta/page") add("page", null, [x.subtitle, x.state && x.state.text].filter(Boolean).join(" · "), x.state && x.state.at);
      else if (!kit) add("data", null, JSON.stringify(x).replace(/"[A-Za-z_]+":/g, " ").replace(/[{}\[\]",]/g, " "), x.updated_at || x.at);
    }
    if (!kit) {
      const file = path.join(SITE, name, "index.html");
      if (fs.existsSync(file)) for (const c of idChunks(fs.readFileSync(file, "utf8"))) add("page", c.sid, c.text, m.updated_at);
    }
    const found = [];
    for (const pl of places) {
      const { f, at } = foldText(pl.text);
      if (!words.every((w) => f.includes(w))) continue;
      let n = 0;
      for (const w of words) for (let i = f.indexOf(w); i >= 0; i = f.indexOf(w, i + w.length)) n++;
      const i0 = at[f.indexOf(words[0])];
      const from = Math.max(0, i0 - 80), to = Math.min(pl.text.length, i0 + 110);
      const snippet = (from > 0 ? "…" : "") + pl.text.slice(from, to).trim() + (to < pl.text.length ? "…" : "");
      found.push({ ...pl, n, snippet });
    }
    found.sort((a, b) => (a.where === "title") - (b.where === "title") || b.n - a.n);
    for (const h of found.slice(0, 5)) {
      const hash = h.sid ? "#" + encodeURIComponent(h.sid) : "";
      hits.push({ page: name, title: m.title || name, owner: m.owner || "", where: h.where, sid: h.sid, path: "/p/" + name + "/" + hash, url: "http://127.0.0.1:" + PORT + "/p/" + name + "/" + hash,
        snippet: h.snippet, n: h.n, at: h.at || m.updated_at || null, replaces: m.replaces || [] });
    }
  }
  return hits.sort((a, b) => b.n - a.n || String(b.at || "").localeCompare(String(a.at || ""))).slice(0, Math.max(1, Math.min(200, limit)));
}

function published(name, b) {
  if (!sitePage(name)) throw httpError(404, "no page " + name);
  const m = readJson(path.join(SITE, name, "page.json"), {});
  let label = b.label || m.label || "";
  const open = needsOf(name).filter((x) => x.done !== true);
  if (open.length && !/^important:/i.test(label)) { label = "Important: " + capLine(open[0].text); setLabel(name, label, "needs"); }
  else if (b.label && m.label_by) setLabel(name, label, null);
  siteEvent({ type: "published", page: name, path: "/p/" + name + "/", version: m.version || 1, title: m.title || name, owner: m.owner || "", label, first: m.version === 1 });
  return { ok: true, page: name, version: m.version || 1 };
}

const PROBE_UA = /HeadlessChrome|Headless|Playwright|Puppeteer|PhantomJS|Electron|^node|undici|curl|python|Go-http|axios|wget|okhttp/i;
const byOf = (req) => { const ua = String(req.headers["user-agent"] || ""); return !ua || PROBE_UA.test(ua) ? "probe" : "user"; };

const READ_STATE = /^(seen\/[^/]+|data\/users\/[^/]+\/(seen|focus|probe))$/;
const AGENT_VIEW_UA = /^(?=.*Macintosh)(?=.*Chrome\/)(?!.*(Edg|OPR)\/)|AppleWebKit\/[\d.]+ \(KHTML, like Gecko\)\s*$/;
const notHisView = (req) => byOf(req) === "probe" || req.headers["x-lp-agent"] === "1" || AGENT_VIEW_UA.test(String(req.headers["user-agent"] || ""));
const readStateLog = new Map();
function readStateRefused(page, path) {
  const k = page + " " + path;
  if (Date.now() - (readStateLog.get(k) || 0) > 60000) { readStateLog.set(k, Date.now()); log("read_state_not_user", { page, path }); }
  const cur = store(page).docs.get(path);
  return { ok: true, path, version: cur?.version ?? null, t: Date.now(), kept: false, why: "not their browser: their read marks stay their" };
}

function wake(page, b) {
  if (!sitePage(page)) throw httpError(404, "no page " + page);
  const m = readJson(path.join(SITE, page, "page.json"), {});
  const kind = b.kind || "send", t = Date.now();
  const by = b.by === "probe" ? "probe" : "user";
  const ev = { type: "wake", id: "page:" + page + "/" + kind + "/" + t, by, page, path: "/p/" + page + "/", owner: m.owner || "", title: m.title || page, kind, text: String(b.text || "").slice(0, 4000), where: b.where || null };
  fs.appendFile(path.join(SITE, page, "inbox.jsonl"), JSON.stringify({ at: new Date(t).toISOString(), ...ev }) + "\n", () => {});
  if (by === "user") receipt({ ev: "in", id: ev.id, way: "page", where: ev.title, to: ev.owner, preview: ev.text.split(/\s+/).slice(0, 12).join(" "), at: t / 1000 });
  siteEvent(ev);
  return { ok: true, id: ev.id };
}

const RECEIPTS = process.env.LP_RECEIPTS || path.join(process.env.HOME, "tower-of-agents/secretary/runtime/secretary/receipts.jsonl");
function receipt(line) { if (!SITE) return; fs.appendFile(RECEIPTS, JSON.stringify(line) + "\n", (e) => { if (e) log("receipt_error", { error: String(e.message || e) }); }); }

function recentWakes(name) {
  if (!sitePage(name)) return [];
  let lines = [];
  try { const f = path.join(SITE, name, "inbox.jsonl"), size = fs.statSync(f).size, start = Math.max(0, size - 200000), buf = Buffer.alloc(size - start), fd = fs.openSync(f, "r"); fs.readSync(fd, buf, 0, buf.length, start); fs.closeSync(fd); lines = buf.toString("utf8").split("\n"); } catch (e) { return []; }
  const out = [], since = Date.now() - 30 * 60000;
  for (const l of lines) { let w; try { w = JSON.parse(l); } catch (e) { continue; } if (!w || !w.id || w.by === "probe" || (Date.parse(w.at) || 0) < since) continue; out.push({ id: w.id, kind: w.kind, where: w.where || null, preview: String(w.text || "").split(/\s+/).slice(0, 12).join(" "), at: w.at, owner: w.owner || "" }); }
  return out.slice(-10).map((w) => ({ ...w, receipt: receiptOf(w.id) }));
}
function receiptOf(id) {
  let st = null;
  try {
    const size = fs.statSync(RECEIPTS).size, start = Math.max(0, size - 2000000), buf = Buffer.alloc(size - start), fd = fs.openSync(RECEIPTS, "r");
    fs.readSync(fd, buf, 0, buf.length, start); fs.closeSync(fd);
    for (const l of buf.toString("utf8").split("\n")) { if (!l.includes(id)) continue; let r; try { r = JSON.parse(l); } catch (e) { continue; } if (r.id !== id) continue;
      if (r.ev === "in") st = st || { id, state: "waiting", at: r.at, to: r.to };
      else if (r.ev === "seen") st = { ...(st || { id }), state: "seen", by: r.by, seen_at: r.at };
      else if (r.ev === "failed" && !(st && st.state === "seen")) st = { ...(st || { id }), state: "failed", why: r.why, failed_at: r.at }; }
  } catch (e) {}
  return st || { id, state: "unknown" };
}

function needsOf(name) {
  const out = [];
  try { for (const [p, d] of store(name).docs) { const k = /^needs\/([^/]+)$/.exec(p); if (k && d && d.data && String(d.data.text || "").trim()) out.push({ ...d.data, id: k[1] }); } } catch (e) {}
  return out.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
}
function setLabel(name, label, by) {
  const file = path.join(SITE, name, "page.json"), m = readJson(file, null);
  if (!m || (m.label === label && (m.label_by || null) === (by || null))) return m;
  m.label = label; m.label_at = new Date().toISOString(); m.label_by = by || null;
  fs.writeFileSync(file + ".tmp", JSON.stringify(m, null, 1));
  fs.renameSync(file + ".tmp", file);
  return m;
}
const ASK_KEEP_MS = 30 * 60000;
function answered(name, text) {
  const file = path.join(SITE, name, "page.json"), m = readJson(file, null);
  if (!m || m.kind !== "ask") return;
  const now = Date.now();
  m.answered_at = new Date(now).toISOString(); m.answer = text.replace(/\s+/g, " ").trim().slice(0, 300); m.retire_at = new Date(now + ASK_KEEP_MS).toISOString();
  fs.writeFileSync(file + ".tmp", JSON.stringify(m, null, 1)); fs.renameSync(file + ".tmp", file);
  const label = capLine("Done at " + clock(now) + ": " + (m.answer || "answered"));
  setLabel(name, label, "ask");
  log("ask_answered", { page: name, answer: m.answer });
  siteEvent({ type: "published", page: name, path: "/p/" + name + "/", version: m.version || 1, title: m.title || name, owner: m.owner || "", label, first: false, why: "answered", done: true });
  clearTimeout(retireTimers.get(name));
  retireTimers.set(name, setTimeout(() => { const x = readJson(file, null); if (retired(x)) { log("ask_retired", { page: name }); siteEvent({ type: "retired", page: name, path: "/p/" + name + "/" }); } }, ASK_KEEP_MS + 1000));
}
const retireTimers = new Map();
function retire(name, undo) {
  if (!sitePage(name)) throw httpError(404, "no page " + name);
  const file = path.join(SITE, name, "page.json"), m = readJson(file, {});
  if (undo) { delete m.retired_at; delete m.retire_at; } else m.retired_at = new Date().toISOString();
  fs.writeFileSync(file + ".tmp", JSON.stringify(m, null, 1)); fs.renameSync(file + ".tmp", file);
  siteEvent({ type: undo ? "published" : "retired", page: name, path: "/p/" + name + "/", version: m.version || 1, title: m.title || name, owner: m.owner || "", label: m.label || "", first: false, why: undo ? "unretired" : "retired" });
  return { ok: true, name, retired: !undo };
}
function needsSync(name) {
  if (!sitePage(name)) return;
  const m = readJson(path.join(SITE, name, "page.json"), null);
  if (!m) return;
  const items = needsOf(name), open = items.filter((x) => x.done !== true), label = String(m.label || "");
  let next = null;
  if (open.length && !/^important:/i.test(label)) next = "Important: " + capLine(open[0].text);
  else if (open.length && m.label_by === "needs" && label !== "Important: " + capLine(open[0].text)) { setLabel(name, "Important: " + capLine(open[0].text), "needs"); return; }
  else if (!open.length && /^important:/i.test(label) && (items.length || m.label_by === "needs")) {
    const last = items.filter((x) => x.done && x.done_at).sort((a, b) => String(b.done_at).localeCompare(String(a.done_at)))[0];
    next = last ? capLine("Done at " + clock(Date.parse(last.done_at) || Date.now()) + ": " + last.text) : "Nothing waits on you now";
  }
  if (!next) return;
  setLabel(name, next, "needs");
  log("needs_label", { page: name, label: next, open: open.length });
  siteEvent({ type: "published", page: name, path: "/p/" + name + "/", version: m.version || 1, title: m.title || name, owner: m.owner || "", label: next, first: false, why: "needs", ...(open.length ? {} : { done: true }) });
}
const wakeTimers = new Map();
function wakeFor(page, p, data, by) {
  if (!sitePage(page)) return;
  const need = /^needs\/([^/]+)$/.exec(p);
  if (need && data && data.done_by === "user" && typeof data.done === "boolean") return wake(page, { kind: "needs", by, text: (data.done ? "Ticked: " : "Unticked: ") + String(data.text || need[1]), where: "box " + need[1] });
  const thread = /^threads\/([^/]+)\/msgs\/[^/]+$/.exec(p);
  if (thread && data && data.who === "user" && data.state === "final") return wake(page, { kind: "thread", by, text: data.text || "", where: { tid: thread[1] } });
  if (/^fields\/[^/]+$/.test(p) && data && typeof data.text === "string") {

    clearTimeout(wakeTimers.get(page + p));
    wakeTimers.set(page + p, setTimeout(() => { try { if (sitePage(page)) wake(page, { kind: "field", by, text: data.text, where: { field: p.slice(7), sid: data.sid || null } }); } catch (e) { log("wake_error", { page, error: String(e.message || e) }); } }, 20000));
  }
}
const SKELETON_HEAD = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>:root{color-scheme:light;box-sizing:border-box;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}body{margin:0;font:14px -apple-system,BlinkMacSystemFont,sans-serif;background:#fff;color:#000}img{max-width:100%}[hidden]{display:none!important}</style></head><body>';
function serveSitePage(res, name) {
  if (!sitePage(name)) return sendJson(res, 404, { error: "no page " + name });
  let html;
  try { html = fs.readFileSync(path.join(SITE, name, "index.html"), "utf8"); } catch { return sendJson(res, 404, { error: "no index.html for " + name }); }
  const kit = html.includes("<!--lp-local-->");
  if (kit) html = html.replace("<!--lp-local-->", `<script>window.LP_LOCAL=${JSON.stringify({ page: name, site: true })}</script>`);
  if (fs.existsSync(IDIOMORPH_LOCAL)) html = html.split(IDIOMORPH_CDN).join("/vendor/idiomorph-0.3.0.min.js");
  html = localFonts(html);

  if (!/<html[\s>]/i.test(html)) html = SKELETON_HEAD + html + "</body></html>";
  const m = readJson(path.join(SITE, name, "page.json"), {});

  const stamp = siteJsStamp();
  const boot = `<script type="application/json" id="lp-site-stamp">${JSON.stringify(stamp)}</script><script src="/kit/site.js" data-page="${name}" data-version="${Number(m.version) || 1}" data-sitejs="${stamp}"${kit ? ' data-kit="1"' : ""}${m.archived && m.archived.n ? ` data-archived="${Number(m.archived.n) || 0}"` : ""}></script>`;
  const icons = iconLinks(name, m, html);
  html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (h) => h + icons + boot) : icons + boot + html;
  res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
  res.end(html);
}
const oldSiteJs = new Map();

const openViews = new Map();
const mediaCount = new Map();
function mediaOf(name) {
  const f = [path.join(SITE, name, "index.html")].find((x) => fs.existsSync(x));
  if (!f) return 0;
  const mt = fs.statSync(f).mtimeMs, c = mediaCount.get(name);
  if (c && c.mtime === mt) return c.n;
  const h = fs.readFileSync(f, "utf8"), n = (h.match(/<(audio|video)\b|data-lp-play=|\sdata-src=["'][^"']+\.(mp4|m4a|mp3|wav|webm|mov)/gi) || []).length;
  mediaCount.set(name, { mtime: mt, n });
  return n;
}

const mediaKinds = new Map();
function boxes(b, s, e, f) {
  while (s + 8 <= e) {
    let n = b.readUInt32BE(s), h = 8;
    const t = b.toString("latin1", s + 4, s + 8);
    if (n === 1 && s + 16 <= e) { n = Number(b.readBigUInt64BE(s + 8)); h = 16; } else if (n === 0) n = e - s;
    if (n < h || s + n > e) return;
    f(t, s + h, s + n);
    s += n;
  }
}
function mp4Tracks(file) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size, hd = Buffer.alloc(16);
    for (let off = 0; off + 8 <= size; ) {
      fs.readSync(fd, hd, 0, 16, off);
      let n = hd.readUInt32BE(0), hl = 8;
      if (n === 1) { n = Number(hd.readBigUInt64BE(8)); hl = 16; } else if (n === 0) n = size - off;
      if (n < hl) return null;
      if (hd.toString("latin1", 4, 8) === "moov") {
        if (n > 64e6) return null;
        const b = Buffer.alloc(n - hl);
        fs.readSync(fd, b, 0, b.length, off + hl);
        const out = [];
        boxes(b, 0, b.length, (t1, s1, e1) => {
          if (t1 !== "trak") return;
          const tr = { kind: "", w: 0, h: 0 };
          boxes(b, s1, e1, (t2, s2, e2) => {
            if (t2 === "tkhd" && e2 - s2 >= 52) {
              tr.w = Math.round(b.readUInt32BE(e2 - 8) / 65536); tr.h = Math.round(b.readUInt32BE(e2 - 4) / 65536);
              if (b.readInt32BE(e2 - 44) === 0 && b.readInt32BE(e2 - 40) !== 0) [tr.w, tr.h] = [tr.h, tr.w];
            }
            if (t2 === "mdia") boxes(b, s2, e2, (t3, s3, e3) => { if (t3 === "hdlr" && e3 - s3 >= 12) tr.kind = b.toString("latin1", s3 + 8, s3 + 12); });
          });
          out.push(tr);
        });
        return out;
      }
      off += n;
    }
    return null;
  } finally { fs.closeSync(fd); }
}
function mediaKind(file) {
  let st;
  try { st = fs.statSync(file); } catch (e) { return { kind: "missing" }; }
  const c = mediaKinds.get(file);
  if (c && c.mt === st.mtimeMs && c.size === st.size) return c.r;
  let r = null;
  if (/\.(mp4|m4v|m4a|mov|3gp)$/i.test(file)) {
    try { const tr = mp4Tracks(file); if (tr) { const v = tr.find((x) => x.kind === "vide" && x.w > 0); r = v ? { kind: "video", w: v.w, h: v.h } : { kind: "audio" }; } } catch (e) {}
  } else if (/\.(webm|mkv|ogv)$/i.test(file)) r = { kind: "video" };
  else if (/\.(mp3|wav|aac|ogg|oga|opus|flac)$/i.test(file)) r = { kind: "audio" };
  r = r || { kind: "unknown" };
  mediaKinds.set(file, { mt: st.mtimeMs, size: st.size, r });
  return r;
}
function mediaKindsOf(name, srcs) {
  const out = {};
  for (const s of srcs.slice(0, 400)) {
    try {
      const m = /^\/p\/([^/]+)\/(.+)$/.exec(new URL(s, "http://h/p/" + encodeURIComponent(name) + "/").pathname);
      const page = m && decodeURIComponent(m[1]);
      if (page && sitePage(page)) out[s] = mediaKind(safeJoin(path.join(SITE, page), m[2]));
    } catch (e) {}
  }
  return out;
}

const FFMPEG = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((f) => fs.existsSync(f)) || "ffmpeg";
let posterRuns = 0;
const posterWait = [];
async function posterFile(file) {
  const st = fs.statSync(file), out = path.join(SITE, ".posters", crypto.createHash("sha1").update(file + "|" + st.mtimeMs + "|" + st.size).digest("hex").slice(0, 24) + ".jpg");
  if (fs.existsSync(out)) return out;
  return once(out, async () => {
    if (posterRuns >= 2) await new Promise((r) => posterWait.push(r)); else posterRuns++;
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const tmp = out + ".tmp.jpg";
      const take = (ss) => new Promise((ok, no) => execFile(FFMPEG, ["-v", "error", "-nostdin", "-y", "-threads", "2", "-ss", ss, "-i", file, "-map", "0:v:0", "-frames:v", "1", "-vf", "thumbnail=40,scale='min(960,iw)':-2", "-q:v", "4", tmp], { timeout: 20000 }, (e) => (e || !fs.existsSync(tmp) || !fs.statSync(tmp).size ? no(e || new Error("no frame")) : ok())));
      await take("0.5").catch(() => take("0"));
      fs.renameSync(tmp, out);
      return out;
    } finally { const next = posterWait.shift(); if (next) next(); else posterRuns--; }
  });
}
async function servePoster(req, res, name, src) {
  try {
    const m = /^\/p\/([^/]+)\/(.+)$/.exec(new URL(src, "http://h/p/" + encodeURIComponent(name) + "/").pathname), page = m && decodeURIComponent(m[1]);
    const file = page && sitePage(page) && safeJoin(path.join(SITE, page), m[2]);
    if (!file || mediaKind(file).kind !== "video") return sendJson(res, 404, { error: "no video " + src });
    return sendFile(req, res, await posterFile(file));
  } catch (e) { log("poster_error", { page: name, src: String(src).slice(0, 200), error: String(e.message || e).slice(0, 200) }); return sendJson(res, 404, { error: "no picture" }); }
}

const ICON_STYLE = "1";
const ICON_SIZES = new Set([64, 180, 192]);
const ICON_PY = ["/opt/homebrew/bin/python3.14", "/opt/homebrew/bin/python3"].find((f) => fs.existsSync(f)) || "python3";

const ICON_RULES = [
  [/night/, "🌙"],
  [/plan|brief/, "📝"],
  [/report|study|research/, "📊"],
  [/video|film/, "🎬"],
];
const plain = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
function iconSpec(name, m, html) {
  m = m || readJson(path.join(SITE, name, "page.json"), {});
  if (html === undefined) { try { html = fs.readFileSync(path.join(SITE, name, "index.html"), "utf8").slice(0, 16384); } catch { html = ""; } }
  const meta = /<meta\s+name=["']lp-icon["']\s+content=["']([^"']{1,16})["']/i.exec(html || "");
  let text = typeof m.icon === "string" && m.icon && m.icon !== "auto" ? m.icon : meta ? meta[1] : "";
  if (!text) { const words = plain(name + " " + (m.title || "")); const r = ICON_RULES.find(([re]) => re.test(words)); text = r ? r[1] : ""; }
  if (!text) text = ([...plain(m.title || name).replace(/[^a-z0-9]/g, "")][0] || "?").toUpperCase();
  text = [...text].slice(0, 8).join("");

  const hue = Math.round((iconRank(name) * 137.508 + 20) % 360);
  const colour = hsl(hue, 0.5, 0.42);
  const key = crypto.createHash("sha1").update(ICON_STYLE + "|" + text + "|" + colour).digest("hex").slice(0, 12);
  return { text, colour, key };
}
const iconRanks = { at: 0, map: new Map() };
function iconRank(name) {
  if (!iconRanks.map.has(name) || Date.now() - iconRanks.at > 60000) {
    const all = [];
    for (const n of fs.readdirSync(SITE)) { if (n.startsWith(".")) continue; const m = readJson(path.join(SITE, n, "page.json"), null); if (m) all.push([n, String(m.created_at || "")]); }
    all.sort((x, y) => (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : x[0] < y[0] ? -1 : 1));
    iconRanks.map = new Map(all.map(([n], i) => [n, i])); iconRanks.at = Date.now();
  }
  return iconRanks.map.get(name) || 0;
}
function hsl(h, s, l) {
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  return "#" + [f(0), f(8), f(4)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function iconLinks(name, m, html) {
  const own = /<link\b[^>]*\brel=["'](?:shortcut )?icon["']/i.test(html), ownTouch = /<link\b[^>]*\brel=["']apple-touch-icon/i.test(html);
  if (own && ownTouch) return "";
  const { key } = iconSpec(name, m, html.slice(0, 16384));
  const u = (s) => `/icon/${name}-${s}.png?k=${key}`;
  return (own ? "" : `<link rel="icon" type="image/png" sizes="192x192" href="${u(192)}" data-lp-icon><link rel="icon" type="image/png" sizes="64x64" href="${u(64)}" data-lp-icon>`) +
    (ownTouch ? "" : `<link rel="apple-touch-icon" sizes="180x180" href="${u(180)}" data-lp-icon>`);
}
async function iconFile(name, size) {
  const spec = iconSpec(name), base = path.join(SITE, ".icons", spec.key), out = base + "-" + size + ".png";
  if (fs.existsSync(out)) return out;

  await once(base, async () => {

    if (iconRuns >= 2) await new Promise((r) => iconWait.push(r)); else iconRuns++;
    try {
      fs.mkdirSync(path.dirname(base), { recursive: true });
      const tmp = base + ".tmp" + process.pid;
      await new Promise((ok, no) => execFile(ICON_PY, [path.join(ROOT, "tools", "page-icon.py"), spec.text, spec.colour, tmp], { timeout: 20000 }, (e, so, se) => (e ? no(new Error(String(se || e.message).trim().slice(-300))) : ok())));
      for (const s of ICON_SIZES) fs.renameSync(tmp + "-" + s + ".png", base + "-" + s + ".png");
    } finally { const next = iconWait.shift(); if (next) next(); else iconRuns--; }
  });
  return out;
}
let iconRuns = 0;
const iconWait = [];
async function serveIcon(req, res, name, size) {
  try {
    if (!sitePage(name) || !ICON_SIZES.has(size)) return sendJson(res, 404, { error: "no icon" });
    const file = await iconFile(name, size);
    res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400", "content-length": fs.statSync(file).size });
    return fs.createReadStream(file).pipe(res);
  } catch (e) { log("icon_error", { page: name, error: String(e.message || e).slice(0, 300) }); return sendJson(res, 404, { error: "no icon" }); }
}

let hygieneRunning = false;
function hygieneDaily() {
  if (!SITE || process.env.LP_NO_HYGIENE) return;
  const d = new Date();
  if (d.getHours() < 10 || hygieneRunning || fs.existsSync(path.join(SITE, ".hygiene", d.toLocaleDateString("sv-SE") + ".json"))) return;
  hygieneRunning = true;
  execFile(process.execPath, [path.join(ROOT, "tools/page-hygiene.mjs")], { env: { ...process.env, LP_SITE: SITE, LP_SERVER: "http://127.0.0.1:" + PORT }, timeout: 120000 }, (err, so) => {
    hygieneRunning = false;
    log("hygiene", { out: String(so || "").trim().slice(0, 300), ...(err ? { error: String(err.message || err).slice(0, 200) } : {}) });
  });
}
if (SITE) setInterval(hygieneDaily, 10 * 60000).unref();
function siteJsStamp() {
  if (process.env.LP_SITEJS_STAMP_FILE) { try { return fs.readFileSync(process.env.LP_SITEJS_STAMP_FILE, "utf8").trim(); } catch (e) { return ""; } }
  try { return String(Math.floor(fs.statSync(path.join(ROOT, "kit", "site.js")).mtimeMs)); } catch (e) { return ""; }
}
function siteIndex(res) {
  const list = listSite();
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  res.writeHead(200, { "content-type": MIME[".html"], "cache-control": "no-store" });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>the user's pages</title><body style="font:16px system-ui;margin:24px max(16px,env(safe-area-inset-left));max-width:44rem">
<h1 style="font-size:1.4rem">Pages</h1><ul style="padding-left:1.1rem">${list.map((x) => `<li style="margin:.4rem 0"><a href="${x.path}">${esc(x.title || x.name)}</a> <small style="color:#666">${esc((x.updated_at || "").slice(0, 16).replace("T", " "))}${x.owner ? " · " + esc(x.owner) : ""}</small></li>`).join("")}</ul></body>`);
}

const TOWER_PORT = Number(process.env.TOWER_PORT || 7788);
const HOME_NET = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/;
const LOOPBACK = /^(127\.0\.0\.1|localhost)$/;
function hostOk(host) {
  const m = /^([A-Za-z0-9.\-]+)(?::(\d{1,5}))?$/.exec(host);
  if (!m) return false;
  return (LOOPBACK.test(m[1]) && Number(m[2]) === PORT) || HOME_NET.test(m[1]);
}
function originOk(origin, host) {
  if (origin === "http://" + host) return true;
  const m = /^http:\/\/([A-Za-z0-9.\-]+)(?::(\d{1,5}))?$/.exec(origin);
  if (!m) return false;
  if (LOOPBACK.test(m[1])) return Number(m[2]) === PORT || Number(m[2]) === TOWER_PORT;
  return HOME_NET.test(m[1]);
}
const refusedSeen = new Map();
function otherSite(req, res, p) {
  const host = String(req.headers.host || ""), origin = String(req.headers.origin || "");
  const sfs = String(req.headers["sec-fetch-site"] || ""), mode = String(req.headers["sec-fetch-mode"] || "");
  let why = "";
  if (!hostOk(host)) why = "unknown host";
  else if (origin && !originOk(origin, host)) why = "other website";
  else if (sfs === "cross-site" && !origin && !(/^(nested-)?navigate$/.test(mode) && (req.method === "GET" || req.method === "HEAD"))) why = "other website";
  if (!why) { res.corsOrigin = origin || ""; return false; }
  const k = why + "|" + origin + "|" + p, r = refusedSeen.get(k) || { at: 0, n: 0 };
  r.n++;
  if (Date.now() - r.at > 60000) {
    log("refused_other_site", { why, method: req.method, path: p.slice(0, 120), origin: origin.slice(0, 120), host: host.slice(0, 120), fetch_site: sfs, fetch_mode: mode, times: r.n, ua: String(req.headers["user-agent"] || "").slice(0, 120) });
    r.at = Date.now(); r.n = 0;
  }
  refusedSeen.set(k, r);
  if (refusedSeen.size > 500) refusedSeen.clear();
  res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end("forbidden: " + why + "\n");
  return true;
}
const corsOf = (res) => (res.corsOrigin ? { "access-control-allow-origin": res.corsOrigin, vary: "Origin" } : {});

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "content-type": MIME[".json"], "cache-control": "no-store", ...corsOf(res) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > 2e6) reject(httpError(413, "body too large")); else chunks.push(c); });
    req.on("end", () => {
      const t = Buffer.concat(chunks).toString("utf8");
      try { resolve(t ? JSON.parse(t) : {}); } catch { reject(httpError(400, "bad JSON")); }
    });
    req.on("error", reject);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  const q = url.searchParams;
  const p = url.pathname;
  if (otherSite(req, res, p)) return;
  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...corsOf(res), "access-control-allow-methods": "GET,POST,OPTIONS", "access-control-allow-headers": "content-type" });
    return res.end();
  }

  if (p === "/db/doc" && req.method === "GET") {
    const d = getDoc(q.get("page") || "demo", q.get("path"));
    return d ? sendJson(res, 200, d) : sendJson(res, 404, null);
  }
  if (p === "/db/col" && req.method === "GET") return sendJson(res, 200, getCol(q.get("page") || "demo", q.get("path")));
  const op = { "/db/set": "set", "/db/update": "update", "/db/remove": "remove" }[p];
  if (op && req.method === "POST") {
    const b = await readBody(req);
    if (READ_STATE.test(String(b.path || "")) && b.src !== "agent" && notHisView(req)) return sendJson(res, 200, readStateRefused(b.page || q.get("page") || "demo", String(b.path)));
    return sendJson(res, 200, write(b.page || q.get("page") || "demo", op, b.path, b.data, b.if_version, b.src === "agent" ? "agent" : byOf(req)));
  }
  if (p === "/db/batch" && req.method === "POST") {
    const b = await readBody(req);
    if (Array.isArray(b.writes) && b.src !== "agent" && notHisView(req)) {
      const keep = b.writes.filter((w) => !READ_STATE.test(String(w.path || (w.collection + "/" + w.doc_id))));
      if (!keep.length) return sendJson(res, 200, { ok: true, results: [], kept: false, why: "not their browser: their read marks stay their" });
      b.writes = keep;
    }
    return sendJson(res, 200, batch(b.page || q.get("page") || "demo", b.writes, b.src === "agent" ? "agent" : byOf(req)));
  }
  if (p === "/db/reset" && req.method === "POST") {
    const b = await readBody(req);
    return sendJson(res, 200, reset(b.page || q.get("page") || "demo"));
  }
  if (p === "/db/watch" && req.method === "GET") {
    const page = q.get("page") || "demo";
    const paths = new Set((q.get("paths") || "").split(",").filter(Boolean));
    for (const x of paths) checkPath(x);
    store(page);
    sseOpen(req, res);
    const w = { page, paths, res };
    watchers.add(w);
    for (const x of paths) sseSend(res, watchMessage(page, x));
    req.on("close", () => watchers.delete(w));
    return;
  }

  if (p === "/bridge/sse" && req.method === "GET") {
    sseOpen(req, res);
    const c = { page: q.get("page") || "demo", res };
    pageClients.add(c);
    log("bridge_page_open", { page: c.page, clients: pageClients.size });
    req.on("close", () => pageClients.delete(c));
    return;
  }
  if (p === "/bridge/out-sse" && req.method === "GET") {
    sseOpen(req, res);
    const c = { page: q.get("page") || "", res };
    outClients.add(c);
    req.on("close", () => outClients.delete(c));
    return;
  }
  if (p === "/bridge/to-page" && req.method === "POST") {
    const b = await readBody(req);
    const page = q.get("page") || (Array.isArray(b) ? "" : b.page) || "";
    const raw = Array.isArray(b) ? b : Array.isArray(b.events) ? b.events : [b];
    const events = raw.map(({ page: _drop, ...ev }) => ev).filter((ev) => ev.type);
    return sendJson(res, 200, toPage(page, events));
  }
  if (p === "/bridge/from-page" && req.method === "POST") {
    const b = await readBody(req);
    return sendJson(res, 200, fromPage(b.page || q.get("page") || "demo", b));
  }
  if (p === "/bridge/focus" && req.method === "GET") {
    const f = lastFocus.get(q.get("page") || "demo");
    return f ? sendJson(res, 200, f) : sendJson(res, 404, null);
  }

  if (SITE) {
    if (p === "/api/pages" && req.method === "GET") return sendJson(res, 200, listSite(q.get("all") === "1"));
    if (p === "/api/open" && req.method === "GET") { const within = (Number(q.get("within")) || 120) * 1000; return sendJson(res, 200, [...openViews].filter(([, v]) => Date.now() - v.at <= within).map(([page, v]) => ({ page, at: new Date(v.at).toISOString(), ago_s: Math.round((Date.now() - v.at) / 1000), media: mediaOf(page), ua: v.ua }))); }
    if (p === "/api/media-kinds" && req.method === "GET") { const name = q.get("page") || ""; if (!sitePage(name)) return sendJson(res, 404, null); return sendJson(res, 200, mediaKindsOf(name, q.getAll("src"))); }
    if (p === "/api/poster" && req.method === "GET") return servePoster(req, res, q.get("page") || "", q.get("src") || "");
    if (p === "/api/retire" && req.method === "POST") { const b = await readBody(req); return sendJson(res, 200, retire(b.name, b.undo === true)); }
    if (p === "/api/state" && req.method === "POST") { const b = await readBody(req); return sendJson(res, 200, setState(b.name, b)); }
    if (p === "/api/search" && req.method === "GET") return sendJson(res, 200, siteSearch(q.get("q") || "", Number(q.get("limit")) || 60));
    const pm = /^\/api\/pages\/([^/]+)$/.exec(p);
    if (pm && req.method === "GET") { if (!sitePage(pm[1])) return sendJson(res, 404, null); const m = readJson(path.join(SITE, pm[1], "page.json"), {}); const out = { ...m, ...pageStatus(pm[1], m), name: pm[1], path: "/p/" + pm[1] + "/" };

      if (q.get("sj") === "2") out.site_js = siteJsStamp();
      if (/\/p\//.test(String(req.headers.referer || "")) && !notHisView(req)) openViews.set(pm[1], { at: Date.now(), ua: String(req.headers["user-agent"] || "").slice(0, 160) });

      if (!q.get("sj") && /\/p\//.test(String(req.headers.referer || ""))) { out.version = (Number(m.version) || 1) + 1; if (Date.now() - (oldSiteJs.get(pm[1]) || 0) > 60000) { oldSiteJs.set(pm[1], Date.now()); log("old_sitejs", { page: pm[1] }); } }
      return sendJson(res, 200, out); }
    if (p === "/api/events" && req.method === "GET") {
      sseOpen(req, res);
      const c = { res };
      siteClients.add(c);
      req.on("close", () => siteClients.delete(c));
      return;
    }
    if (p === "/api/published" && req.method === "POST") { const b = await readBody(req); return sendJson(res, 200, published(b.name, b)); }
    if (p === "/api/wake" && req.method === "POST") {
      const b = await readBody(req), r = wake(b.page, { ...b, by: byOf(req) });
      if (b.kind === "answer" && byOf(req) !== "probe") answered(b.page, String(b.text || ""));
      return sendJson(res, 200, r);
    }
    if (p === "/api/receipts" && req.method === "GET") {
      if (q.get("page")) return sendJson(res, 200, recentWakes(q.get("page")));
      return sendJson(res, 200, (q.get("ids") || "").split(",").filter((x) => /^page:/.test(x)).slice(0, 50).map(receiptOf));
    }
    if (p === "/" || p === "/p" || p === "/p/") return siteIndex(res);
    let sm = /^\/p\/([^/]+)$/.exec(p);
    if (sm) { res.writeHead(301, { location: p + "/" }); return res.end(); }
    sm = /^\/p\/([^/]+)\/(?:index\.html)?$/.exec(p);
    if (sm) return serveSitePage(res, sm[1]);
    sm = /^\/api\/icon\/([A-Za-z0-9_\-]{1,80})$/.exec(p);
    if (sm) { if (!sitePage(sm[1])) return sendJson(res, 404, { error: "no page " + sm[1] }); const m = readJson(path.join(SITE, sm[1], "page.json"), {}), sp = iconSpec(sm[1], m); return sendJson(res, 200, { ...sp, chosen: !!(m.icon && m.icon !== "auto"), url: `/icon/${sm[1]}-192.png?k=${sp.key}` }); }
    sm = /^\/icon\/([A-Za-z0-9_\-]{1,80})-(\d+)\.png$/.exec(p);
    if (sm) return serveIcon(req, res, sm[1], Number(sm[2]));
    sm = /^\/p\/([^/]+)\/(.+)$/.exec(p);
    if (sm && sitePage(sm[1]) && !/^(db|page)\.json$|^inbox\.jsonl$|(^|\/)\./.test(sm[2])) return sendFile(req, res, safeJoin(path.join(SITE, sm[1]), sm[2]));
  }

  if (p === "/health") return sendJson(res, 200, { ok: true, port: PORT, t: Date.now() });
  if (p === "/" || p === "/pages" || p === "/pages/") return indexPage(res);
  if (p.startsWith("/kit/")) return sendFile(req, res, safeJoin(path.join(ROOT, "kit"), p.slice(5)));
  if (p.startsWith("/vendor/")) return sendFile(req, res, safeJoin(path.join(ROOT, "kit/vendor"), p.slice(8)));
  if (p === "/fonts/css" || p === "/fonts/css2") return serveFontCss(res, p.slice(7), url.search.slice(1));
  if (p.startsWith("/fonts/s/") || p.startsWith("/fonts/l/")) return serveFontFile(req, res, p.slice(7) + url.search);
  let m = /^\/pages\/([^/]+)$/.exec(p);
  if (m) { res.writeHead(301, { location: p + "/" }); return res.end(); }
  m = /^\/pages\/([^/]+)\/(?:index\.html|page\.html)?$/.exec(p);
  if (m) return servePage(res, m[1]);
  m = /^\/pages\/([^/]+)\/(.+)$/.exec(p);
  if (m && PAGE_RE.test(m[1]) && !/\.json$/.test(m[2])) return sendFile(req, res, safeJoin(pageDir(m[1]), m[2]));
  return sendJson(res, 404, { error: "not found" });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message, ...(e.current != null ? { current: e.current } : {}) });
    else res.end();
    if (!e.status || e.status >= 500) console.error(e);
  });
});
server.keepAliveTimeout = 65000;
server.listen(PORT, "127.0.0.1", () => {
  console.log(`live pages server on http://127.0.0.1:${PORT}/ (data ${path.relative(ROOT, DATA)}, logs ${path.relative(ROOT, LOGS)})`);
  log("server_start", { port: PORT });
});

let stopping = false;
function flushAndExit(sig) {
  if (stopping) return;
  stopping = true;
  for (const [page, s] of stores) {
    if (!s.timer) continue;
    clearTimeout(s.timer);
    fs.writeFileSync(storeFile(page), JSON.stringify({ page, saved_at: new Date().toISOString(), docs: Object.fromEntries(s.docs) }, null, 1));
  }
  if (!SITE) process.exit(0);
  try { log("server_stop", { signal: String(sig || ""), open: [...openViews].filter(([, v]) => Date.now() - v.at < 120000).map(([p]) => p) }); } catch {}
  server.close(() => process.exit(0));
  try { server.closeIdleConnections(); } catch {}
  setTimeout(() => process.exit(0), 3000).unref();
}

if (SITE) process.on("uncaughtException", (e) => { console.error(e); log("uncaught", { error: String(e && e.stack || e).slice(0, 500) }); });
process.on("SIGINT", flushAndExit);
process.on("SIGTERM", flushAndExit);
process.on("SIGHUP", flushAndExit);
