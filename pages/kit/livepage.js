
(function () {
  "use strict";
  const LP = (window.LivePage = window.LivePage || {});

  const C = {
    seenDwell: 1500,
    fieldSaveMs: 700,
    seenWriteGap: 3000,
    selDebounce: 250,
    settle: 90,
    visibleDebounce: 500,
    viewWriteGap: 5000,
    focusKeep: 20,
    captions: false,
    captionHold: 4000,
    captionHoldFinal: 1800,
    wideQuery: "(min-width: 860px)",
  };
  const HL = typeof CSS !== "undefined" && CSS.highlights && typeof Highlight === "function";

  const S = {
    pageId: "page", snap: null, adapter: null, uid: null, status: "connecting",
    fieldDocs: new Map(), fieldDirty: new Set(), fieldTimers: new Map(), fieldChain: new Map(), fieldMsg: new Map(),
    meta: { title: "", subtitle: "", order: [], needs: [], removed: [] },
    openCards: new Set(),
    userFolded: new Set(),
    pageFolded: new Set(),
    wnOpen: false,
    sections: new Map(),
    renderedData: new Map(),
    pending: new Set(),
    secEls: new Map(),
    sectionsArrived: false, seenKnown: false, baselineSet: false,
    loadedV: {}, seenBase: null, seenNow: { sections: {}, threads: {}, threads_at: {}, folded: {}, read_at: {}, blocks: {} }, blockMarks: new Map(),
    readThisVisit: new Set(), loadedAt: Date.now(), wnKey: "", newsQueued: false, collapsedOnce: new Set(),
    seenDirty: false, seenTimer: null, lastSeenWrite: 0, dwell: new Map(),
    threads: new Map(), msgUnsubs: new Map(), archivedAtLoad: new Set(),
    focusEvents: null, focusLoad: null, lastViewWrite: 0,
    selKey: null, selRange: null, selActive: false, selClearedAt: 0, lastSelect: null, selTimer: null,
    pointerDown: false, pointerSec: null, keys: new Map(),
    caption: null, captionTimer: null,
    wide: true, sheetOpen: false, hotTid: null, inAnchor: false, layoutQueued: false,
    heights: new WeakMap(), lastVisKey: "", visTimer: null,
    liveSections: false, probed: new Set(), probeEvents: null, probeLoad: null,
    ask: null,
    plat: { commentsP: null, sampleP: null }, wakeOff: false, quickOff: false,
    els: {},
  };
  const E = S.els;

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
    return el;
  }
  const iso = () => new Date().toISOString();
  const clean = (x) => JSON.parse(JSON.stringify(x));
  const merge = (a, b) => (LP.adapters ? LP.adapters.merge(a, b) : Object.assign({}, a, b));
  function deepEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => deepEqual(a[k], b[k]));
  }
  const covered = (db, local) => !!db && Object.keys(local).every((k) => deepEqual(db[k], local[k]));
  const pad = (n) => String(n).padStart(2, "0");

  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function fmtTime(t) {
    const d = new Date(t);
    if (isNaN(d)) return "";
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
    const ago = Math.round((day(new Date()) - day(d)) / 864e5), hm = pad(d.getHours()) + ":" + pad(d.getMinutes()), date = d.getDate() + " " + MONTHS[d.getMonth()];
    return ago === 0 ? "today " + hm : ago === 1 ? "yesterday " + hm : ago > 1 && ago < 7 ? ago + " days ago, " + date + " " + hm : ago === -1 ? "tomorrow " + hm : date + " " + hm;
  }

  function relTimes(root) {
    if (!root || !root.querySelectorAll) return;
    for (const t of root.querySelectorAll("time[datetime]")) {
      const v = t.getAttribute("datetime") || "";
      if (!/T\d\d:\d\d/.test(v) || isNaN(new Date(v))) continue;
      const s = fmtTime(v);
      if (t.textContent !== s) { if (!t.title) t.title = t.textContent.trim(); t.textContent = s; }
    }
  }
  const secNum = (sid) => orderOf().indexOf(sid) + 1;
  const ms = (t) => Date.parse(t || "") || 0;
  const latestUpdate = () => [...S.sections.values()].reduce((m, d) => (ms(d.updated_at) > ms(m) ? d.updated_at : m), "");

  function dropKitIds(root) {
    const kit = new Set([...orderOf(), ...S.secEls.keys()]);
    root.querySelectorAll("[id]").forEach((n) => { if (kit.has(n.id) || /^lp-/.test(n.id)) n.removeAttribute("id"); });
  }
  function cleanSectionHtml(html) {
    if (!/\sid\s*=/i.test(html)) return html;
    const t = document.createElement("template");
    t.innerHTML = html;
    dropKitIds(t.content);
    return t.innerHTML;
  }

  function linkify(text) {
    const out = [], re = /(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]])|(^|[\s(])(#[a-z][\w-]{1,60})/gi;
    let last = 0, m;
    while ((m = re.exec(text))) {
      const url = m[1], hash = m[3], start = m.index + (hash ? m[2].length : 0);
      if (hash && !S.secEls.has(hash.slice(1)) && !document.getElementById(hash.slice(1))) continue;
      if (start > last) out.push(document.createTextNode(text.slice(last, start)));
      const href = url || hash;
      const a = document.createElement("a");
      a.href = href; a.textContent = url ? href.replace(/^https?:\/\//, "").slice(0, 60) : (S.sections.get(hash.slice(1))?.title || hash);
      if (url) { a.target = "_blank"; a.rel = "noopener"; }
      out.push(a);
      last = start + href.length;
    }
    if (last < text.length) out.push(document.createTextNode(text.slice(last)));
    return out;
  }
  function sanitize(html) {
    const t = document.createElement("template");
    t.innerHTML = html;
    t.content.querySelectorAll("script,style,iframe,object,embed,link,meta").forEach((n) => n.remove());
    t.content.querySelectorAll("*").forEach((n) => {
      for (const a of [...n.attributes]) if (/^on/i.test(a.name) || (/^(href|src)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) n.removeAttribute(a.name);
      if (n.tagName === "A" && !(n.getAttribute("href") || "").startsWith("#")) { n.setAttribute("target", "_blank"); n.setAttribute("rel", "noopener"); }
    });
    dropKitIds(t.content);
    return t.innerHTML;
  }

  function buildShell(root) {
    E.updated = h("span", { class: "lp-updated" });
    E.statusText = h("span", { text: "Connecting" });
    E.status = h("span", { class: "lp-status", "data-state": "connecting" }, h("span", { class: "lp-dot" }), E.statusText);
    E.talk = h("a", { class: "lp-talk", target: "_blank", rel: "noopener", hidden: true, text: "Talk to the agent" });
    E.kicker = h("div", { class: "lp-kicker" }, E.updated, E.status, E.talk);
    E.title = h("h1", { class: "lp-title" });
    E.subtitle = h("p", { class: "lp-subtitle" });

    E.stateWord = h("strong", { class: "lp-state-word" });
    E.stateText = h("span", { class: "lp-state-text" });
    E.state = h("p", { class: "lp-state", hidden: true }, E.stateWord, " ", E.stateText);
    E.needs = h("aside", { class: "lp-needs", hidden: true, "aria-label": "Waiting for your word" });
    E.tocList = h("ol", { class: "lp-toc-list" });
    E.toc = h("nav", { class: "lp-toc", hidden: true, "aria-label": "Contents" },
      h("div", { class: "lp-toc-head" }, h("span", { class: "lp-toc-h", text: "Contents" }),
        h("button", { class: "lp-linkbtn lp-quiet", type: "button", onclick: () => foldAllSections(true), text: "Fold all" }),
        h("button", { class: "lp-linkbtn lp-quiet", type: "button", onclick: () => foldAllSections(false), text: "Open all" })),
      E.tocList);
    E.whatsnew = h("nav", { class: "lp-whatsnew", hidden: true, "aria-label": "What's new" });
    E.sections = h("div", { class: "lp-sections" });
    E.main = h("main", { class: "lp-main" }, h("header", { class: "lp-head" }, E.kicker, E.title, E.state, E.subtitle), E.toc, E.needs, E.whatsnew, E.sections);

    E.mcount = h("span", { class: "lp-mcount" });
    E.foldAll = h("button", { class: "lp-linkbtn", type: "button", hidden: true, onclick: () => foldAll(), text: "Fold all answered" });
    E.archiveSum = h("summary");
    E.archiveList = h("div", { class: "lp-archive-list" });
    E.archive = h("details", { class: "lp-archive", hidden: true }, E.archiveSum, E.archiveList);
    E.mhead = h("div", { class: "lp-mhead" }, h("div", { class: "lp-mhead-row" }, h("span", { class: "lp-mtitle", text: "Comments" }), E.mcount, E.foldAll), E.archive);
    E.cards = h("div", { class: "lp-cards" });
    E.captionText = h("div", { class: "lp-caption-text" });
    E.caption = h("div", { class: "lp-caption", hidden: true, "aria-live": "polite" }, h("div", { class: "lp-caption-label" }, h("span", { class: "lp-dot" }), "Listening"), E.captionText);
    E.askQuote = h("div", { class: "lp-ask-q" });
    E.askTa = h("textarea", { rows: "2", placeholder: "Ask about this", "aria-label": "Ask about this passage" });
    E.ask = h("div", { class: "lp-ask", hidden: true }, E.askQuote, E.askTa, h("div", { class: "lp-ask-hint", text: "Enter to send, Esc to dismiss" }));
    E.empty = h("p", { class: "lp-mempty", text: "Select a passage or just speak: your question appears here, beside the text." });
    E.margin = h("aside", { class: "lp-margin", "aria-label": "Comments" });
    E.grid = h("div", { class: "lp-grid" }, E.main, E.margin);
    E.sheetBody = h("div", { class: "lp-sheet-body" });
    E.sheet = h("div", { class: "lp-sheet", hidden: true, role: "dialog", "aria-label": "Comments" },
      h("div", { class: "lp-sheet-head" }, h("span", { class: "lp-mtitle", text: "Comments" }), h("button", { class: "lp-x", type: "button", "aria-label": "Close", onclick: closeSheet, text: "×" })),
      E.sheetBody);
    E.fab = h("button", { class: "lp-fab", type: "button", hidden: true, onclick: () => openSheet(null, true) });
    E.root = h("div", { class: "lp" }, E.grid, E.sheet, E.fab);
    root.append(E.root);
  }

  function setMode() {
    S.wide = matchMedia(C.wideQuery).matches;
    E.root.classList.toggle("lp-wide", S.wide);
    E.root.classList.toggle("lp-narrow", !S.wide);
    const host = S.wide ? E.margin : E.sheetBody;
    host.append(E.mhead, E.empty, E.cards);
    if (S.wide) E.cards.prepend(E.caption, E.ask);
    else { E.root.append(E.caption); E.sheetBody.insertBefore(E.ask, E.cards); }
    if (S.wide) closeSheet();
    for (const t of S.threads.values()) if (t.el) { t.el.style.transform = ""; t.el.__placed = false; t.el.classList.remove("lp-placed"); }
  }

  function renderHeader() {
    const m = S.meta;
    E.title.textContent = m.title || "";
    E.subtitle.textContent = m.subtitle || "";
    E.subtitle.hidden = !m.subtitle;
    const st = m.state && typeof m.state === "object" && m.state.text ? m.state : null;
    E.state.hidden = !st;
    if (st) {
      const kind = ["ready", "working", "needs_you", "done"].includes(st.kind) ? st.kind : "working";
      const word = { ready: "Ready", working: "Working", needs_you: "Needs you", done: "Done" }[kind];
      E.state.dataset.kind = kind;
      E.stateWord.textContent = word + (st.at ? (kind === "working" ? "" : " since " + fmtTime(st.at)) : "") + ":";
      E.stateText.textContent = String(st.text);
    }
    if (m.title) document.title = m.title;
    if (m.agent_url) { E.talk.href = m.agent_url; E.talk.hidden = false; } else E.talk.hidden = true;
  }

  function setStatus(s) {
    S.status = s;
    const label = { connecting: "Connecting", live: "Live", offline: "Offline copy", memory: "Local copy", readonly: "Read-only", slow: "Can't reach the data yet", error: "Data error" }[s] || s;
    E.status.dataset.state = s;
    E.statusText.textContent = label;
    E.root.classList.toggle("lp-ro", !canWrite());
  }
  const canWrite = () => !!(S.adapter && !S.adapter.readOnly);

  function makeSection(sid) {
    const p = {};
    const sec = h("section", { class: "lp-sec", id: sid, "data-sid": sid },
      h("div", { class: "lp-chipwrap" }, (p.chip = h("button", { class: "lp-chip", type: "button", hidden: true, onclick: () => patchOrDefer(sid, true), text: "Updated, show" }))),
      h("div", { class: "lp-bar", "aria-hidden": "true" }),
      h("h2", { class: "lp-h" }, (p.num = h("span", { class: "lp-num" })), (p.htext = h("span", { class: "lp-htext" }))),
      h("div", { class: "lp-smeta" }, (p.when = h("time", { class: "lp-when" })), (p.newtag = h("span", { class: "lp-newtag", text: "New" })), (p.note = h("span", { class: "lp-note" })), (p.readtag = h("span", { class: "lp-readtag" })), (p.show = h("button", { class: "lp-linkbtn lp-show", type: "button", onclick: () => expandSection(sid), text: "Show" }))),
      (p.body = h("div", { class: "lp-body" })),
      (p.badges = h("div", { class: "lp-badges", "aria-hidden": "false" })));
    sec.__lp = p;
    watchFindable(sec, () => expandSection(sid));
    sec.querySelector(".lp-h").addEventListener("click", () => {
      if (window.getSelection && String(window.getSelection()).trim()) return;
      if (sec.classList.contains("lp-collapsed")) expandSection(sid); else collapseSection(sid);
    });
    S.secEls.set(sid, sec);
    if (S.ro) S.ro.observe(sec);
    return sec;
  }

  function fillSection(sid, initial) {
    const sec = S.secEls.get(sid), data = S.sections.get(sid), p = sec.__lp;
    p.htext.textContent = data.title || "";
    const html = cleanSectionHtml(data.html || "");

    const inl = [...p.body.querySelectorAll(":scope > .lp-inline")];
    inl.forEach((n) => n.remove());
    const before = initial ? null : new Set(blockList(sec).map(blockHash));
    const vids = initial ? [] : [...p.body.querySelectorAll("video, audio")].map((v) => ({ src: mediaSrc(v), t: v.currentTime || 0, paused: v.paused, id: v.id }));
    if (initial) p.body.innerHTML = html;
    else morphBody(p.body, html);
    relTimes(p.body);
    if (vids.length) carryVideos(p.body, vids);
    if (inl.length) layoutSoon();
    if (before) noteChangedBlocks(sid, before, data.updated_at);
    applyBlockMarks(sid);
    sec.dataset.v = data.v;
    sec.__idx = null;
    p.when.textContent = data.updated_at ? fmtTime(data.updated_at) : "";
    p.when.dateTime = data.updated_at || "";
    p.note.textContent = data.note || "";
    S.renderedData.set(sid, data);
    S.pending.delete(sid);
    p.chip.hidden = true;
    ensureFields(sid);
    try { document.dispatchEvent(new CustomEvent("livepage:section", { detail: { sid, initial: !!initial } })); } catch (e) {}
  }

  function mediaSrc(v) { return v.getAttribute("src") || (v.querySelector("source") && v.querySelector("source").getAttribute("src")) || v.currentSrc || ""; }
  function carryVideos(body, before) {
    const now = [...body.querySelectorAll("video, audio")];
    now.forEach((v, i) => {
      const old = before.find((b) => b.id && b.id === v.id) || (now.length === before.length ? before[i] : null);
      if (!old || old.t < 1) return;
      const src = mediaSrc(v);
      if (src === old.src && Math.abs((v.currentTime || 0) - old.t) < 0.5) return;
      const seek = () => { try { if (!v.duration || old.t < v.duration - 0.5) v.currentTime = old.t; } catch (e) {} };
      if (v.readyState >= 1) seek(); else v.addEventListener("loadedmetadata", seek, { once: true });
      if (src !== old.src && !v.previousElementSibling?.classList.contains("lp-newcut")) {
        const tag = h("span", { class: "lp-newcut", text: "New cut, at " + Math.floor(old.t / 60) + ":" + String(Math.floor(old.t % 60)).padStart(2, "0") });
        v.before(tag);
        v.addEventListener("play", () => tag.remove(), { once: true });
      }
    });
  }

  function morphBody(body, html) {
    if (window.Idiomorph && typeof window.Idiomorph.morph === "function") {
      try {
        window.Idiomorph.morph(body, html, {
          morphStyle: "innerHTML",
          callbacks: { beforeAttributeUpdated: (attr, el, type) => !(attr === "open" && el.tagName === "DETAILS" && type === "remove") },
        });
        return;
      } catch (e) { console.warn("[livepage] idiomorph failed, plain patch", e); }
    }
    plainMorph(body, html);
  }

  function plainMorph(body, html) {
    const keep = new Map();
    body.querySelectorAll("video[id],audio[id],iframe[id],img[id]").forEach((el) => keep.set(el.id, el));
    const tmp = document.createElement("div");
    tmp.innerHTML = html;
    tmp.querySelectorAll("script").forEach((n) => n.remove());
    tmp.querySelectorAll("[id]").forEach((n) => {
      const old = keep.get(n.id);
      if (old && old.tagName === n.tagName && old.getAttribute("src") === n.getAttribute("src")) n.replaceWith(old);
    });
    body.replaceChildren(...tmp.childNodes);
  }

  function orderOf() {
    const o = S.meta && Array.isArray(S.meta.order) ? S.meta.order : [];
    if (o.length) return o;
    if (S.sections.size && !S.warnedOrder) { S.warnedOrder = true; console.warn("[livepage] meta.order missing: showing every section"); }
    return [...S.sections.keys()];
  }
  function reconcile() {
    withScrollAnchor(() => {
      const order = orderOf().filter((sid) => S.sections.has(sid));
      for (const [sid, sec] of S.secEls) {
        if (order.includes(sid)) continue;
        sec.remove();
        S.secEls.delete(sid);
        S.renderedData.delete(sid);
        S.pending.delete(sid);
      }
      let prev = null;
      order.forEach((sid, i) => {
        let sec = S.secEls.get(sid);
        if (!sec) { sec = makeSection(sid); fillSection(sid, true); }
        const want = prev ? prev.nextSibling : E.sections.firstChild;
        if (sec !== want) E.sections.insertBefore(sec, want);
        sec.__lp.num.textContent = String(i + 1);
        prev = sec;
      });
      for (const sid of order) {
        const d = S.sections.get(sid), r = S.renderedData.get(sid);
        if (r && d !== r && (d.v !== r.v || d.html !== r.html || d.title !== r.title)) patchOrDefer(sid);
      }
      renderTop();
    });
    reanchorAll();
    layoutSoon();
  }

  function deferReason(sec) {
    for (const m of sec.querySelectorAll("video,audio")) if (!m.paused && !m.ended) return "media";

    const sel = document.getSelection();
    if (sel && sel.rangeCount && !sel.isCollapsed && sel.getRangeAt(0).intersectsNode(sec.__lp.body)) return "selection";
    if (S.pointerDown && S.pointerSec === sec) return "pointer";
    const ae = document.activeElement;
    if (ae && sec.__lp.body.contains(ae) && (ae.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName))) return "focus";
    return null;
  }

  function patchOrDefer(sid, force) {
    const sec = S.secEls.get(sid);
    if (!sec || !S.sections.has(sid)) return;
    if (!force && deferReason(sec)) {
      probe(sid, "deferred");
      S.pending.add(sid);
      const nd = S.sections.get(sid);
      sec.__lp.chip.textContent = nd && nd.updated_at ? "Updated " + fmtTime(nd.updated_at) + ", show" : "Updated, show";
      sec.__lp.chip.hidden = false;
      return;
    }
    probe(sid, "patched");
    withScrollAnchor(() => { fillSection(sid, false); renderTop(); });
    reanchorSection(sid);
    layoutSoon();
  }

  function probe(sid, kind) {
    const d = S.sections.get(sid);
    if (!d || !d.written_at || !S.liveSections || !S.adapter || !S.uid) return;
    const key = sid + ":" + d.v;
    if (S.probed.has(key)) return;
    S.probed.add(key);
    const ev = { sid, v: d.v, written_at: d.written_at, seen_at: Date.now(), kind };
    (async () => {
      if (!S.probeLoad) S.probeLoad = S.adapter.get("data/users/" + S.uid + "/probe").then((x) => x && x.data && Array.isArray(x.data.events) ? x.data.events : [], () => []);
      if (S.probeEvents == null) S.probeEvents = await S.probeLoad;
      S.probeEvents.push(ev);
      if (S.probeEvents.length > 20) S.probeEvents.splice(0, S.probeEvents.length - 20);
      S.adapter.set("data/users/" + S.uid + "/probe", { events: S.probeEvents.slice() }).catch(() => {});
    })();
  }

  addEventListener("scroll", () => { if (S.pending && S.pending.size) { clearTimeout(S.retryT); S.retryT = setTimeout(retryPending, 400); } }, { passive: true });
  document.addEventListener("visibilitychange", () => { if (S.pending && S.pending.size) retryPending(); });
  function retryPending() {
    for (const sid of [...S.pending]) {
      const sec = S.secEls.get(sid);
      if (sec && !deferReason(sec)) patchOrDefer(sid);
    }
  }

  const ANCHOR_SEL = ".lp-head > *, .lp-needs, .lp-whatsnew, .lp-h, .lp-body > *, .lp-body li, .lp-body tr, .lp-body p, .lp-body figure, .lp-body video, .lp-body img, .lp-body pre, .lp-body blockquote, .lp-body h3, .lp-body h4, .lp-body summary";
  function anchorCandidates() {
    const vh = window.innerHeight, out = [];
    let straddle = null;
    for (const el of E.main.querySelectorAll(ANCHOR_SEL)) {
      const r = el.getBoundingClientRect();
      if (!r.height || r.bottom <= 0) continue;
      if (r.top >= vh) break;
      const c = { el, top: r.top, text: el.textContent.slice(0, 200) };
      if (r.top >= 0) { out.push(c); if (out.length >= 6) break; } else straddle = c;
    }
    if (straddle) out.push(straddle);
    return out;
  }
  const STATE_KEY = () => "lp-state:" + (S.pageId || "page");
  function saveState() {
    S.stateTimer = null;
    try {
      const vh = window.innerHeight;
      let anchor = null;
      for (const el of E.main.querySelectorAll(ANCHOR_SEL)) {
        const r = el.getBoundingClientRect();
        if (r.height && r.bottom > 0 && r.top >= -r.height / 2) { anchor = { text: el.textContent.slice(0, 200), top: r.top }; break; }
        if (r.top >= vh) break;
      }
      const vids = [...E.main.querySelectorAll(".lp-body video, .lp-body audio")].filter((v) => v.currentTime > 1).map((v) => ({ src: mediaSrc(v), t: v.currentTime }));
      const fields = [...E.main.querySelectorAll(".lp-body input[type=text], .lp-body textarea, .lp-body [contenteditable=true]")].map((f, i) => ({ i, key: f.id || f.name || "", v: f.isContentEditable ? f.innerText : f.value })).filter((f) => f.v);
      sessionStorage.setItem(STATE_KEY(), JSON.stringify({ at: Date.now(), anchor, vids, fields }));
    } catch (e) {}
  }
  function saveStateSoon() { if (!S.stateTimer) S.stateTimer = setTimeout(saveState, 400); }
  function restoreState() {
    if (S.stateRestored) return;
    S.stateRestored = true;
    let st = null;
    try { st = JSON.parse(sessionStorage.getItem(STATE_KEY()) || "null"); } catch (e) {}
    if (!st || Date.now() - st.at > 120000) return;
    if (st.anchor && st.anchor.text && !location.hash) {
      for (const el of E.main.querySelectorAll(ANCHOR_SEL)) {
        if (el.textContent.slice(0, 200) !== st.anchor.text) continue;
        const sec = el.closest(".lp-sec");
        if (sec && sec.classList.contains("lp-collapsed")) expandSection(sec.dataset.sid);
        window.scrollBy(0, el.getBoundingClientRect().top - st.anchor.top);
        break;
      }
    }
    for (const sv of st.vids || []) for (const v of E.main.querySelectorAll(".lp-body video, .lp-body audio")) {
      if (mediaSrc(v) !== sv.src) continue;
      const seek = () => { try { v.currentTime = sv.t; } catch (e) {} };
      if (v.readyState >= 1) seek(); else v.addEventListener("loadedmetadata", seek, { once: true });
    }
    const fields = [...E.main.querySelectorAll(".lp-body input[type=text], .lp-body textarea, .lp-body [contenteditable=true]")];
    for (const sf of st.fields || []) {
      const f = (sf.key && fields.find((x) => (x.id || x.name) === sf.key)) || fields[sf.i];
      if (!f || fieldVal(f) === sf.v) continue;
      setFieldVal(f, sf.v);
      fieldTyped(f);
    }
  }

  const FIELD_SEL = ".lp-body textarea, .lp-body input[type=text], .lp-body input:not([type]), .lp-body [contenteditable]:not([contenteditable=false])";
  const isField = (el) => !!(el && el.matches && el.matches(FIELD_SEL) && !el.closest(".lp-card") && !(el.parentElement && el.parentElement.closest("[contenteditable]:not([contenteditable=false])")));
  const fieldVal = (f) => (f.isContentEditable ? f.innerText : f.value);
  function setFieldVal(f, v) { if (f.isContentEditable) f.innerText = v; else f.value = v; }
  const fieldsCanSave = () => !!(S.adapter && !S.adapter.readOnly && S.adapter.kind !== "memory");
  function fieldId(f) {
    const sec = f.closest(".lp-sec");
    const sid = sec ? sec.dataset.sid : "page";
    let key = f.id || f.getAttribute("name") || f.dataset.key || "";
    if (!key && sec) key = "f" + [...sec.__lp.body.querySelectorAll(FIELD_SEL)].filter(isField).indexOf(f);
    return { sid, key, id: (sid + "__" + key).replace(/[^A-Za-z0-9_\-.~:@+]/g, "_").slice(0, 200) };
  }

  function fieldBase(f) {
    if (f.isContentEditable) return f.__lpBase != null ? f.__lpBase : f.innerText;
    return f.defaultValue != null ? f.defaultValue : "";
  }

  function fieldStatus(f, msg, kind, back) {
    let st = f.nextElementSibling && f.nextElementSibling.classList.contains("lp-fsave") ? f.nextElementSibling : null;
    if (!st) { st = h("span", { class: "lp-fsave", role: "status", "aria-live": "polite" }); f.after(st); }
    const id = fieldId(f).id;
    if (msg != null) S.fieldMsg.set(id, { msg, kind: kind || "", back: back || null });
    const m = S.fieldMsg.get(id);
    st.dataset.msg = m ? m.msg : "";
    st.setAttribute("aria-label", m ? m.msg : "");
    st.className = "lp-fsave" + (m && m.kind ? " lp-fsave-" + m.kind : "");
    let btn = st.querySelector("button");
    if (m && m.back != null) {
      if (!btn) { btn = h("button", { type: "button", class: "lp-fsave-back" }); btn.addEventListener("click", () => { const g = btn.__f; if (g) { setFieldVal(g, btn.__text); fieldTyped(g); } }); st.append(btn); }
      btn.__f = f; btn.__text = m.back;
      btn.dataset.msg = "Bring back my edit";
      btn.setAttribute("aria-label", "Bring back my edit");
    } else if (btn) btn.remove();
  }
  function fieldTyped(f) {
    const { id } = fieldId(f);
    S.fieldDirty.add(id);
    if (!fieldsCanSave()) { fieldStatus(f, "Not saved: this view of the page cannot save. Copy your text before you leave.", "bad"); return; }
    fieldStatus(f, "Saving…", "busy");
    clearTimeout(S.fieldTimers.get(id));
    S.fieldTimers.set(id, setTimeout(() => saveField(f), C.fieldSaveMs));
  }
  function saveField(f) {
    const { sid, key, id } = fieldId(f);
    clearTimeout(S.fieldTimers.get(id));
    S.fieldTimers.delete(id);
    if (!S.fieldDirty.has(id)) return Promise.resolve();
    if (!fieldsCanSave()) { fieldStatus(f, "Not saved: this view of the page cannot save. Copy your text before you leave.", "bad"); return Promise.resolve(); }
    const doc = { sid, key, text: fieldVal(f), base: fieldBase(f), at: iso() };
    if (S.uid) doc.by = S.uid;
    S.fieldDirty.delete(id);

    const run = () => S.adapter.set("fields/" + id, doc).then(() => {
      S.fieldDocs.set(id, doc);
      if (!S.fieldDirty.has(id)) { fieldStatus(f, "Saved " + fmtTime(doc.at), "ok"); Object.assign(S.fieldMsg.get(id) || {}, { at: doc.at, pre: "Saved ", post: "" }); }
    }, (e) => {
      S.fieldDirty.add(id);
      fieldStatus(f, "Not saved (" + ((e && e.code) || "error") + "). Copy your text before you leave.", "bad");
    });
    const p = (S.fieldChain.get(id) || Promise.resolve()).then(run, run);
    S.fieldChain.set(id, p);
    return p;
  }
  function flushFields() {
    for (const f of E.main.querySelectorAll(FIELD_SEL)) if (isField(f) && S.fieldDirty.has(fieldId(f).id)) saveField(f);
  }

  function ensureFields(sid) {
    const sec = S.secEls.get(sid);
    if (!sec) return;
    for (const f of sec.__lp.body.querySelectorAll(FIELD_SEL)) {
      if (!isField(f)) continue;
      const { id } = fieldId(f);
      const busy = S.fieldDirty.has(id) || document.activeElement === f;
      if (f.isContentEditable && f.__lpBaseV !== sec.dataset.v && !busy) { f.__lpBase = f.innerText; f.__lpBaseV = sec.dataset.v; }
      const d = S.fieldDocs.get(id);
      if (d && typeof d.text === "string" && !busy) {
        const base = fieldBase(f);
        if (d.base == null || d.base === base) {
          if (fieldVal(f) !== d.text) setFieldVal(f, d.text);
          if (!S.fieldMsg.has(id) || S.fieldMsg.get(id).kind !== "ok") S.fieldMsg.set(id, d.text === base ? { msg: "", kind: "ok", back: null } : { msg: "Your edit, saved " + fmtTime(d.at), kind: "ok", back: null, at: d.at, pre: "Your edit, saved ", post: "" });
        } else if (d.text !== base && fieldVal(f) !== d.text) {
          S.fieldMsg.set(id, { msg: "New draft from the agent. Your edit of " + fmtTime(d.at) + " is kept.", kind: "busy", back: d.text, at: d.at, pre: "New draft from the agent. Your edit of ", post: " is kept." });
        }
      }
      if (S.fieldMsg.has(id)) fieldStatus(f);
    }
  }
  function onFields(docs) {
    for (const d of docs || []) if (d && d.data && d.id) S.fieldDocs.set(d.id, d.data);
    for (const sid of S.secEls.keys()) ensureFields(sid);
  }
  function withScrollAnchor(fn) {
    if (S.inAnchor) return fn();
    const cands = anchorCandidates();
    S.inAnchor = true;
    try { fn(); } finally { S.inAnchor = false; }
    for (const c of cands) {
      if (!c.el.isConnected || c.el.textContent.slice(0, 200) !== c.text) continue;
      const d = c.el.getBoundingClientRect().top - c.top;
      if (Math.abs(d) >= 0.5) window.scrollBy(0, d);
      break;
    }
    refreshHeights();
  }
  function refreshHeights() {
    for (const sec of S.secEls.values()) S.heights.set(sec, sec.getBoundingClientRect().height);
    if (E.top) S.heights.set(E.top, E.top.getBoundingClientRect().height);
  }

  function onResize(entries) {
    if (S.inAnchor) return;
    const rows = entries.map((en) => ({ el: en.target, r: en.target.getBoundingClientRect() })).sort((a, b) => a.r.top - b.r.top);
    let shift = 0;
    for (const { el, r } of rows) {
      const old = S.heights.get(el);
      S.heights.set(el, r.height);
      if (old == null) continue;
      const d = r.height - old;
      if (d && r.bottom - shift - d <= 0) shift += d;
    }
    if (Math.abs(shift) >= 0.5) window.scrollBy(0, shift);
    layoutSoon();
  }

  function renderTop() {
    const latest = latestUpdate();
    E.updated.textContent = latest ? "Updated " + fmtTime(latest) : "";

    const needs = (S.meta.needs || []).filter((n) => n && n.text);
    E.needs.hidden = !needs.length;
    E.needs.replaceChildren(...(needs.length ? [h("div", { class: "lp-needs-h", text: "Waiting for your word" }), h("ul", {}, needs.map((n) => h("li", {}, n.sid && secNum(n.sid) ? h("a", { href: "#" + n.sid }, h("span", { class: "lp-ref", text: "§" + secNum(n.sid) }), " ", n.text) : n.text)))] : []));

    for (const [sid, sec] of S.secEls) {
      const st = newState(sid);
      if (st) sec.dataset.new = st; else delete sec.dataset.new;
    }
    renderRead();
    renderWhatsNew();
    renderToc();
  }

  function renderRead() {
    const ra = (S.seenBase && S.seenBase.read_at) || {};
    for (const [sid, sec] of S.secEls) {
      const at = ra[sid], p = sec.__lp;
      const read = !!(at && S.baselineSet && !newState(sid));
      if (read) { sec.dataset.read = "1"; p.readtag.textContent = "Read " + fmtTime(at); }
      else { delete sec.dataset.read; p.readtag.textContent = ""; if (!S.userFolded.has(sid) && !S.pageFolded.has(sid)) sec.classList.remove("lp-collapsed"); }
      const d = S.sections.get(sid) || S.renderedData.get(sid);
      if (d && d.fold === true && !S.pageFolded.has(sid) && !S.collapsedOnce.has("fold:" + sid)) { S.collapsedOnce.add("fold:" + sid); S.pageFolded.add(sid); sec.classList.add("lp-collapsed"); }
      else if (d && d.fold !== true && S.pageFolded.has(sid)) { S.pageFolded.delete(sid); if (!S.userFolded.has(sid)) sec.classList.remove("lp-collapsed"); }
      if (read && !S.collapsedOnce.has(sid)) {
        S.collapsedOnce.add(sid);

        const shows = [...sec.querySelectorAll("video,[data-lp-play]")].some((m) => (m.tagName === "VIDEO" || /\.(mov|m4v|webm)$/i.test(m.dataset.lpPlay || "")) && !m.closest("details:not([open])"));
        if (!shows && !activeThreadIn(sid) && location.hash !== "#" + sid) sec.classList.add("lp-collapsed");
      }
    }
  }
  function activeThreadIn(sid) {
    for (const t of S.threads.values()) {
      const d = tdata(t);
      if (d.anchor && d.anchor.sid === sid && d.status && !["folded", "closed"].includes(d.status)) return true;
    }
    return false;
  }
  function collapseSection(sid) {
    const sec = S.secEls.get(sid);
    if (!sec || sec.classList.contains("lp-collapsed")) return;
    S.userFolded.add(sid);
    withScrollAnchor(() => sec.classList.add("lp-collapsed"));
    renderToc();
    layoutSoon();
  }
  function foldAllSections(fold) {
    for (const sid of S.secEls.keys()) { if (fold) S.userFolded.add(sid); else { S.userFolded.delete(sid); S.pageFolded.delete(sid); } }
    withScrollAnchor(() => { for (const sec of S.secEls.values()) sec.classList.toggle("lp-collapsed", fold); });
    if (!fold) for (const sid of S.secEls.keys()) reanchorSection(sid);
    renderToc();
    layoutSoon();
  }

  function renderToc() {
    const order = orderOf().filter((sid) => S.secEls.has(sid));
    E.toc.hidden = order.length < 3;
    if (E.toc.hidden) return;
    const ra = (S.seenBase && S.seenBase.read_at) || {};
    E.tocList.replaceChildren(...order.map((sid) => {
      const d = S.renderedData.get(sid) || S.sections.get(sid) || {}, st = newState(sid), sec = S.secEls.get(sid);
      const mark = st === "new" ? "new" : ra[sid] || S.readThisVisit.has(sid) ? "read" : "";
      return h("li", { "data-sid": sid, "data-mark": mark, class: sec && sec.classList.contains("lp-collapsed") ? "lp-toc-folded" : "" },
        h("a", { href: "#" + sid }, h("span", { class: "lp-toc-n", text: String(secNum(sid)) }), " ", d.title || sid));
    }));
  }

  var foldObs;
  try { document.documentElement.dataset.lpFindable = "1"; } catch (e) {}
  function findablePart(el) { return el.__lp ? el.__lp.body : el.__msgs; }
  function syncFindable(el) {
    const part = findablePart(el);
    if (!part) return;
    const hide = el.classList.contains(el.__lp ? "lp-collapsed" : "lp-compact");
    if (hide && part.getAttribute("hidden") !== "until-found") part.setAttribute("hidden", "until-found");
    else if (!hide && part.getAttribute("hidden") === "until-found") part.removeAttribute("hidden");
  }
  function watchFindable(el, onMatch) {
    const part = findablePart(el);
    if (!part) return;
    part.addEventListener("beforematch", onMatch);
    if (foldObs === undefined) foldObs = typeof MutationObserver === "function" ? new MutationObserver((ms) => { for (const m of ms) syncFindable(m.target); }) : null;
    if (foldObs) foldObs.observe(el, { attributes: true, attributeFilter: ["class"] });
    syncFindable(el);
  }
  function expandSection(sid) {
    S.userFolded.delete(sid);
    S.pageFolded.delete(sid);
    const sec = S.secEls.get(sid);
    if (!sec || !sec.classList.contains("lp-collapsed")) return;
    withScrollAnchor(() => sec.classList.remove("lp-collapsed"));
    reanchorSection(sid);
    renderToc();
    layoutSoon();
  }

  function baseV(sid) {
    if (S.seenBase) return (S.seenBase.sections || {})[sid] ?? 0;
    return S.loadedV[sid] ?? 0;
  }
  function newState(sid) {
    if (!S.baselineSet) return null;
    const d = S.renderedData.get(sid);
    if (!d || d.v <= baseV(sid)) return null;
    return (S.seenNow.sections[sid] ?? -1) >= d.v ? "seen" : "new";
  }

  const askedOf = (d) => (Array.isArray(d.asked) ? d.asked.filter((q) => q && typeof q.q === "string" && q.q.trim()) : []);
  const plain = (m) => { if (!m) return ""; if (m.text) return String(m.text); const t = document.createElement("template"); t.innerHTML = String(m.html || ""); return t.content.textContent || ""; };
  function shortAnswer(text, max = 260) {
    const t = text.replace(/\s+/g, " ").trim();
    if (t.length <= max) return t;
    const cut = t.slice(0, max), end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
    return end > 80 ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, "") + "…";
  }
  function threadNews(t) {
    const d = tdata(t), list = msgsOf(t);
    if (!S.seenBase) return null;
    if (!["answered", "done", "working", "needs_you"].includes(d.status) || !list.length) return null;
    const firstQ = list.find(([, m]) => m.who === "user"), last = list[list.length - 1][1];
    if (!firstQ || last.who === "user" || ms(last.at) >= S.loadedAt) return null;
    if (list.length <= ((S.seenBase && S.seenBase.threads) || {})[t.tid]) return null;
    return { at: ms(firstQ[1].at), q: plain(firstQ[1]), a: shortAnswer(plain(last)), t };
  }
  function wnItem(q, answer, link, state, data) {
    return h("li", Object.assign({ class: "lp-wn-q", "data-state": state || "new" }, data),
      h("q", { text: q.trim() }),
      h("div", { class: "lp-wn-a" }, answer ? answer + " " : "", link));
  }
  function renderWhatsNew() {
    if (!S.baselineSet) { E.whatsnew.hidden = true; S.wnKey = ""; return; }
    const order = orderOf().filter((sid) => S.renderedData.has(sid));

    const firstAsked = (sid) => !S.seenBase && askedOf(S.renderedData.get(sid)).length > 0;
    const items = order.filter((sid) => newState(sid) || firstAsked(sid)).map((sid) => ({ sid, d: S.renderedData.get(sid) }))
      .sort((a, b) => ms(b.d.updated_at) - ms(a.d.updated_at));
    const since = S.seenBase && S.seenBase.at;
    const removed = (S.meta.removed || []).filter((r) => since && Date.parse(r.at) > since);
    const qs = [];
    for (const { sid, d } of items) for (const q of askedOf(d)) qs.push({ at: ms(q.at) || ms(d.updated_at), q: q.q, a: q.a || d.note || "", sid, title: d.title || "the section" });
    for (const t of S.threads.values()) { const x = threadNews(t); if (x) qs.push(x); }
    qs.sort((a, b) => a.at - b.at);
    const others = items.filter(({ d }) => !askedOf(d).length);
    const n = qs.length + others.length + removed.length;
    const key = JSON.stringify([!!S.seenBase, since, qs.map((x) => [x.sid || x.t.tid, x.q, x.a]), others.map(({ sid, d }) => [sid, d.v, d.note]), removed.length]);
    if (key === S.wnKey) { refreshWnStates(); return; }
    S.wnKey = key;
    if (!n && !S.seenBase) { E.whatsnew.hidden = true; return; }
    E.whatsnew.hidden = false;
    const plural = (k, w) => k + " " + w + (k === 1 ? "" : "s");
    const counts = [qs.length ? plural(qs.length, "answer") : "", others.length ? plural(others.length, "change") : "", removed.length ? removed.length + " removed" : ""].filter(Boolean).join(", ");
    const head = h(n ? "button" : "div", { class: "lp-wn-head", ...(n ? { type: "button", "aria-expanded": S.wnOpen ? "true" : "false", onclick: () => toggleWhatsNew() } : {}) },
      h("strong", { text: n ? "What's new" : "Nothing new since your last visit" }),
      since ? h("span", { class: "lp-wn-since", text: (n ? "since your last visit, " : "") + fmtTime(since) }) : null,
      n ? h("span", { class: "lp-wn-count", text: counts }) : null);
    const list = h("ul", { class: "lp-wn-list" },
      qs.map((x) => x.t
        ? wnItem(x.q, x.a, h("a", { href: "#", class: "lp-wn-go", onclick: (e) => { e.preventDefault(); goThread(x.t); }, text: "Beside the passage" }), threadUnseen(x.t) ? "new" : "seen", { "data-tid": x.t.tid })
        : wnItem(x.q, x.a, h("a", { href: "#" + x.sid, class: "lp-wn-go", text: x.title }), newState(x.sid), { "data-sid": x.sid })),
      others.map(({ sid, d }) => h("li", { "data-state": newState(sid), "data-sid": sid }, h("a", { href: "#" + sid }, h("span", { class: "lp-ref", text: "§" + secNum(sid) }), " ", d.note || "Updated: " + (d.title || sid)))),
      removed.map((r) => h("li", { class: "lp-wn-removed" }, h("span", { class: "lp-ref", text: "Removed" }), " ", (r.title || "") + (r.note ? ": " + r.note : ""))));
    E.whatsnew.replaceChildren(head, n ? list : "");
    E.whatsnew.classList.toggle("lp-wn-open", S.wnOpen);
  }
  function toggleWhatsNew() {
    S.wnOpen = !S.wnOpen;
    withScrollAnchor(() => E.whatsnew.classList.toggle("lp-wn-open", S.wnOpen));
    const b = E.whatsnew.querySelector(".lp-wn-head");
    if (b) b.setAttribute("aria-expanded", S.wnOpen ? "true" : "false");
    layoutSoon();
  }
  function refreshWnStates() {
    for (const li of E.whatsnew.querySelectorAll("li[data-sid]")) li.dataset.state = newState(li.dataset.sid) || "seen";
    for (const li of E.whatsnew.querySelectorAll("li[data-tid]")) { const t = S.threads.get(li.dataset.tid); li.dataset.state = t && threadUnseen(t) ? "new" : "seen"; }
  }

  function newsSoon() {
    if (S.newsQueued) return;
    S.newsQueued = true;
    requestAnimationFrame(() => { S.newsQueued = false; withScrollAnchor(renderWhatsNew); });
  }
  function goThread(t) {
    S.openCards.add(t.tid);
    if (t.el) updateCard(t);
    const sid = (tdata(t).anchor || {}).sid;
    if (sid) expandSection(sid);
    revealAnchor(t);
  }

  function maybeBaseline() {
    if (S.baselineSet || !S.seenKnown || (!S.sectionsArrived && S.adapter)) return;
    for (const [sid, d] of S.sections) S.loadedV[sid] = d.v;
    S.seenNow.sections = Object.assign({}, S.loadedV);
    for (const sid of S.secEls.keys()) { const hs = blockHashes(sid); if (hs.length) S.seenNow.blocks[sid] = hs; }
    S.needFirstWrite = !!S.uid;
    S.baselineSet = true;
  }

  const LEAF = "p, li, h3, h4, h5, blockquote, pre, figcaption, dt, dd, summary, td";
  function blockList(sec) {
    return [...sec.__lp.body.querySelectorAll(LEAF)].filter((b) => !b.closest(".lp-card") && !b.querySelector(LEAF));
  }
  function blockHash(b) {

    let raw = b.textContent;
    if (b.querySelector && b.querySelector("time[datetime]")) { const c = b.cloneNode(true); for (const t of c.querySelectorAll("time[datetime]")) t.textContent = t.getAttribute("datetime"); raw = c.textContent; }
    const t = raw.replace(/\s+/g, " ").trim();
    let h = 2166136261;
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }
  function blockHashes(sid) { const sec = S.secEls.get(sid); return sec ? blockList(sec).map(blockHash) : []; }
  function marksOf(sid) { let m = S.blockMarks.get(sid); if (!m) S.blockMarks.set(sid, (m = new Map())); return m; }
  function noteChangedBlocks(sid, before, at, kind) {
    const m = marksOf(sid), sec = S.secEls.get(sid);
    for (const b of blockList(sec)) { const k = blockHash(b); if (!before.has(k) && b.textContent.trim()) m.set(k, (kind === "new" ? "new " : "changed ") + "\u0001" + (at || new Date().toISOString())); }
  }

  function marksFromSeen() {
    const base = S.seenBase && S.seenBase.blocks;
    if (!base) return;
    const all = new Set();
    for (const list of Object.values(base)) if (Array.isArray(list)) for (const k of list) all.add(k);
    const lastVisit = Number(S.seenBase.at) || 0;
    S.marksDone ??= new Set();
    for (const [sid] of S.secEls) {
      const old = base[sid], d = S.renderedData.get(sid);
      if (!d || S.marksDone.has(sid)) continue;
      S.marksDone.add(sid);
      const read = Array.isArray(old) && old.length;
      if (read && (S.seenBase.sections || {})[sid] >= d.v) continue;
      if (!read && !(ms(d.updated_at) > lastVisit)) continue;

      if (ms(d.updated_at) < Date.now() - 20 * 3600e3) continue;
      noteChangedBlocks(sid, all, d.updated_at, read ? "changed" : "new");
      applyBlockMarks(sid);
    }
  }
  function applyBlockMarks(sid) {
    const sec = S.secEls.get(sid), m = S.blockMarks.get(sid);
    if (!sec) return;
    for (const b of blockList(sec)) {
      const v = m && m.get(blockHash(b));
      const [kind, at] = v ? (String(v).includes("\u0001") ? String(v).split("\u0001") : ["changed ", v]) : [];
      const txt = v ? kind + fmtTime(at) : "";
      if (txt) { if (b.dataset.lpAt !== txt) b.dataset.lpAt = txt; } else if (b.dataset.lpAt) delete b.dataset.lpAt;
    }

    const vals = m ? [...m.values()].map((v) => String(v).split("\u0001")) : [];
    const shown = blockList(sec).some((b) => b.dataset.lpAt);
    const changed = shown && vals.some(([k]) => k === "changed "), latest = vals.map(([, at]) => at).filter(Boolean).sort().pop();
    const p = sec.__lp;
    if (!p.chgtag) { p.chgtag = h("span", { class: "lp-chgtag", hidden: true }); p.when.after(p.chgtag); }
    p.chgtag.hidden = !changed;
    p.chgtag.textContent = changed ? "changed " + fmtTime(latest || "") : "";
  }

  function checkSeen() {
    if (!S.baselineSet || document.visibilityState === "hidden") { S.dwell.clear(); return; }
    const vh = window.innerHeight, now = performance.now();
    const dwell = (key, ok, onDone) => {
      if (!ok) { S.dwell.delete(key); return; }
      const t0 = S.dwell.get(key);
      if (t0 == null) S.dwell.set(key, now);
      else if (now - t0 >= C.seenDwell) { S.dwell.delete(key); onDone(); }
    };
    for (const [sid, sec] of S.secEls) {
      const d = S.renderedData.get(sid);
      if (!d) continue;
      const already = (S.seenNow.sections[sid] ?? -1) >= d.v;
      if (already && !S.needFirstWrite && S.readThisVisit.has(sid)) continue;
      if (sec.classList.contains("lp-collapsed")) continue;
      const r = sec.getBoundingClientRect();
      const vis = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));

      dwell("s:" + sid + ":" + d.v, vis > 0 && vis >= Math.min(r.height, vh) * 0.5, () => {
        S.readThisVisit.add(sid);
        S.seenNow.read_at[sid] = Date.now();
        S.seenNow.blocks[sid] = blockHashes(sid);
        if (!already) markSectionSeen(sid, d.v);
        else { S.needFirstWrite = false; S.seenDirty = true; scheduleSeenWrite(); }
      });
    }
    for (const t of S.threads.values()) {
      if (!t.el || !t.el.isConnected || t.el.hidden || !threadUnseen(t, true)) continue;
      if (t.el.classList.contains("lp-compact") && tdata(t).status !== "folded") continue;
      if (!S.wide && !S.sheetOpen) continue;
      const r = t.el.getBoundingClientRect();
      const box = S.wide ? { top: 0, bottom: vh } : E.sheetBody.getBoundingClientRect();
      const vis = Math.max(0, Math.min(r.bottom, box.bottom) - Math.max(r.top, box.top));
      dwell("t:" + t.tid + ":" + nmsgs(t) + ":" + tdata(t).status, vis > 0 && vis >= Math.min(r.height, 200) * 0.5, () => markThreadSeen(t));
    }
  }
  function markSectionSeen(sid, v) {
    S.seenNow.sections[sid] = v;
    const sec = S.secEls.get(sid);
    const st = newState(sid);
    if (sec && st) sec.dataset.new = st;
    for (const li of E.whatsnew.querySelectorAll(`li[data-sid="${CSS.escape(sid)}"]`)) li.dataset.state = st || "seen";
    S.seenDirty = true;
    scheduleSeenWrite();
  }
  const ICON_ENV = '<svg viewBox="0 0 16 12" aria-hidden="true"><rect x="1" y="1.5" width="14" height="9" rx="1" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="m1.5 2.2 6.5 5 6.5-5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';
  const ICON_UP = '<svg viewBox="0 0 14 12" aria-hidden="true"><path d="m2.5 8.5 4.5-4.5 4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
  function iconButtons(t, where) {
    const up = h("button", { class: "lp-ibtn", type: "button", title: "Collapse", "aria-label": "Collapse this comment", onclick: (e) => { e.stopPropagation(); toggleCard(t, false, where === "bottom"); } });
    up.innerHTML = ICON_UP;
    const env = h("button", { class: "lp-ibtn lp-ibtn-unread", type: "button", title: "Mark unread", "aria-label": "Mark this comment unread", onclick: (e) => { e.stopPropagation(); markThreadUnread(t); } });
    env.innerHTML = ICON_ENV;
    return h("span", { class: "lp-icons" }, env, up);
  }
  const SHORT_STATUS = { live: "Listening", open: "Waiting", working: "Working", needs_you: "Needs you", answered: "Answered", done: "Done", fold_requested: "Folding", folded: "Folded" };

  function toggleCard(t, want, fromBottom) {
    const open = want ?? !S.openCards.has(t.tid);
    if (open) S.openCards.add(t.tid); else S.openCards.delete(t.tid);
    if (open) { setHot(t.tid); markThreadSeen(t); } else if (!threadUnseen(t)) markThreadSeen(t); else updateCard(t);
    layoutSoon();

    if (!open && fromBottom && t.el) { const el = t.el; requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => keepCardInView(el), 30))); }
  }
  function keepCardInView(el) {
    if (!el.isConnected) return;
    const box = !S.wide && S.sheetOpen && E.sheetBody && E.sheetBody.contains(el) ? E.sheetBody : null;
    const top = box ? box.getBoundingClientRect().top : 0;
    const r = el.getBoundingClientRect();
    if (r.top >= top + 8 && r.top <= top + 160) return;
    const dy = r.top - top - 16;
    if (box) box.scrollBy({ top: dy }); else window.scrollBy({ top: dy });
  }
  function markThreadUnread(t) {
    S.seenNow.threads[t.tid] = 0;
    delete S.seenNow.threads_at[t.tid];
    S.openCards.delete(t.tid);
    updateCard(t);
    updateMarginHead();
    S.seenDirty = true;
    scheduleSeenWrite();
    layoutSoon();
  }
  function markThreadSeen(t) {
    S.seenNow.threads[t.tid] = nmsgs(t);
    S.seenNow.threads_at[t.tid] = Date.now();
    if (tdata(t).status === "folded") S.seenNow.folded[t.tid] = 1;
    for (const li of E.whatsnew.querySelectorAll(`li[data-tid="${CSS.escape(t.tid)}"]`)) li.dataset.state = "seen";
    updateCard(t);
    updateMarginHead();
    S.seenDirty = true;
    scheduleSeenWrite();
  }
  const seenPath = () => "data/users/" + S.uid + "/seen";
  const focusPath = () => "data/users/" + S.uid + "/focus";
  function scheduleSeenWrite() {
    if (S.seenTimer || !S.adapter || !S.uid) return;
    const wait = Math.max(0, S.lastSeenWrite + C.seenWriteGap - Date.now());
    S.seenTimer = setTimeout(flushSeen, wait);
  }
  function flushSeen() {
    S.seenTimer = null;
    if (!S.seenDirty || !S.adapter || !S.uid) return;
    S.seenDirty = false;
    S.lastSeenWrite = Date.now();
    const doc = { sections: Object.assign({}, S.seenNow.sections), threads: Object.assign({}, S.seenNow.threads), threads_at: Object.assign({}, S.seenNow.threads_at), folded: Object.assign({}, S.seenNow.folded), read_at: Object.assign({}, S.seenNow.read_at), blocks: Object.assign({}, S.seenNow.blocks), at: Date.now() };
    S.adapter.set(seenPath(), doc).catch(() => { S.seenDirty = true; });
  }

  const BLOCK = /^(P|LI|TD|TH|H[1-6]|FIGCAPTION|BLOCKQUOTE|PRE|DIV|SUMMARY|DT|DD|TR|CAPTION)$/;
  function blockOf(n) { let e = n.parentElement; while (e && !BLOCK.test(e.tagName)) e = e.parentElement; return e; }
  function textIndex(sec) {
    if (sec.__idx) return sec.__idx;
    const body = sec.__lp.body, nodes = [], chars = [], mapN = [], mapO = [];
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, { acceptNode: (n) => (n.parentElement && n.parentElement.closest("script,style,.lp-card") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT) });
    let prevSpace = true, prevBlock = null, n;
    while ((n = walker.nextNode())) {
      const k = nodes.push(n) - 1, v = n.nodeValue, b = blockOf(n);
      if (b !== prevBlock && !prevSpace && chars.length) { chars.push(" "); mapN.push(k); mapO.push(0); prevSpace = true; }
      prevBlock = b;
      for (let i = 0; i < v.length; i++) {
        const ws = /\s/.test(v[i]);
        if (ws && prevSpace) continue;
        chars.push(ws ? " " : v[i]); mapN.push(k); mapO.push(i); prevSpace = ws;
      }
    }
    sec.__idx = { text: chars.join(""), nodes, mapN, mapO };
    return sec.__idx;
  }
  function offsetOf(idx, container, offset, body) {
    let k = idx.nodes.indexOf(container);
    if (k < 0) {

      const r = document.createRange();
      try { r.setStart(container, offset); } catch (e) { return idx.text.length; }
      if (!body.contains(container) && container !== body) return container.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_PRECEDING ? idx.text.length : 0;
      k = idx.nodes.findIndex((nd) => r.comparePoint(nd, 0) >= 0);
      if (k < 0) return idx.text.length;
      offset = 0;
    }
    for (let i = 0; i < idx.mapN.length; i++) if (idx.mapN[i] > k || (idx.mapN[i] === k && idx.mapO[i] >= offset)) return i;
    return idx.text.length;
  }
  function rangeOf(idx, s, e) {
    if (e <= s || s >= idx.text.length) return null;
    const r = document.createRange();
    r.setStart(idx.nodes[idx.mapN[s]], idx.mapO[s]);
    r.setEnd(idx.nodes[idx.mapN[e - 1]], idx.mapO[e - 1] + 1);
    return r;
  }
  function commonTail(a, b) { let i = 0; while (i < a.length && i < b.length && a[a.length - 1 - i] === b[b.length - 1 - i]) i++; return i; }
  function commonHead(a, b) { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }
  function findAnchor(sec, anchor) {
    const q = String(anchor.quote || "").replace(/\s+/g, " ").trim();
    if (!q) return { range: null, changed: false };
    const idx = textIndex(sec);
    let best = -1, bestScore = -1;
    for (const hay of [idx.text, idx.text.toLowerCase()]) {
      const needle = hay === idx.text ? q : q.toLowerCase();
      for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
        const score = commonTail(idx.text.slice(Math.max(0, at - 32), at), anchor.prefix || "") + commonHead(idx.text.slice(at + q.length, at + q.length + 32), anchor.suffix || "");
        if (score > bestScore) { best = at; bestScore = score; }
      }
      if (best >= 0) break;
    }
    if (best < 0) return { range: null, changed: true };
    return { range: rangeOf(idx, best, best + q.length), changed: false };
  }

  function resolveSelection() {
    const sel = document.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
    const r = sel.getRangeAt(0);
    const startEl = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
    const sec = startEl && startEl.closest(".lp-sec");
    if (!sec || !sec.__lp || !E.sections.contains(sec)) return null;
    if (startEl.closest(".lp-card")) return null;
    const body = sec.__lp.body, idx = textIndex(sec);
    let s = body.contains(r.startContainer) ? offsetOf(idx, r.startContainer, r.startOffset, body) : 0;
    let e = body.contains(r.endContainer) ? offsetOf(idx, r.endContainer, r.endOffset, body) : idx.text.length;
    while (s < e && idx.text[s] === " ") s++;
    while (e > s && idx.text[e - 1] === " ") e--;
    if (e <= s) return null;
    return {
      sid: sec.dataset.sid, quote: idx.text.slice(s, e).slice(0, 500),
      prefix: idx.text.slice(Math.max(0, s - 32), s), suffix: idx.text.slice(e, e + 32),
      range: rangeOf(idx, s, e),
    };
  }
  function keysHeld() {
    const t = Date.now();
    for (const [k, at] of S.keys) if (t - at > 2000) S.keys.delete(k);
    return S.keys.size > 0;
  }
  function scheduleSettle(ms) {
    clearTimeout(S.selTimer);
    S.selTimer = setTimeout(settleSelection, ms);
  }
  function onSelectionChange() {
    retryPending();
    if (S.pointerDown || keysHeld()) return;
    scheduleSettle(C.selDebounce);
  }
  function settleSelection() {
    if (S.pointerDown || keysHeld()) return;
    const a = resolveSelection();
    if (a) {
      const key = a.sid + "|" + a.quote + "|" + a.prefix;
      if (key === S.selKey) return;
      S.selKey = key; S.selRange = a.range; S.selActive = true;
      S.lastSelect = Object.assign({ at: Date.now() }, a);
      updateHighlights();
      emitFocus("select", a);
      maybeShowAsk(a);
    } else if (S.selKey) {
      if (E.ask.contains(document.activeElement)) { updateHighlights(); return; }
      S.selKey = null; S.selActive = false; S.selClearedAt = Date.now();
      updateHighlights();
      emitFocus("clear", { sid: S.lastSelect && S.lastSelect.sid });
      hideAsk();
    }
  }
  function emitFocus(kind, a) {
    const ev = emitOut({ type: "focus", kind, sid: a.sid || null, quote: a.quote || "", prefix: a.prefix || "", suffix: a.suffix || "" });
    appendFocus({ at: ev.at, kind, sid: ev.sid, quote: ev.quote, prefix: ev.prefix, suffix: ev.suffix });
  }
  async function appendFocus(e) {
    if (!S.adapter || !S.uid) return;
    if (S.focusEvents == null) await S.focusLoad;
    if (S.focusEvents == null) S.focusEvents = [];
    S.focusEvents.push(e);
    if (S.focusEvents.length > C.focusKeep) S.focusEvents.splice(0, S.focusEvents.length - C.focusKeep);
    S.adapter.set(focusPath(), { events: S.focusEvents.slice() }).catch(() => {});
  }

  function visibleSids() {
    const vh = window.innerHeight, out = [];
    for (const [sid, sec] of S.secEls) { const r = sec.getBoundingClientRect(); if (r.bottom > 0 && r.top < vh) out.push(sid); }
    return out;
  }
  function onScrollSettled(fromScroll) {
    const sids = visibleSids(), key = sids.join(",");
    if (key === S.lastVisKey) return;
    S.lastVisKey = key;
    const ev = emitOut({ type: "visible", sids });

    if (fromScroll && sids.length && Date.now() - S.lastViewWrite > C.viewWriteGap) {
      S.lastViewWrite = Date.now();
      appendFocus({ at: ev.at, kind: "view", sid: sids[0], quote: "", prefix: "", suffix: "" });
    }
  }

  function emitOut(ev) {
    const full = Object.assign({ page: S.pageId, at: Date.now() }, ev);
    try { document.dispatchEvent(new CustomEvent("livepage:out", { detail: JSON.stringify(full) })); } catch (e) {}
    if (S.adapter && S.adapter.bridge) S.adapter.bridge.send(full);
    return full;
  }
  function handleIn(ev) {
    if (typeof ev === "string") { try { ev = JSON.parse(ev); } catch (e) { return; } }
    if (!ev || typeof ev !== "object") return;
    if (ev.type === "caption") onCaption(ev);
    else if (ev.type === "thread_live") onThreadLive(ev);
    else if (ev.type === "thread_commit") onThreadCommit(ev);
    else if (ev.type === "command") onCommand(ev);
    else if (ev.type === "msg") onRelayMsg(ev);
    else if (ev.type === "thread_status") onThreadStatus(ev);
    else if (ev.type === "helper_comment") onHelperComment(ev);
    else if (ev.type === "helper_words") onHelperWords(ev);
  }

  function thread(tid) {
    let t = S.threads.get(tid);
    if (!t) { t = { tid, db: null, local: null, dbMsgs: new Map(), localMsgs: new Map(), localAt: new Map(), el: null, badge: null, range: null, changed: false, created: false }; S.threads.set(tid, t); }
    return t;
  }
  const tdata = (t) => (t.local ? merge(t.db || {}, t.local) : t.db || {});
  function msgsOf(t) {
    const m = new Map(t.dbMsgs);
    for (const [k, v] of t.localMsgs) m.set(k, v);
    return [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }
  const nmsgs = (t) => msgsOf(t).length;
  function threadUnseen(t, forDwell) {
    const list = msgsOf(t), st = tdata(t).status;
    if (st === "folded") return forDwell ? !S.seenNow.folded[t.tid] : false;
    if (!list.length) return false;
    return list.length > (S.seenNow.threads[t.tid] ?? 0) && list[list.length - 1][1].who !== "user";
  }

  function onThreads(docs) {
    const ids = new Set();
    for (const d of docs || []) {
      if (!d) continue;
      ids.add(d.id);
      const t = thread(d.id);
      t.db = d.data;
      if (t.local && covered(t.db, t.local)) t.local = null;
      syncMsgWatch(t);
    }
    for (const [tid, t] of S.threads) if (!ids.has(tid) && !t.local) removeThread(tid);
    renderThreads();
  }
  function syncMsgWatch(t) {
    const st = tdata(t).status, want = st !== "closed" && S.adapter;
    const has = S.msgUnsubs.has(t.tid);
    if (want && !has) {
      S.msgUnsubs.set(t.tid, S.adapter.watchCollection("threads/" + t.tid + "/msgs", (docs) => {
        t.dbMsgs = new Map((docs || []).filter(Boolean).map((d) => [d.id, d.data]));
        const now = Date.now();
        for (const [mid, m] of t.localMsgs) if (deepEqual(t.dbMsgs.get(mid), m) || now - (t.localAt.get(mid) || 0) > 15000) t.localMsgs.delete(mid);
        updateCard(t);
        updateMarginHead();
        layoutSoon();
        newsSoon();
      }));
    } else if (!want && has) { S.msgUnsubs.get(t.tid)(); S.msgUnsubs.delete(t.tid); }
  }
  function removeThread(tid) {
    const t = S.threads.get(tid);
    if (!t) return;
    if (S.msgUnsubs.has(tid)) { S.msgUnsubs.get(tid)(); S.msgUnsubs.delete(tid); }
    t.el && t.el.remove();
    t.badge && t.badge.remove();
    S.threads.delete(tid);
  }

  function writeThread(t, fields) {
    fields = clean(fields);
    t.local = merge(t.local || {}, fields);
    if (!canWrite()) return;
    const p = "threads/" + t.tid;
    const op = t.db ? S.adapter.update(p, fields) : S.adapter.set(p, tdata(t));
    op.catch((e) => console.warn("[livepage] thread write", e));
  }
  function writeMsg(t, mid, msg) {
    msg = clean(msg);
    t.localMsgs.set(mid, msg);
    t.localAt.set(mid, Date.now());
    if (!canWrite()) return;
    S.adapter.set("threads/" + t.tid + "/msgs/" + mid, msg).catch((e) => console.warn("[livepage] msg write", e));
  }

  function fallbackAnchor() {
    const sid = visibleSids()[0] || orderOf()[0];
    return { sid, quote: "", prefix: "", suffix: "" };
  }

  function readingAnchor(near) {
    const n = String(near || "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (n.length >= 12) {
      for (const [sid, sec] of S.secEls) if (textIndex(sec).text.includes(n)) return snippetAnchor(sid, sec, n);
      for (const t of S.threads.values()) {
        if (!t.el || !t.el.textContent.replace(/\s+/g, " ").includes(n)) continue;
        const a = tdata(t).anchor;
        if (a && a.sid && S.secEls.has(a.sid)) return { sid: a.sid, quote: a.quote || "", prefix: a.prefix || "", suffix: a.suffix || "" };
      }
    }
    const mid = window.innerHeight / 2;
    let best = null, bestD = Infinity;
    for (const [sid, sec] of S.secEls) {
      const r = sec.getBoundingClientRect();
      const d = r.top > mid ? r.top - mid : r.bottom < mid ? mid - r.bottom : 0;
      if (d < bestD) { best = [sid, sec]; bestD = d; }
    }
    if (!best || bestD > window.innerHeight) return fallbackAnchor();
    const [sid, sec] = best;
    let block = null, blockD = Infinity;
    for (const b of sec.querySelectorAll("p, li, h2, h3, h4, td, blockquote, figcaption, summary")) {
      if (b.closest(".lp-card")) continue;
      const br = b.getBoundingClientRect();
      if (!br.height || b.textContent.trim().length < 12) continue;
      const bd = br.top > mid ? br.top - mid : br.bottom < mid ? mid - br.bottom : 0;
      if (bd <= blockD) { block = b; blockD = bd; }
    }
    const txt = block ? block.textContent.replace(/\s+/g, " ").trim() : "";
    return txt.length >= 12 ? snippetAnchor(sid, sec, txt.slice(0, 60)) : { sid, quote: "", prefix: "", suffix: "" };
  }
  function snippetAnchor(sid, sec, start) {
    const text = textIndex(sec).text, at = text.indexOf(start);
    if (at < 0) return { sid, quote: "", prefix: "", suffix: "" };
    let q = text.slice(at, at + 60);
    if (at + 60 < text.length && q.lastIndexOf(" ") > 20) q = q.slice(0, q.lastIndexOf(" "));
    return { sid, quote: q, prefix: text.slice(Math.max(0, at - 32), at), suffix: text.slice(at + q.length, at + q.length + 32) };
  }
  function onThreadLive(ev) {
    if (!ev.tid) return;
    const t = thread(ev.tid);
    const now = Date.now();
    if (!t.db && !t.local) {
      t.created = true;
      writeThread(t, { anchor: ev.anchor && ev.anchor.sid ? ev.anchor : fallbackAnchor(), status: "live", title: "", created_at: iso(), updated_at: iso(), via: ev.via || "voice", folded_into: null });
      syncMsgWatch(t);
    }
    else if (ev.anchor && ev.anchor.sid) {

      const a = tdata(t).anchor || {};
      if (a.sid !== ev.anchor.sid || (a.quote || "") !== (ev.anchor.quote || "")) writeThread(t, { anchor: { sid: ev.anchor.sid, quote: ev.anchor.quote || "", prefix: ev.anchor.prefix || "", suffix: ev.anchor.suffix || "" }, updated_at: iso() });
    }
    let entry = msgsOf(t).find(([, m]) => m.who === "user" && ev.utterance_id != null && m.utterance_id === ev.utterance_id);
    if (!entry) entry = msgsOf(t).reverse().find(([, m]) => m.who === "user" && m.state === "streaming");
    const mid = entry ? entry[0] : "m" + now + "-user";
    const prev = entry ? entry[1] : null;
    writeMsg(t, mid, { who: "user", text: ev.text || "", at: prev ? prev.at : now, state: "streaming", utterance_id: ev.utterance_id });
    hideAsk();
    reanchor(t);
    renderThreads();
    renderCaption();
    emitEarlyReady(t, ev.text || "");
  }
  function onThreadCommit(ev) {
    if (!ev.tid) return;
    const t = thread(ev.tid);
    const now = Date.now();
    if (!t.db && !t.local) {
      t.created = true;
      writeThread(t, { anchor: ev.anchor && ev.anchor.sid ? ev.anchor : fallbackAnchor(), status: "open", title: "", created_at: iso(), updated_at: iso(), via: ev.via || "voice", folded_into: null });
      syncMsgWatch(t);
    }
    const entry = msgsOf(t).reverse().find(([, m]) => m.who === "user" && (m.state === "streaming" || (ev.utterance_id != null && m.utterance_id === ev.utterance_id)));
    const mid = entry ? entry[0] : "m" + now + "-user";
    const prev = entry ? entry[1] : {};
    const text = ev.text != null ? ev.text : prev.text || "";
    writeMsg(t, mid, { who: "user", text, at: prev.at || now, state: "final", utterance_id: prev.utterance_id != null ? prev.utterance_id : ev.utterance_id });
    if (["live", undefined, ""].includes(tdata(t).status)) writeThread(t, { status: "open", updated_at: iso() });
    if (S.caption && S.caption.uid === prev.utterance_id) hideCaption();
    reanchor(t);
    renderThreads();
    if (text.trim()) { emitThreadReady(t, text); quickAnswer(t, mid, text); }
  }

  function threadContext(t) {
    const a = tdata(t).anchor || {}, sec = S.secEls.get(a.sid), sd = S.renderedData.get(a.sid) || {};
    let text = sec ? textIndex(sec).text : "";
    const enc = new TextEncoder();
    if (enc.encode(text).length > 8192) { text = text.slice(0, 8192); while (enc.encode(text).length > 8192) text = text.slice(0, -64); }
    return { sid: a.sid || null, quote: a.quote || "", section_title: sd.title || "", section_text: text, page_title: S.meta.title || "" };
  }
  function emitThreadReady(t, text, history, early) {
    const ev = Object.assign({ type: "thread_ready", tid: t.tid, via: tdata(t).via || "voice" }, threadContext(t), { text });
    if (history) ev.history = history;
    if (early) ev.early = true;
    emitOut(ev);
  }

  function emitEarlyReady(t, text) {
    const a = tdata(t).anchor || {};
    const key = [a.sid, a.quote, a.prefix].join("|");
    if (t.earlyKey === key) return;
    t.earlyKey = key;
    emitThreadReady(t, text, null, true);
  }
  const MID = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;
  function onRelayMsg(ev) {

    if (ev.who !== "quick" || !ev.tid || !MID.test(String(ev.mid || "")) || typeof ev.text !== "string") return;
    const t = S.threads.get(ev.tid);
    if (!t) return;
    const cur = msgsOf(t).find(([mid]) => mid === ev.mid);
    const prev = cur ? cur[1] : null;
    const state = ev.state === "final" ? "final" : "streaming";
    if (prev && prev.text === ev.text && prev.state === state) return;
    writeMsg(t, ev.mid, { who: "quick", text: ev.text, at: prev ? prev.at : Number(ev.at) || Date.now(), state });
    updateCard(t);
    updateMarginHead();
    layoutSoon();
  }

  async function onHelperComment(ev) {
    if (!ev.tid || !MID.test(String(ev.tid)) || typeof ev.text !== "string" || !ev.text.trim()) return;
    const t = thread(ev.tid);
    if (t.helperSent) return;
    t.helperSent = true;
    const now = Date.now();

    const a = ev.anchor && ev.anchor.quote && ev.anchor.sid && S.secEls.has(ev.anchor.sid) ? { sid: ev.anchor.sid, quote: ev.anchor.quote || "", prefix: ev.anchor.prefix || "", suffix: ev.anchor.suffix || "" } : readingAnchor(ev.near);
    if (!t.db && !t.local) {
      t.created = true;
      writeThread(t, { anchor: a, status: "open", title: String(ev.title || "").slice(0, 80), created_at: iso(), updated_at: iso(), via: "helper", folded_into: null,
        ...(ev.session ? { session: String(ev.session) } : {}), ...(ev.follow ? { follow: String(ev.follow) } : {}), ...(ev.mode ? { mode: String(ev.mode) } : {}) });
      syncMsgWatch(t);
    }

    if (typeof ev.words === "string" && ev.words.trim()) {
      t.wordsMid = "m" + (now - 1) + "-user";
      writeMsg(t, t.wordsMid, { who: "user", text: ev.words.trim().slice(0, 12000), at: Number(ev.t0) || now, state: ev.done ? "final" : "streaming", via: "helper" });
    }
    writeMsg(t, "m" + now + "-helper", { who: "helper", text: ev.text.slice(0, 3000), at: now, state: "final" });
    reanchor(t);
    renderThreads();
    emitOut({ type: "helper_comment_result", tid: t.tid, wake: "card", sid: a.sid, quote: a.quote, wide: !!S.wide, w: window.innerWidth });
    try { await wake(t, String(ev.comment || ev.text).slice(0, 3000)); } catch (e) {}
    emitOut({ type: "helper_comment_result", tid: t.tid, wake: t.wake || "none", thread_id: (tdata(t).wake || {}).thread_id || null });
  }

  function onHelperWords(ev) {
    const t = ev.tid && S.threads.get(ev.tid);
    if (!t || typeof ev.text !== "string" || !ev.text.trim()) return;
    const mine = msgsOf(t).find(([mid, m]) => mid === t.wordsMid || (m.who === "user" && m.via === "helper"));
    const mid = mine ? mine[0] : (t.wordsMid = "m" + Date.now() + "-user");
    const prev = mine ? mine[1] : null, text = ev.text.trim().slice(0, 12000), state = ev.state === "done" ? "final" : "streaming";
    if (prev && prev.text === text && prev.state === state) return;
    t.wordsMid = mid;
    writeMsg(t, mid, { who: "user", text, at: prev ? prev.at : Number(ev.t0) || Date.now(), state, via: "helper" });
    updateCard(t);
    layoutSoon();
  }
  const STATUSES = ["live", "open", "working", "answered", "done", "fold_requested", "folded", "closed"];
  function onThreadStatus(ev) {
    const t = ev.tid && S.threads.get(ev.tid);
    if (!t) return;
    const d = tdata(t), fields = {};
    if (ev.status != null && STATUSES.includes(ev.status) && ev.status !== d.status) fields.status = ev.status;
    if (ev.progress != null && String(ev.progress) !== (d.progress || "")) fields.progress = String(ev.progress);
    if (ev.title != null && String(ev.title) !== (d.title || "")) fields.title = String(ev.title);
    if (!Object.keys(fields).length) return;
    fields.updated_at = iso();
    writeThread(t, fields);
    syncMsgWatch(t);
    renderThreads();
  }
  function currentThread() {
    const live = [...S.threads.values()].filter((t) => !["folded", "closed", "fold_requested"].includes(tdata(t).status));
    live.sort((a, b) => ms(tdata(b).updated_at) - ms(tdata(a).updated_at));
    return live.find((t) => ["answered", "done"].includes(tdata(t).status)) || live[0];
  }
  function onCommand(ev) {
    if (ev.name === "fold_all") return foldAll();
    const t = ev.tid ? S.threads.get(ev.tid) : currentThread();
    if (!t) return;
    if (ev.name === "fold") foldThread(t.tid);
    else if (ev.name === "close") closeThread(t.tid);
  }
  function foldThread(tid) {
    const t = S.threads.get(tid);
    if (!t) return;
    writeThread(t, { status: "fold_requested", updated_at: iso() });
    renderThreads();
    emitOut({ type: "action", name: "fold", tid });
  }
  function closeThread(tid) {
    const t = S.threads.get(tid);
    if (!t) return;
    writeThread(t, { status: "closed", updated_at: iso() });
    renderThreads();
    emitOut({ type: "action", name: "close", tid });
  }
  function foldAll() {
    const ids = [...S.threads.values()].filter((t) => ["answered", "done"].includes(tdata(t).status)).map((t) => t.tid);
    for (const tid of ids) writeThread(S.threads.get(tid), { status: "fold_requested", updated_at: iso() });
    renderThreads();
    if (ids.length) emitOut({ type: "action", name: "fold_all", tids: ids });
  }
  function sendReply(t) {
    const ta = t.el && t.el.__ta;
    const text = ta ? ta.value.trim() : "";
    if (!text) return;
    const now = Date.now();
    writeMsg(t, "m" + now + "-user", { who: "user", text, at: now, state: "final" });
    saveDraft(t.tid, "");
    writeThread(t, { status: "open", updated_at: iso() });
    ta.value = "";
    toggleReply(t, false);
    renderThreads();
    emitOut({ type: "action", name: "reply", tid: t.tid, text });
    emitThreadReady(t, text, msgsOf(t).slice(-6).map(([, m]) => ({ who: m.who, text: m.text || "" })));
    wake(t, text, t.range);
  }

  function maybeShowAsk(a) {
    if (!canWrite() || E.askTa.value.trim()) return;
    if ([...S.threads.values()].some((t) => tdata(t).status === "live")) return;
    S.ask = { anchor: { sid: a.sid, quote: a.quote, prefix: a.prefix, suffix: a.suffix }, range: a.range };
    E.askQuote.textContent = "\u201c" + (a.quote.length > 120 ? a.quote.slice(0, 117) + "..." : a.quote) + "\u201d";
    E.ask.hidden = false;
    updateMarginHead();
    layoutSoon();
  }
  function hideAsk(force) {
    if (E.ask.hidden || (!force && E.askTa.value.trim())) return;
    E.ask.hidden = true;
    S.ask = null;
    updateMarginHead();
    updateHighlights();
    layoutSoon();
  }
  function sendAsk() {
    const text = E.askTa.value.trim();
    if (!text || !S.ask) return;
    const now = Date.now();
    const tid = "t" + now.toString(36) + Math.random().toString(36).slice(2, 6);
    const t = thread(tid);
    t.created = true;
    writeThread(t, { anchor: S.ask.anchor, status: "open", title: "", created_at: iso(), updated_at: iso(), via: "typed", folded_into: null });
    const mid = "m" + now + "-user";
    writeMsg(t, mid, { who: "user", text, at: now, state: "final" });
    syncMsgWatch(t);
    const range = S.ask.range;
    E.askTa.value = "";
    E.askTa.blur();
    hideAsk(true);
    reanchor(t);
    renderThreads();
    emitOut({ type: "action", name: "ask", tid, text, anchor: tdata(t).anchor, via: "typed" });
    emitThreadReady(t, text);
    wake(t, text, range);
    quickAnswer(t, mid, text);
  }

  function anchorElement(t, range) {
    const r = range && !range.collapsed ? range : t.range;
    const sec = S.secEls.get((tdata(t).anchor || {}).sid);
    let el = r ? blockOf(r.startContainer.nodeType === 3 ? r.startContainer : r.startContainer.firstChild || r.startContainer) : null;
    if (!el || !sec || !sec.contains(el)) el = sec ? sec.__lp.htext : E.title;
    return el;
  }
  async function wake(t, text, range) {
    if (!S.plat.commentsP) return;
    const setW = (st) => { t.wake = st; updateCard(t); };
    if (S.wakeOff) return setW("unavailable");
    const c = await S.plat.commentsP;
    let can = "off";
    try { if (c) can = await c.canSendToClaude(); } catch (e) {}
    if (can !== "available") return setW("unavailable");
    const d = tdata(t);
    const msg = "Live page thread " + t.tid + " (section " + ((d.anchor || {}).sid || "?") + "): " + text;
    setW("sending");
    try {
      const prev = d.wake && d.wake.thread_id;
      const target = prev ? { threadId: prev, text: msg } : { anchor: await c.anchorFor(anchorElement(t, range)), text: msg };
      const r = await c.sendToClaude(target);
      setW("sent");
      if (r && r.threadId) writeThread(t, { wake: { thread_id: r.threadId, at: Date.now() } });
    } catch (e) {
      if (e && e.code === "forbidden") S.wakeOff = true;
      setW("unavailable");
    }
  }

  async function quickAnswer(t, userMid, question) {
    if (!S.meta.quick || S.quickOff || !S.plat.sampleP) return;
    t.quickFor = t.quickFor || new Set();
    if (t.quickFor.has(userMid)) return;
    t.quickFor.add(userMid);
    const sample = await S.plat.sampleP;
    if (typeof sample !== "function") { S.quickOff = true; return; }
    const a = tdata(t).anchor || {}, sec = S.secEls.get(a.sid), sd = S.renderedData.get(a.sid) || {};
    const prompt = [
      "You answer, in the margin of a review page, a question the reader just asked about one passage.",
      "Answer in 2 to 4 sentences, in the language of their question. Use only the section text below.",
      "If the answer needs checking elsewhere (other sources, data not in this text), say so plainly.",
      "No preamble, no headings.",
      "",
      "Page: " + (S.meta.title || ""),
      "Section " + (secNum(a.sid) || "?") + ": " + (sd.title || ""),
      "Section text:",
      '"""',
      sec ? textIndex(sec).text.slice(0, 6000) : "",
      '"""',
      'Passage the user pointed at: "' + (a.quote || "(none)") + '"',
      "Their question: " + question,
    ].join("\n");
    const at = Date.now(), mid = "m" + at + "-quick";
    let last = "";
    const put = (text, state) => { last = text; writeMsg(t, mid, { who: "quick", text, at, state }); updateCard(t); layoutSoon(); };
    t.quickPending = true;
    updateCard(t);
    try {
      const r = await sample(prompt, { modelTier: "quick", onText: (u) => { t.quickPending = false; put(u.text, "streaming"); } });
      put(r.text, "final");
    } catch (e) {
      const code = e && e.code;
      if (code === "not_granted") S.quickOff = true;
      if (e && e.text) put(e.text, "final");
      else if (last) put(last, "final");
    } finally {
      t.quickPending = false;
      updateCard(t);
    }
  }

  function reanchor(t) {
    const a = tdata(t).anchor || {};
    const sec = a.sid && S.secEls.get(a.sid);
    if (!sec) { t.range = null; t.changed = false; return; }
    const r = findAnchor(sec, a);
    t.range = r.range;
    t.changed = r.changed;
  }
  function reanchorSection(sid) {
    for (const t of S.threads.values()) if ((tdata(t).anchor || {}).sid === sid) { reanchor(t); if (t.el) updateCard(t); }
    updateHighlights();
  }
  function reanchorAll() {
    for (const t of S.threads.values()) reanchor(t);
    updateHighlights();
  }

  const WHO = { user: "You", agent: "Claude", quick: "Quick answer", helper: "Helper note to the agent" };
  function statusText(d, t) {
    switch (d.status) {
      case "live": return "Listening";
      case "open":
        if (t && t.wake === "sending") return "Sending to Claude";
        if (t && t.wake === "sent") return "Sent to Claude, waiting for an answer";
        if (t && t.wake === "unavailable") return "Waiting: the page's agent will see it at its next pass";
        return "Waiting for an answer";
      case "working": return d.progress ? "Working: " + d.progress : "Working";
      case "needs_you": return d.progress ? "Needs you: " + d.progress : "Needs you";
      case "answered": return "Answered" + (d.updated_at ? " " + fmtTime(d.updated_at) : "");
      case "done": return "Done" + (d.updated_at ? " " + fmtTime(d.updated_at) : "");
      case "fold_requested": return "Folding into the page";
      case "folded": return "Folded";
      default: return d.status || "";
    }
  }

  function ensureCard(t) {
    if (t.el) return t.el;
    const el = h("article", { class: "lp-card", "data-tid": t.tid });
    el.__q = h("button", { class: "lp-card-quote", type: "button", title: "Show the passage", onclick: () => revealAnchor(t) });
    el.__sumMark = h("span", { class: "lp-csum-mark", "aria-hidden": "true" });
    el.__sumTitle = h("span", { class: "lp-csum-title" });
    el.__sumMeta = h("span", { class: "lp-csum-meta" });
    el.__sumPrev = h("div", { class: "lp-csum-prev" });
    el.__sum = h("button", { class: "lp-csum", type: "button", onclick: () => toggleCard(t) },
      h("span", { class: "lp-csum-row" }, el.__sumMark, el.__sumTitle, el.__sumMeta), el.__sumPrev);
    el.__top = h("div", { class: "lp-ctop" }, el.__sum, (el.__iconsTop = iconButtons(t, "top")));
    el.__dot = h("span", { class: "lp-unseen", title: "New reply", hidden: true });
    el.__changed = h("span", { class: "lp-changed", hidden: true, text: "passage changed" });
    el.__foldLine = h("div", { class: "lp-foldline" });
    el.__msgs = h("div", { class: "lp-msgs" });
    el.__rows = new Map();
    el.__status = h("div", { class: "lp-cstatus" });
    el.__ta = h("textarea", { rows: "2", placeholder: "Reply", "aria-label": "Reply" });
    el.__ta.addEventListener("input", () => saveDraft(t.tid, el.__ta.value));
    el.__ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendReply(t); }
      if (e.key === "Escape") toggleReply(t, false);
    });
    el.__form = h("form", { class: "lp-reply", hidden: true, onsubmit: (e) => { e.preventDefault(); sendReply(t); } },
      el.__ta,
      h("div", { class: "lp-reply-row" },
        h("button", { type: "button", class: "lp-linkbtn lp-quiet", onclick: () => toggleReply(t, false), text: "Cancel" }),
        h("button", { type: "submit", class: "lp-btn", text: "Send" })));
    el.__actions = h("div", { class: "lp-actions" },
      (el.__replyBtn = h("button", { class: "lp-linkbtn", type: "button", onclick: () => toggleReply(t, true), text: "Reply" })),
      (el.__foldBtn = h("button", { class: "lp-linkbtn lp-fold", type: "button", onclick: () => foldThread(t.tid), text: "Fold into page" })),
      (el.__closeBtn = h("button", { class: "lp-linkbtn lp-quiet lp-close", type: "button", onclick: () => closeThread(t.tid), text: "Close" })),
      (el.__iconsBottom = iconButtons(t, "bottom")));
    el.append(el.__top, h("div", { class: "lp-card-head" }, el.__q, el.__changed, el.__dot), el.__foldLine, el.__msgs, el.__status, el.__actions, el.__form);
    el.addEventListener("click", (e) => { const a = e.target.closest && e.target.closest('a[href^="#"]'); if (a && !S.wide) closeSheet(); });
    el.addEventListener("mouseenter", () => setHot(t.tid));
    el.addEventListener("mouseleave", () => setHot(null));
    el.addEventListener("focusin", () => setHot(t.tid));
    el.addEventListener("focusout", () => setHot(null));
    t.el = el;
    E.cards.append(el);
    watchFindable(el, () => toggleCard(t, true));
    const draft = loadDraft(t.tid);
    if (draft) { el.__ta.value = draft; el.__form.hidden = false; el.__replyBtn.hidden = true; S.openCards.add(t.tid); }
    return el;
  }

  function updateCard(t) {
    const d = tdata(t);
    if (!t.el && (d.status === "closed" || !d.status)) return;
    const el = ensureCard(t);
    el.dataset.status = d.status || "open";
    const q = (d.anchor && d.anchor.quote) || "";
    el.__q.textContent = q ? "“" + q + "”" : d.title || (d.anchor && d.anchor.sid && secNum(d.anchor.sid) ? "Section " + secNum(d.anchor.sid) : "Page");
    el.__changed.hidden = !t.changed;
    el.__dot.hidden = !threadUnseen(t);
    const unseen = threadUnseen(t), lst = msgsOf(t), lastAt = lst.length ? lst[lst.length - 1][1].at : d.updated_at;
    const firstUser = lst.find(([, m]) => m.who === "user");
    const words = (s) => { const w = String(s || "").replace(/\s+/g, " ").trim().split(" "); return w.slice(0, 9).join(" ") + (w.length > 9 ? "\u2026" : ""); };
    el.__sumTitle.textContent = d.title || (firstUser ? words(plain(firstUser[1])) : q ? "\u201c" + words(q) + "\u201d" : "Comment");
    const readAt = !unseen && S.seenNow.threads_at ? S.seenNow.threads_at[t.tid] : null;
    el.__sumMeta.textContent = [SHORT_STATUS[d.status] || "", lastAt ? fmtTime(lastAt) : "", readAt ? "read " + fmtTime(readAt) : ""].filter(Boolean).join(" \u00b7 ");

    const lastAgent = [...lst].reverse().find(([, m]) => m.who === "agent" || m.who === "quick");
    const clip = (x, n) => { const v = String(x || "").replace(/\s+/g, " ").trim(); return v.length > n ? v.slice(0, n).replace(/\s+\S*$/, "") + "\u2026" : v; };
    if (typeof d.summary === "string" && d.summary.trim()) el.__sumPrev.replaceChildren(h("span", { class: "lp-csum-s", text: clip(d.summary, 300) }));
    else el.__sumPrev.replaceChildren(
      firstUser ? h("span", { class: "lp-csum-q", text: "You: " + clip(plain(firstUser[1]), 170) }) : "",
      lastAgent ? h("span", { class: "lp-csum-a", text: clip(plain(lastAgent[1]), 220) }) : "");
    el.__sumPrev.hidden = d.status === "folded" || (!d.summary && !firstUser && !lastAgent);
    el.__sumMark.textContent = unseen ? "" : "\u2713";
    el.__sumMark.dataset.state = unseen ? "new" : "read";
    el.__sumMark.title = unseen ? "New, not read yet" : "Read";
    const canUnread = lst.some(([, m]) => m.who !== "user");
    for (const b of el.querySelectorAll(".lp-ibtn-unread")) b.hidden = !canUnread;
    const open = S.openCards.has(t.tid) || d.status === "live" || !el.__form.hidden;
    el.classList.toggle("lp-compact", !open && d.status !== "folded");
    el.__sum.setAttribute("aria-expanded", open ? "true" : "false");
    const fsid = (d.folded_into && d.folded_into.sid) || (d.anchor && d.anchor.sid);
    el.__foldLine.textContent = "Folded into §" + (secNum(fsid) || "?") + (d.title ? ": " + d.title : q ? ": “" + q.slice(0, 60) + "”" : "");
    el.classList.toggle("lp-folded", d.status === "folded");

    const list = msgsOf(t), seen = new Set();
    for (const [mid, m] of list) {
      seen.add(mid);
      let row = el.__rows.get(mid);
      if (!row) {
        const text = h("div", { class: "lp-text" }), ghostEl = h("span", { class: "lp-ghost" });
        const who = h("div", { class: "lp-who" });
        row = h("div", { class: "lp-msg lp-by-" + (m.who || "agent"), "data-mid": mid }, who, text, ghostEl);
        row.__who = who;
        row.__text = text;
        if (m.who === "user" || m.who === "agent") {
          row.__more = h("button", { class: "lp-linkbtn lp-more", type: "button", hidden: true, text: "Show all", onclick: () => { row.classList.toggle("lp-open"); row.__more.textContent = row.classList.contains("lp-open") ? "Show less" : "Show all"; layoutSoon(); } });
          row.append(row.__more);
        }
        row.__ghost = ghostEl;

        const after = [...el.__rows.keys()].filter((k) => k > mid).sort()[0];
        el.__msgs.insertBefore(row, after ? el.__rows.get(after) : null);
        el.__rows.set(mid, row);
      }
      const label = (WHO[m.who] || m.who || "") + (m.at && m.who !== "helper" ? " \u00b7 " + fmtTime(m.at) : "") + (m.who === "user" && m.state === "streaming" ? " \u00b7 talking" : "");
      if (row.__who.textContent !== label) row.__who.textContent = label;
      row.hidden = m.who === "helper" && list.some(([, x]) => x.who === "user");
      if (row.__more) { const long = (m.text || plain(m) || "").length > 420; row.__more.hidden = !long; row.classList.toggle("lp-long", long); }
      const content = m.html && m.who !== "user" ? "h:" + m.html : "t:" + (m.text || "");
      if (row.__last !== content) {
        row.__last = content;
        if (content[0] === "h") row.__text.innerHTML = sanitize(m.html);
        else if (m.who !== "user") row.__text.replaceChildren(...linkify(m.text || ""));
        else row.__text.textContent = m.text || "";
      }
      row.classList.toggle("lp-streaming", m.state === "streaming");

      let ghost = "";
      if (m.state === "streaming" && S.caption && m.utterance_id != null && S.caption.uid === m.utterance_id) {
        const a = (m.text || "").trim(), c = S.caption.text.trim();
        if (c.length > a.length && c.toLowerCase().startsWith(a.toLowerCase())) ghost = c.slice(a.length);
      }
      if (row.__ghost.textContent !== ghost) row.__ghost.textContent = ghost;
    }
    for (const [mid, row] of el.__rows) if (!seen.has(mid)) { row.remove(); el.__rows.delete(mid); }

    el.__status.textContent = statusText(d, t) + (t.quickPending ? " \u00b7 quick answer coming" : "");
    const writable = canWrite();
    el.__actions.hidden = !writable || ["live", "fold_requested", "folded", "closed"].includes(d.status);
    el.__foldBtn.hidden = !["answered", "done"].includes(d.status);
  }

  function renderThreads() {
    for (const [sid, sec] of S.secEls) if (sec.classList.contains("lp-collapsed") && activeThreadIn(sid)) expandSection(sid);
    newsSoon();
    for (const t of S.threads.values()) {
      const d = tdata(t);
      if (d.status === "closed") { if (t.el) { t.el.remove(); t.el = null; } if (t.badge) { t.badge.remove(); t.badge = null; } continue; }
      if (!d.status) continue;
      updateCard(t);
      const archived = d.status === "folded" && S.archivedAtLoad.has(t.tid);
      const host = archived ? E.archiveList : E.cards;
      if (!S.wide && t.inline && !archived && d.status !== "folded") {   }
      else if (t.el.parentNode !== host) { t.el.classList.remove("lp-inline"); host.append(t.el); }
      t.archived = archived;
    }
    updateMarginHead();
    updateHighlights();
    layoutSoon();
  }

  function updateMarginHead() {
    const all = [...S.threads.values()].filter((t) => t.el);
    const active = all.filter((t) => !t.archived && tdata(t).status !== "folded");
    const archived = all.filter((t) => t.archived);
    E.mcount.textContent = active.length ? String(active.length) : "";
    E.foldAll.hidden = !canWrite() || all.filter((t) => ["answered", "done"].includes(tdata(t).status)).length < 2;
    E.archive.hidden = !archived.length;
    E.archiveSum.textContent = "Folded (" + archived.length + ")";
    const asking = !E.ask.hidden;
    E.empty.hidden = all.length > 0 || !canWrite() || asking;
    const unseen = active.some((t) => threadUnseen(t));
    E.fab.hidden = S.wide || (!active.length && !asking);
    E.fab.replaceChildren(h("span", { text: asking ? "Ask about this" : "Comments" }), active.length ? h("span", { class: "lp-fab-n", text: String(active.length) }) : "", unseen ? h("span", { class: "lp-unseen" }) : "");
  }

  function setHot(tid) {
    if (S.hotTid === tid) return;
    S.hotTid = tid;
    for (const t of S.threads.values()) if (t.el) t.el.classList.toggle("lp-hot", t.tid === tid);
    updateHighlights();
  }
  function revealAnchor(t) {
    const target = t.range ? t.range.getBoundingClientRect() : (S.secEls.get((tdata(t).anchor || {}).sid) || E.main).getBoundingClientRect();
    if (!S.wide) closeSheet();
    window.scrollBy({ top: target.top - window.innerHeight * 0.3, behavior: "smooth" });
    setHot(t.tid);
  }

  function saveDraft(tid, text) { try { if (text && text.trim()) localStorage.setItem("lp-draft:" + tid, text); else localStorage.removeItem("lp-draft:" + tid); } catch (e) {} }
  function loadDraft(tid) { try { return localStorage.getItem("lp-draft:" + tid) || ""; } catch (e) { return ""; } }
  function toggleReply(t, open) {
    if (!t.el) return;
    if (!open) saveDraft(t.tid, "");
    t.el.__form.hidden = !open;
    t.el.__replyBtn.hidden = open;
    if (open) t.el.__ta.focus({ preventScroll: true });
    layoutSoon();
  }

  function updateHighlights() {
    if (!HL) return;
    const anchors = [], hot = [];
    for (const t of S.threads.values()) {
      const st = tdata(t).status;
      if (!t.range || !st || st === "closed" || st === "folded" || t.range.collapsed) continue;
      (t.tid === S.hotTid ? hot : anchors).push(t.range);
    }

    const ns = document.getSelection();
    const live = ns && ns.rangeCount && !ns.isCollapsed;
    const askR = S.ask && !E.ask.hidden && S.ask.range && !S.ask.range.collapsed ? S.ask.range : null;
    if (askR && !(live && S.selActive && S.selRange === askR)) anchors.push(askR);
    for (const [name, list] of [["lp-anchor", anchors], ["lp-anchor-hot", hot], ["lp-sel", []]]) {
      if (list.length) CSS.highlights.set(name, new Highlight(...list));
      else CSS.highlights.delete(name);
    }
  }

  function layoutSoon() {
    if (S.layoutQueued) return;
    S.layoutQueued = true;
    requestAnimationFrame(layoutMargin);
  }
  function anchorTop(t) {
    if (t.range && !t.range.collapsed) { const r = t.range.getClientRects()[0] || t.range.getBoundingClientRect(); return r.top; }
    const sec = S.secEls.get((tdata(t).anchor || {}).sid);
    return sec ? sec.__lp.htext.getBoundingClientRect().top : null;
  }
  function captionTop() {
    if (S.lastSelect && S.selRange && !S.selRange.collapsed && Date.now() - S.lastSelect.at < 20000) return S.selRange.getBoundingClientRect().top;
    return 110;
  }
  function layoutMargin() {
    S.layoutQueued = false;
    if (!S.wide) return layoutBadges();
    const base = E.cards.getBoundingClientRect().top;
    const items = [];
    for (const t of S.threads.values()) {
      if (!t.el || t.archived || t.el.parentNode !== E.cards) continue;
      const y = anchorTop(t);
      items.push({ el: t.el, y: y == null ? 0 : y - base, k: 1 });
    }
    if (!E.caption.hidden) items.push({ el: E.caption, y: captionTop() - base, k: 0 });
    if (!E.ask.hidden && S.ask) {
      const r = S.ask.range && !S.ask.range.collapsed ? S.ask.range.getBoundingClientRect().top : captionTop();
      items.push({ el: E.ask, y: r - base, k: 0 });
    }
    items.sort((a, b) => a.y - b.y || a.k - b.k);
    const heights = items.map((it) => it.el.offsetHeight);
    let bottom = -Infinity;
    items.forEach((it, i) => {
      const top = Math.max(0, it.y, bottom + 10);
      it.el.style.transform = "translateY(" + Math.round(top) + "px)";
      if (!it.el.__placed) { it.el.__placed = true; requestAnimationFrame(() => it.el.classList.add("lp-placed")); }
      bottom = top + heights[i];
    });
    E.cards.style.height = Math.max(0, bottom) + "px";
  }
  function layoutBadges() {
    const bySec = new Map();
    for (const t of S.threads.values()) {
      const d = tdata(t);
      const show = t.el && !t.archived && d.status && d.status !== "closed" && d.status !== "folded";
      const sec = show && S.secEls.get((d.anchor || {}).sid);
      if (!sec) { if (t.badge) t.badge.hidden = true; continue; }

      if (t.inline || ["live", "open", "working"].includes(d.status) || threadUnseen(t)) {
        t.inline = true;
        if (t.badge) t.badge.hidden = true;
        placeInline(t, sec);
        continue;
      }
      if (!t.badge) {
        t.badge = h("button", { class: "lp-badge", type: "button", "aria-label": "Open comment", onclick: () => openSheet(t.tid) },
          svgBubble(), h("span", { class: "lp-unseen", hidden: true }));
      }
      t.badge.hidden = false;
      t.badge.lastChild.hidden = !threadUnseen(t);
      if (t.badge.parentNode !== sec.__lp.badges) sec.__lp.badges.append(t.badge);
      const y = anchorTop(t);
      if (!bySec.has(sec)) bySec.set(sec, []);
      bySec.get(sec).push({ b: t.badge, y: y == null ? 0 : y - sec.getBoundingClientRect().top });
    }
    for (const list of bySec.values()) {
      list.sort((a, b) => a.y - b.y);
      let last = -Infinity;
      for (const it of list) { const y = Math.max(it.y, last + 28); it.b.style.top = Math.round(y) + "px"; last = y; }
    }

    const pos = (t) => { const y = anchorTop(t); return secNum((tdata(t).anchor || {}).sid) * 1e6 + (y == null ? 0 : y + 5e5); };
    const cards = [...S.threads.values()].filter((t) => t.el && t.el.parentNode === E.cards).sort((a, b) => pos(a) - pos(b));
    if (cards.some((t, i) => E.cards.children[i + (E.cards.contains(E.caption) ? 1 : 0)] !== t.el)) for (const t of cards) E.cards.append(t.el);
  }
  function placeInline(t, sec) {
    const body = sec.__lp.body;
    let b = t.range && t.range.startContainer ? (t.range.startContainer.nodeType === 1 ? t.range.startContainer : t.range.startContainer.parentElement) : null;
    while (b && b.parentElement !== body) b = b.parentElement;
    t.el.classList.add("lp-inline");
    if (b) { if (b.nextElementSibling !== t.el && !(b.nextElementSibling && b.nextElementSibling.classList.contains("lp-inline") && sibInlineChain(b, t.el))) b.after(t.el); }
    else if (t.el.parentNode !== body) body.prepend(t.el);
  }

  function sibInlineChain(b, el) {
    for (let n = b.nextElementSibling; n && n.classList.contains("lp-inline"); n = n.nextElementSibling) if (n === el) return true;
    return false;
  }
  function svgBubble() {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", "M3 3.5h10a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H8l-3 2.5V11H3a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z");
    svg.append(p);
    return svg;
  }
  function openSheet(tid, fromFab) {
    if (S.wide) return;
    E.sheet.hidden = false;
    S.sheetOpen = true;
    if (fromFab && !E.ask.hidden) E.askTa.focus({ preventScroll: true });
    if (tid) {
      const t = S.threads.get(tid);
      if (t && t.el) { setHot(tid); t.el.scrollIntoView({ block: "nearest" }); }
    }
  }
  function closeSheet() {
    if (!E.sheet) return;
    E.sheet.hidden = true;
    S.sheetOpen = false;
  }

  function liveThreadFor(uid) {
    if (uid == null) return null;
    for (const t of S.threads.values()) {
      if (tdata(t).status !== "live") continue;
      if (msgsOf(t).some(([, m]) => m.who === "user" && m.utterance_id === uid)) return t;
    }
    return null;
  }
  function onCaption(ev) {
    if (!C.captions) return;
    S.caption = { text: String(ev.text || ""), final: !!ev.final, uid: ev.utterance_id, at: Date.now() };
    clearTimeout(S.captionTimer);
    S.captionTimer = setTimeout(hideCaption, ev.final ? C.captionHoldFinal : C.captionHold);
    renderCaption();
  }
  function hideCaption() {
    clearTimeout(S.captionTimer);
    const t = S.caption && liveThreadFor(S.caption.uid);
    S.caption = null;
    E.caption.hidden = true;
    if (t) updateCard(t);
    layoutSoon();
  }
  function renderCaption() {
    const c = S.caption;
    const t = c && liveThreadFor(c.uid);
    if (t) { E.caption.hidden = true; updateCard(t); }
    else if (c && c.text) { E.captionText.textContent = c.text; E.caption.hidden = false; }
    else E.caption.hidden = true;
    layoutSoon();
  }

  function wireEvents() {
    document.addEventListener("selectionchange", onSelectionChange);
    window.addEventListener("scroll", saveStateSoon, { passive: true });
    for (const ev of ["timeupdate", "pause", "seeked"]) document.addEventListener(ev, saveStateSoon, true);
    document.addEventListener("input", saveStateSoon, true);
    window.addEventListener("pagehide", saveState);
    document.addEventListener("input", (e) => { if (isField(e.target)) fieldTyped(e.target); }, true);
    document.addEventListener("focusout", (e) => { if (isField(e.target) && S.fieldDirty.has(fieldId(e.target).id)) saveField(e.target); }, true);
    window.addEventListener("pagehide", flushFields);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushFields(); });
    document.addEventListener("click", (e) => {
      const a = e.target.closest && e.target.closest('a[href^="#"]');
      const id = a && decodeURIComponent(a.getAttribute("href").slice(1));
      const el = id && document.getElementById(id);
      const sec = el && el.closest(".lp-sec");
      if (sec && sec.classList.contains("lp-collapsed")) expandSection(sec.dataset.sid);
    }, true);
    document.addEventListener("pointerdown", (e) => {
      S.pointerDown = true;
      const body = e.target.closest && e.target.closest(".lp-body");
      S.pointerSec = body ? body.closest(".lp-sec") : null;
    }, true);
    const release = () => {
      if (!S.pointerDown) return;
      S.pointerDown = false;
      S.pointerSec = null;
      scheduleSettle(C.settle);
      retryPending();
    };
    for (const t of ["pointerup", "pointercancel", "mouseup", "touchend", "dragend"]) document.addEventListener(t, release, true);

    document.addEventListener("keydown", (e) => {
      const t = Date.now();
      for (const k of S.keys.keys()) S.keys.set(k, t);
      if (e.repeat || e.metaKey || e.ctrlKey || e.key === "Meta" || e.key === "Control") return;
      S.keys.set(e.code || e.key, t);
    }, true);
    document.addEventListener("keyup", (e) => {
      if (e.key === "Meta" || e.key === "Control") S.keys.clear(); else S.keys.delete(e.code || e.key);
      if (!keysHeld()) scheduleSettle(C.settle);
    }, true);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") S.keys.clear(); });
    window.addEventListener("blur", () => { S.keys.clear(); if (S.pointerDown) release(); });

    for (const t of ["pause", "ended", "emptied"]) document.addEventListener(t, () => setTimeout(retryPending, 0), true);
    document.addEventListener("focusout", () => setTimeout(retryPending, 0), true);
    window.addEventListener("scroll", () => {
      clearTimeout(S.visTimer);
      S.visTimer = setTimeout(() => onScrollSettled(true), C.visibleDebounce);
    }, { passive: true });
    window.addEventListener("resize", layoutSoon);
    matchMedia(C.wideQuery).addEventListener("change", () => { setMode(); renderThreads(); });
    document.addEventListener("livepage:in", (e) => handleIn(e.detail));
    E.askTa.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendAsk(); }
      else if (e.key === "Escape") { e.stopPropagation(); if (!E.askTa.value.trim()) hideAsk(); E.askTa.blur(); }
    });
    E.askTa.addEventListener("input", () => { if (!E.askTa.value.trim() && !S.selActive && document.activeElement !== E.askTa) hideAsk(); });
    E.askTa.addEventListener("blur", () => setTimeout(() => { if (!E.askTa.value.trim() && !S.selActive) hideAsk(); }, 0));
    document.addEventListener("keydown", (e) => {
      if (E.ask.hidden) return;
      const ae = document.activeElement;
      if (ae && (ae.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName))) return;
      if (e.key === "Escape") hideAsk();
      else if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        if (!S.wide) openSheet(null);
        E.askTa.focus({ preventScroll: true });
      }
    });
    document.addEventListener("pointerdown", (e) => { if (S.sheetOpen && !E.sheet.contains(e.target) && !(e.target.closest && e.target.closest(".lp-badge,.lp-fab"))) closeSheet(); });
    window.addEventListener("pagehide", () => { if (S.seenDirty) flushSeen(); });

    const announce = () => { const sids = visibleSids(); S.lastVisKey = sids.join(","); emitOut({ type: "visible", sids }); };
    const onLoad = () => { announce(); setTimeout(announce, 1500); };
    if (document.readyState === "complete") setTimeout(onLoad, 0);
    else window.addEventListener("load", onLoad, { once: true });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(layoutSoon);
    setInterval(checkSeen, 250);
    S.dayKey = new Date().toDateString();
    const dayTick = () => { renderTopTimes(); const k = new Date().toDateString(); if (k !== S.dayKey) { S.dayKey = k; renderDayWords(); } };
    setInterval(dayTick, 60000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) dayTick(); });
    if (typeof ResizeObserver === "function") {
      S.ro = new ResizeObserver(onResize);
      for (const sec of S.secEls.values()) S.ro.observe(sec);
      S.ro.observe(E.top);
    }
  }

  function renderDayWords() {
    const safe = (fn) => { try { fn(); } catch (e) { console.error("[livepage] day words", e); } };
    safe(renderHeader); safe(renderRead); safe(renderWhatsNew);
    for (const sid of S.secEls.keys()) safe(() => applyBlockMarks(sid));
    for (const t of S.threads.values()) if (t.el) safe(() => updateCard(t));
    for (const st of document.querySelectorAll(".lp-fsave")) safe(() => {
      const f = st.previousElementSibling, m = f && S.fieldMsg.get(fieldId(f).id);
      if (m && m.at) { m.msg = m.pre + fmtTime(m.at) + m.post; fieldStatus(f); }
    });
    relTimes(document.body);
  }
  function renderTopTimes() {
    for (const [sid, sec] of S.secEls) { const d = S.renderedData.get(sid); if (d && d.updated_at) sec.__lp.when.textContent = fmtTime(d.updated_at); }
    const latest = latestUpdate();
    E.updated.textContent = latest ? "Updated " + fmtTime(latest) : "";
  }

  async function connect() {
    if (window.claude && typeof window.claude.use === "function") {
      S.plat.commentsP = window.claude.use("comments").catch(() => null);
      S.plat.sampleP = window.claude.use("sample").catch(() => null);
    }
    const choice = LP.adapters.choose({ seed: seedFromSnap(S.snap) });
    let a = null;
    try { a = await choice.make(); } catch (e) { console.warn("[livepage] adapter", e); }
    if (!a) { setStatus("offline"); renderThreads(); return; }
    S.adapter = a;
    a.onStatus = setStatus;
    setStatus(a.kind === "memory" ? "memory" : "connecting");
    setTimeout(() => { if (S.status === "connecting") setStatus("slow"); }, 10000);
    a.watchDoc("meta/page", (d) => {
      if (!d || !d.data) return;
      S.meta = Object.assign({ order: [], needs: [], removed: [] }, d.data);
      renderHeader();
      reconcile();
      renderThreads();
    });
    a.watchCollection("sections", (docs) => {
      const list = (docs || []).filter((d) => d && d.data);
      if (!list.length) return;
      const next = new Map();
      for (const d of list) next.set(d.id, S.sections.get(d.id) && deepEqual(S.sections.get(d.id), d.data) ? S.sections.get(d.id) : d.data);
      S.sections = next;
      S.sectionsArrived = true;
      maybeBaseline();
      reconcile();
      if (S.seenBase) marksFromSeen();
      S.liveSections = true;
      if (!S.stateRestored) requestAnimationFrame(() => setTimeout(restoreState, 60));
    });
    a.watchCollection("threads", onThreads);
    a.watchCollection("fields", onFields);
    if (a.bridge) a.bridge.listen(handleIn);
    S.uid = await a.uid();
    if (S.uid) {
      S.focusLoad = a.get(focusPath()).then((d) => { S.focusEvents = d && d.data && Array.isArray(d.data.events) ? d.data.events.slice(-C.focusKeep) : []; }, () => { S.focusEvents = []; });
      a.get(seenPath()).then((d) => {
        if (d && d.data) {
          S.seenBase = d.data;
          S.seenNow = { sections: Object.assign({}, d.data.sections), threads: Object.assign({}, d.data.threads), threads_at: Object.assign({}, d.data.threads_at), folded: Object.assign({}, d.data.folded), read_at: Object.assign({}, d.data.read_at), blocks: Object.assign({}, d.data.blocks) };
          for (const tid of Object.keys(S.seenNow.folded)) S.archivedAtLoad.add(tid);
          S.baselineSet = true;
        }
        S.seenKnown = true;
        maybeBaseline();
        marksFromSeen();
        withScrollAnchor(renderTop);
        renderThreads();
      }, () => { S.seenKnown = true; maybeBaseline(); withScrollAnchor(renderTop); });
    } else {
      S.seenKnown = true;
      maybeBaseline();
    }
    onScrollSettled(false);
  }
  function seedFromSnap(snap) {
    const writes = [{ op: "set", collection: "meta", doc_id: "page", data: snap.meta || {} }];
    for (const [sid, d] of Object.entries(snap.sections || {})) writes.push({ op: "set", collection: "sections", doc_id: sid, data: d });
    return { writes };
  }

  LP.boot = function boot(opts) {
    opts = opts || {};
    const el = document.getElementById("lp-snapshot");
    S.snap = el ? JSON.parse(el.textContent) : { meta: {}, sections: {} };
    S.pageId = opts.page || S.snap.page || "page";
    buildShell(document.getElementById("lp-root") || document.body);
    E.top = E.whatsnew;
    setMode();
    S.meta = Object.assign({ order: [], needs: [], removed: [] }, S.snap.meta);
    for (const [sid, d] of Object.entries(S.snap.sections || {})) S.sections.set(sid, d);
    renderHeader();
    reconcile();
    wireEvents();
    connect();
  };

  LP.debug = { S, handleIn, retryPending, layoutMargin, flushSeen, checkSeen, resolveSelection };
})();
