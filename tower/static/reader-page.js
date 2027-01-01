

(() => {
  if (window.__towerReader) return; window.__towerReader = true;
  const post = m => { try { window.webkit.messageHandlers.reader.postMessage(m); } catch (e) {} };

  if (window.top === window && /(^|\.)claude\.ai$/.test(location.hostname)) {
    const m = location.pathname.match(/^\/(?:code\/)?artifact\/([A-Za-z0-9_-]+)/);
    const local = '__LOCAL_PAGES__'.startsWith('http') ? '__LOCAL_PAGES__' : 'http://localhost:7790';
    let tries = 0;
    const look = () => {
      if (!m || !document.body) return;
      const t = document.body.innerText || '';

      if (/sign in to view this page/i.test(t) || (/artifact is private|request access|(do not|don't) have access/i.test(t) && !document.querySelector('iframe[src*="claudeusercontent"]'))) {

        post({ privatePage: m[1] });
        return setTimeout(() => { post({ diag: 'private page, local copy', href: location.href }); location.replace(local + '/p/' + m[1] + '/'); }, 2500);
      }
      if (++tries < 40) setTimeout(look, 300);
    };

    let moved = {};
    try { const r = '__REPLACED__'; if (!r.startsWith('__')) moved = JSON.parse(atob(r)); } catch (e) {}
    if (m && moved[m[1]]) { post({ diag: 'moved page, opened from this Mac', href: location.href }); location.replace(moved[m[1]]); }
    else if (m) setTimeout(look, 200);
  }

  const inPage = window.top !== window || (window.top === window && location.port === '7795' && /^(127\.0\.0\.1|localhost)$/.test(location.hostname) && location.pathname.startsWith('/p/'));

  const typing = e => !!e && !e.readOnly && !e.disabled && (e.isContentEditable || e.tagName === 'TEXTAREA' || (e.tagName === 'INPUT' && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/i.test(e.type)));
  document.addEventListener('focusin', e => { if (typing(e.composedPath()[0])) post({ editing: true }); }, true);
  document.addEventListener('focusout', e => { if (typing(e.composedPath()[0])) post({ editing: false }); }, true);

  document.addEventListener('livepage:out', e => { if (typeof e.detail === 'string' && e.detail.length < 20000) post({ livepage: e.detail }); });

  if (inPage) {
    const SETTLE = 90, QUIET = 250, QUOTE = 2000, SIDE = 32, HOLD = 2000, flat = s => s.replace(/\s+/g, ' ');
    let held = false, timer = 0, sent = null;
    const keys = new Map();
    const holding = () => {
      const now = Date.now();
      for (const [k, t] of keys) if (now - t > HOLD) keys.delete(k);
      return keys.size > 0;
    };
    const block = n => {
      let e = n && (n.nodeType === 1 ? n : n.parentElement);
      while (e && e !== document.body && /^(inline|contents)/.test(getComputedStyle(e).display)) e = e.parentElement;
      return e || document.body;
    };
    const selected = () => {
      const sel = getSelection();
      if (!sel || !sel.rangeCount || sel.isCollapsed || typing(document.activeElement)) return null;
      const r = sel.getRangeAt(0), quote = flat(String(sel)).trim().slice(0, QUOTE);
      if (!quote) return null;
      let prefix = '', suffix = '';
      try {
        const b = document.createRange(), a = document.createRange();
        b.setStart(block(r.startContainer), 0); b.setEnd(r.startContainer, r.startOffset);
        const end = block(r.endContainer);
        a.setStart(r.endContainer, r.endOffset); a.setEnd(end, end.childNodes.length);
        prefix = flat(b.toString()).slice(-SIDE); suffix = flat(a.toString()).slice(0, SIDE);
      } catch (e) {}
      return { quote, prefix, suffix };
    };
    const tell = (kind, s) => post({ livepage: JSON.stringify({ type: 'focus', kind, sid: null, quote: s.quote || '', prefix: s.prefix || '', suffix: s.suffix || '', at: Date.now(), via: 'reader' }) });
    const settle = () => {
      timer = 0;
      if (held || holding()) return;
      if (document.querySelector('.lp-sec')) { sent = null; return; }
      const s = selected();
      if (s) {
        const key = s.quote + '\n' + s.prefix + '\n' + s.suffix;
        if (key !== sent) { sent = key; tell('select', s); }
      } else if (sent !== null) { sent = null; tell('clear', {}); }
    };
    const later = ms => { clearTimeout(timer); timer = setTimeout(settle, ms); };
    const release = () => { if (held) { held = false; later(SETTLE); } };
    const letGo = () => { keys.clear(); release(); };
    document.addEventListener('selectionchange', () => { if (!held && !holding()) later(QUIET); });
    document.addEventListener('pointerdown', () => { held = true; clearTimeout(timer); }, true);
    for (const t of ['pointerup', 'pointercancel', 'mouseup', 'dragend']) document.addEventListener(t, release, true);
    document.addEventListener('keydown', e => {
      if (e.metaKey || e.ctrlKey) return;
      const now = Date.now();
      for (const k of keys.keys()) keys.set(k, now);
      keys.set(e.code || e.key, now);
    }, true);
    document.addEventListener('keyup', e => {
      keys.delete(e.code || e.key);
      if (e.key === 'Meta' || e.key === 'Control') keys.clear();
      if (!keys.size) later(SETTLE);
    }, true);
    addEventListener('blur', letGo);
    document.addEventListener('visibilitychange', () => { if (document.hidden) letGo(); });
  }

  if (inPage) {
    document.addEventListener('livepage:in', e => {
      let ev; try { ev = JSON.parse(e.detail); } catch (x) { return; }
      if (!ev || ev.type !== 'tower_note') return;
      post({ livepage: JSON.stringify({ type: 'tower_note_result', id: String(ev.id || ''), placed: false, reason: 'off', at: Date.now(), via: 'reader' }) });
    });
  }

  if (inPage) {
    const QUOTE = 200, flat = s => s.replace(/\s+/g, ' ').trim();
    const blockAt = e => {
      while (e && e !== document.body && e !== document.documentElement && /^(inline|contents)/.test(getComputedStyle(e).display)) e = e.parentElement;
      return e && e !== document.body && e !== document.documentElement ? e : null;
    };
    const textOf = e => { const b = blockAt(e); return b ? flat(b.innerText || b.textContent || '').slice(0, QUOTE) : ''; };
    const send = (kind, extra) => post({ livepage: JSON.stringify(Object.assign({ type: 'context', kind, at: Date.now(), via: 'reader' }, extra)) });
    let lastRead = '', lastHover = '', readTimer = 0, hoverTimer = 0, px = -1, py = -1;
    const readNow = () => {
      if (document.hidden) return;
      const quote = textOf(document.elementFromPoint(innerWidth / 2, innerHeight / 2));
      const se = document.scrollingElement || document.documentElement, room = se.scrollHeight - se.clientHeight;
      const frac = room > 0 ? se.scrollTop / room : 0;
      if (!quote || quote === lastRead) return;
      lastRead = quote; send('read', { quote, frac });
    };
    addEventListener('scroll', () => { clearTimeout(readTimer); readTimer = setTimeout(readNow, 700); }, { capture: true, passive: true });
    setTimeout(readNow, 1500);
    document.addEventListener('mousemove', e => {
      if (Math.abs(e.clientX - px) < 3 && Math.abs(e.clientY - py) < 3) return;
      px = e.clientX; py = e.clientY; clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => {
        if (document.hidden || typing(document.activeElement)) return;
        const quote = textOf(document.elementFromPoint(px, py));
        if (!quote || quote === lastHover) return;
        lastHover = quote; send('hover', { quote });
      }, 500);
    }, { passive: true });

    const LEAF = 'p, li, h1, h2, h3, h4, h5, blockquote, pre, td, dd, figcaption';
    const fp = t => { let h = 0x811c9dc5; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); };
    const watched = new WeakSet(), shown = new Map(), sent = new Set();
    let pending = [];
    const io = new IntersectionObserver(es => {
      for (const e of es) {
        if (e.isIntersecting) { if (!shown.has(e.target)) shown.set(e.target, Date.now()); } else shown.delete(e.target);
      }
    }, { threshold: [0, 0.5, 1] });
    const scan = () => {
      for (const b of document.querySelectorAll(LEAF)) {
        if (watched.has(b) || b.querySelector('p, li, blockquote, pre')) continue;
        watched.add(b); io.observe(b);
      }
    };
    setInterval(() => {
      scan();
      if (document.hidden) { for (const k of shown.keys()) shown.set(k, Date.now()); return; }
      const now = Date.now();
      for (const [b, since] of shown) {
        if (now - since < 1500 || !b.isConnected) continue;
        const r = b.getBoundingClientRect(), vis = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
        if (vis < Math.min(r.height, innerHeight) / 2) continue;
        const t = flat(b.innerText || b.textContent || '');
        if (t.length < 3) continue;
        const h = fp(t);
        if (!sent.has(h)) { sent.add(h); pending.push(h); }
      }
      if (pending.length) { post({ livepage: JSON.stringify({ type: 'seen', blocks: pending.slice(0, 400), at: now, via: 'reader' }) }); pending = pending.slice(400); }
    }, 1000);
  }
  const tried = new WeakSet();
  async function rescue(el, why) {
    if (tried.has(el)) return; tried.add(el);
    const src = el.currentSrc || el.getAttribute('src') || (el.querySelector('source') || {}).src || '';
    if (!src || /^(blob|data):/.test(src)) return post({ diag: 'media, nothing to fetch', why, src, code: el.error && el.error.code, href: location.href });
    post({ diag: 'media, fetching', why, src, code: el.error && el.error.code, msg: el.error && el.error.message, href: location.href });
    try {

      const stop = new AbortController();
      const r = await fetch(src, { credentials: 'include', signal: stop.signal });
      if (!r.ok) return post({ diag: 'media fetch refused', src, status: r.status, href: location.href });
      const size = Number(r.headers.get('content-length')) || 0;
      if (size > 300e6) { stop.abort(); return post({ diag: 'media too big to fetch', src, bytes: size, href: location.href }); }
      const b = await r.blob(), at = el.currentTime || 0, playing = why === 'stalled on play';
      el.src = URL.createObjectURL(b);
      el.addEventListener('loadedmetadata', () => { try { el.currentTime = at; if (playing) el.play(); } catch (e) {} }, { once: true });
      post({ diag: 'media rescued', src, bytes: b.size, type: b.type, href: location.href });
    } catch (e) { post({ diag: 'media fetch failed', src, err: String(e), href: location.href }); }
  }
  document.addEventListener('error', e => {
    const el = e.target;
    if (el instanceof HTMLMediaElement) rescue(el, 'error');
    else if (el instanceof HTMLSourceElement && el.parentElement instanceof HTMLMediaElement) rescue(el.parentElement, 'source error');
  }, true);

  const framed = new WeakSet();
  function firstFrame(v) {
    if (!(v instanceof HTMLVideoElement) || framed.has(v) || v.poster || v.readyState < 1 || v.readyState >= 2 || !v.paused || v.currentTime) return;
    framed.add(v);
    try { v.currentTime = 0.001; } catch (e) {}
  }
  document.addEventListener('loadedmetadata', e => { firstFrame(e.target); strip(e.target); }, true);

  const STRIP = 46, sized = new WeakMap();
  const ro = new ResizeObserver(es => es.forEach(e => strip(e.target)));
  function strip(v) {
    if (!(v instanceof HTMLVideoElement) || !v.controls || !v.videoWidth || v === filled) return;
    const w = v.clientWidth, h = Math.round(w * v.videoHeight / v.videoWidth);
    if (!w || sized.get(v) === null) return;
    if (!sized.has(v)) {
      if (Math.abs(v.clientHeight - h) > 3) return sized.set(v, null);
      v.style.setProperty('object-fit', 'contain');
      v.style.setProperty('object-position', '50% 0');
      if (getComputedStyle(v).backgroundColor === 'rgba(0, 0, 0, 0)') v.style.setProperty('background-color', '#000');
      ro.observe(v);
    }
    sized.set(v, true);
    if (v.style.height !== h + STRIP + 'px') v.style.setProperty('height', h + STRIP + 'px');
  }
  let filled = null, before = null, scroll = '';
  function fit() {
    const v = filled;
    if (!v) return;
    const W = innerWidth, H = innerHeight, ar = v.videoWidth ? v.videoHeight / v.videoWidth : 9 / 16;
    const eh = Math.min(H, Math.min(H - STRIP, W * ar) + STRIP);
    const css = { position: 'fixed', left: '0', top: Math.round((H - eh) / 2) + 'px', width: '100vw', height: Math.round(eh) + 'px',
      margin: '0', 'max-width': 'none', 'max-height': 'none', 'z-index': '2147483647', 'border-radius': '0', 'background-color': '#000',
      'object-fit': 'contain', 'object-position': '50% 0', 'box-shadow': '0 0 0 100vmax #000' };
    for (const k in css) v.style.setProperty(k, css[k], 'important');
  }
  function fill(v, on) {
    const root = document.documentElement;
    if (on && !filled) {
      before = v.getAttribute('style'); scroll = root.style.overflow; filled = v;
      root.style.overflow = 'hidden';
      fit(); post({ theater: true });
    } else if (!on && filled) {
      const f = filled; filled = null;
      before === null ? f.removeAttribute('style') : f.setAttribute('style', before);
      root.style.overflow = scroll;
      post({ theater: false }); strip(f); f.scrollIntoView({ block: 'nearest' });
    }
  }
  addEventListener('resize', fit);

  setInterval(() => { if (filled && !filled.isConnected) { filled = null; document.documentElement.style.overflow = scroll; post({ theater: false }); } }, 700);
  addEventListener('pagehide', () => { if (filled) post({ theater: false }); });
  addEventListener('unload', () => { if (filled) post({ theater: false }); });

  document.addEventListener('visibilitychange', () => { if (!document.hidden && filled) { fit(); post({ theater: true }); } });
  document.addEventListener('dblclick', e => {
    const v = e.target;
    if (!(v instanceof HTMLVideoElement) || !v.controls || e.clientY > v.getBoundingClientRect().bottom - STRIP) return;
    e.preventDefault(); e.stopPropagation();
    fill(v, filled !== v);
  }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && filled) { e.preventDefault(); e.stopPropagation(); fill(filled, false); } }, true);
  document.querySelectorAll('video').forEach(strip);
  document.addEventListener('play', e => {
    const el = e.target;
    if (el instanceof HTMLMediaElement) setTimeout(() => { if (el.readyState < 2 && !el.paused) rescue(el, 'stalled on play'); }, 4000);
  }, true);
  addEventListener('load', () => setTimeout(() => {
    const m = [...document.querySelectorAll('video,audio')];
    m.forEach(firstFrame); m.forEach(strip);

    const imgs = [...document.images], bad = imgs.filter(i => i.complete && !i.naturalWidth && (i.currentSrc || i.src));
    if (location.hostname !== 'claude.ai' && (imgs.length || m.length))
      post({ diag: 'page check', imgs: imgs.length, broken: bad.length, first_broken: bad.slice(0, 3).map(i => i.currentSrc || i.src).join(' '), media: m.length, href: location.href });

    const text = location.hostname !== 'claude.ai' && document.body ? document.body.innerText : '';
    if (text.trim().length >= 40) post({ text: text.slice(0, 400000) });
    if (!m.length) return;
    post({ diag: 'media present', n: m.length, states: m.map(x => x.networkState + '/' + x.readyState + '/' + (x.error ? x.error.code : '-')).join(' '), href: location.href });
    m.forEach(x => { if (x.error || x.networkState === 3) rescue(x, 'failed at load'); });
  }, 1500));

  if (window.top !== window && window.parent === window.top && /\.claudeusercontent\.com$/.test(location.hostname)) try {
    const KEY = '__tower_keep', FRESH = 120000, TYPED = 10000, me = Math.random().toString(36).slice(2);
    const media = () => [...document.querySelectorAll('video, audio')];
    const srcOf = m => m.getAttribute('src') || (m.querySelector('source[src]') || {}).src || m.currentSrc || '';
    const kit = () => !!document.querySelector('.lp-sec');
    let typed = 0, gesture = 0, heFocused = null, busyNow = null, told = 0;
    const started = new WeakSet(), edited = new WeakSet();
    addEventListener('pointerdown', () => { gesture = Date.now(); }, true);
    document.addEventListener('keydown', e => { gesture = Date.now(); if (typing(e.composedPath()[0])) typed = Date.now(); }, true);
    document.addEventListener('input', e => { typed = Date.now(); const b = e.composedPath()[0]; if (b && /^(TEXTAREA|INPUT)$/.test(b.tagName)) edited.add(b); }, true);
    document.addEventListener('focusin', e => { const b = e.composedPath()[0]; if (typing(b) && Date.now() - gesture < 1500) heFocused = b; }, true);
    document.addEventListener('play', e => { if (Date.now() - gesture < 1500) started.add(e.target); }, true);
    const busy = () => {
      const a = document.activeElement;
      return !!filled || Date.now() - typed < TYPED || (typing(a) && (a === heFocused || edited.has(a)))
        || media().some(m => !m.paused && !m.ended && (started.has(m) || (!m.muted && m.volume > 0)));
    };
    const check = () => {
      const b = busy(), now = Date.now();
      if (b !== busyNow || now - told > 3000) { busyNow = b; told = now; post({ busy: b, ver: location.pathname }); }
    };
    for (const t of ['play', 'playing', 'pause', 'ended', 'emptied', 'focusin', 'keydown', 'input']) document.addEventListener(t, () => setTimeout(check, 0), true);
    document.addEventListener('focusout', () => setTimeout(check, 0), true);
    setInterval(check, 1000);
    check();

    const LEAVES = 'p, li, h1, h2, h3, h4, h5, blockquote, pre, td, dd, figcaption';
    const flat = s => s.replace(/\s+/g, ' ').trim();
    const fp = t => { let h = 0x811c9dc5; for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36); };
    const boxes = () => [...document.querySelectorAll('textarea, input')].filter(typing);
    const boxKey = (b, i) => b.id ? '#' + b.id : b.name ? b.tagName + '[' + b.name + ']' : b.tagName + '@' + i;
    let restoring = false;
    const save = last => {
      if ((restoring && !last) || kit()) return;
      const se = document.scrollingElement || document.documentElement, st = { at: Date.now(), by: me, last: !!last, y: se.scrollTop, media: [], boxes: [] };
      const seen = new Map();
      for (const b of document.querySelectorAll(LEAVES)) {
        if (b.querySelector('p, li, blockquote, pre')) continue;
        const t = flat(b.innerText || ''), r = b.getBoundingClientRect();
        if (r.bottom <= 0 || !r.height || t.length < 3) { seen.set(t, (seen.get(t) || 0) + 1); continue; }
        if (r.top > innerHeight) break;
        st.anchor = fp(t); st.nth = seen.get(t) || 0; st.off = r.top; break;
      }
      for (const m of media()) if (m.currentTime > 0.5 && srcOf(m)) st.media.push({ src: srcOf(m), t: m.currentTime, playing: !m.paused && !m.ended, muted: m.muted, vol: m.volume });
      const all = boxes(), act = document.activeElement;
      all.forEach((b, i) => { if (edited.has(b) || b === act) st.boxes.push({ k: boxKey(b, i), v: edited.has(b) ? b.value : null, focus: b === act, s: b.selectionStart, e: b.selectionEnd }); });
      try { sessionStorage.setItem(KEY, JSON.stringify(st)); } catch (e) {}
    };
    setInterval(() => save(false), 2000);
    addEventListener('pagehide', () => save(true));

    let st = null;
    try { st = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) {}
    if (st && st.by !== me && Date.now() - st.at < FRESH) {
      restoring = true;
      let moved = false, played = false;
      const mine = () => { moved = true; };
      for (const t of ['wheel', 'touchstart', 'mousedown']) addEventListener(t, mine, { capture: true, passive: true, once: true });
      document.addEventListener('keydown', mine, { capture: true, once: true });
      document.addEventListener('play', () => { if (Date.now() - gesture < 1500) played = true; }, true);
      const place = () => {
        if (moved || kit()) return;
        const se = document.scrollingElement || document.documentElement;
        let y = st.y;
        let n = st.nth || 0;
        if (st.anchor) for (const b of document.querySelectorAll(LEAVES)) {
          if (b.querySelector('p, li, blockquote, pre') || fp(flat(b.innerText || '')) !== st.anchor || n-- > 0) continue;
          y = se.scrollTop + b.getBoundingClientRect().top - st.off; break;
        }
        if (Math.abs(se.scrollTop - y) > 2) se.scrollTop = y;
      };
      const put = new Map();
      const seek = (s, play) => {
        if (kit() || played) return;
        const left = s.media.slice();
        for (const m of media()) {
          const i = left.findIndex(x => x.src === srcOf(m));
          if (i < 0) continue;
          const x = left.splice(i, 1)[0];
          const go = () => { try { m.muted = !!x.muted; if (x.vol >= 0 && x.vol <= 1) m.volume = x.vol; if (Math.abs(m.currentTime - x.t) > 0.3) m.currentTime = x.t; if (play && x.playing && m.paused) { started.add(m); m.play().catch(() => {}); } } catch (e) {} };
          go();
          if (m.readyState < 1) m.addEventListener('loadedmetadata', go, { once: true });
        }
        const all = boxes();
        for (const x of s.boxes) {
          const b = all.find((b, i) => boxKey(b, i) === x.k);
          if (!b) continue;
          if (x.v !== null && (!b.value || b.value === put.get(b))) { b.value = x.v; put.set(b, x.v); }
          if (x.focus && play) { b.focus({ preventScroll: true }); try { b.setSelectionRange(x.s, x.e); } catch (e) {} }
        }
      };

      const run = () => {
        place(); seek(st, st.last);
        const ro = new ResizeObserver(() => place());
        ro.observe(document.body);
        [300, 900, 2000, 5000].forEach(ms => setTimeout(place, ms));
        setTimeout(() => { ro.disconnect(); restoring = false; }, 10000);
      };
      document.readyState === 'complete' ? run() : addEventListener('load', run, { once: true });
      if (!st.last) addEventListener('storage', e => {
        if (e.storageArea !== sessionStorage || e.key !== KEY || !e.newValue) return;
        let n; try { n = JSON.parse(e.newValue); } catch (x) { return; }
        if (n.by === me || !n.last || Date.now() - n.at > 5000) return;
        seek(n, true);
      });
    }
  } catch (e) { post({ diag: 'keep or busy failed', err: String(e), href: location.href }); }

  let bubble = null;
  const hide = () => { if (bubble) { bubble.remove(); bubble = null; } };
  document.addEventListener('mouseup', e => {
    if (bubble && e.composedPath().includes(bubble)) return;
    setTimeout(() => {
      const sel = getSelection(), text = String(sel || '').trim();
      if (text.length < 2 || !sel.rangeCount) return hide();
      const r = sel.getRangeAt(0).getBoundingClientRect();
      if (!r.width && !r.height) return hide();
      hide();
      const host = document.createElement('div');
      const below = r.bottom + 44 < innerHeight;
      host.style.cssText = 'position:fixed;z-index:2147483647;left:' + Math.max(6, Math.min(innerWidth - 150, r.left + r.width / 2 - 70)) + 'px;top:' + (below ? r.bottom + 8 : Math.max(6, r.top - 42)) + 'px';
      const root = host.attachShadow({ mode: 'closed' });
      root.innerHTML = '<style>button{font:600 13px/1 -apple-system,BlinkMacSystemFont,sans-serif;color:#fff;background:#0E6F7C;border:0;border-radius:16px;padding:9px 14px;box-shadow:0 6px 18px rgba(0,0,0,.3);cursor:pointer}button:hover{background:#0A5A65}</style><button type="button">Ask the agent</button>';
      const b = root.querySelector('button');
      b.addEventListener('mousedown', ev => ev.preventDefault());
      b.addEventListener('click', ev => { ev.stopPropagation(); post({ ask: text.slice(0, 1500) }); hide(); });
      document.documentElement.appendChild(host);
      bubble = host;
    }, 10);
  }, true);
  document.addEventListener('mousedown', e => { if (bubble && !e.composedPath().includes(bubble)) hide(); }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') hide(); }, true);
  addEventListener('scroll', hide, true);

  {
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], pad = n => String(n).padStart(2, '0');
    const say = (d, now) => {
      const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate());
      const ago = Math.round((day(now) - day(d)) / 864e5), hm = pad(d.getHours()) + ':' + pad(d.getMinutes()), date = d.getDate() + ' ' + MONTHS[d.getMonth()];
      return ago === 0 ? 'today ' + hm : ago === 1 ? 'yesterday ' + hm : ago > 1 && ago < 7 ? ago + ' days ago, ' + date + ' ' + hm : ago === -1 ? 'tomorrow ' + hm : date + ' ' + hm;
    };
    const run = () => {
      const now = new Date();
      for (const t of document.querySelectorAll('time[datetime]')) {
        const d = new Date(t.getAttribute('datetime'));
        if (isNaN(d) || !/T\d\d:\d\d/.test(t.getAttribute('datetime'))) continue;
        const s = say(d, now);
        if (t.textContent !== s) { if (!t.title) t.title = t.textContent.trim(); t.textContent = s; }
      }
    };
    let pend = 0;
    const soon = () => { if (!pend) pend = setTimeout(() => { pend = 0; run(); }, 300); };
    const start = () => { run(); new MutationObserver(soon).observe(document.documentElement, { childList: true, subtree: true }); setInterval(run, 600000); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
  }
})();
