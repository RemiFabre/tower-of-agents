

const VOID = new Set(["img", "br", "hr", "input", "meta", "link", "source", "track", "wbr", "area", "col", "embed"]);
export function findEl(html, id) {
  const m = new RegExp(`<([a-zA-Z][\\w-]*)\\b[^>]*\\sid=["']${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'][^>]*>`).exec(html);
  if (!m) return null;
  const tag = m[1].toLowerCase(), start = m.index;
  if (VOID.has(tag) || m[0].endsWith("/>")) return [start, start + m[0].length];
  const tr = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
  tr.lastIndex = start + m[0].length;
  let depth = 1, t;
  while ((t = tr.exec(html))) { if (t[1]) { if (--depth === 0) return [start, t.index + t[0].length]; } else if (!t[0].endsWith("/>")) depth++; }
  return null;
}
export const strip = (h) => h.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&[a-z#0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
const words = (t) => t.split(" ").filter(Boolean).length;

export function partsOf(html) {
  const found = [], re = /<(section|article|details|aside|div|h2|h3)\b[^>]*\sid=["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(html))) {
    const span = findEl(html, m[2]);
    if (!span || found.some((f) => f.span[0] < span[0] && span[1] <= f.span[1])) continue;
    const inner = html.slice(span[0], span[1]);
    if (/<h1\b/i.test(inner)) continue;
    const h = /<(h[1-4]|summary)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(inner), title = strip(h ? h[2] : inner).slice(0, 80);
    const times = [...inner.matchAll(/datetime=["']([^"']+)["']/g)].map((x) => x[1]).sort();
    const text = strip(inner);
    found.push({ id: m[2], span, title, newest: times.pop() || "", words: words(text), tag: m[1].toLowerCase(), text, h2s: (inner.match(/<h2\b/gi) || []).length });
  }
  return found;
}

const L = "[\\p{L}\\p{N}]";
const word = (alts) => new RegExp(`(?<!${L})(?:${alts})(?!${L})`, "iu");

const TITLE_OVER = word("done|finished|closed|superseded|replaced|obsolete|outdated|retired|archived?|history|older|earlier|previous|termin[ée]e?s?|fini(?:e|s|es)?|ancien(?:ne)?s?|historique|pr[ée]c[ée]dent(?:e|s|es)?|remplac[ée]e?s?|obsol[èe]te|d[ée]pass[ée]e?s?|clos");

const TEXT_OVER = word("superseded|replaced by|no longer (?:valid|true|current|used|needed|applies|holds)|obsolete|outdated|is over|are over|remplac[ée]e?s? par|n'est plus (?:valable|à jour|d'actualité)|obsol[èe]te|p[ée]rim[ée]e?s?");

const SERIES = /^(.*?(?<![\p{L}])(?:version|v|round|take|takes|pass|draft|cut|try|attempt|iteration|batch|run|tour|essai|passe|brouillon|montage|prise|r)\s*#?)(\d+)(.*)$/iu;
const DAY = 86400000;
const day = (t) => { const d = new Date(t); return isNaN(d) ? "" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short" }); };

export function looksOver(html, { secs = {}, updated = 0, linked = new Set(), now = Date.now() } = {}) {
  const parts = partsOf(html).filter((p) => p.h2s < 2 && p.words >= 5 && !linked.has(p.id));
  const times = [...html.matchAll(/datetime=["']([^"']+)["']/g)].map((x) => Date.parse(x[1])).filter((x) => !isNaN(x) && x <= now + 3600000);
  const pageNewest = Math.max(0, ...times, Number(updated) || Date.parse(updated) || 0);
  const newestPart = parts.reduce((a, p) => (p.newest && (!a || p.newest > a.newest) ? p : a), null);
  const out = new Map();
  const add = (p, why) => { if (!out.has(p.id)) out.set(p.id, { id: p.id, title: p.title, words: p.words, why }); };

  const series = new Map();
  for (const p of parts) {
    const m = SERIES.exec(p.title);
    if (!m) continue;
    const k = (m[1] + "#" + m[3].replace(/\d+/g, "#")).toLowerCase().replace(/[^\p{L}#]+/gu, " ").trim();
    if (!series.has(k)) series.set(k, []);
    series.get(k).push({ p, n: Number(m[2]) });
  }
  for (const list of series.values()) {
    if (list.length < 2) continue;
    const top = list.reduce((a, b) => (b.n > a.n ? b : a));
    for (const x of list) if (x !== top && x.n < top.n) add(x.p, `may be superseded by #${top.p.id} "${top.p.title.slice(0, 40)}"`);
  }
  for (const [i, p] of parts.entries()) {
    if (p === newestPart) continue;
    const t = p.newest ? Date.parse(p.newest) : NaN, oldish = !isNaN(t) ? pageNewest - t > DAY / 2 : i > 0;
    if (oldish && TITLE_OVER.test(p.title)) add(p, "its title says it is over");
    const body = p.text.slice(p.title.length, p.title.length + 400);
    if (TEXT_OVER.test(body)) add(p, "it says it no longer holds");
    const r = secs[p.id];
    if (r && r.read && !r.new && r.read_at && pageNewest - r.read_at > 3 * DAY && (isNaN(t) || t <= r.read_at))
      add(p, `the user read it ${day(r.read_at)}, unchanged since, and the page moved on ${day(pageNewest)}`);
    else if (!isNaN(t) && pageNewest - t > 7 * DAY) add(p, `its newest time is ${day(t)}, a week or more before the page's latest (${day(pageNewest)})`);
  }
  return [...out.values()];
}
