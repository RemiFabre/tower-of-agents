#!/usr/bin/env node


import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findEl, strip, looksOver } from "./looks-over.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = process.env.LP_SITE || path.join(process.env.HOME, "tower-of-agents/state/pages-site");
const SERVER = process.env.LP_SERVER || "http://127.0.0.1:7795";
const TOWER = process.env.LP_TOWER || "http://127.0.0.1:7788";
const NAME_RE = /^[A-Za-z0-9_\-]{1,80}$/;

const argv = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith("--")) { const k = argv[i].slice(2); const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true; flags[k] = v; }
  else pos.push(argv[i]);
}
const die = (m) => { console.error("lp: " + m); process.exit(1); };
const out = (x) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));

const outExit = (x, code = 0) => new Promise((r) => process.stdout.write((typeof x === "string" ? x : JSON.stringify(x, null, 2)) + "\n", r)).then(() => process.exit(code));

async function call(method, url, body) {
  let r;
  try { r = await fetch(SERVER + url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); }
  catch (e) { die("the page server does not answer at " + SERVER + " (kit start)"); }
  const j = await r.json().catch(() => null);
  if (!r.ok) die((j && j.error) || "HTTP " + r.status);
  return j;
}

function boxText(name, key) {
  let h; try { h = fs.readFileSync(path.join(SITE, name, "index.html"), "utf8"); } catch { return null; }
  const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", hellip: "…", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", eacute: "é", egrave: "è", agrave: "à", ccedil: "ç" };
  const plain = (t) => t.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (m, d, x, n) => (d ? String.fromCodePoint(+d) : x ? String.fromCodePoint(parseInt(x, 16)) : NAMED[n] ?? m)).replace(/\r\n?/g, "\n");
  const attr = (tag, a) => { const m = new RegExp("\\s" + a + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i").exec(tag); return m ? plain(m[1] ?? m[2] ?? m[3]) : null; };
  const is = (tag) => (attr(tag, "id") || attr(tag, "name") || attr(tag, "data-key") || "").replace(/[^A-Za-z0-9_\-.~:@+]/g, "_").slice(0, 180) === key;
  for (const m of h.matchAll(/(<textarea\b[^>]*>)([\s\S]*?)<\/textarea>/gi)) if (is(m[1])) return plain(m[2]).replace(/^\n/, "");
  for (const m of h.matchAll(/<input\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) if (is(m[0])) return attr(m[0], "value") || "";
  return null;
}

async function boxData(name, p, data) {
  const key = (/^fields\/([^/]+)$/.exec(p) || [])[1], base = key && data && typeof data.text === "string" ? boxText(name, key) : null;
  if (base == null) return data;
  const cur = (((await call("GET", "/db/col?page=" + name + "&path=fields")) || []).find((d) => d && d.id === key) || {}).data;
  const their = !cur ? null : cur.by === "agent" ? cur.yours : cur.text !== base ? { text: cur.text, at: cur.at } : null;
  return { ...data, key, base, by: "agent", at: data.at || new Date().toISOString(), yours: their && their.text !== data.text ? their : null };
}
const readData = (x) => {
  if (x == null) die("data missing");
  const t = String(x).startsWith("@") ? fs.readFileSync(String(x).slice(1), "utf8") : String(x);
  try { const d = JSON.parse(t); if (!d || typeof d !== "object" || Array.isArray(d)) throw 0; return d; } catch { die("data must be a JSON object"); }
};
const ver = () => (flags["if-version"] != null ? Number(flags["if-version"]) : undefined);
function needName(n) { if (!n || !NAME_RE.test(n)) die("page name: letters, digits, - and _ (got " + n + ")"); return n; }

async function ownerName() {
  const sid = process.env.CLAUDE_CODE_SESSION_ID || "";
  if (!sid) return process.env.LP_OWNER || "";
  try {
    const d = await (await fetch(TOWER + "/api/sessions")).json();
    const s = (d.sessions || []).find((x) => x.sid === sid);
    return (s && s.name) || process.env.LP_OWNER || "";
  } catch { return process.env.LP_OWNER || ""; }
}
const titleOf = (html) => { const m = /<title>([^<]{1,200})<\/title>/i.exec(html.slice(0, 8192)); return m ? m[1].trim() : ""; };
function copy(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try { fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE); } catch { fs.copyFileSync(src, dst); }
}
function copyDir(src, dst, skip) {
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.name.startsWith(".") || (skip && skip(e.name))) continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else if (e.isFile()) copy(s, d);
  }
}
async function register(name, html, extra) {
  const dir = path.join(SITE, name);
  const metaFile = path.join(dir, "page.json");
  const old = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, "utf8")) : null;
  const now = new Date().toISOString();

  const me = await ownerName();
  const owner = (me && !(/^page-.+-answer\b/.test(me) && old && old.owner) ? me : (old && old.owner) || me) || "";

  if (typeof flags.label === "string" && /^(new|important):\s*(done\b|finished\b|nothing (waits|left)|all done\b|it's done\b)/i.test(flags.label)) {
    console.error("lp: a done notice is not news for them: published quietly (no New:/Important:)");
    flags.label = flags.label.replace(/^(new|important):\s*/i, "");
  }
  const meta = { ...(old || {}), name, title: String(flags.title || titleOf(html) || (old && old.title) || name), owner, project: process.cwd().replace(process.env.HOME, "~"),
    version: ((old && old.version) || 0) + 1, created_at: (old && old.created_at) || now, updated_at: now, label: typeof flags.label === "string" ? flags.label : "", ...extra };

  if (typeof flags.icon === "string") { if (flags.icon === "auto") delete meta.icon; else meta.icon = checkIcon(flags.icon); }

  if (typeof flags.replaces === "string") meta.replaces = [...new Set([...(old && old.replaces) || [], ...flags.replaces.split(",").map((x) => x.trim()).filter(Boolean)])];

  if (typeof flags.update === "string") {
    meta.update = flags.update.replace(/\s+/g, " ").trim(); meta.needs = flags.needs === true || flags.needs === "yes";

    const same = old && old.update_at && old.update === meta.update && old.needs === meta.needs;
    meta.update_at = same && !/^(new|important):/i.test(meta.label) ? old.update_at : now;
  }
  else if (flags.needs !== undefined) die("--needs goes with --update \"Needs you: ...\"");
  fs.writeFileSync(metaFile, JSON.stringify(meta, null, 1));
  await call("POST", "/api/published", { name, label: meta.label });
  return meta;
}

const anchorsOf = (h) => new Set([...h.matchAll(/\s(?:id|name)\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]));
const hashOf = (link) => { try { return decodeURIComponent(String(link).slice(1)); } catch { return String(link).slice(1); } };

