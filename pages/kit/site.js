
(function () {
  "use strict";
  const me = document.currentScript;
  const PAGE = (me && me.dataset.page) || "";
  let VERSION = Number(me && me.dataset.version) || 1;
  const SITE_JS = (me && me.dataset.sitejs) || "";
  const KIT = !!(me && me.dataset.kit);
  const ARCHIVED = Number(me && me.dataset.archived) || 0;

  {
    let bare = 0;
    const lazy = (m) => {
      if (m.__lpPre || m.hasAttribute("data-lp-preload") || m.closest(".lp-viewer")) return;
      m.__lpPre = true;
      const plain = m.tagName === "VIDEO" && !m.hasAttribute("poster");
      if (m.tagName === "AUDIO" || !plain || ++bare > 6) { m.preload = "none"; if (plain) setTimeout(() => wantPoster(m), 0); }
    };
    const scan = (n) => { if (n.nodeType !== 1) return; if (n.tagName === "AUDIO" || n.tagName === "VIDEO") lazy(n); else if (n.firstElementChild) n.querySelectorAll("audio,video").forEach(lazy); };
    document.querySelectorAll("audio,video").forEach(lazy);
    new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) scan(n); }).observe(document.documentElement, { childList: true, subtree: true });
  }

  const posterDue = [];
  let posterBusy = 0, posterIo = null;
  function posterNext() {
    if (posterBusy >= 2 || !posterDue.length) return;
    const m = posterDue.shift(), src = (m.getAttribute("src") || (m.querySelector("source") || { getAttribute: () => "" }).getAttribute("src") || "").replace(/[?#].*$/, "");
    if (!src || !m.isConnected || m.hasAttribute("poster")) return posterNext();
    const im = new Image(), done = () => { posterBusy--; posterNext(); };
    posterBusy++;
    im.onload = () => { if ((m.getAttribute("src") || src).replace(/[?#].*$/, "") === src && !m.hasAttribute("poster")) m.setAttribute("poster", im.src); done(); };
    im.onerror = done;
    im.src = "/api/poster?page=" + encodeURIComponent(PAGE) + "&src=" + encodeURIComponent(src);
    posterNext();
  }
  function wantPoster(m) {
    if (!PAGE) return;
    if (!posterIo) posterIo = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { posterIo.unobserve(e.target); posterDue.push(e.target); } posterNext(); }, { rootMargin: "900px" });
    posterIo.observe(m);
  }
  if (!PAGE) return;
  const qs = (o) => Object.keys(o).map((k) => k + "=" + encodeURIComponent(o[k])).join("&");
  const pad = (n) => String(n).padStart(2, "0");

  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function say(t) {
    const d = new Date(t);
    if (isNaN(d)) return "";
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
    const ago = Math.round((day(new Date()) - day(d)) / 864e5), hm = pad(d.getHours()) + ":" + pad(d.getMinutes()), date = d.getDate() + " " + MONTHS[d.getMonth()];
    return ago === 0 ? "today " + hm : ago === 1 ? "yesterday " + hm : ago > 1 && ago < 7 ? ago + " days ago, " + date + " " + hm : ago === -1 ? "tomorrow " + hm : date + " " + hm;
  }

  const tnode = (t) => { const e = document.createElement("time"); const d = new Date(t); e.setAttribute("datetime", isNaN(d) ? "" : d.toISOString()); e.textContent = say(d); return e; };
  function relTimes() {
    for (const t of document.querySelectorAll("time[datetime]")) {
      const v = t.getAttribute("datetime") || "";
      if (!/T\d\d:\d\d/.test(v) || isNaN(new Date(v))) continue;
      const s = say(v);
      if (t.textContent !== s) { if (!t.title) t.title = t.textContent.trim(); t.textContent = s; }
    }
  }
  {
    let pend = 0;
    const soon = () => { if (!pend) pend = setTimeout(() => { pend = 0; relTimes(); }, 300); };
    const startTimes = () => { relTimes(); new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true }); setInterval(relTimes, 600000); document.addEventListener("visibilitychange", () => { if (!document.hidden) relTimes(); }); };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startTimes); else startTimes();
  }

  const AUTOMATED = (() => { try { return navigator.webdriver === true; } catch (e) { return false; } })();
  async function post(url, body, keepalive) {
    const r = await fetch(url, { method: "POST", keepalive: !!keepalive, headers: Object.assign({ "content-type": "application/json" }, AUTOMATED ? { "x-lp-agent": "1" } : {}), body: JSON.stringify(Object.assign({ page: PAGE }, body)) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || "HTTP " + r.status), { code: r.status === 409 ? "conflict" : r.status === 404 ? "not_found" : r.status === 400 ? "invalid_argument" : "unavailable" });
    return j;
  }
  async function getJson(url) {
    const r = await fetch(url, { cache: "no-store" });
    if (r.status === 404) return null;
    if (!r.ok) throw Object.assign(new Error("HTTP " + r.status), { code: "unavailable" });
    return r.json();
  }
  const isDoc = (p) => p.split("/").length % 2 === 0;

  const NativeES = window.EventSource;
  const subs = new Map();
  const last = new Map();
  const stateFns = new Set();
  let es = null, esPaths = "", esState = 0, reopenT = null;
  const setState = (s) => { esState = s; for (const f of [...stateFns]) { try { f(s); } catch (e) {} } };
  function reopen() {
    clearTimeout(reopenT);
    reopenT = setTimeout(() => {
      const want = [...subs.keys()].sort().join(",");
      if (es && want === esPaths && es.readyState !== 2) return;
      const old = es;
      esPaths = want;
      if (!want) { if (old) old.close(); es = null; return; }
      const next = new NativeES("/db/watch?" + qs({ page: PAGE, paths: want }));
      next.onopen = () => { if (es === next) setState(1); };
      next.onerror = () => { if (es !== next) return; setState(next.readyState); if (next.readyState === 2) setTimeout(reopen, 5000); };
      next.onmessage = (ev) => {
        if (old && old.readyState !== 2) old.close();
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (!m || typeof m.path !== "string") return;
        if (subs.has(m.path)) last.set(m.path, ev.data);
        for (const fn of [...(subs.get(m.path) || [])]) { try { fn(m, ev.data); } catch (e) { console.error("[site] watch", e); } }
      };
      es = next;
    }, 15);
  }
  function rawWatch(path, fn) {
    let seen = null;
    const f = (m, raw) => { if (raw === seen) return; seen = raw; fn(m, raw); };
    let s = subs.get(path);
    if (!s) subs.set(path, (s = new Set()));
    s.add(f);
    if (last.has(path)) { const raw = last.get(path); setTimeout(() => { if (s.has(f)) { try { f(JSON.parse(raw), raw); } catch (e) { console.error("[site] watch", e); } } }, 0); }
    reopen();
    return () => { s.delete(f); if (!s.size && subs.get(path) === s) { subs.delete(path); last.delete(path); } reopen(); };
  }
  function watch(path, fn) { return rawWatch(path, (m) => fn("docs" in m ? m.docs : m.doc)); }

  class SharedStream extends EventTarget {
    constructor(url, paths) {
      super();
      Object.assign(this, { url, withCredentials: false, readyState: 0, onopen: null, onmessage: null, onerror: null });
      this._st = (s) => {
        if (this.readyState === 2) return;
        if (s === 1) { if (this.readyState !== 1) { this.readyState = 1; this._fire(new Event("open")); } }
        else { this.readyState = 0; this._fire(new Event("error")); }
      };
      stateFns.add(this._st);
      if (esState === 1) setTimeout(() => this._st(esState), 0);
      this._offs = paths.map((p) => rawWatch(p, (m, raw) => { if (this.readyState !== 1) this._st(1); this._fire(new MessageEvent("message", { data: raw })); }));
    }
    _fire(ev) {
      if (this.readyState === 2) return;
      const h = this["on" + ev.type];
      if (typeof h === "function") { try { h.call(this, ev); } catch (e) { console.error("[site] stream", e); } }
      this.dispatchEvent(ev);
    }
    close() { if (this.readyState === 2) return; this.readyState = 2; stateFns.delete(this._st); this._offs.forEach((off) => off()); }
  }
  function PageEventSource(url, init) {
    let u = null;
    try { u = new URL(String(url), location.href); } catch (e) {}
    const ours = u && u.origin === location.origin && u.pathname === "/db/watch" && (u.searchParams.get("page") || "demo") === PAGE;
    if (!ours) return new NativeES(url, init);
    return new SharedStream(String(url), (u.searchParams.get("paths") || "").split(",").filter(Boolean));
  }
  PageEventSource.CONNECTING = 0; PageEventSource.OPEN = 1; PageEventSource.CLOSED = 2;
  if (NativeES) try { Object.defineProperty(window, "EventSource", { value: PageEventSource, writable: true, configurable: true }); } catch (e) {}

  const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));
  function docSnap(path, d) {
    return { id: path.split("/").pop(), ref: docRef(path), exists: !!d, version: d ? d.version : 0,
      data: () => (d ? clone(d.data) : undefined), get: (f) => (d && d.data ? clone(d.data[f]) : undefined),
      metadata: { fromCache: false, hasPendingWrites: false } };
  }
  function docRef(path) {
    return {
      id: path.split("/").pop(), path,
      get: async () => docSnap(path, await getJson("/db/doc?" + qs({ page: PAGE, path }))),
      set: (data) => post("/db/set", { path, data: clone(data) }).then(() => undefined),
      update: (data) => post("/db/update", { path, data: clone(data) }).then(() => undefined),
      delete: () => post("/db/remove", { path }).then(() => undefined),
      onSnapshot: (next, error) => watch(path, (d) => { try { next(docSnap(path, d)); } catch (e) { if (error) error(e); } }),
    };
  }
  const OPS = {
    "==": (a, b) => a === b, eq: (a, b) => a === b, "!=": (a, b) => a !== b, ne: (a, b) => a !== b,
    "<": (a, b) => a < b, lt: (a, b) => a < b, "<=": (a, b) => a <= b, lte: (a, b) => a <= b,
    ">": (a, b) => a > b, gt: (a, b) => a > b, ">=": (a, b) => a >= b, gte: (a, b) => a >= b,
    in: (a, b) => Array.isArray(b) && b.includes(a), "not-in": (a, b) => Array.isArray(b) && !b.includes(a),
    "array-contains": (a, b) => Array.isArray(a) && a.includes(b),
  };
  function query(path, q) {
    const run = (list) => {
      let docs = (list || []).filter((d) => d && d.data).filter((d) => q.where.every(([f, op, v]) => (OPS[op] || (() => false))(d.data[f], v)));
      if (q.order) docs.sort((a, b) => { const x = a.data[q.order[0]], y = b.data[q.order[0]]; const c = x < y ? -1 : x > y ? 1 : 0; return q.order[1] === "desc" ? -c : c; });
      if (q.limit) docs = docs.slice(0, q.limit);
      const snaps = docs.map((d) => docSnap(path + "/" + d.id, d));
      return { docs: snaps, size: snaps.length, empty: !snaps.length, forEach: (fn) => snaps.forEach(fn), docChanges: () => [], metadata: { fromCache: false, hasPendingWrites: false } };
    };
    return {
      path,
      doc: (id) => docRef(path + "/" + id),
      where: (f, op, v) => query(path, Object.assign({}, q, { where: q.where.concat([[f, op, v]]) })),
      orderBy: (f, dir) => query(path, Object.assign({}, q, { order: [f, dir || "asc"] })),
      limit: (n) => query(path, Object.assign({}, q, { limit: n })),
      get: async () => run(await getJson("/db/col?" + qs({ page: PAGE, path }))),
      onSnapshot: (next, error) => watch(path, (list) => { try { next(run(list)); } catch (e) { if (error) error(e); } }),
    };
  }
  const db = Object.freeze({
    doc: (path) => docRef(path.replace(/^data\/users\/me(?=\/|$)/, "data/users/me")),
    collection: (path) => query(path, { where: [], order: null, limit: 0 }),
  });

  const user = Object.freeze({
    id: async () => "me", isOwner: async () => true, canEdit: async () => true, can: async () => true,
    me: async () => ({ id: "me", name: "the user" }), profiles: async (ids) => Object.fromEntries((ids || []).map((i) => [i, { id: i, name: i === "me" ? "the user" : "" }])),
    search: async () => [],
  });
  const describe = (el) => {
    if (!el) return "";
    const sec = el.closest && el.closest("section[id], [id]");
    return (sec && sec.id) || "";
  };
  const comments = Object.freeze({
    canSendToClaude: async () => "available",
    anchorFor: async (target) => ({ element: describe(target && target.element ? target.element : target) }),
    openComposer: async () => {},
    sendToClaude: async (t) => { await post("/api/wake", { kind: "send", text: (t && t.text) || "", where: t && t.anchor ? t.anchor : null }); window.dispatchEvent(new Event("lp-site-wake")); return { threadId: "local_" + Date.now(), commentId: "local_" + Date.now() }; },
    create: async (t) => { await post("/api/wake", { kind: "comment", text: (t && t.text) || "", where: t && t.anchor ? t.anchor : null }); window.dispatchEvent(new Event("lp-site-wake")); return { threadId: "local_" + Date.now(), commentId: "local_" + Date.now() }; },
  });
  if (!KIT && !window.claude) {
    const caps = { db, user, comments };
    window.claude = Object.freeze({ use: (name) => Promise.resolve(caps[name] || null) });
  }

  const FIELDS = "textarea, input[type=text], input:not([type]), [contenteditable]:not([contenteditable=false])";
  const isBox = (el) => !!(el && el.matches && el.matches(FIELDS) && !el.closest(".lp-site-ui") && !(el.parentElement && el.parentElement.closest("[contenteditable]:not([contenteditable=false])")));
  const val = (f) => (f.isContentEditable ? f.innerText : f.value);
  const setVal = (f, v) => { if (f.isContentEditable) f.innerText = v; else f.value = v; };
  const keyOf = (f) => (f.id || f.getAttribute("name") || f.dataset.key || "box" + [...document.querySelectorAll(FIELDS)].filter(isBox).indexOf(f)).replace(/[^A-Za-z0-9_\-.~:@+]/g, "_").slice(0, 180);
  const baseOf = (f) => (f.isContentEditable ? (f.__lpBase != null ? f.__lpBase : (f.__lpBase = f.innerText)) : f.defaultValue || "");

  const WRITING_MS = 30000;
  const timers = new Map(), dirty = new Set(), saving = new Map(), typedAt = new Map();
  const saved = new Map();
  const writing = (k) => dirty.has(k) || saving.has(k) || Date.now() - (typedAt.get(k) || 0) < WRITING_MS;
  const sigOf = (agents, d) => JSON.stringify([agents, d ? [d.text, d.base, d.at, d.by] : null]);
  const statusOf = (f) => (f.nextElementSibling && f.nextElementSibling.classList.contains("lp-site-save") ? f.nextElementSibling : null);
  function status(f, msg, bad) {
    let st = statusOf(f);
    if (!st) {
      st = document.createElement("span");
      st.className = "lp-site-save lp-site-ui";
      st.setAttribute("role", "status");
      f.after(st);
    }
    if (Array.isArray(msg)) st.replaceChildren(...msg); else st.textContent = msg;
    st.style.cssText = "display:block;margin:4px 0 8px;font:12px/1.5 -apple-system,BlinkMacSystemFont,sans-serif;" + (bad ? "color:#b3261e;background:#fdecea;padding:4px 8px;border-radius:4px;font-weight:600" : "color:#5f6b7a");
  }
  function textButton(f, label, text) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.style.cssText = "font:inherit;font-weight:600;color:inherit;background:none;border:1px solid currentColor;border-radius:6px;padding:1px 8px;margin:0;cursor:pointer";
    b.addEventListener("click", () => { const k = keyOf(f); setVal(f, text); f.__lpTheirs = null; typedAt.set(k, Date.now()); dirty.add(k); save(f); });
    return b;
  }
  function save(f) {
    const k = keyOf(f);
    clearTimeout(timers.get(k));
    if (!dirty.has(k)) return;
    dirty.delete(k);
    const data = { key: k, text: val(f), base: baseOf(f), at: new Date().toISOString() };
    saving.set(k, (saving.get(k) || 0) + 1);
    post("/db/set", { path: "fields/" + k, data }, data.text.length + data.base.length < 15000)
      .then((r) => {
        const cur = saved.get(k);
        if (!cur || !(cur.version > r.version)) saved.set(k, { data, version: r.version, ours: true });
        if (dirty.has(k)) return;
        if (!cur || !(cur.version > r.version)) { f.__lpSig = sigOf(baseOf(f), data); f.__lpShown = data.text; }
        const theirs = f.__lpTheirs;
        status(f, ["Saved ", tnode(data.at)].concat(theirs != null && theirs !== data.text ? [". The agent changed this text while you were writing. ", textButton(f, "Use the agent's text", theirs)] : []));
      })
      .catch((e) => { dirty.add(k); status(f, "Not saved (" + (e.code || "error") + "). Copy your text before you leave.", true); })
      .then(() => { const n = (saving.get(k) || 1) - 1; if (n) saving.set(k, n); else saving.delete(k); followBoxes(); });
  }
  function putText(f, v) {
    const here = document.activeElement === f && typeof f.selectionStart === "number", s = here ? f.selectionStart : 0, all = here && s === 0 && f.selectionEnd > 0 && f.selectionEnd === f.value.length;
    setVal(f, v);
    if (here) try { f.setSelectionRange(all ? 0 : Math.min(s, v.length), all ? v.length : Math.min(s, v.length)); } catch (e) {}
  }
  function follow(f) {
    const k = keyOf(f), d = (saved.get(k) || {}).data, agents = baseOf(f), v = val(f), first = f.__lpSig == null;
    const live = !!d && d.base === agents, want = live ? d.text : agents, byAgent = !!d && d.by === "agent";
    const moved = !first && f.__lpAgents !== agents;
    f.__lpSig = sigOf(agents, d); f.__lpAgents = agents;
    if (writing(k)) {
      const theirs = moved ? want : live && byAgent ? d.text : null;
      if (theirs == null || theirs === v) return false;
      f.__lpTheirs = theirs;
      dirty.add(k);
      clearTimeout(timers.get(k));
      timers.set(k, setTimeout(() => save(f), 700));
      return false;
    }
    if (v !== agents && v !== f.__lpShown && !(d && v === d.text) && !(first && live)) return false;
    if (v !== want) putText(f, want);
    f.__lpShown = want; f.__lpTheirs = null;
    const mine = !d ? null : byAgent ? d.yours : d, back = mine && typeof mine.text === "string" && mine.text !== want ? mine : null;
    const say = live && want !== agents ? [byAgent ? "Changed by the agent " : "Your edit, saved ", tnode(d.at)] : back ? ["New draft from the agent"] : [];
    if (back) say.push(". Your edit of ", tnode(back.at), " is kept. ", textButton(f, "Bring back my edit", back.text));
    if (say.length) status(f, say); else if (statusOf(f)) statusOf(f).remove();
    return v !== want;
  }
  let boxesReady = false;
  function followBoxes(keepPlace) {
    if (KIT || !boxesReady) return [];
    const due = [...document.querySelectorAll(FIELDS)].filter((f) => isBox(f) && f.__lpSig !== sigOf(baseOf(f), (saved.get(keyOf(f)) || {}).data));
    if (!due.length) return [];
    const p = keepPlace ? place() : null, changed = due.filter(follow), p2 = p && place();
    if (p && p.text && p2.text === p.text && Math.abs(p2.top - p.top) > 1) window.scrollBy(0, p2.top - p.top);
    return changed;
  }
  if (!KIT) {
    document.addEventListener("input", (e) => {
      const f = e.target;
      if (!isBox(f)) return;
      const k = keyOf(f);
      baseOf(f);
      dirty.add(k); typedAt.set(k, Date.now());
      status(f, "Saving…");
      clearTimeout(timers.get(k));
      timers.set(k, setTimeout(() => save(f), 700));
    }, true);
    document.addEventListener("focusout", (e) => { if (isBox(e.target)) save(e.target); }, true);
    const flush = () => { for (const f of document.querySelectorAll(FIELDS)) if (isBox(f) && dirty.has(keyOf(f))) save(f); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });

    let heard = false, parsed = false;
    const ready = () => { if (!heard || !parsed) return; const load = !boxesReady; boxesReady = true; followBoxes(!load); };
    watch("fields", (list) => {
      if (!Array.isArray(list)) return;
      const now = new Map(list.filter((x) => x && x.data && typeof x.data.text === "string").map((x) => [x.id, { data: x.data, version: x.version, ours: false }]));
      for (const [k, o] of saved) { const n = now.get(k); if (o.ours && (!n || n.version < o.version)) now.set(k, o); }
      saved.clear();
      for (const [k, o] of now) saved.set(k, o);
      heard = true; ready();
    });
    const start = () => setTimeout(() => { parsed = true; ready(); }, 50);
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  }

  const LAND_KEY = "lp-site-land:" + PAGE;

  const inClosedDetails = (el) => {
    for (let d = el.closest("details"); d; d = d.parentElement && d.parentElement.closest("details")) {
      if (d.open) continue;
      const s = d.querySelector(":scope > summary");
      if (!s || !s.contains(el)) return true;
    }
    return false;
  };
  const foldedAway = (m) => !!m.closest(".lp-rf-hide,.lp-sec.lp-collapsed") || (!!m.closest(".lp-rf") && !m.closest(".lp-rf-keep")) || inClosedDetails(m);
  const shown = (m) => m.getClientRects().length > 0 && !foldedAway(m);
  const audible = (m) => !m.paused && !m.ended && !m.muted && m.volume > 0;
  const pageMedia = () => [...document.querySelectorAll("video,audio")].filter((m) => m.classList.contains("lp-player-video") || !m.closest(".lp-site-ui,.lp-ui"));
  let takesDone = null;
  const takesDrawn = new Promise((r) => { takesDone = r; setTimeout(r, 1500); });
  const hushFolded = () => { for (const m of document.querySelectorAll("video,audio")) if (audible(m) && foldedAway(m)) try { m.pause(); } catch (e) {} };
  let lastStarted = null;
  document.addEventListener("play", (e) => { if (!e.target.muted) lastStarted = e.target; }, true);
  document.addEventListener("toggle", hushFolded, true);
  if (KIT) document.addEventListener("click", () => setTimeout(hushFolded, 50), true);
  let landed = null;
  function landedMedia() {
    const left = ((landed && landed.vids) || []).filter((o) => o.src);
    const pairs = [];
    for (const m of pageMedia()) {
      const src = m.getAttribute("src") || "", i = left.findIndex((o) => o.src === (m.currentSrc || src) || o.src.endsWith("/" + (src || "-")));
      if (i >= 0) pairs.push([m, left.splice(i, 1)[0]]);
    }
    return pairs;
  }
  const landedMain = () => (landedMedia().find(([, o]) => o.main) || [null])[0];
  let landing = false, lastKey = 0, pointerIsDown = false;
  document.addEventListener("input", () => { lastKey = Date.now(); }, true);
  document.addEventListener("keydown", () => { lastKey = Date.now(); }, true);
  document.addEventListener("pointerdown", () => { pointerIsDown = true; }, true);
  document.addEventListener("pointerup", () => { pointerIsDown = false; }, true);
  document.addEventListener("pointercancel", () => { pointerIsDown = false; }, true);
  const note = (parts, bg) => {
    const b = document.createElement("div");
    b.className = "lp-site-ui lp-site-land";
    b.setAttribute("role", "status");
    b.replaceChildren(...parts);
    b.style.cssText = "position:fixed;z-index:2147483000;left:50%;transform:translateX(-50%);top:calc(10px + env(safe-area-inset-top,0px));max-width:calc(100% - 32px);box-sizing:border-box;font:600 13px/1.35 -apple-system,BlinkMacSystemFont,sans-serif;padding:8px 14px;border-radius:999px;background:" + bg + ";color:#fff;box-shadow:0 2px 10px rgba(0,0,0,.25);pointer-events:none;text-align:center";
    (document.body || document.documentElement).append(b);
    return b;
  };
  const PLACE_SEL = "p,li,h1,h2,h3,h4,pre,td,figure,blockquote,summary,dt,dd,img,video";
  const placeText = (el) => (el.textContent || el.getAttribute("src") || "").replace(/\s+/g, " ").trim().slice(0, 120);
  function place() {

    const all = [...document.body.querySelectorAll(PLACE_SEL)].filter((e) => !e.closest(".lp-site-ui,.lp-ui"));
    const el = all.find((e) => { const r = e.getBoundingClientRect(); return r.height > 0 && r.bottom > 8; });
    if (!el) return { y: window.scrollY };
    const text = placeText(el);
    return { text, tag: el.tagName, nth: all.filter((e) => e.tagName === el.tagName && placeText(e) === text).indexOf(el), top: el.getBoundingClientRect().top, y: window.scrollY };
  }
  function land(v, at) {
    if (landing) return;
    landing = true;
    const t0 = Date.now();
    note(at ? ["A newer version of this page, ", tnode(at), ": it comes in a moment"] : ["A newer version of this page: it comes in a moment"], "#b3261e");
    const go = () => {
      const sel = document.getSelection();
      const busy = Date.now() - lastKey < 2000 || pointerIsDown || (sel && !sel.isCollapsed && String(sel).trim());
      if (busy && Date.now() - t0 < 15000) { setTimeout(go, 500); return; }
      if (!KIT) { inPlace(v, at).then((ok) => { if (!ok) reloadTo(v, at); }); return; }
      reloadTo(v, at);
    };
    setTimeout(go, 700);
  }
  function reloadTo(v, at) {
      try {
        const all = pageMedia(), on = all.filter((m) => audible(m) && shown(m)), main = on.includes(lastStarted) ? lastStarted : on[on.length - 1];
        const topOf = (m) => { const r = m.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight ? r.top : null; };
        const vids = all.map((m) => ({ src: m.currentSrc || m.getAttribute("src") || "", t: m.currentTime || 0, playing: !m.paused && !m.ended, muted: m.muted, vol: m.volume, main: m === main, top: m === main ? topOf(m) : null }));
        sessionStorage.setItem(LAND_KEY, JSON.stringify({ from: VERSION, v, at: at || "", place: place(), vids }));
      } catch (e) {}
      location.reload();
  }

  const OURS = ".lp-ui,.lp-site-ui,.lp-check,.lp-site-land,.lp-newbar,.lp-rfb";
  const ourScript = (n) => n.nodeType === 1 && n.tagName === "SCRIPT" && (n.id === "lp-site-stamp" || /\/kit\/site\.js|talk\.js|:7788\//.test(n.getAttribute("src") || ""));
  const skipOld = (n) => (n.nodeType === 1 && (n.matches(OURS) || n.tagName === "SCRIPT" || n.shadowRoot)) || n.nodeType === 8;
  const skipNew = (n) => (n.nodeType === 1 && n.tagName === "SCRIPT") || n.nodeType === 8;
  const scriptsOf = (root) => [...root.querySelectorAll("script")].filter((x) => !ourScript(x)).map((x) => (x.getAttribute("src") || "") + "|" + x.textContent.trim()).join("\n");
  const INTERACTIVE = "button,input,select,textarea,[onclick],[contenteditable],[data-action]";

  const ctl = (el) => el.nodeType === 1 && [el, ...el.querySelectorAll(INTERACTIVE)].some((x) => x.matches(INTERACTIVE) && !x.hasAttribute("data-lp-play"));
  async function inPlace(v, at) {
    try {
      const r = await fetch(location.pathname, { cache: "no-store" });
      if (!r.ok) return false;
      const doc = new DOMParser().parseFromString(await r.text(), "text/html");
      if (!doc.body) return false;
      const own = scriptsOf(document), mine = !!own.trim();
      if (own !== scriptsOf(doc)) return false;
      const changed = [];

      const sigs = new WeakMap();
      const sig = (n) => {
        if (n.nodeType === 3) return "#" + n.data.replace(/\s+/g, " ").trim();
        if (n.nodeType !== 1) return "";
        if (sigs.has(n)) return sigs.get(n);
        const c = n.cloneNode(true);
        for (const x of c.querySelectorAll(OURS)) x.remove();
        for (const t of [c, ...c.querySelectorAll("*")]) {
          if (t.tagName === "TIME" && t.hasAttribute("datetime")) { t.textContent = t.getAttribute("datetime"); t.removeAttribute("title"); }
          if (t.classList) { for (const k of [...t.classList]) if (/^lp-/.test(k)) t.classList.remove(k); if (!t.classList.length) t.removeAttribute("class"); }
          for (const at of [...(t.attributes || [])]) if (/^data-lp/.test(at.name) || at.name === "style") t.removeAttribute(at.name);
        }
        const v = c.outerHTML.replace(/\s+/g, " ");
        sigs.set(n, v);
        return v;
      };
      const sameKind = (a, b) => a.nodeType === b.nodeType && (a.nodeType !== 1 || (a.tagName === b.tagName && (a.id || "") === (b.id || "")));
      const ourClasses = (el) => [...el.classList].filter((c) => /^lp-/.test(c));
      function patch(o, n) {
        if (o.nodeType === 3) { if (o.data !== n.data) { o.data = n.data; changed.push(o.parentElement); } return; }
        if (o.nodeType !== 1) return;
        if (o.tagName === "TIME" && o.getAttribute("datetime") === n.getAttribute("datetime")) return;
        const media = o.tagName === "VIDEO" || o.tagName === "AUDIO";
        for (const a of [...o.attributes]) if (!n.hasAttribute(a.name) && a.name !== "class" && !/^data-lp/.test(a.name) && a.name !== "style" && !(a.name === "aria-pressed" && o.hasAttribute("data-lp-play")) && !(media && (a.name === "preload" || (a.name === "poster" && a.value.includes("/api/poster?"))))) o.removeAttribute(a.name);
        for (const a of [...n.attributes]) {
          if (media && a.name === "preload") continue;
          if (a.name === "class") { const want = [...new Set([...a.value.split(/\s+/).filter(Boolean), ...ourClasses(o)])].join(" "); if (o.getAttribute("class") !== want) o.setAttribute("class", want); continue; }
          if (o.getAttribute(a.name) === a.value) continue;

          if ((a.name === "src" || a.name === "poster") && /^(VIDEO|AUDIO|SOURCE|IMG)$/.test(o.tagName) && String(o.getAttribute(a.name) || "").replace(/[?#].*$/, "") === a.value.replace(/[?#].*$/, "")) {
            const m = o.tagName === "SOURCE" ? o.parentElement : o;
            if (m && (m.tagName === "VIDEO" || m.tagName === "AUDIO") && !m.paused) m.addEventListener("pause", () => o.setAttribute(a.name, a.value), { once: true });
            else o.setAttribute(a.name, a.value);
            continue;
          }
          if ((o.tagName === "VIDEO" || o.tagName === "AUDIO") && a.name === "src") { const t = o.currentTime || 0; o.setAttribute("src", a.value); o.addEventListener("loadedmetadata", () => { try { o.currentTime = t; } catch (e) {} }, { once: true }); changed.push(o); continue; }
          o.setAttribute(a.name, a.value); changed.push(o);
        }
        if (!n.hasAttribute("class") && ourClasses(o).length) o.setAttribute("class", ourClasses(o).join(" "));

        if (o.tagName === "TEXTAREA" && o.defaultValue !== n.defaultValue) { const seen = o.value; o.defaultValue = n.defaultValue; if (o.value !== seen) o.value = seen; }
        if (/^(TEXTAREA|INPUT|SELECT)$/.test(o.tagName)) return;
        if (o.__lpBase != null && isBox(o)) { if (o.innerText !== o.__lpBase) return; o.__lpBase = null; }
        kids(o, n);
      }
      function kids(op, np) {
        const ol = [...op.childNodes].filter((x) => !skipOld(x)), nl = [...np.childNodes].filter((x) => !skipNew(x));
        let i = 0;
        for (let idx = 0; idx < nl.length; idx++) {
          const nk = nl[idx];
          let j = -1;

          for (let k = i; k < ol.length && k < i + 30; k++) if (sameKind(ol[k], nk) && ((ol[k].nodeType === 1 && ol[k].id) || sig(ol[k]) === sig(nk))) { j = k; break; }

          if (j < 0 && ol[i] && sameKind(ol[i], nk) && !nl.slice(idx + 1, idx + 31).some((x) => sameKind(ol[i], x) && sig(ol[i]) === sig(x))) j = i;
          if (j < 0) {
            const add = document.importNode(nk, true);
            if (mine && ctl(add)) throw new Error("new controls");
            op.insertBefore(add, ol[i] || null);
            if (add.nodeType === 1) changed.push(add); else if (add.nodeType === 3 && add.data.trim()) changed.push(op);
            continue;
          }
          for (let k = i; k < j; k++) { if (ol[k].nodeType === 3 && !ol[k].data.trim()) { ol[k].remove(); continue; } if (mine && ctl(ol[k])) throw new Error("controls removed"); ol[k].remove(); }
          patch(ol[j], nk);
          i = j + 1;
        }
        for (let k = i; k < ol.length; k++) ol[k].remove();
      }

      const trial = document.body.cloneNode(true);
      for (const x of trial.querySelectorAll(OURS)) x.remove();
      try { const keep = changed.length; kids(trial, doc.body); changed.length = keep; } catch (e) { return false; }
      const p = place();
      if (doc.title && doc.title !== document.title) document.title = doc.title;

      const ni = [...doc.querySelectorAll("link[data-lp-icon]")], oi = [...document.querySelectorAll("link[data-lp-icon]")];
      ni.forEach((x, k) => { if (oi[k] && oi[k].getAttribute("href") !== x.getAttribute("href")) oi[k].setAttribute("href", x.getAttribute("href")); });
      const ns = [...doc.querySelectorAll("style")].map((x) => x.textContent), os = [...document.querySelectorAll("style")].filter((x) => !x.closest(OURS) && !/lp-new|lp-check|lp-site/.test(x.textContent.slice(0, 400)));
      ns.forEach((t, k) => { if (os[k] && os[k].textContent !== t) os[k].textContent = t; });
      kids(document.body, doc.body);
      changed.push(...followBoxes());
      const p2 = place();
      if (p.text && p2.text === p.text && Math.abs(p2.top - p.top) > 1) window.scrollBy(0, p2.top - p.top);
      else if (p.text) { const same = [...document.body.querySelectorAll((p.tag || "p").toLowerCase())].filter((e) => placeText(e) === p.text); const el = same[Math.max(0, Math.min(same.length - 1, p.nth || 0))]; if (el) window.scrollBy(0, el.getBoundingClientRect().top - p.top); }
      VERSION = Number(v) || VERSION + 1;
      try { relTimes(); } catch (e) {}
      const seen = new Set();
      for (const el of changed) {
        let b = el && el.nodeType === 1 ? el : null;
        while (b && b !== document.body && !/^(P|LI|H[1-6]|PRE|TD|TR|FIGURE|BLOCKQUOTE|SUMMARY|DT|DD|IMG|VIDEO|SECTION|DIV)$/.test(b.tagName)) b = b.parentElement;
        if (!b || b === document.body || seen.has(b)) continue;
        seen.add(b);
        b.classList.add("lp-new");
        const old = b.style.backgroundColor; b.style.transition = "background-color 1.6s"; b.style.backgroundColor = "rgba(47,111,228,.16)";
        setTimeout(() => { b.style.backgroundColor = old; setTimeout(() => { b.style.transition = ""; }, 1700); }, 1400);
      }
      for (const x of document.querySelectorAll(".lp-site-land")) x.remove();
      const n = note(at ? ["Updated ", tnode(at), " in place: the changes are marked in blue"] : ["Updated in place: the changes are marked in blue"], "#1f7a4a");
      setTimeout(() => n.remove(), 5000);
      landing = false;
      return true;
    } catch (e) { console.error("[site] in place", e); return false; }
  }

  try {
    const raw = sessionStorage.getItem(LAND_KEY) || sessionStorage.getItem("lp-site-scroll:" + PAGE);
    sessionStorage.removeItem(LAND_KEY); sessionStorage.removeItem("lp-site-scroll:" + PAGE);
    if (raw) {
      const st = landed = /^\d+(\.\d+)?$/.test(raw) ? { place: { y: Number(raw) } } : JSON.parse(raw);
      const toPlace = () => {
        const [m, o] = landedMedia().find(([, x]) => x.main) || [];
        if (m && o.top != null && shown(m)) { window.scrollBy(0, m.getBoundingClientRect().top - o.top); return; }
        const p = st.place || {};
        if (p.text) {
          const same = [...document.body.querySelectorAll((p.tag || "p").toLowerCase())].filter((e) => !e.closest(".lp-site-ui,.lp-ui") && placeText(e) === p.text);
          const el = same[Math.max(0, Math.min(same.length - 1, p.nth || 0))] || [...document.body.querySelectorAll((p.tag || "p").toLowerCase())].find((e) => placeText(e).startsWith(p.text.slice(0, 40)));
          if (el) { window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - (p.top || 0)); return; }
        }
        if (p.y != null) window.scrollTo(0, Number(p.y) || 0);
      };
      const back = () => {
        const main = landedMain();
        const kitOpen = (m) => { const s = m.closest(".lp-sec.lp-collapsed"), b = s && s.querySelector(".lp-show"); if (b) b.click(); };
        for (let d = main && main.closest("details"); d; d = d.parentElement && d.parentElement.closest("details")) d.open = true;
        toPlace();
        setTimeout(toPlace, 900);
        for (const [m, o] of landedMedia()) {
          const goesOn = o.main || (o.playing && o.muted);
          if (o.playing) { if (o.muted) m.muted = true; if (o.vol >= 0) m.volume = o.vol; }
          const goOn = (tries) => {
            if (o.main) kitOpen(m);
            if (!shown(m)) { if (tries) setTimeout(goOn, 150, tries - 1); return; }
            if (!o.main || ![...document.querySelectorAll("video,audio")].some((x) => x !== m && audible(x))) m.play().catch(() => {});
          };
          const seek = () => { try { m.currentTime = o.t; if (goesOn) goOn(20); } catch (e) {} };
          if (m.readyState >= 1) { seek(); continue; }
          m.addEventListener("loadedmetadata", seek, { once: true });
          if (goesOn && m.preload === "none") { m.preload = "auto"; m.load(); }
        }
        if (KIT) for (const ms of [900, 3000]) setTimeout(() => { if (main && !main.paused) kitOpen(main); hushFolded(); }, ms);
        if (st.v) { const n = note(st.at ? ["Updated ", tnode(st.at), ": you are reading the new version"] : ["Updated: you are reading the new version"], "#1f7a4a"); setTimeout(() => n.remove(), 6000); }
      };
      const backSoon = () => takesDrawn.then(() => setTimeout(back, 60));
      if (document.readyState === "complete") backSoon(); else window.addEventListener("load", backSoon);
    }
  } catch (e) {}

  function drawArchived(a) {
    const n = (a && Number(a.n)) || 0;
    let el = document.querySelector(".lp-archived");
    if (!n) { if (el) el.remove(); return; }
    if (!document.getElementById("lp-archived-css")) { const st = document.createElement("style"); st.id = "lp-archived-css"; st.textContent = ".lp-archived{max-width:46rem;margin:2.5rem auto 1.5rem;padding:0 16px;text-align:center;font:13px/1.4 -apple-system,system-ui,sans-serif;opacity:.7}.lp-archived a{color:inherit}"; document.head.append(st); }
    if (!el) { el = document.createElement("p"); el.className = "lp-site-ui lp-archived"; document.body.appendChild(el); }
    const t = n + " older part" + (n > 1 ? "s" : "") + ", taken off the page once over";
    if (el.textContent !== t) { el.textContent = ""; const l = document.createElement("a"); l.href = "archive/index.html"; l.textContent = t; el.appendChild(l); }
  }
  if (!KIT && ARCHIVED) { if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => drawArchived({ n: ARCHIVED })); else drawArchived({ n: ARCHIVED }); }
  async function check() {
    if (landing) return;
    const m = await getJson("/api/pages/" + encodeURIComponent(PAGE) + "?sj=2").catch(() => null);
    if (m && !KIT) drawArchived(m.archived);
    if (m && Number(m.version) > VERSION) land(m.version, m.updated_at);
    else if (m && m.site_js && SITE_JS && String(m.site_js) !== SITE_JS) toolsDue = String(m.site_js);
  }

  let toolsDue = "";
  function toolsReload() {
    if (!toolsDue || landing || document.visibilityState !== "hidden") return;
    let tried = null; try { tried = sessionStorage.getItem("lp-sitejs-tried"); } catch (e) {}
    if (tried === toolsDue) return;
    try { sessionStorage.setItem("lp-sitejs-tried", toolsDue); } catch (e) {}
    reloadTo(0);
  }
  document.addEventListener("visibilitychange", toolsReload);
  setInterval(() => { if (document.visibilityState === "visible") check(); }, 5000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") check(); });
  window.addEventListener("focus", check);

  if (KIT) {
    const since = new Map();
    setInterval(() => {
      const now = Date.now();
      for (const c of document.querySelectorAll(".lp-chip")) {
        if (c.hidden || !c.isConnected) { since.delete(c); continue; }
        if (!since.has(c)) since.set(c, now);
        else if (now - since.get(c) > 12000 && now - lastKey > 2000 && !pointerIsDown) { since.delete(c); c.click(); }
      }
    }, 1000);
  }

  if (KIT) {
    const CSS = '.lp-sec.lp-collapsed > .lp-body[hidden="until-found"], .lp-card.lp-compact > .lp-msgs[hidden="until-found"] { display: block !important; content-visibility: hidden; height: 0; margin: 0; padding: 0; border: 0; overflow: hidden; }';
    const native = () => document.documentElement.dataset.lpFindable === "1";
    const isSec = (el) => el.classList.contains("lp-sec");
    const partOf = (el) => el.querySelector(isSec(el) ? ":scope > .lp-body" : ":scope > .lp-msgs");
    const sync = (el) => {
      const part = partOf(el);
      if (!part) return;
      const hide = el.classList.contains(isSec(el) ? "lp-collapsed" : "lp-compact");
      if (hide && part.getAttribute("hidden") !== "until-found") part.setAttribute("hidden", "until-found");
      else if (!hide && part.getAttribute("hidden") === "until-found") part.removeAttribute("hidden");
      if (part.__lpFind) return;
      part.__lpFind = true;
      part.addEventListener("beforematch", () => {
        if (native()) return;
        const b = isSec(el) ? el.classList.contains("lp-collapsed") && el.querySelector(".lp-show") : el.classList.contains("lp-compact") && el.querySelector(".lp-csum");
        if (b) b.click();
      });
    };
    const start = () => {
      if (native()) return;
      const st = document.createElement("style");
      st.textContent = CSS;
      document.head.append(st);
      document.querySelectorAll(".lp-sec, .lp-card").forEach(sync);
      new MutationObserver((ms) => {
        if (native()) return;
        for (const m of ms) {
          if (m.type === "attributes") { if (m.target.matches(".lp-sec, .lp-card")) sync(m.target); continue; }
          for (const n of m.addedNodes) if (n.nodeType === 1) { if (n.matches(".lp-sec, .lp-card")) sync(n); n.querySelectorAll(".lp-sec, .lp-card").forEach(sync); }
        }
      }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] });
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
  }

  const NEEDS_CSS = `
.lp-check{--k-bg:#fff5f4;--k-line:#efc4bf;--k-fg:#1b2230;--k-mut:#5f6b7a;--k-red:#b3261e;--k-ok:#1f7a4a;--k-okbg:#eef8f2;
  box-sizing:border-box;max-width:100%;margin:14px 0 18px;padding:12px 14px;border:1px solid var(--k-line);border-left:4px solid var(--k-red);
  border-radius:8px;background:var(--k-bg);color:var(--k-fg);font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;text-align:left}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .lp-check{--k-bg:#2b1b1a;--k-line:#5e302c;--k-fg:#ece6e5;--k-mut:#aaa3a0;--k-red:#ff8a7a;--k-ok:#6fd39c;--k-okbg:#16291f}}
:root[data-theme="dark"] .lp-check{--k-bg:#2b1b1a;--k-line:#5e302c;--k-fg:#ece6e5;--k-mut:#aaa3a0;--k-red:#ff8a7a;--k-ok:#6fd39c;--k-okbg:#16291f}
.lp-check.lp-check-done{border-left-color:var(--k-ok);background:var(--k-okbg);border-color:var(--k-line)}
.lp-check-h{margin:0 0 8px;font-weight:700;font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:var(--k-red)}
.lp-check-done .lp-check-h{color:var(--k-ok)}
.lp-check ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.lp-check li{margin:0;padding:0}
.lp-check-row{display:flex;gap:6px;align-items:flex-start}
.lp-check-box{flex:none;display:block;padding:4px;margin:-4px 0 -4px -4px;cursor:pointer;border-radius:6px}
.lp-check-box:hover{background:rgba(0,0,0,.06)}
.lp-check input{display:block;width:18px;height:18px;margin:2px 0 0;accent-color:var(--k-red);cursor:pointer}
.lp-check-rc{white-space:nowrap}
.lp-check-t{min-width:0;overflow-wrap:anywhere}
.lp-check-t a{color:inherit}
.lp-check-m{display:block;font-size:12px;color:var(--k-mut)}
.lp-check li.lp-done .lp-check-t>span:first-child{text-decoration:line-through;color:var(--k-mut)}
.lp-check li.lp-done input{accent-color:var(--k-ok)}`;
  let needsEl = null, needsList = [];
  const DONE_KEEP_MS = 24 * 3600e3;

  function titleBlock() {
    const h1 = document.querySelector("h1"), hd = h1 && h1.closest("header");
    return h1 && (hd && !hd.querySelector("section,h2") ? hd : h1);
  }
  function needsPlace(el) {
    const kitHead = document.querySelector(".lp-main > .lp-head");
    if (kitHead) { if (kitHead.nextElementSibling !== el) kitHead.after(el); return true; }
    if (KIT) return false;
    const head = titleBlock();
    if (head) { if (head.nextElementSibling !== el) head.after(el); return true; }
    if (document.body && document.body.firstElementChild !== el) document.body.prepend(el);
    return true;
  }
  function needsDraw() {
    const now = Date.now();
    const items = needsList.filter((d) => d && d.data && String(d.data.text || "").trim()).map((d) => Object.assign({ id: d.id }, d.data));
    const open = items.filter((x) => x.done !== true).sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
    const done = items.filter((x) => x.done === true && now - (Date.parse(x.done_at) || 0) < DONE_KEEP_MS).sort((a, b) => String(b.done_at || "").localeCompare(String(a.done_at || "")));
    if (!open.length && !done.length) { if (needsEl) needsEl.hidden = true; return; }
    if (!needsEl) {
      const st = document.createElement("style"); st.textContent = NEEDS_CSS; document.head.append(st);
      needsEl = document.createElement("aside");
      needsEl.className = "lp-check lp-site-ui";
      needsEl.setAttribute("aria-label", "What waits on you");
      needsEl.addEventListener("change", (e) => {
        const box = e.target;
        if (!box || box.type !== "checkbox" || !box.dataset.id) return;
        const it = items0().find((x) => x.id === box.dataset.id);
        const data = { done: box.checked, done_by: "user", done_at: box.checked ? new Date().toISOString() : null, text: it ? it.text : "" };
        box.disabled = true;
        post("/db/update", { path: "needs/" + box.dataset.id, data }).catch(() => { box.checked = !box.checked; alertLine(box, "Not saved, try again"); }).finally(() => { box.disabled = false; });
      });
    }
    needsEl.hidden = false;
    needsEl.classList.toggle("lp-check-done", !open.length);
    const li = (x) => {
      const el = document.createElement("li");
      if (x.done) el.className = "lp-done";

      const row = document.createElement("div"); row.className = "lp-check-row";
      const lab = document.createElement("label"); lab.className = "lp-check-box";
      const box = document.createElement("input");
      box.type = "checkbox"; box.checked = x.done === true; box.dataset.id = x.id;
      box.setAttribute("aria-label", (x.done ? "Untick: " : "Tick: ") + x.text);
      const t = document.createElement("span"); t.className = "lp-check-t";
      const words = document.createElement("span"); words.textContent = x.text;
      t.append(words);
      if (x.link && /^(#[A-Za-z][\w\-:.]*|https?:\/\/\S+)$/.test(x.link)) {
        const a = document.createElement("a"); a.href = x.link; a.textContent = " Go to it"; if (!x.link.startsWith("#")) a.target = "_blank";

        if (x.link.startsWith("#")) a.addEventListener("click", (e) => { const id = x.link.slice(1); if (!document.getElementById(id) && !document.getElementsByName(id).length) { e.preventDefault(); alertLine(box, "That part is no longer on this page"); } });
        t.append(a);
      }
      const m = document.createElement("span"); m.className = "lp-check-m";
      m.replaceChildren(...(x.done ? ["Done ", tnode(x.done_at), x.done_by === "user" ? ", ticked by you" : ", ticked by the agent"] : x.at ? ["Asked ", tnode(x.at)] : []));
      if (needRc.has(x.id)) m.append(rcSpan(needRc.get(x.id)));
      t.append(m);
      lab.append(box); row.append(lab, t); el.append(row);
      return el;
    };
    const h = document.createElement("p"); h.className = "lp-check-h";
    h.textContent = open.length ? "Waits on you" + (open.length > 1 ? " (" + open.length + ")" : "") : "Nothing waits on you now";
    const ul = document.createElement("ul");
    for (const x of open.concat(done)) ul.append(li(x));
    needsEl.replaceChildren(h, ul);
    if (!needsPlace(needsEl)) { let n = 0; const t = setInterval(() => { if (needsPlace(needsEl) || ++n > 50) clearInterval(t); }, 100); }
  }
  const needRc = new Map();
  function rcSpan(w) { const sp = document.createElement("span"); sp.className = "lp-check-rc"; sp.textContent = " · " + rcText(w); return sp; }
  function items0() { return needsList.filter((d) => d && d.data).map((d) => Object.assign({ id: d.id }, d.data)); }
  function alertLine(box, msg) { const m = box.closest("li") && box.closest("li").querySelector(".lp-check-m"); if (m) { m.textContent = msg; m.style.color = "var(--k-red)"; m.style.fontWeight = "600"; } }
  const startNeeds = () => watch("needs", (list) => { needsList = Array.isArray(list) ? list : []; needsDraw(); });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", startNeeds); else startNeeds();

  let rcEl = null, rcTimer = null, rcUntil = 0, rcLast = [], rcFirst = true, rcHide = null;
  const rcSeen = new Map(), rcClosed = new Set(), RC_FLOAT_MS = 6000;
  function rcDraw(list) {
    const now = Date.now();
    rcLast = list || [];
    const inline = new Set();
    for (const w of rcLast) {
      const st = (w.receipt || {}).state || "unknown", prev = rcSeen.get(w.id);
      if (!prev || prev.state !== st) rcSeen.set(w.id, { state: st, t: rcFirst ? 0 : now });
    }
    rcFirst = false;
    const lastTick = new Map();
    for (const w of rcLast) { const k = w.kind === "needs" && /^box (\S+)$/.exec(String(w.where || "")); if (k) { lastTick.set(k[1], w); inline.add(w.id); } }
    let redraw = false;
    for (const [id, w] of lastTick) { const o = needRc.get(id); if (!o || o.id !== w.id || rcText(o) !== rcText(w)) { needRc.set(id, w); redraw = true; } }
    if (redraw && needsEl) needsDraw();
    for (const w of rcLast) {
      if (w.kind !== "field" || !w.where || !w.where.field || KIT) continue;
      const f = [...document.querySelectorAll(FIELDS)].find((x) => isBox(x) && keyOf(x) === w.where.field);
      const st = f && f.nextElementSibling && f.nextElementSibling.classList.contains("lp-site-save") ? f.nextElementSibling : null;
      if (st) inline.add(w.id);
      if (st && !dirty.has(w.where.field)) {
        const t = rcText(w);
        let s = st.querySelector(".lp-site-rcw");
        if (t && !s && /^(Saved|Your edit)/.test(st.textContent)) { s = document.createElement("span"); s.className = "lp-site-rcw"; st.append(s); }
        if (t && s && s.textContent !== " · " + t) s.textContent = " · " + t;
      }
    }
    const show = rcLast.filter((w) => {
      if (inline.has(w.id)) return false;
      const st = (w.receipt || {}).state || "unknown", seen = rcSeen.get(w.id) || { t: 0 };
      if (st === "failed") return !rcClosed.has(w.id);
      return now - seen.t < RC_FLOAT_MS;
    }).slice(-3);
    clearTimeout(rcHide);
    const ends = show.filter((w) => (w.receipt || {}).state !== "failed").map((w) => (rcSeen.get(w.id) || { t: 0 }).t + RC_FLOAT_MS);
    if (ends.length) rcHide = setTimeout(() => rcDraw(rcLast), Math.max(50, Math.min(...ends) - now + 50));
    if (!show.length) { if (rcEl) rcEl.hidden = true; return; }
    if (!rcEl) {
      rcEl = document.createElement("div");
      rcEl.className = "lp-site-ui lp-site-rc";
      rcEl.setAttribute("role", "status");
      rcEl.style.cssText = "position:fixed;z-index:2147482999;left:calc(12px + env(safe-area-inset-left,0px));bottom:calc(12px + env(safe-area-inset-bottom,0px));max-width:min(420px,calc(100vw - 24px));display:flex;flex-direction:column;gap:4px;font:12px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;pointer-events:none";
      document.body.append(rcEl);
    }
    rcEl.hidden = false;
    rcEl.replaceChildren(...show.map((w) => {
      const r = w.receipt || {}, bad = r.state === "failed", line = document.createElement("div");
      line.style.cssText = "padding:5px 10px;border-radius:8px;box-shadow:0 1px 6px rgba(0,0,0,.2);overflow-wrap:anywhere;" + (bad ? "background:#fdecea;color:#8c1d18;font-weight:600;pointer-events:auto;cursor:pointer" : "background:#1d2733;color:#eef2f6");
      line.textContent = say(w.at) + " “" + (w.preview.length > 48 ? w.preview.slice(0, 47) + "…" : w.preview) + "”: " + rcText(w) + (bad ? " (click to close)" : "");
      if (bad) line.addEventListener("click", () => { rcClosed.add(w.id); rcDraw(rcLast); });
      return line;
    }));
  }
  function rcText(w) {
    const r = w.receipt || {};
    if (r.state === "seen") return "seen by " + (r.by || w.owner || "the agent") + ", " + say(r.seen_at * 1000);
    if (r.state === "failed") return "not received" + (r.why ? ": " + r.why : "") + ". It is kept; the secretary is told.";
    return "waiting for " + (w.owner || "the agent");
  }
  async function rcPoll() {
    clearTimeout(rcTimer);
    if (document.visibilityState === "visible") {
      const list = await getJson("/api/receipts?" + qs({ page: PAGE })).catch(() => null);
      if (list) { rcDraw(list); if (list.some((w) => (w.receipt || {}).state === "waiting")) rcUntil = Math.max(rcUntil, Date.now() + 60000); }
    }
    if (Date.now() < rcUntil) rcTimer = setTimeout(rcPoll, 5000);
  }
  const rcSoon = (ms) => { rcUntil = Math.max(rcUntil, Date.now() + (ms || 5 * 60000)); clearTimeout(rcTimer); rcTimer = setTimeout(rcPoll, 1500); };
  window.addEventListener("lp-site-wake", () => rcSoon());
  document.addEventListener("input", (e) => { if (isBox(e.target)) rcSoon(); }, true);
  document.addEventListener("change", (e) => { if (e.target && e.target.closest && e.target.closest(".lp-check")) rcSoon(); }, true);
  setTimeout(rcPoll, 1200);

  let going = null;
  function stayOn(el) {
    if (going) clearInterval(going.timer);
    const g = going = { el, end: Date.now() + 6000, y: null };
    g.timer = setInterval(() => {
      if (going !== g || Date.now() > g.end || !el.isConnected) { clearInterval(g.timer); if (going === g) going = null; return; }
      const y = Math.round(window.scrollY), was = g.y;
      g.y = y;
      if (y !== was || !el.getClientRects().length) return;
      const off = el.getBoundingClientRect().top - (parseFloat(getComputedStyle(el).scrollMarginTop) || 0);
      if (Math.abs(off) <= 4 || (off > 0 && y + innerHeight >= document.documentElement.scrollHeight - 2)) return;
      g.y = null;
      window.scrollBy(0, off);
    }, 120);
  }
  for (const ev of ["wheel", "touchstart", "pointerdown", "keydown"]) window.addEventListener(ev, (e) => { if (e.isTrusted) going = null; }, { passive: true, capture: true });
  {
    const open = () => { let el = null; try { el = location.hash.length > 1 && document.getElementById(decodeURIComponent(location.hash.slice(1))); const nav = performance.getEntriesByType("navigation")[0]; if (el && !landed && !KIT && (!nav || nav.type === "navigate")) stayOn(el); } catch (e) {} };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", open); else open();
  }
  const rfToggles = [];
  function goTo(el) {
    for (const t of rfToggles) if (!t.isOpen() && t.has(el)) t.set(true);
    const sec = el.closest && el.closest(".lp-sec.lp-collapsed");
    const show = sec && sec.querySelector(".lp-show");
    if (show) show.click();
    const card = el.closest && el.closest(".lp-card.lp-compact");
    const open = card && card.querySelector(".lp-csum");
    if (open) open.click();
    for (let d = el.parentElement; d; d = d.parentElement) if (d.tagName === "DETAILS" && !d.open) d.open = true;
    requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
      stayOn(el);
      const old = el.style.outline, oldOff = el.style.outlineOffset, oldTr = el.style.transition;
      el.style.transition = "outline-color .6s"; el.style.outline = "3px solid #f59e0b"; el.style.outlineOffset = "4px";
      setTimeout(() => { el.style.outline = old; el.style.outlineOffset = oldOff; setTimeout(() => { el.style.transition = oldTr; }, 700); }, 1400);
    });
  }
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target && e.target.closest && e.target.closest("a[href]");
    if (!a || a.hasAttribute("download")) return;
    let u;
    try { u = new URL(a.getAttribute("href"), location.href); } catch (err) { return; }
    if (u.origin !== location.origin || u.pathname !== location.pathname || u.search !== location.search || u.hash.length < 2) return;
    let id = u.hash.slice(1);
    try { id = decodeURIComponent(id); } catch (err) {}
    const el = document.getElementById(id) || document.getElementsByName(id)[0];
    if (!el) return;
    e.preventDefault();
    try { history.replaceState(history.state, "", u.hash); } catch (err) {}
    goTo(el);
  });

  {
    const tri = (sel) => sel + "{content:\"\"!important;display:inline-block!important;box-sizing:content-box!important;width:0!important;height:0!important;margin:0 .5em 0 .05em!important;padding:0!important;border-style:solid!important;border-width:.32em 0 .32em .5em!important;border-color:transparent transparent transparent currentColor!important;background:none!important;opacity:.7;vertical-align:.06em!important;position:static!important;float:none!important;transition:transform .15s ease;transform:none}";
    const TOGGLE_CSS = "details>summary{list-style:none!important;cursor:pointer}details>summary::-webkit-details-marker{display:none!important}details>summary::marker{content:\"\"!important}"
      + tri("html details>summary::before") + "html details[open]>summary::before{transform:rotate(90deg)!important}"
      + "details>summary>:is(h1,h2,h3,h4,h5,h6):first-child{display:inline}"
      + ".lp-tri{all:unset;position:relative;display:inline-block;box-sizing:border-box;width:1.1em;height:1.1em;margin:-.2em .3em 0 -.1em;vertical-align:middle;border-radius:4px;cursor:pointer;color:inherit}"
      + ".lp-tri::before{content:\"\";position:absolute;left:50%;top:50%;width:0;height:0;border-style:solid;border-width:.32em 0 .32em .5em;border-color:transparent transparent transparent currentColor;opacity:.7;transform:translate(-50%,-50%);transition:transform .15s ease}"
      + ".lp-tri-open>.lp-tri::before,.lp-tri-open .lp-tri::before{transform:translate(-50%,-50%) rotate(90deg)}.lp-tri:hover{background:rgba(127,127,127,.16)}.lp-tri:focus-visible{outline:2px solid #2f6fe4;outline-offset:1px}"
      + (KIT ? ".lp-sec .lp-htext::after,button.lp-wn-head::after{content:none!important}.lp-sec.lp-collapsed .lp-show{display:none!important}"
        + tri(".lp-sec .lp-h::before") + ".lp-sec:not(.lp-collapsed) .lp-h::before{transform:rotate(90deg)}.lp-sec .lp-h::before{margin:0 -4px 0 0!important}"
        + tri("button.lp-wn-head::before") + ".lp-whatsnew.lp-wn-open button.lp-wn-head::before{transform:rotate(90deg)}"
        + tri("button.lp-more::before") + ".lp-open>button.lp-more::before{transform:rotate(90deg)}" : "");
    const st = document.createElement("style"); st.id = "lp-toggle-css"; st.textContent = TOGGLE_CSS; (document.head || document.documentElement).append(st);
  }

  if (!KIT) {
    const SEEN = "seen/user", BLOCKS = "p,li,h1,h2,h3,h4,h5,pre,blockquote,figure,table,summary,dt,dd,img,video,audio";
    const SKIP = "script,style,template,noscript,footer,.lp-ui,.lp-site-ui,.lp-check";
    const NEW_CSS = `
.lp-newtag{display:inline-block;margin-right:.5em;padding:0 .4em;border-radius:3px;background:#2f6fe4;color:#fff;font:600 11px/1.6 -apple-system,BlinkMacSystemFont,sans-serif;vertical-align:middle;letter-spacing:.03em}
.lp-rf>:not(.lp-rf-keep),.lp-rf-hide{display:none!important}
.lp-rf-head{cursor:pointer}
.lp-rfb{display:inline-block;margin-left:.7em;color:#8a93a3;font:400 12.5px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;letter-spacing:0;text-transform:none;vertical-align:.1em}
.lp-rf-head.lp-tri-open .lp-rfb{display:none}
.lp-newbar button.lp-alltog{text-decoration:none;white-space:normal}
.lp-newbar button.lp-alltog:hover span:last-child{text-decoration:underline}
.lp-newbar{box-sizing:border-box;max-width:100%;margin:10px 0 16px;padding:9px 12px;border-radius:8px;border:1px solid #c9d6ee;border-left:4px solid #2f6fe4;background:#f2f6fd;color:#1b2230;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;text-align:left}
.lp-newbar.lp-quiet{border-left-color:#9aa4b5;background:transparent;color:#6b7686}
.lp-newbar button,.lp-newbar a.lp-newlink{padding:0;border:0;background:none;color:#2f6fe4;font:inherit;cursor:pointer;text-decoration:underline;text-underline-offset:2px;text-align:left}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .lp-newbar{background:#17223a;border-color:#2c3b5c;color:#e6e9ef}:root:not([data-theme="light"]) .lp-newbar button,:root:not([data-theme="light"]) .lp-newbar a.lp-newlink{color:#8fb0ff}:root:not([data-theme="light"]) .lp-newbar.lp-quiet{background:transparent;color:#9aa4b5}}
:root[data-theme="dark"] .lp-newbar{background:#17223a;border-color:#2c3b5c;color:#e6e9ef}:root[data-theme="dark"] .lp-newbar button,:root[data-theme="dark"] .lp-newbar a.lp-newlink{color:#8fb0ff}:root[data-theme="dark"] .lp-newbar.lp-quiet{background:transparent;color:#9aa4b5}`;
    const start = Date.now(), info = new Map(), vis = new Map();
    let prev = null, first = true, groupsNow = [], moved = false, dirty = false, saving = false, visit = false, off = false;
    const cur = { b: {}, visits: [], secs: {} };
    const fnv = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); };

    function hashOf(el, legacy) {
      const c = el.cloneNode(true);
      for (const x of c.querySelectorAll(".lp-ui,.lp-site-ui")) x.remove();
      for (const t of c.querySelectorAll("time[datetime]")) t.textContent = t.getAttribute("datetime");
      const media = [el, ...el.querySelectorAll("img,video,audio,source")].map((m) => (m.getAttribute && (m.getAttribute("src") || m.getAttribute("poster"))) || "").filter(Boolean).map((u) => (legacy ? u : u.replace(/[?#].*$/, ""))).join(" ");
      if (legacy && !/[?#]/.test(media)) return "";
      const txt = (c.textContent || "").replace(/\s+/g, " ").trim();
      return txt.length < 3 && !media ? "" : fnv(el.tagName + "|" + txt + "|" + media);
    }

    function blocks() {
      const all = [...document.body.querySelectorAll(BLOCKS)].filter((e) => !e.closest(SKIP));
      for (const e of document.body.querySelectorAll("div,section,article,aside,header,main,td,th,label")) {
        if (e.closest(SKIP) || e.querySelector(BLOCKS + ",div,section,article")) continue;
        if ([...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length >= 3)) all.push(e);
      }
      const set = new Set(all);
      return all.filter((e) => { for (let p = e.parentElement; p; p = p.parentElement) if (set.has(p)) return false; return true; });
    }
    const headOf = (el) => el.querySelector(":scope > h2, :scope > h3, :scope > header h2, :scope > header h3, :scope > div > h2") || el.querySelector("h2,h3");

    function groups() {
      const secs = [...document.body.querySelectorAll("section,article")].filter((s) => !s.closest(SKIP) && !s.querySelector("h1") && s.querySelector("h2,h3"));
      const outer = secs.filter((s) => !secs.some((o) => o !== s && o.contains(s)));
      if (outer.length >= 2) return outer.map((el) => ({ el, head: headOf(el), has: (b) => el.contains(b) }));
      return [...document.body.querySelectorAll("h2")].filter((h) => !h.closest(SKIP) && !h.closest("details")).map((head) => {
        const run = [];
        for (let n = head.nextElementSibling; n && n.tagName !== "H2" && !(n.querySelector && n.querySelector("h2")); n = n.nextElementSibling) run.push(n);
        return { el: null, head, run, has: (b) => b === head || run.some((n) => n === b || n.contains(b)) };
      });
    }
    const keyOf = (g) => (g.el && g.el.id) || (g.head && g.head.id) || (g.head ? g.head.textContent.replace(/\s+/g, " ").trim().slice(0, 80) : "");
    const titleOf = (g) => (g.head ? [...g.head.childNodes].filter((n) => !(n.classList && n.classList.contains("lp-ui"))).map((n) => n.textContent).join("").replace(/\s+/g, " ").trim() : "").replace(/^(.{77}\S*?)\s.*$/s, "$1…");
    function scan() {
      const now = Date.now(), B = (prev && prev.b) || {};
      for (const b of blocks()) {
        if (info.has(b)) continue;
        const h = hashOf(b);
        if (!h) continue;
        const old = B[h] ? "" : hashOf(b, true);
        const r = B[h] || (old && B[old]), isNew = !first && (!r || (r[1] === 1 && !r[2]));
        info.set(b, { h, isNew, readAt: r ? r[2] : 0 });
        if (!cur.b[h]) cur.b[h] = r ? r.slice() : [now, isNew ? 1 : 0, 0];
        io.observe(b);
      }
    }

    function fold(g, at, open) {
      const head = g.head;
      let keep = null;
      if (g.el) { keep = head; while (keep && keep.parentElement !== g.el) keep = keep.parentElement; if (!keep) return null; keep.classList.add("lp-rf-keep"); }
      const btn = document.createElement("button");
      btn.type = "button"; btn.className = "lp-tri lp-ui";
      const note = document.createElement("span");
      note.className = "lp-rfb lp-ui"; note.textContent = "read " + say(at) + ", unchanged since";
      head.prepend(btn); head.append(note); head.classList.add("lp-rf-head");
      let isOpen = null;
      const set = (o) => {
        if (o === isOpen) return;
        isOpen = o;
        if (g.el) g.el.classList.toggle("lp-rf", !o); else g.run.forEach((n) => n.classList.toggle("lp-rf-hide", !o));
        head.classList.toggle("lp-tri-open", o);
        btn.setAttribute("aria-expanded", o ? "true" : "false");
        btn.setAttribute("aria-label", o ? "Fold this section" : "Open this section");
        if (!o) hushFolded();
        rfChanged();
      };
      head.addEventListener("click", (e) => {
        const t = e.target;
        if (!btn.contains(t) && t.closest && t.closest("a[href],button,input,select,textarea,label,summary,[contenteditable=true]")) return;
        if (!btn.contains(t) && window.getSelection && String(window.getSelection()).trim()) return;
        set(!isOpen);
      });
      set(!!open);
      const t = { set, isOpen: () => isOpen, has: (el) => el === g.el || el === head || g.has(el) || !!(g.el && g.el.contains(el)) };
      rfToggles.push(t);
      return t;
    }
    let rfChanged = () => {};
    function mark() {
      const st = document.createElement("style"); st.textContent = NEW_CSS; document.head.append(st);
      scan();
      groupsNow = groups();
      if (first) return;
      const target = location.hash.length > 1 ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
      const watched = landedMain();
      const newGroups = [], opens = [];
      let newCount = 0;
      for (const [b, i] of info) if (i.isNew) { b.classList.add("lp-new"); newCount++; }
      for (const g of groupsNow) {
        const mine = [...info].filter(([b]) => g.has(b)).map(([, i]) => i);
        if (!mine.length || !g.head) continue;
        if (mine.some((i) => i.isNew)) { newGroups.push(g); const t = document.createElement("span"); t.className = "lp-newtag lp-ui"; t.textContent = "new"; g.head.prepend(t); continue; }
        const keep = (target && ((g.el && g.el.contains(target)) || g.has(target))) || (g.el || g.head.parentElement).querySelector("textarea,input[type=text],[contenteditable=true]");

        const shows = [...document.querySelectorAll("video")].some((m) => (g.has(m) || (g.el && g.el.contains(m))) && !inClosedDetails(m));
        if (!keep && mine.every((i) => i.readAt)) { const o = fold(g, Math.max(...mine.map((i) => i.readAt)), shows || (!!watched && g.has(watched))); if (o && !shows) opens.push(o); }
      }
      const last = ((prev && prev.visits) || []).filter((t) => t < start).pop();
      const bar = document.createElement("div");
      bar.className = "lp-newbar lp-ui";
      const since = last ? " since your visit " + say(last) : " since you last read it";
      if (newCount) {
        bar.append("New" + since + ": ");
        newGroups.forEach((g, k) => { const a = document.createElement("a"); a.href = "#"; a.className = "lp-newlink"; a.textContent = titleOf(g) || "a section"; a.addEventListener("click", (e) => { e.preventDefault(); goTo(g.head); }); if (k) bar.append(", "); bar.append(a); });
        if (!newGroups.length) bar.append(newCount + (newCount > 1 ? " parts" : " part") + ", marked in blue");
        else if (!/…$/.test(bar.textContent)) bar.append(".");
      } else { bar.classList.add("lp-quiet"); bar.append("Nothing new" + since + "."); }
      if (opens.length) {
        const n = opens.length, all = document.createElement("button");
        all.type = "button"; all.className = "lp-alltog";
        const tri = document.createElement("span"); tri.className = "lp-tri"; tri.setAttribute("aria-hidden", "true");
        const words = document.createElement("span");
        all.append(tri, words);
        const draw = () => {
          const shut = opens.filter((o) => !o.isOpen()).length;
          all.classList.toggle("lp-tri-open", !shut);
          words.textContent = shut ? (n > 1 ? shut + " sections you had read are folded" : "1 section you had read is folded") : n > 1 ? n + " sections you had read are open" : "the section you had read is open";
        };
        all.addEventListener("click", () => { const openAll = opens.some((o) => !o.isOpen()); opens.forEach((o) => o.set(openAll)); draw(); });
        rfChanged = draw;
        draw();
        bar.append(" ", all);
      }
      const head = titleBlock();
      if (head) head.after(bar); else document.body.prepend(bar);
    }
    const io = new IntersectionObserver((es) => {
      for (const e of es) {
        const big = e.isIntersecting && (e.intersectionRatio >= 0.5 || e.intersectionRect.height >= innerHeight * 0.4);
        if (big) { if (!vis.has(e.target)) vis.set(e.target, Date.now()); } else vis.delete(e.target);
      }
    }, { threshold: [0, 0.25, 0.5, 0.75, 1] });
    const onMove = (e) => { if (e.isTrusted) moved = true; };
    for (const ev of ["pointermove", "pointerdown", "wheel", "keydown", "touchstart"]) addEventListener(ev, onMove, { passive: true, capture: true });
    setInterval(() => {
      const now = Date.now();
      if (!moved || document.hidden) { for (const k of vis.keys()) vis.set(k, now); return; }
      for (const [b, t] of vis) {
        if (now - t < 1500) continue;
        const i = info.get(b);
        if (!i || i.read) continue;
        i.read = true; i.readAt = i.readAt || now; cur.b[i.h] = [cur.b[i.h] ? cur.b[i.h][0] : now, cur.b[i.h] ? cur.b[i.h][1] : 0, now]; dirty = true;
        if (!visit) { visit = true; cur.visits = [start]; }
      }
    }, 500);
    async function save() {
      if (off || !dirty || saving) return;
      saving = true; dirty = false;
      try {
        const d = await getJson("/db/doc?" + qs({ page: PAGE, path: SEEN }));
        const old = (d && d.data) || {}, b = Object.assign({}, old.b || {});
        for (const [h, r] of Object.entries(cur.b)) { const o = b[h]; b[h] = o ? [Math.min(o[0], r[0]), o[0] <= r[0] ? o[1] : r[1], Math.max(o[2] || 0, r[2] || 0)] : r; }
        const keys = Object.keys(b);
        if (keys.length > 6000) keys.sort((x, y) => Math.max(b[y][0], b[y][2]) - Math.max(b[x][0], b[x][2])).slice(6000).forEach((k) => delete b[k]);
        const secs = {};
        for (const g of groupsNow) {
          const mine = [...info].filter(([el]) => g.has(el)).map(([, i]) => i);
          if (!mine.length) continue;
          secs[keyOf(g)] = { title: titleOf(g), read: mine.every((i) => i.read || i.readAt) ? 1 : 0, read_at: Math.max(0, ...mine.map((i) => i.readAt || 0)), new: mine.filter((i) => i.isNew && !i.read).length };
        }
        const visits = [...new Set([...(old.visits || []), ...cur.visits])].sort((x, y) => x - y).slice(-20);
        await post("/db/set", { path: SEEN, data: { b, visits, secs, at: Date.now() } });
      } catch (e) { dirty = true; }
      saving = false;
    }
    setInterval(save, 3000);
    addEventListener("pagehide", () => { save(); });
    const go = async () => {
      if (document.querySelector('meta[name="lp-new"][content="off"]')) { io.disconnect(); off = true; return; }
      try { const d = await getJson("/db/doc?" + qs({ page: PAGE, path: SEEN })); prev = (d && d.data) || null; } catch (e) { prev = null; }
      first = !prev || !prev.b || !Object.keys(prev.b).length;
      await takesDrawn;
      try { mark(); } catch (e) { console.error("[site] new marks", e); }
      let pend = 0;
      new MutationObserver(() => { clearTimeout(pend); pend = setTimeout(scan, 1000); }).observe(document.body, { childList: true, subtree: true });
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => setTimeout(go, 300)); else setTimeout(go, 300);
  }

  if (KIT) { const st = document.createElement("style"); st.textContent = ".lp-body [data-lp-at]::before{content:none!important;display:none!important}.lp-body [data-lp-at]{box-shadow:-12px 0 0 -8px #1f9d55}" + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].map((m) => ".lp-body [data-lp-at*=' " + m + " ']").join(",") + "{box-shadow:none!important}"; (document.head || document.documentElement).append(st); }

  const MEDIA_RE = /\.(jpe?g|png|webp|gif|avif|svg|mp4|m4v|mov|webm)$/i;
  function viewer(src, video) {
    const wrap = document.createElement("div");
    wrap.className = "lp-site-ui lp-viewer";
    wrap.setAttribute("role", "dialog");
    wrap.style.cssText = "position:fixed;inset:0;z-index:2147483001;background:rgba(10,12,16,.92);display:flex;align-items:center;justify-content:center;padding:max(16px,env(safe-area-inset-top,0px)) max(16px,env(safe-area-inset-right,0px)) max(16px,env(safe-area-inset-bottom,0px)) max(16px,env(safe-area-inset-left,0px));box-sizing:border-box;cursor:zoom-out";
    const m = document.createElement(video ? "video" : "img");
    m.src = src;
    if (video) { m.controls = true; m.autoplay = true; m.playsInline = true; }
    m.style.cssText = "max-width:100%;max-height:100%;object-fit:contain;border-radius:6px;box-shadow:0 4px 30px rgba(0,0,0,.5);cursor:default";
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "\u2715 Back to the page";
    close.style.cssText = "position:absolute;top:max(12px,env(safe-area-inset-top,0px));right:max(12px,env(safe-area-inset-right,0px));font:600 14px/1 -apple-system,BlinkMacSystemFont,sans-serif;padding:10px 14px;border-radius:999px;border:0;background:#fff;color:#111;cursor:pointer";
    const y = window.scrollY;
    const done = () => { document.removeEventListener("keydown", key, true); if (video) try { m.pause(); } catch (e) {} wrap.remove(); window.scrollTo(0, y); };
    const key = (e) => { if (e.key === "Escape") { e.preventDefault(); done(); } };
    wrap.addEventListener("click", (e) => { if (!video || e.target !== m) done(); });
    close.addEventListener("click", (e) => { e.stopPropagation(); done(); });
    document.addEventListener("keydown", key, true);
    wrap.append(m, close);
    document.body.append(wrap);
    close.focus({ preventScroll: true });
  }

  (function autoDark() {
    if (KIT) return;
    const root = document.documentElement, mq = matchMedia("(prefers-color-scheme: dark)");
    const HEAD = "/* lp-site autodark: their Mac is dark and this page has no dark mode of its own */\n";
    const st = document.createElement("style");
    st.id = "lp-autodark-css";
    st.className = "lp-site-ui";
    st.media = "not all";
    st.textContent = HEAD;
    (document.head || root).append(st);
    const PROPS = /^(?:color|background-color|background-image|border-(?:top|right|bottom|left|block-start|block-end|inline-start|inline-end)-color|outline-color|text-decoration-color|text-emphasis-color|column-rule-color|fill|stroke|stop-color|flood-color|lighting-color|caret-color|accent-color|-webkit-text-fill-color|-webkit-text-stroke-color|--[\w-]+)$/;
    const NOT_NAMED = new Set("transparent currentcolor inherit initial unset revert canvas canvastext linktext visitedtext activetext buttonface buttontext buttonborder field fieldtext highlight highlighttext selecteditem selecteditemtext mark marktext graytext accentcolor accentcolortext activeborder activecaption appworkspace background buttonhighlight buttonshadow captiontext inactiveborder inactivecaption inactivecaptiontext infobackground infotext menu menutext scrollbar threeddarkshadow threedface threedhighlight threedlightshadow threedshadow window windowframe windowtext".split(" "));
    const cx = document.createElement("canvas").getContext("2d");
    const lin = (u) => (u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4);
    const gam = (u) => (u <= 0.0031308 ? 12.92 * u : 1.055 * Math.sign(u) * Math.abs(u) ** (1 / 2.4) - 0.055);
    function lab(r, g, b) {
      r = lin(r); g = lin(g); b = lin(b);
      const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
      return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
    }
    function rgb(L, a, b) {
      const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
      return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(gam);
    }
    const memo = new Map();
    function flip(tok) {
      const k = tok.toLowerCase();
      if (memo.has(k)) return memo.get(k);
      let out = null;
      if (!/^[a-z]+$/.test(k) || (!NOT_NAMED.has(k) && CSS.supports("color", k))) {
        cx.fillStyle = "#010203"; cx.fillStyle = tok;
        const v = String(cx.fillStyle);
        let c = null;
        if (/^#[0-9a-f]{6}$/i.test(v) && (v.toLowerCase() !== "#010203" || /^#010203$/i.test(tok))) c = [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16) / 255).concat(1);
        else { const m = v.match(/^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/); if (m) c = [m[1] / 255, m[2] / 255, m[3] / 255, m[4] == null ? 1 : +m[4]]; }
        if (c) {
          const [L, A, B] = lab(c[0], c[1], c[2]), L2 = 0.17 + 0.78 * (1 - Math.min(1, Math.max(0, L))) ** 0.6;
          let o = rgb(L2, A, B);
          for (let f = 0.9; f > 0 && o.some((x) => x < -0.002 || x > 1.002); f -= 0.1) o = rgb(L2, A * f, B * f);
          const [r, g, b] = o.map((x) => Math.round(Math.min(1, Math.max(0, x)) * 255));
          out = c[3] < 1 ? `rgba(${r}, ${g}, ${b}, ${+c[3].toFixed(3)})` : `rgb(${r}, ${g}, ${b})`;
        }
      }
      memo.set(k, out);
      return out;
    }
    function conv(v) {
      const keep = [];
      let s = v.replace(/(?:var|url|env|attr|image-set|-webkit-image-set)\((?:[^()]|\([^()]*\))*\)/gi, (m) => { keep.push(m); return "\u0001" + (keep.length - 1) + "\u0002"; });
      s = s.replace(/#[0-9a-f]{3,8}\b|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\)|(?<![\w\u0001-])[a-z]{3,22}(?![\w-])/gi, (m) => flip(m) || m);
      return s.replace(/\u0001(\d+)\u0002/g, (_, i) => keep[+i]);
    }
    function decl(sd, imp) {
      let o = "";
      for (let i = 0; i < sd.length; i++) {
        const p = sd[i];
        if (!PROPS.test(p)) continue;
        const v = sd.getPropertyValue(p);
        if (!v) continue;
        const nv = conv(v);
        if (nv !== v) o += `${p}:${nv}${imp || sd.getPropertyPriority(p) ? "!important" : ""};`;
      }
      return o;
    }
    function rules(list) {
      const o = [];
      for (const r of list) {
        if (r.selectorText != null && r.style) { if (!/lp-/.test(r.selectorText)) { const d = decl(r.style); if (d) o.push(`${r.selectorText}{${d}}`); } }
        else if (r.cssRules && !(r.type === 7 || r.constructor.name === "CSSKeyframesRule")) {
          const x = rules(r.cssRules);
          if (!x.length) continue;
          const cond = r.media ? "@media " + r.media.mediaText : r.conditionText != null && /Supports/.test(r.constructor.name) ? "@supports " + r.conditionText : "";
          o.push(cond ? `${cond}{${x.join("\n")}}` : x.join("\n"));
        }
      }
      return o;
    }
    let n = 0;
    const cache = new Map();
    function build() {
      const out = [HEAD + "html{color-scheme:dark!important}"];
      for (const s of document.styleSheets) {
        const own = s.ownerNode;
        if (own === st || (own && own.id && /^lp-/.test(own.id)) || (own && own.closest && own.closest(OURS))) continue;
        let list; try { list = s.cssRules; } catch (e) { continue; }
        out.push(...rules(list));
      }
      let k = 0;
      for (const el of document.body.querySelectorAll("[style],[fill],[stroke],[stop-color]")) {
        if (++k > 4000) break;
        if (el.closest(OURS)) continue;
        const flashing = /background-color 1\.6s/.test(el.style.transition || "");
        const dk = el.getAttribute("data-lp-dk");
        if (flashing) { if (dk && cache.has(dk)) out.push(`[data-lp-dk="${dk}"]{${cache.get(dk)}}`); continue; }
        let d = el.hasAttribute("style") ? decl(el.style, true) : "";
        for (const a of ["fill", "stroke", "stop-color"]) { const v = el.getAttribute(a); if (v) { const nv = conv(v); if (nv !== v) d += `${a}:${nv}!important;`; } }
        if (!d) continue;
        const id = dk || String(++n);
        if (!dk) el.setAttribute("data-lp-dk", id);
        cache.set(id, d);
        out.push(`[data-lp-dk="${id}"]{${d}}`);
      }
      return out.join("\n");
    }
    const lum = (c) => { const m = (c || "").match(/[\d.]+/g); if (!m || m.length < 3) return null; const [r, g, b, a = 1] = m.map(Number); return a < 0.5 ? null : (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; };
    function light() {
      let l = lum(getComputedStyle(root).backgroundColor);
      if (l == null && document.body) l = lum(getComputedStyle(document.body).backgroundColor);
      if (l == null) { const m = document.querySelector('meta[name="color-scheme"]'); l = /dark/.test(getComputedStyle(root).colorScheme + " " + (m ? m.content : "")) ? 0 : 1; }
      return l > 0.5;
    }
    function check() {
      if (!document.body) return;
      const off = (document.querySelector('meta[name="lp-dark"]') || {}).content === "off";
      st.media = "not all";
      if (!mq.matches || off || root.dataset.theme === "dark" || !light()) { root.removeAttribute("data-lp-autodark"); return; }
      const css = build();
      if (st.textContent !== css) st.textContent = css;

      const own = [...document.querySelectorAll("style,link[rel~=stylesheet]")].filter((x) => x !== st && !/^lp-/.test(x.id) && !x.closest(OURS)).pop();
      if (own && own.compareDocumentPosition(st) & Node.DOCUMENT_POSITION_PRECEDING) document.body.append(st);
      st.media = "";
      root.setAttribute("data-lp-autodark", "");
    }
    let tm = 0;
    const soon = (ms) => { if (ms && ms.every((m) => m.target === st || st.contains(m.target))) return; clearTimeout(tm); tm = setTimeout(check, 120); };
    const start = () => {
      check();

      new MutationObserver(soon).observe(document.head, { subtree: true, childList: true, characterData: true });

      new MutationObserver((ms) => { if (root.hasAttribute("data-lp-autodark") && !ms.every((m) => m.target.closest && m.target.closest(OURS))) soon(ms); }).observe(document.body, { subtree: true, childList: true });
      window.addEventListener("load", check);
      mq.addEventListener?.("change", check);
    };
    if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);

    if (!document.body) new MutationObserver((ms, o) => { if (document.body) { o.disconnect(); check(); } }).observe(root, { childList: true });
    window.LPAutoDark = { check, flip };
  })();

  (function changeBars() {
    const SEL = ".lp-new, .lp-body [data-lp-at]";
    const st = document.createElement("style");
    st.textContent = ".lp-body [data-lp-at]{box-shadow:none!important}";
    (document.head || document.documentElement).append(st);
    let layer = null, raf = 0;
    const dark = () => document.documentElement.dataset.theme === "dark" || (document.documentElement.dataset.theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
    function column(el) {
      let t = el;
      for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) if (n.matches("ul,ol,dl")) t = n;
      return t.getBoundingClientRect().left;
    }

    const folded = inClosedDetails;
    function draw() {
      raf = 0;
      const els = [...document.querySelectorAll(SEL)].filter((el) => !el.closest(".lp-site-ui,.lp-ui,.lp-bars") && el.getClientRects().length && !folded(el));
      if (!els.length) { if (layer) layer.replaceChildren(); return; }
      if (!layer || !layer.isConnected) {
        layer = document.createElement("div");
        layer.className = "lp-site-ui lp-bars";
        layer.setAttribute("aria-hidden", "true");
        layer.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;pointer-events:none;z-index:1";
        document.body.append(layer);
      }
      const o = layer.getBoundingClientRect(), blue = dark() ? "#7ea2ff" : "#2f6fe4";
      layer.replaceChildren(...els.map((el) => {
        const r = el.getBoundingClientRect(), b = document.createElement("div");
        const x = Math.max(0, column(el) - 10);
        const c = el.matches(".lp-new") ? blue : (getComputedStyle(el).getPropertyValue("--lp-chg").trim() || "#1f9d55");
        b.style.cssText = `position:absolute;left:${x - o.left}px;top:${r.top - o.top}px;width:3px;height:${Math.max(4, r.height)}px;border-radius:2px;background:${c}`;
        return b;
      }));
    }
    const soon = () => { if (!raf) raf = requestAnimationFrame(draw); };
    const start = () => {
      new MutationObserver((ms) => { if (ms.some((m) => !(layer && (m.target === layer || layer.contains(m.target))))) soon(); })
        .observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "data-lp-at", "open", "hidden", "style"] });
      if (window.ResizeObserver) new ResizeObserver(soon).observe(document.body);
      window.addEventListener("resize", soon);
      matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", soon);
      soon();
    };
    if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
    window.LPBars = { draw };
  })();

  let player = null, playing = null;
  const players = {}, kinds = {}, waits = {};
  const PLAY_CSS = "[data-lp-play]{cursor:pointer}[data-lp-play].lp-playing{outline:2px solid #2f6fe4;outline-offset:2px}.lp-player{display:block;width:100%;max-width:440px;height:36px;margin:.35em 0 .6em}.lp-player.lp-player-video{width:auto;height:auto;max-width:100%;max-height:70vh;background:#000;border-radius:6px}"
    + ".lp-takes{display:flex;flex-wrap:wrap;gap:12px;box-sizing:border-box;width:100%;max-width:100%;margin:.5em 0 .8em}.lp-take{--w:640;--h:360;display:block;box-sizing:border-box;flex:none;width:min(100%,calc(var(--w)*1px),calc(65vh*var(--w)/var(--h)))}"
    + ".lp-take:not(:only-child){width:min(100%,420px,calc(50vh*var(--w)/var(--h)))}td .lp-take{width:min(260px,calc(40vh*var(--w)/var(--h)))}.lp-take:only-child>.lp-take-cap{display:none}.lp-take-cap{display:block;margin:4px 0 0;font:600 13px/1.4 -apple-system,BlinkMacSystemFont,sans-serif}"
    + ".lp-take>.lp-player.lp-player-video{width:100%;max-width:none;max-height:none;margin:0;aspect-ratio:var(--w)/var(--h)}";
  function playCss() { if (document.getElementById("lp-play-css")) return; const st = document.createElement("style"); st.id = "lp-play-css"; st.textContent = PLAY_CSS; document.head.append(st); }
  const takeSrc = (b) => b.getAttribute("data-lp-play") || b.getAttribute("href") || "";
  const guessKind = (s) => { const p = s.replace(/[?#].*$/, ""); return /\.(m4v|mov|webm|mkv|ogv)$/i.test(p) || /(^|\/)(videos?|clips?|films?|renders?)\//i.test(p) ? "video" : "audio"; };
  function learnKinds() {
    if (!PAGE) return;
    const want = [...new Set([...document.querySelectorAll("[data-lp-play]")].map(takeSrc).filter((s) => s && !(s in kinds)))].slice(0, 300);
    if (!want.length) { drawTakes(); return; }
    for (const s of want) kinds[s] = null;
    const p = getJson("/api/media-kinds?page=" + encodeURIComponent(PAGE) + want.map((s) => "&src=" + encodeURIComponent(s)).join(""))
      .then((r) => { for (const s of want) kinds[s] = (r && r[s]) || { kind: "unknown" }; }, () => { for (const s of want) kinds[s] = { kind: "unknown" }; })
      .then(drawTakes);
    for (const s of want) waits[s] = p;
  }

  const videos = new Map(), stopped = {};
  function drawTakes() {
    const takes = [...document.querySelectorAll("[data-lp-play]")], isV = (b) => (kinds[takeSrc(b)] || {}).kind === "video", all = new Set(takes);
    const gone = [...videos].filter(([b, m]) => !all.has(b) || !m.isConnected || !isV(b)), due = takes.filter((b) => isV(b) && (!videos.has(b) || !videos.get(b).isConnected || videos.get(b).__lpSrc !== takeSrc(b)));
    if (gone.length || due.length) {
      playCss();
      const p = place();
      for (const [b, m] of gone) { videos.delete(b); if (m.currentTime) stopped[m.__lpSrc] = m.currentTime; const it = m.closest(".lp-take"), row = it && it.parentElement; if (it) it.remove(); if (row && !row.children.length) row.remove(); }
      for (const b of due) drawTake(b, takeSrc(b));
      const p2 = place();
      if (p.text && p2.text === p.text && Math.abs(p2.top - p.top) > 1) window.scrollBy(0, p2.top - p.top);
    }
    takesDone();
  }
  function drawTake(b, src) {
    const k = kinds[src], old = videos.get(b);
    if (old) {
      if (!old.paused) { if (!old.__lpWait) { old.__lpWait = true; old.addEventListener("pause", () => { old.__lpWait = false; drawTakes(); }, { once: true }); } return; }
      const t = old.currentTime;
      old.__lpSrc = src; old.removeAttribute("poster"); old.setAttribute("src", src); size(old.closest(".lp-take"), k); wantPoster(old);
      if (t) old.addEventListener("loadedmetadata", () => { old.currentTime = t; }, { once: true });
      return;
    }
    const m = document.createElement("video"), item = document.createElement("span"), cap = document.createElement("span");
    m.className = "lp-site-ui lp-player lp-player-video"; m.controls = true; m.preload = "none"; m.__lpPre = true; m.__lpSrc = src; m.setAttribute("playsinline", "");
    item.className = "lp-take"; item.__lpTake = b; cap.className = "lp-take-cap"; cap.textContent = b.textContent.replace(/^[\s▶►▸⏵]+/, "").replace(/\s+/g, " ").trim().slice(0, 120);
    size(item, k);
    item.append(m, cap);
    const box = b.closest("li,p,td,dd,figure,label"), into = box && box.localName !== "label" ? box : null;
    let row = into && [...into.children].find((c) => c.classList.contains("lp-takes"));
    if (!row) { row = document.createElement("span"); row.className = "lp-site-ui lp-takes"; if (into) into.append(row); else (box || b).after(row); }
    row.insertBefore(item, [...row.children].find((x) => x.__lpTake && b.compareDocumentPosition(x.__lpTake) & Node.DOCUMENT_POSITION_FOLLOWING) || null);
    m.setAttribute("src", src);
    const mark = (on) => { b.classList.toggle("lp-playing", on); b.setAttribute("aria-pressed", on ? "true" : "false"); };
    m.addEventListener("play", () => { mark(true); for (const x of [...videos.values(), player]) if (x && x !== m && !x.paused) x.pause(); });
    m.addEventListener("pause", () => mark(false));
    m.addEventListener("ended", () => mark(false));
    if (stopped[src]) { const t = stopped[src]; delete stopped[src]; m.addEventListener("loadedmetadata", () => { m.currentTime = t; }, { once: true }); }
    videos.set(b, m);
    wantPoster(m);
  }
  function size(item, k) { if (k && k.w && k.h) { item.style.setProperty("--w", k.w); item.style.setProperty("--h", k.h); } }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", learnKinds); else learnKinds();
  let learnSoon = 0;
  const takesIn = (n) => n.nodeType === 1 && (n.hasAttribute("data-lp-play") || !!n.querySelector("[data-lp-play]"));
  new MutationObserver((ms) => {
    if (learnSoon) return;
    for (const m of ms) {
      if ((m.type === "attributes" && takesIn(m.target)) || [...m.addedNodes].some(takesIn) || [...m.removedNodes].some(takesIn)) { learnSoon = setTimeout(() => { learnSoon = 0; learnKinds(); }, 30); return; }
    }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-lp-play"] });
  function playerFor(kind) {
    if (players[kind]) return players[kind];
    playCss();
    const m = document.createElement(kind);
    m.className = "lp-site-ui lp-player" + (kind === "video" ? " lp-player-video" : "");
    m.controls = true; m.preload = "none"; m.__lpPre = true;
    if (kind === "video") m.setAttribute("playsinline", "");
    const mark = (on) => { if (playing && player === m) { playing.classList.toggle("lp-playing", on); playing.setAttribute("aria-pressed", on ? "true" : "false"); } };
    m.addEventListener("play", () => { mark(true); for (const x of videos.values()) if (!x.paused) x.pause(); });
    m.addEventListener("pause", () => mark(false));
    m.addEventListener("ended", () => mark(false));
    return (players[kind] = m);
  }
  window.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const b = e.target && e.target.closest && e.target.closest("[data-lp-play]");
    if (!b) return;
    const src = takeSrc(b);
    if (!src) return;
    e.preventDefault();
    if (!(src in kinds)) learnKinds();
    if (kinds[src] === null && waits[src]) { Promise.race([waits[src], new Promise((r) => setTimeout(r, 1500))]).then(() => press(b, src)); return; }
    press(b, src);
  }, true);
  function press(b, src) {
    const own = videos.get(b);
    if (own && own.isConnected) {
      if (!own.paused) { own.pause(); return; }
      const r = own.getBoundingClientRect();
      if (r.top < 0 || r.bottom > innerHeight) own.scrollIntoView({ block: "nearest" });
      own.play().catch(() => {});
      return;
    }
    const k = kinds[src] && /^(video|audio)$/.test(kinds[src].kind) ? kinds[src] : { kind: guessKind(src) };
    const want = playerFor(k.kind);
    if (playing === b && player === want && want.getAttribute("src") === src) { if (want.paused) want.play().catch(() => {}); else want.pause(); return; }
    if (playing) { playing.classList.remove("lp-playing"); playing.setAttribute("aria-pressed", "false"); }
    if (player && player !== want) { try { player.pause(); player.removeAttribute("src"); player.load(); } catch (err) {} player.remove(); }
    player = want; playing = b;
    if (want.localName === "video") {

      if (k.w && k.h) { want.style.aspectRatio = k.w + " / " + k.h; want.style.width = "min(100%, " + k.w + "px, " + ((70 * k.w) / k.h).toFixed(2) + "vh)"; }
      else { want.style.aspectRatio = ""; want.style.width = ""; }
    }
    const box = b.closest("li,p,td,dd,figure,label"); if (box) box.append(want); else b.after(want);
    want.setAttribute("src", src);
    want.play().catch(() => {});
  }

  window.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target && e.target.closest && e.target.closest("a[href]");
    if (!a || a.hasAttribute("download") || a.closest(".lp-viewer")) return;
    let u;
    try { u = new URL(a.getAttribute("href"), location.href); } catch (err) { return; }
    const file = u.pathname + (u.searchParams.get("p") || "");
    if (!MEDIA_RE.test(u.pathname) && !MEDIA_RE.test(u.searchParams.get("p") || "")) return;
    e.preventDefault();
    e.stopPropagation();
    viewer(u.href, /\.(mp4|m4v|mov|webm)$/i.test(file));
  }, true);

  const hush = () => { for (const m of document.querySelectorAll("video,audio")) if (!m.paused) try { m.pause(); } catch (e) {} };
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") hush(); });
  window.addEventListener("pagehide", hush);

  window.LPSite = { page: PAGE, version: VERSION, kit: KIT, db, check };
})();