async function seenSecs(name) { try { const r = await fetch(SERVER + "/db/doc?page=" + name + "&path=" + encodeURIComponent("seen/user")); return r.ok ? (((await r.json()) || {}).data || {}).secs || {} : {}; } catch { return {}; } }
async function openBoxLinks(name) {
  try {
    const r = await fetch(SERVER + "/db/col?page=" + name + "&path=needs"), l = r.ok ? await r.json() : [];
    return new Map((l || []).filter((d) => d && d.data && d.data.text && d.data.done !== true && typeof d.data.link === "string" && d.data.link.startsWith("#")).map((d) => [hashOf(d.data.link), d]));
  } catch { return new Map(); }
}
async function deadBoxes(name, html) {
  const ids = anchorsOf(html);
  const l = ((await call("GET", "/db/col?page=" + name + "&path=needs").catch(() => null)) || []).filter((d) => d && d.data && d.data.text && d.data.done !== true);
  return l.filter((d) => typeof d.data.link === "string" && d.data.link.startsWith("#") && !ids.has(hashOf(d.data.link)));
}

function noDark(h) {
  if (h.includes("<!--lp-local-->")) return false;
  if (/<meta[^>]+name=["']lp-dark["'][^>]+content=["']off/i.test(h)) return false;
  if (/prefers-color-scheme\s*:\s*dark/i.test(h)) return false;
  if (/color-scheme\s*:\s*(?:only\s+)?dark\b|<meta[^>]+name=["']color-scheme["'][^>]+content=["'][^"']*dark/i.test(h)) return false;
  const css = [...h.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n") + "\n" + [...h.matchAll(/<(?:html|body)\b[^>]*style=["']([^"']*)/gi)].map((m) => "body{" + m[1] + "}").join("\n");
  const vars = {};
  for (const m of css.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)) if (!(m[1] in vars)) vars[m[1]] = m[2].trim();
  const val = (v, d = 0) => { v = v.trim(); const r = v.match(/var\(\s*(--[\w-]+)/); return r && d < 5 && vars[r[1]] ? val(vars[r[1]], d + 1) : v; };
  const lum = (c) => {
    let m = c.match(/#([0-9a-f]{3,8})\b/i);
    if (m) { let x = m[1]; if (x.length <= 4) x = [...x.slice(0, 3)].map((d) => d + d).join(""); const [r, g, b] = [0, 2, 4].map((i) => parseInt(x.slice(i, i + 2), 16)); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; }
    m = c.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
    if (m) return (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255;
    if (/\bblack\b/i.test(c)) return 0;
    if (/\bwhite\b/i.test(c)) return 1;
    return null;
  };
  for (const m of css.matchAll(/(^|[}\s,;])(html|body|:root)\b[^{]*\{([^}]*)\}/gi)) {
    const b = m[3].match(/background(?:-color)?\s*:\s*([^;]+)/i);
    if (b) { const l = lum(val(b[1])); if (l != null) return l > 0.5; }
  }
  return true;
}

async function hiddenVideos(name, h) {
  h = h.replace(/<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script>/gi, "");
  const FILE = /\.(mp4|m4v|mov|webm)(\?[^"']*)?$/i, links = new Set(), toggles = [], stack = [];
  const takes = [...new Set([...h.matchAll(/data-lp-play=["']([^"']+)["']/gi)].map((m) => m[1]))], kinds = {};
  for (let i = 0; i < takes.length; i += 100) Object.assign(kinds, await call("GET", "/api/media-kinds?page=" + name + takes.slice(i, i + 100).map((x) => "&src=" + encodeURIComponent(x)).join("")).catch(() => ({})));
  for (const m of h.matchAll(/<(\/?)(details|video|a|button)\b([^>]*)>/gi)) {
    const tag = m[2].toLowerCase();
    if (tag === "details") {
      if (m[1]) { stack.pop(); continue; }
      const t = /^\s*<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(h.slice(m.index + m[0].length));
      stack.push({ open: /\bopen\b/i.test(m[3]), title: (t ? t[1].replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim() : "a toggle").slice(0, 60), n: 0 });
      continue;
    }
    if (m[1]) continue;
    const shut = stack.find((d) => !d.open), play = /data-lp-play=["']([^"']+)["']/i.exec(m[3]), href = /\bhref=["']([^"'#]+)["']/i.exec(m[3]);
    if (tag === "video" || (play && (kinds[play[1]] || {}).kind === "video")) { if (shut) { if (!shut.n++) toggles.push(shut); } }
    else if (tag === "a" && !play && href && FILE.test(href[1]) && !shut && !/\bdownload\b/i.test(m[3])) links.add(href[1]);
  }
  return { links: [...links], toggles };
}
async function report(name) {
  const st = await call("GET", "/api/pages/" + name).catch(() => null);
  if (!st) return;
  const lines = [];
  try {
    const h = fs.readFileSync(path.join(SITE, name, "index.html"), "utf8"), sounds = (h.match(/<audio\b/gi) || []).length;
    if (sounds > 12) lines.push(`${sounds} sound players on one page: a page of sound takes uses one shared player, <button data-lp-play="audio/take.mp4">Take 3</button> for each take (the kit-pages skill)`);

    if (st.kind !== "kit") {
      const hid = await hiddenVideos(name, h);
      if (hid.links.length) lines.push(`VIDEO BEHIND A LINK: ${hid.links.length} open${hid.links.length > 1 ? "" : "s"} only by a click (${hid.links.slice(0, 3).join(", ")}). Put the player on the page, <video controls playsinline src="${hid.links[0]}"></video>; an older version goes in a toggle or away (the kit-pages skill)`);
      if (hid.toggles.length) lines.push(`videos in closed toggles, which the user does not see: ${hid.toggles.map((t) => `${t.n} in "${t.title}"`).slice(0, 5).join(", ")}${hid.toggles.length > 5 ? ` and ${hid.toggles.length - 5} more toggles` : ""}. Right for an older version only: one the user should watch goes outside (the kit-pages skill)`);
    }

    const TOG = /^(?:[▸▾▶▼+−-]\s*)?(?:show|hide|afficher|masquer|déplier|replier|expand|collapse|unfold|(?:voir|see|view) (?:plus|moins|more|less|all|tout|tous))\b/i;
    const toggles = st.kind === "kit" ? [] : [...h.matchAll(/<(a|button)\b([^>]*)>([\s\S]{0,120}?)<\/\1>/gi)].filter((m) => !/data-lp-play/.test(m[2])).map((m) => m[3].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()).filter((t) => t.length < 50 && TOG.test(t));
    if (toggles.length) lines.push(`TOGGLE AS A LINK: ${toggles.length} link${toggles.length > 1 ? "s or buttons" : " or button"} to show or hide a part ("${toggles.slice(0, 3).join('", "')}"). anything that shows or hides is a toggle with a triangle on its left. Use <details><summary>Title</summary>...</details>; the page server draws the triangle (the kit-pages skill)`);
    if (st.kind !== "kit" && noDark(h)) lines.push(`NO DARK MODE: the page has no dark look, and their Mac is always dark. The page server re-colours it dark for them, as best it can; give it a real one: every colour a variable on :root, and the dark values under @media (prefers-color-scheme: dark). Check it with check-page, which shows their dark mode (the kit-pages skill)`);

    const outside = new Set();
    for (const m of h.matchAll(/<script\b[^>]*\bsrc=["'](https?:\/\/[^"']+)["']|<link\b(?=[^>]*\brel=["']?stylesheet)[^>]*\bhref=["'](https?:\/\/[^"']+)["']|@import\s+(?:url\()?["']?(https?:\/\/[^"')\s]+)/gi)) {
      const u = m[1] || m[2] || m[3];
      if (!/^https?:\/\/(localhost|127\.0\.0\.1)[:/]|^https:\/\/fonts\.googleapis\.com\/|^https:\/\/unpkg\.com\/idiomorph@0\.3\.0\//.test(u)) outside.add(u.replace(/^https?:\/\//, "").slice(0, 70));
    }
    if (outside.size) lines.push(`NEEDS THE INTERNET: ${[...outside].slice(0, 3).join(", ")}${outside.size > 3 ? ` and ${outside.size - 3} more` : ""}. Download the file, put it beside the page (--files) and link it by its own name. Google Fonts need nothing: the page server keeps them on this Mac (the kit-pages skill)`);

    if (st.kind !== "kit") {
      const over = looksOver(h, { secs: await seenSecs(name), updated: st.updated_at, linked: new Set((await openBoxLinks(name)).keys()) });
      if (over.length) lines.push(`LOOKS OVER: ${over.length} part${over.length > 1 ? "s" : ""} of this page may be over (${over.reduce((a, x) => a + x.words, 0)} words): ${over.slice(0, 5).map((x) => `#${x.id} "${x.title.slice(0, 50)}" (${x.why})`).join("; ")}${over.length > 5 ? `; and ${over.length - 5} more (lp archive ${name})` : ""}. What is over (a finished phase, a done task, an answer a later one replaced) leaves the page: lp archive ${name} <id> [<id> ...] keeps it in the page's archive, one line at the bottom. Keep what still matters (the kit-pages skill)`);
    }
    if (st.kind !== "kit") for (const d of await deadBoxes(name, h)) lines.push(`BOX GOES NOWHERE: box ${d.id} "${d.data.text.slice(0, 70)}" links ${d.data.link}, which is no longer on the page, so their "Go to it" does nothing. Fix it now: lp needs ${name} remove ${d.id}, then lp needs ${name} add "..." --link #<a part that is there> (lp outline ${name} lists them)`);
  } catch {}
  if (st.words_shown != null) lines.push(`size: ${st.words_shown} words showing, ${st.words} in all${st.words_shown > 600 ? `  — over the rule's 500 or so: take off what is over (lp archive ${name} <id>), fold the rest (<details>) or move a second subject to a new page linked both ways` : ""}`);
  for (const l of lines) console.error("lp: " + l);
}

const cmd = pos[0];
function checkIcon(t) {
  t = String(t).trim();
  if (!t || [...t].length > 8 || /[<>"'&]/.test(t)) die("--icon / lp icon: one emoji (or up to 3 letters), e.g. lp icon <name> 📄");
  return t;
}

const MAX_POS = { publish: 2, kit: 2, state: 3, needs: 4, get: 3, list: 3, set: 4, update: 4, delete: 3, "str-replace": 6, batch: 3, "import-db": 3, outline: 2, section: 3, ask: 2, retire: 2, pages: 1, url: 2, icon: 3 };
if (MAX_POS[cmd] && pos.length > MAX_POS[cmd]) die(`stray argument${pos.length - MAX_POS[cmd] > 1 ? "s" : ""} ${pos.slice(MAX_POS[cmd]).map((x) => JSON.stringify(x)).join(" ")}: nothing done.${flags.files ? " --files takes one list with commas and no spaces: --files a.mp4,b.mp4 (or --dir <folder>)." : ""} Quote a text that has spaces.`);

const MEDIA_EXT = /\.(mp4|m4a|m4v|mp3|wav|ogg|oga|opus|webm|mov|jpe?g|png|gif|webp|avif|svg|pdf|vtt)$/i;
function mediaRefs(html) {
  const out = new Set();
  const body = html.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  for (const m of body.matchAll(/\s(src|poster|data-src|data-lp-play|href|srcset)\s*=\s*("([^"]*)"|'([^']*)')/gi)) {
    const v = (m[3] ?? m[4] ?? "").trim();
    for (const u of m[1].toLowerCase() === "srcset" ? v.split(",").map((x) => x.trim().split(/\s+/)[0]) : [v]) {
      if (!u || /^([a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(u)) continue;
      let d = u.replace(/[?#].*$/, "").replace(/&amp;/g, "&");
      try { d = decodeURIComponent(d); } catch {}
      if (MEDIA_EXT.test(d)) out.add(d);
    }
  }
  return [...out];
}

if (["publish", "kit", "import-db"].includes(cmd)) await call("GET", "/health");
async function publishFile(file, name, extra) {
  const html = fs.readFileSync(file, "utf8");
  const dir = path.join(SITE, name);
  fs.mkdirSync(dir, { recursive: true });
  const srcDir = path.dirname(path.resolve(file));
  if (typeof flags.dir === "string") copyDir(path.resolve(flags.dir), dir, (n) => /^(page|db)\.json$|^inbox\.jsonl$/.test(n));
  if (typeof flags.files === "string") for (const f of flags.files.split(",").map((x) => x.trim()).filter(Boolean)) {
    if (path.isAbsolute(f) || f.split("/").includes("..")) die("files are paths relative to the page's folder: " + f);
    copy(path.join(srcDir, f), path.join(dir, f));
  }

  const refs = mediaRefs(html), missing = refs.filter((r) => !fs.existsSync(path.resolve(dir, r)));
  if (missing.length) {
    const msg = `${missing.length} of the ${refs.length} sounds, videos or pictures the page links to are not on the page server: ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ", ..." : ""}. Add them with --files a.mp4,img/b.jpg (one list, commas, paths relative to the page's file) or --dir <folder>.`;
    if (!flags["missing-ok"]) die(msg + " Nothing published (--missing-ok publishes anyway).");
    console.error("lp: published anyway: " + msg);
  }
  fs.writeFileSync(path.join(dir, "index.html.tmp"), html);
  fs.renameSync(path.join(dir, "index.html.tmp"), path.join(dir, "index.html"));
  const meta = await register(name, html, { kind: "html", source: path.resolve(file).replace(process.env.HOME, "~"), ...(extra || {}) });
  out(`${meta.version === 1 ? "published" : "updated"} ${name} (version ${meta.version}): ${SERVER}/p/${name}/`);
  await report(name);
}
const loc = (t) => { const d = new Date(t); return isNaN(d) ? "" : d.toLocaleString("sv-SE").slice(0, 16); };
function pageMeta(name) { try { return JSON.parse(fs.readFileSync(path.join(SITE, name, "page.json"), "utf8")); } catch { die("no page " + name + " on this Mac (lp pages)"); } }

if (cmd === "publish") {
  const file = pos[1] || die("lp publish <file.html> --name <name>");
  const name = needName(flags.name || path.basename(file, path.extname(file)).replace(/[^A-Za-z0-9_\-]/g, "-"));
  await publishFile(file, name);
} else if (cmd === "kit") {
  const src = path.resolve(pos[1] || die("lp kit <project>/pages/<page>"));
  const name = needName(flags.name || path.basename(src));
  execFileSync(process.execPath, [path.join(ROOT, "tools/build-page.mjs"), src], { stdio: ["ignore", "ignore", "inherit"] });
  const dir = path.join(SITE, name);
  fs.mkdirSync(dir, { recursive: true });
  copyDir(src, dir, (n) => /^(content\.json|artifact\.html|page\.html|seed|seed\.json|page\.json|db\.json|inbox\.jsonl)$/.test(n));
  const html = fs.readFileSync(path.join(src, "page.html"), "utf8");
  fs.writeFileSync(path.join(dir, "index.html"), html);
  const first = !fs.existsSync(path.join(dir, "db.json"));
  const meta0 = fs.existsSync(path.join(dir, "page.json")) ? null : { kind: "kit" };
  if (meta0) fs.writeFileSync(path.join(dir, "page.json"), JSON.stringify({ name, kind: "kit", version: 0 }));
  if (first) {
    const seed = JSON.parse(fs.readFileSync(path.join(src, "seed", "batch.json"), "utf8"));
    const writes = (seed.writes || []).map((w) => ({ op: w.op || "set", collection: w.collection, doc_id: w.doc_id, data: w.data || JSON.parse(fs.readFileSync(path.resolve(src, "seed", path.basename(w.file_path)), "utf8")) }));
    for (let i = 0; i < writes.length; i += 50) await call("POST", "/db/batch", { page: name, writes: writes.slice(i, i + 50), src: "agent" });
  }
  const meta = await register(name, html, { kind: "kit", source: src.replace(process.env.HOME, "~") });
  out(`${meta.version === 1 ? "published" : "updated"} ${name} (version ${meta.version}${first ? ", database seeded" : ""}): ${SERVER}/p/${name}/`);
  await report(name);
} else if (cmd === "state") {
  const name = needName(pos[1]);
  const text = pos[2] || die('lp state <name> "Needs you: ..." [--needs]');
  if (text.length > 90) console.error("lp: cut to 90 characters: say less");
  const r = await call("POST", "/api/state", { name, update: text, needs: flags.needs === true || flags.needs === "yes" });
  out(`${name}: ${r.update}${r.needs ? "  [waits on them]" : ""}`);
} else if (cmd === "needs") {

  const name = needName(pos[1]), sub = pos[2] || "list", arg = pos[3];
  const list = async () => ((await call("GET", "/db/col?page=" + name + "&path=needs")) || []).filter((d) => d && d.data && d.data.text);
  const at = (iso) => (iso ? new Date(iso).toLocaleTimeString("sv-SE").slice(0, 5) : "");
  const idOf = async (x) => { const l = await list(); if (!x) die("which box? lp needs " + name + " (ids in the list)"); const d = l.find((y) => y.id === x) || l.find((y) => y.data.text.toLowerCase().includes(String(x).toLowerCase()) && y.data.done !== true); if (!d) die("no box " + x + " on " + name); return d; };
  if (sub === "list") {
    const l = await list();
    if (!l.length) out("no boxes on " + name);
    for (const d of l.sort((a, b) => String(a.data.at || "").localeCompare(String(b.data.at || "")))) out(`${d.data.done ? "[x]" : "[ ]"} ${d.id}  ${d.data.text}${d.data.done ? "  (done " + at(d.data.done_at) + " by " + (d.data.done_by === "user" ? "them" : "the agent") + ")" : d.data.at ? "  (asked " + at(d.data.at) + ")" : ""}`);
  } else if (sub === "add") {
    const text = String(arg || die('lp needs ' + name + ' add "OK the title, or rewrite it in the box"')).replace(/\s+/g, " ").trim();
    if (text.length > 160) die("say the one thing in 160 characters at most");
    const id = typeof flags.id === "string" ? flags.id.replace(/[^A-Za-z0-9_\-]/g, "-").slice(0, 60) : "n" + Date.now().toString(36);
    const data = { text, done: false, at: new Date().toISOString(), by: "agent" };
    if (typeof flags.link === "string") {
      data.link = flags.link;

      const meta = pageMeta(name);
      if (flags.link.startsWith("#") && meta.kind !== "kit") {
        let h = ""; try { h = fs.readFileSync(path.join(SITE, name, "index.html"), "utf8"); } catch {}
        if (h && !anchorsOf(h).has(hashOf(flags.link))) die(`${flags.link} is not on ${name}: their "Go to it" would do nothing. Publish that part first, or link a part that is there (lp outline ${name} lists them). No box added.`);
      }
    }
    await call("POST", "/db/set", { page: name, path: "needs/" + id, data, src: "agent" });
    out(`[ ] ${id}  ${text}`);
  } else if (sub === "done" || sub === "undo") {
    const d = await idOf(arg);
    await call("POST", "/db/update", { page: name, path: "needs/" + d.id, data: sub === "done" ? { done: true, done_by: "agent", done_at: new Date().toISOString() } : { done: false, done_by: null, done_at: null }, src: "agent" });
    out(`${sub === "done" ? "[x]" : "[ ]"} ${d.id}  ${d.data.text}`);
  } else if (sub === "remove") {
    const d = await idOf(arg);
    await call("POST", "/db/remove", { page: name, path: "needs/" + d.id, src: "agent" });
    out(`removed ${d.id}  ${d.data.text}`);
  } else die("lp needs <name> [list | add \"text\" [--link #s-id] | done <id> | undo <id> | remove <id>]");
} else if (cmd === "get") {
  out(await call("GET", "/db/doc?page=" + needName(pos[1]) + "&path=" + encodeURIComponent(pos[2] || die("doc path"))));
} else if (cmd === "list") {
  out(await call("GET", "/db/col?page=" + needName(pos[1]) + "&path=" + encodeURIComponent(pos[2] || die("collection path"))));
} else if (cmd === "set" || cmd === "update") {
  const name = needName(pos[1]), p = pos[2] || die("doc path");
  out(await call("POST", "/db/" + cmd, { page: name, path: p, data: await boxData(name, p, readData(pos[3])), if_version: ver(), src: "agent" }));
} else if (cmd === "delete") {
  out(await call("POST", "/db/remove", { page: needName(pos[1]), path: pos[2] || die("doc path"), if_version: ver(), src: "agent" }));
} else if (cmd === "str-replace") {
  const [, n, p, field, oldS, newS] = pos;
  if (newS == null) die("lp str-replace <name> <doc path> <field> <old> <new>");
  const d = await call("GET", "/db/doc?page=" + needName(n) + "&path=" + encodeURIComponent(p));
  if (!d) die("no doc " + p);
  const cur = d.data && d.data[field];
  if (typeof cur !== "string") die("field " + field + " is not text");
  const count = cur.split(oldS).length - 1;
  if (count !== 1) die(`the old text occurs ${count} times in ${field}, it must occur once`);
  out(await call("POST", "/db/update", { page: n, path: p, data: await boxData(n, p, { [field]: cur.replace(oldS, () => newS) }), if_version: ver() ?? d.version, src: "agent" }));
} else if (cmd === "batch") {
  const writes = JSON.parse(fs.readFileSync(String(pos[2] || die("lp batch <name> @writes.json")).replace(/^@/, ""), "utf8"));
  const list = (Array.isArray(writes) ? writes : writes.writes).map((w) => ({ ...w, data: w.data || (w.file_path ? JSON.parse(fs.readFileSync(w.file_path, "utf8")) : undefined) }));
  const name = needName(pos[1]);
  for (const w of list) if (w.op !== "remove" && w.op !== "delete" && w.data) w.data = await boxData(name, w.path || w.collection + "/" + w.doc_id, w.data);
  out(await call("POST", "/db/batch", { page: name, writes: list, src: "agent" }));
} else if (cmd === "import-db") {

  const name = needName(pos[1]);
  const dir = path.resolve(pos[2] || die("lp import-db <name> <dir of ArtifactData out_dir exports>"));
  const writes = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name.endsWith(".json")) {
    const rel = path.relative(dir, f).slice(0, -5).split(path.sep).join("/");
    if (rel.split("/").length % 2 !== 0) { console.error("skipped (not a document path): " + rel); continue; }
    const segs = rel.split("/");
    writes.push({ op: "set", collection: segs.slice(0, -1).join("/"), doc_id: segs[segs.length - 1], data: JSON.parse(fs.readFileSync(f, "utf8")) });
  } } };
  walk(dir);
  if (!writes.length) die("no documents under " + dir);
  for (let i = 0; i < writes.length; i += 50) await call("POST", "/db/batch", { page: name, writes: writes.slice(i, i + 50), src: "agent" });
  out(`imported ${writes.length} documents into ${name}`);
} else if (cmd === "outline") {

  const name = needName(pos[1]), meta = pageMeta(name);
  const doc = async (p) => { try { const r = await fetch(SERVER + "/db/doc?page=" + name + "&path=" + encodeURIComponent(p)); return r.ok ? (await r.json()).data : null; } catch { return null; } };
  const seen = (await doc("seen/user")) || {}, secs = seen.secs || {}, visits = seen.visits || [];
  out(`${name} v${meta.version} "${meta.title}"${meta.owner ? " by " + meta.owner : ""}, updated ${loc(meta.updated_at)}${meta.label ? ", label: " + meta.label : ""}`);
  out(`source: ${meta.kind === "kit" ? "kit page, sections are db docs (lp update " + name + " sections/<sid>)" : meta.source || "(not recorded: publish it once with lp publish)"}`);
  out(`the user last read it: ${visits.length ? loc(visits[visits.length - 1]) : "no record"}`);
  const readOf = (id, title) => { const r = secs[id] || Object.values(secs).find((x) => x.title && title && x.title === title); return !r ? "" : r.new ? `  [${r.new} new part${r.new > 1 ? "s" : ""} not read yet]` : r.read ? `  [read ${loc(r.read_at)}]` : "  [not read]"; };
  if (meta.kind === "kit") {
    const pg = (await doc("meta/page")) || {}, list = (await call("GET", "/db/col?page=" + name + "&path=sections")) || [];
    const by = Object.fromEntries(list.map((d) => [d.id, d.data || {}]));
    for (const sid of pg.order || Object.keys(by)) { const d = by[sid]; if (!d) continue; out(`  ${sid}  "${strip(d.title || "")}"  v${d.v || 1}  ${d.updated_at || ""}  ${strip(d.html || "").split(" ").filter(Boolean).length} words${d.fold ? "  (folded)" : ""}`); }
    const th = ((await call("GET", "/db/col?page=" + name + "&path=threads")) || []).filter((d) => d.data && !["answered", "done", "folded"].includes(d.data.status));
    for (const t of th) out(`  thread ${t.id} (${t.data.status}) on ${t.data.anchor && t.data.anchor.sid}: ${strip(t.data.title || "").slice(0, 100)}`);
  } else {
    const html = fs.readFileSync(path.join(SITE, name, "index.html"), "utf8"), found = [];
    const re = /<(section|article|details|aside|div|h2|h3)\b[^>]*\sid=["']([^"']+)["'][^>]*>/gi;
    let m;
    while ((m = re.exec(html))) {
      const span = findEl(html, m[2]);
      if (!span || found.some((f) => f.span[0] < span[0] && span[1] <= f.span[1])) continue;
      const inner = html.slice(span[0], span[1]);
      if (/<h1\b/i.test(inner)) continue;
      const h = /<(h[1-4]|summary)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(inner), title = strip(h ? h[2] : inner).slice(0, 80);
      const times = [...inner.matchAll(/datetime=["']([^"']+)["']/g)].map((x) => x[1]).sort();
      found.push({ id: m[2], span, title, newest: times.pop() || "", words: strip(inner).split(" ").filter(Boolean).length, tag: m[1].toLowerCase() });
    }
    for (const f of found) out(`  #${f.id}  ${f.tag}  "${f.title}"  ${f.newest ? "newest time " + f.newest + "  " : ""}${f.words} words${readOf(f.id, f.title)}`);
    const loose = [...html.matchAll(/<h2\b([^>]*)>([\s\S]*?)<\/h2>/gi)].filter((x) => { const at = x.index; return !found.some((f) => f.span[0] <= at && at < f.span[1]); });
    for (const x of loose) out(`  (no id) h2 "${strip(x[2]).slice(0, 80)}": give its section an id to change it with lp section`);
  }
  const needs = ((await call("GET", "/db/col?page=" + name + "&path=needs")) || []).filter((d) => d.data && d.data.text && d.data.done !== true);
  let ids = null; if (meta.kind !== "kit") try { ids = anchorsOf(fs.readFileSync(path.join(SITE, name, "index.html"), "utf8")); } catch {}
  for (const d of needs) out(`  box open ${d.id}: ${d.data.text}${typeof d.data.link === "string" && d.data.link.startsWith("#") && ids && !ids.has(hashOf(d.data.link)) ? `  [GOES NOWHERE: ${d.data.link} is not on the page; remove the box and add it again with --link to a part that is there]` : ""}`);
  try { const lines = fs.readFileSync(path.join(SITE, name, "inbox.jsonl"), "utf8").trim().split("\n").slice(-5); for (const l of lines) { const e = JSON.parse(l); out(`  their ${e.kind || "input"} ${loc(e.at)}: ${String(e.text || "").replace(/\s+/g, " ").slice(0, 160)}`); } } catch {}
} else if (cmd === "section") {

  const target = pos[1] || die("lp section <name | file.html> <id> [--html f | --remove]"), id = String(pos[2] || die("which id? lp outline " + target + " lists them"));
  let file, name = null;
  if (/\.html?$/i.test(target) || target.includes("/")) file = path.resolve(target);
  else {
    name = needName(target); const meta = pageMeta(name);
    if (meta.kind === "kit") die(name + " is a kit page: change a section with lp update " + name + " sections/<sid> '{\"html\": ...}'");
    file = String(meta.source || "").replace(/^~/, process.env.HOME) || die("no source file recorded for " + name + ": give the file instead");
  }
  let html = fs.readFileSync(file, "utf8");
  const span = findEl(html, id);
  if (!flags.html && !flags.remove) { if (!span) die("no element with id " + id + " in " + file); await outExit(html.slice(span[0], span[1])); }
  if (flags.remove) { if (!span) die("no element with id " + id + " in " + file); html = html.slice(0, span[0]) + html.slice(span[1]).replace(/^[ \t]*\n/, ""); }
  else {
    const neu = (flags.html === "-" || flags.html === true ? fs.readFileSync(0, "utf8") : fs.readFileSync(String(flags.html), "utf8")).trim();
    const open = /^<[a-zA-Z][^>]*>/.exec(neu);
    if (!open || !new RegExp(`\\sid=["']${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`).test(open[0])) die(`the new HTML must start with an element that has id="${id}"`);
    if (!findEl(neu, id)) die(`the new HTML is cut off: its ${open[0].slice(0, 60)} is never closed, so nothing was changed (print a section whole with lp section <name> <id> > file)`);
    if (span) html = html.slice(0, span[0]) + neu + html.slice(span[1]);
    else if (flags.top) {
      const h1 = /<\/h1>/i.exec(html), hd = /<\/header>/i.exec(html);
      const m = (hd && (!h1 || h1.index < hd.index) ? hd : h1) || die("no header or h1 to go under: use --after <id>");
      const at = m.index + m[0].length; html = html.slice(0, at) + "\n" + neu + html.slice(at); }
    else {
      const anchor = typeof flags.after === "string" ? flags.after : typeof flags.before === "string" ? flags.before : die(`no element ${id} yet: say where, --after <id>, --before <id> or --top`);
      const a = findEl(html, anchor) || die("no element with id " + anchor);
      html = flags.after ? html.slice(0, a[1]) + "\n" + neu + html.slice(a[1]) : html.slice(0, a[0]) + neu + "\n" + html.slice(a[0]);
    }
  }
  fs.writeFileSync(file + ".tmp", html); fs.renameSync(file + ".tmp", file);
  out(`${flags.remove ? "removed" : span ? "replaced" : "added"} #${id} in ${file.replace(process.env.HOME, "~")}`);
  if (name && !flags["no-publish"]) { await call("GET", "/health"); await publishFile(file, name); }
} else if (cmd === "archive") {

  const name = needName(pos[1] || die("lp archive <name> [<id> ...]")), meta = pageMeta(name);
  if (meta.kind === "kit") die(`${name} is a kit page: take the section out of meta.order (lp update ${name} meta/page '{"order": [...]}') and add {title, at, note} to meta.removed`);
  const file = String(meta.source || "").replace(/^~/, process.env.HOME) || die("no source file recorded for " + name + ": publish it once with lp publish");
  const adir = path.join(SITE, name, "archive"), afile = path.join(adir, "index.html"), ids = pos.slice(2).map(String);
  const escA = (t) => String(t).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const unesc = (t) => String(t).replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  const ENTRY = /<article class="lp-arch-entry" data-from="([^"]*)" data-at="([^"]*)" data-title="([^"]*)"(?: data-why="([^"]*)")?>\n[\s\S]*?\n<!--lp-part-->\n([\s\S]*?)\n<!--\/lp-part-->\n<\/article>\n?/g;
  let html = fs.readFileSync(file, "utf8");
  let entries = [...(fs.existsSync(afile) ? fs.readFileSync(afile, "utf8") : "").matchAll(ENTRY)].map((m) => ({ id: unesc(m[1]), at: m[2], title: unesc(m[3]), why: m[4] ? unesc(m[4]) : "", html: m[5] }));
  const when = (t) => new Date(t).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).replace(",", " at");
  const titleOfPart = (part) => { const h = /<(h[1-4]|summary)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(part); return strip(h ? h[2] : part).slice(0, 120); };
  const save = () => {

    const styles = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1].replace(/@import[^;]*;/g, "")).join("\n");
    const title = meta.title || name;
    const doc = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><base href="../">
<title>${escA(title)}: older parts</title>
<style>${styles}</style>
<style>
:root { --lp-arch-bg: #fbfaf7; --lp-arch-fg: #1d1d1b; --lp-arch-mute: #6b6a66; --lp-arch-line: #dedad2; }
@media (prefers-color-scheme: dark) { :root { --lp-arch-bg: #161616; --lp-arch-fg: #e8e6e1; --lp-arch-mute: #9b9890; --lp-arch-line: #34322e; } }
html, body { background: var(--lp-arch-bg); color: var(--lp-arch-fg); }
.lp-arch-top, .lp-arch-when { font: 14px/1.5 -apple-system, system-ui, sans-serif; color: var(--lp-arch-mute); }
.lp-arch-top { max-width: 46rem; margin: 1.2rem auto 0; padding: 0 16px; }
.lp-arch-top a { color: inherit; }
.lp-arch-entry { max-width: 46rem; margin: 1.6rem auto 0; padding: .6rem 16px 0; border-top: 1px solid var(--lp-arch-line); }
.lp-arch-when { margin: 0 0 .4rem; font-size: 13px; }
</style></head><body>
<p class="lp-arch-top">Parts taken off <a href="./">${escA(title)}</a> once they were over, newest first. Nothing here waits on you.</p>
${entries.map((e) => `<article class="lp-arch-entry" data-from="${escA(e.id)}" data-at="${e.at}" data-title="${escA(e.title)}"${e.why ? ` data-why="${escA(e.why)}"` : ""}>
<p class="lp-arch-when">Taken off the page on ${when(e.at)}${e.why ? ": " + escA(e.why) : ""}</p>
<!--lp-part-->
${e.html}
<!--/lp-part-->
</article>
`).join("")}</body></html>
`;
    fs.mkdirSync(adir, { recursive: true });
    fs.writeFileSync(afile + ".tmp", doc); fs.renameSync(afile + ".tmp", afile);
    const pj = path.join(SITE, name, "page.json"), m = JSON.parse(fs.readFileSync(pj, "utf8"));
    m.archived = { n: entries.length, at: new Date().toISOString() };
    fs.writeFileSync(pj + ".tmp", JSON.stringify(m, null, 1)); fs.renameSync(pj + ".tmp", pj);
  };
  const publish = async () => { fs.writeFileSync(file + ".tmp", html); fs.renameSync(file + ".tmp", file); await call("GET", "/health"); await publishFile(file, name); };
  if (!ids.length) {
    out(entries.length ? `${name}: ${entries.length} part${entries.length > 1 ? "s" : ""} in its archive, ${SERVER}/p/${name}/archive/index.html` : `${name}: nothing archived yet`);
    for (const e of entries) out(`  #${e.id}  "${e.title}"  taken off ${loc(e.at)}${e.why ? ": " + e.why : ""}`);
    const over = looksOver(html, { secs: await seenSecs(name), updated: meta.updated_at, linked: new Set((await openBoxLinks(name)).keys()) });
    out(over.length ? "looks over now (you judge):" : "nothing on the page looks over now");
    for (const x of over) out(`  #${x.id}  "${x.title}"  ${x.words} words: ${x.why}`);
  } else if (flags.restore) {
    if (ids.length !== 1) die("--restore takes one id");
    const k = entries.findIndex((e) => e.id === ids[0]);
    if (k < 0) die(`no part #${ids[0]} in ${name}'s archive (lp archive ${name} lists them)`);
    if (findEl(html, ids[0])) die(`#${ids[0]} is on the page already`);
    const neu = entries[k].html;
    if (typeof flags.after === "string" || typeof flags.before === "string") {
      const a = findEl(html, flags.after || flags.before) || die("no element with id " + (flags.after || flags.before));
      html = typeof flags.after === "string" ? html.slice(0, a[1]) + "\n" + neu + html.slice(a[1]) : html.slice(0, a[0]) + neu + "\n" + html.slice(a[0]);
    } else {
      const h1 = /<\/h1>/i.exec(html), hd = /<\/header>/i.exec(html);
      const m = (hd && (!h1 || h1.index < hd.index) ? hd : h1) || die("no header or h1 to go under: use --after <id>");
      html = html.slice(0, m.index + m[0].length) + "\n" + neu + html.slice(m.index + m[0].length);
    }
    entries.splice(k, 1);
    save();
    out(`put #${ids[0]} back on ${name}`);
    await publish();
  } else {
    const spans = ids.map((id) => [id, findEl(html, id) || die(`no part #${id} on ${name}: nothing taken off (lp outline ${name} lists the parts)`)]);
    for (const [id, sp] of spans) {
      const part = html.slice(sp[0], sp[1]);
      if (/<h1\b/i.test(part) || /^<(header|main|body|html)\b/i.test(part)) die(`#${id} holds the page's title block or the whole page: archive the parts inside it. Nothing taken off`);
    }
    spans.sort((a, b) => a[1][0] - b[1][0]);
    for (let i = 1; i < spans.length; i++) if (spans[i][1][0] < spans[i - 1][1][1]) die(`#${spans[i][0]} is inside #${spans[i - 1][0]}: name one of them. Nothing taken off`);
    const boxes = await openBoxLinks(name);
    for (const [id] of spans) if (boxes.has(id)) die(`an open box links #${id} ("${String(boxes.get(id).data.text).slice(0, 70)}"): it still waits on them, so it is not over. Tick or remove the box first (lp needs ${name}). Nothing taken off`);
    const at = new Date().toISOString(), why = typeof flags.why === "string" ? flags.why.replace(/\s+/g, " ").trim().slice(0, 200) : "", added = [];
    for (const [id, sp] of [...spans].reverse()) {
      const part = html.slice(sp[0], sp[1]);
      added.unshift({ id, at, title: titleOfPart(part), why, html: part, words: strip(part).split(" ").filter(Boolean).length });
      html = html.slice(0, sp[0]) + html.slice(sp[1]).replace(/^[ \t]*\n/, "");
    }
    entries = [...added, ...entries];
    save();
    out(`took ${added.map((a) => `#${a.id} "${a.title.slice(0, 50)}" (${a.words} words)`).join(", ")} off ${name}, into ${SERVER}/p/${name}/archive/index.html`);
    for (const a of added) { const n = (html.match(new RegExp(`href=["']#${a.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`, "g")) || []).length; if (n) console.error(`lp: the page still links #${a.id} ${n} time${n > 1 ? "s" : ""}: point ${n > 1 ? "them" : "it"} to archive/index.html#${a.id}, or take ${n > 1 ? "them" : "it"} out`); }
    await publish();
  }
} else if (cmd === "ask" && !process.env.LP_ASK_TEST) {
  die("question pages are over Put the question at the top of the page the user knows for that subject, with a box: lp needs <name> add \"...\" --link #s-id (the kit-pages skill).");
} else if (cmd === "ask") {

  const specFile = path.resolve(pos[1] || die("lp ask <question.json>  (see lp.mjs for its fields)"));
  const q = JSON.parse(fs.readFileSync(specFile, "utf8")), dir0 = path.dirname(specFile);
  const name = needName(flags.name || q.name), opts = Array.isArray(q.options) ? q.options : [];
  if (!q.title) die("the question needs a title: the question itself, in the user’s words of action");
  const esc = (t) => String(t ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const dir = path.join(SITE, name);
  fs.mkdirSync(dir, { recursive: true });
  const media = (f) => {
    if (!f) return "";
    if (path.isAbsolute(f) || String(f).split("/").includes("..")) die("media paths are relative to the JSON file: " + f);
    copy(path.join(dir0, f), path.join(dir, f));
    return f.split("/").map(encodeURIComponent).join("/");
  };
  const isVid = (f) => /\.(mp4|mov|m4v|webm)$/i.test(f || "");
  const cards = opts.map((o, i) => {
    const id = String(o.id || String.fromCharCode(65 + i)), src = media(o.media), poster = media(o.poster);
    const m = !src ? "" : isVid(o.media) ? `<video src="${src}" controls playsinline preload="metadata"${poster ? ` poster="${poster}"` : ""}></video>` : `<a href="${src}" target="_blank"><img src="${src}" alt="Option ${esc(id)}" loading="lazy"></a>`;
    return `<figure class="opt" data-id="${esc(id)}">${m}<figcaption><b>${esc(id)}</b> ${esc(o.text || "")}</figcaption><button type="button" class="pick" data-id="${esc(id)}">Choose ${esc(id)}</button></figure>`;
  }).join("\n      ");
  const labels = Object.fromEntries(opts.map((o, i) => [String(o.id || String.fromCharCode(65 + i)), String(o.text || "")]));
  const noteQ = q.note === false ? "" : typeof q.note === "string" ? q.note : opts.length ? "Anything to add or change? (optional)" : "Your answer";
  const now = new Date(), iso = now.toISOString(), talk = (() => { try { return execFileSync(path.join(process.env.HOME, "tower-of-agents/tower/bin/talk-snippet"), ["--link"], { encoding: "utf8" }).trim().match(/https?:\/\/\S+/)?.[0] || ""; } catch { return ""; } })();
  const html = `<title>${esc(q.title)}</title>
<meta name="claude:viewport-fit-sides" content="cover">
<meta name="lp-new" content="off">
<style>
:root { --bg: #f7f6f3; --card: #fff; --fg: #1d2230; --muted: #616b7a; --line: #dedad2; --accent: #1f5fd1; --on: #e7effd; --ok: #1f7a4a; --bad: #b3261e; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --bg: #14171c; --card: #1c2129; --fg: #e8eaee; --muted: #9ba4b2; --line: #2e3540; --accent: #8fb0ff; --on: #1f2b47; --ok: #6fd39c; --bad: #ff8a7a; color-scheme: dark } }
:root[data-theme="dark"] { --bg: #14171c; --card: #1c2129; --fg: #e8eaee; --muted: #9ba4b2; --line: #2e3540; --accent: #8fb0ff; --on: #1f2b47; --ok: #6fd39c; --bad: #ff8a7a; color-scheme: dark }
body { background: var(--bg); color: var(--fg); font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
.wrap { max-width: 64rem; margin: 0 auto; padding-block: 1.4rem 3rem; padding-left: max(16px, env(safe-area-inset-left, 0px)); padding-right: max(16px, env(safe-area-inset-right, 0px)); display: flex; flex-direction: column; gap: 1.1rem; }
h1 { font-size: 1.6rem; line-height: 1.25; margin: 0; text-wrap: balance; }
.why { margin: 0; color: var(--muted); }
.rec { margin: 0; padding: .6rem .8rem; border-left: 4px solid var(--accent); background: var(--card); border-radius: 4px; }
.opts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 17rem), 1fr)); gap: 1rem; }
.opt { margin: 0; background: var(--card); border: 2px solid var(--line); border-radius: 10px; padding: .6rem; display: flex; flex-direction: column; gap: .5rem; min-width: 0; }
.opt.on { border-color: var(--accent); background: var(--on); }
.opt img, .opt video { width: 100%; height: auto; border-radius: 6px; display: block; background: #000; }
.opt figcaption { min-width: 0; overflow-wrap: anywhere; }
button { font: inherit; cursor: pointer; border-radius: 8px; }
.pick { padding: .55rem; border: 1px solid var(--accent); background: transparent; color: var(--accent); font-weight: 600; }
.opt.on .pick { background: var(--accent); color: var(--bg); }
.answer { display: flex; flex-direction: column; gap: .5rem; background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: .8rem; }
.answer textarea { font: inherit; width: 100%; box-sizing: border-box; min-height: 4.5rem; padding: .5rem; border-radius: 6px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); }
#send { align-self: flex-start; padding: .6rem 1.2rem; border: 0; background: var(--accent); color: var(--bg); font-weight: 700; }
.st { margin: 0; color: var(--ok); font-weight: 600; min-height: 1.5em; }
.st.bad { color: var(--bad); }
footer { color: var(--muted); font-size: .85rem; }
a { color: var(--accent); }
</style>
<div class="wrap">
  <header><h1>${esc(q.title)}</h1>${q.why ? `<p class="why">${esc(q.why)}</p>` : ""}</header>
  ${q.recommend ? `<p class="rec"><b>My pick:</b> ${esc(q.recommend)}</p>` : ""}
  ${cards ? `<div class="opts">\n      ${cards}\n  </div>` : ""}
  <div class="answer lp-site-ui">
    ${noteQ ? `<label for="note">${esc(noteQ)}</label><textarea id="note"></textarea>` : ""}
    <button type="button" id="send">Send my answer</button>
    <p class="st" id="st" aria-live="polite"></p>
  </div>
  <footer>Asked <time datetime="${iso}">${esc(now.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }))}</time>${talk ? ` · <a href="${esc(talk)}" target="_blank">Talk to the agent</a>` : ""}. Once you send, this page leaves your list after half an hour.</footer>
</div>
<script>
(() => {
  const PAGE = ${JSON.stringify(name)}, LABELS = ${JSON.stringify(labels)}, HAS = ${opts.length ? "true" : "false"};
  const st = document.getElementById("st"), note = document.getElementById("note");
  let choice = null, t = 0;
  const post = (u, b) => fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(Object.assign({ page: PAGE }, b)) });
  const hm = (d) => String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  const show = () => { for (const c of document.querySelectorAll(".opt")) c.classList.toggle("on", c.dataset.id === choice); };
  const keep = (sent) => post("/db/set", { path: "answers/user", data: { choice, note: note ? note.value : "", at: new Date().toISOString(), sent: !!sent } });
  const save = () => { clearTimeout(t); t = setTimeout(() => keep(false).catch(() => {}), 600); };
  for (const b of document.querySelectorAll(".pick")) b.addEventListener("click", () => { choice = b.dataset.id; show(); save(); });
  if (note) note.addEventListener("input", save);
  document.getElementById("send").addEventListener("click", async () => {
    const n = note ? note.value.trim() : "";
    if (!choice && !n) { st.className = "st bad"; st.textContent = HAS ? "Choose one, or write in the box." : "Write your answer in the box."; return; }
    const text = (choice ? "Chose " + choice + (LABELS[choice] ? " (" + LABELS[choice] + ")" : "") : "") + (n ? (choice ? ". " : "") + n : "");
    try {
      await keep(true);
      const r = await post("/api/wake", { kind: "answer", text, where: "answer" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      st.className = "st"; st.textContent = "Sent today " + hm(new Date()) + ". The agent has it; you can still change it for half an hour.";
    } catch (e) { st.className = "st bad"; st.textContent = "Not sent: the page server did not answer. Try again."; }
  });
  fetch("/db/doc?page=" + encodeURIComponent(PAGE) + "&path=answers/user", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((d) => {
    const a = d && d.data; if (!a) return;
    choice = a.choice || null; if (note && a.note && !note.value) note.value = a.note; show();
    if (a.sent) st.textContent = "Sent " + (new Date(a.at).toDateString() === new Date().toDateString() ? "today " : new Date(a.at).toLocaleDateString("en-GB", { day: "numeric", month: "short" }) + " ") + hm(new Date(a.at)) + ".";
  }).catch(() => {});
})();
</script>`;
  const src = path.join(dir0, name + ".html");
  fs.writeFileSync(src, html);
  await call("GET", "/health");
  if (!flags.label) flags.label = "Important: " + q.title;
  await publishFile(src, name, { kind: "ask", answered_at: null, answer: null, retire_at: null, retired_at: null });
} else if (cmd === "retire") {

  const name = needName(pos[1]);
  const r = await call("POST", "/api/retire", { name, undo: flags.undo === true });
  out(`${name}: ${r.retired ? "out of their lists" : "back in their lists"}`);
} else if (cmd === "pages") {
  const list = await call("GET", "/api/pages" + (flags.all ? "?all=1" : ""));
  const loc = (t) => { const d = new Date(t); return isNaN(d) ? "" : d.toLocaleString("sv-SE").slice(0, 16); };
  for (const p of list) console.log(`${loc(p.updated_at)}  ${p.name}  v${p.version}  ${p.title}${p.owner ? "  (" + p.owner + ")" : ""}${p.words_shown != null ? "  " + p.words_shown + " words" : ""}\n    ${p.needs ? "[waits on them] " : ""}${p.update || "(no update line)"}`);
} else if (cmd === "icon") {

  const name = needName(pos[1]), file = path.join(SITE, name, "page.json");
  if (!fs.existsSync(file)) die("no page " + name);
  if (pos[2]) {
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    if (pos[2] === "auto") delete m.icon; else m.icon = checkIcon(pos[2]);
    fs.writeFileSync(file, JSON.stringify(m, null, 1));
  }
  const r = await call("GET", "/api/icon/" + name);
  out(`${name}: ${r.text} on ${r.colour}${r.chosen ? " (chosen)" : " (picked from the title; lp icon " + name + " <emoji> to choose)"}  ${SERVER}${r.url}`);
} else if (cmd === "url") {
  out(SERVER + "/p/" + needName(pos[1]) + "/");
} else {
  await outExit(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").slice(1, 31).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"), cmd ? 1 : 0);
}
