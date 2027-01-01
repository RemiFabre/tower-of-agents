
(function () {
  "use strict";
  const LP = (window.LivePage = window.LivePage || {});
  const isDocPath = (p) => p.split("/").length % 2 === 0;

  function merge(base, patch) {
    const out = Object.assign({}, base || {});
    for (const k of Object.keys(patch || {})) {
      const v = patch[k];
      if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) out[k] = merge(out[k], v);
      else out[k] = v;
    }
    return out;
  }

  function makeWriteQueue(send) {
    const q = new Map();
    function pump(path) {
      const e = q.get(path);
      if (!e || e.busy || !e.next) { if (e && !e.busy && !e.next) q.delete(path); return; }
      const job = e.next;
      e.next = null;
      e.busy = true;
      send(job.op, path, job.data).then(
        (r) => job.waiters.forEach((w) => w.resolve(r)),
        (err) => job.waiters.forEach((w) => w.reject(err))
      ).finally(() => { e.busy = false; pump(path); });
    }
    return function enqueue(op, path, data) {
      return new Promise((resolve, reject) => {
        let e = q.get(path);
        if (!e) q.set(path, (e = { busy: false, next: null }));
        if (!e.next) e.next = { op, data, waiters: [] };
        else if (op === "update" && e.next.op !== "remove") e.next = { op: e.next.op, data: merge(e.next.data, data), waiters: e.next.waiters };
        else e.next = { op, data, waiters: e.next.waiters };
        e.next.waiters.push({ resolve, reject });
        pump(path);
      });
    };
  }

  function makeHub(open) {
    const subs = new Map();
    return function watch(path, cb) {
      let s = subs.get(path);
      if (!s) {
        s = { cbs: new Set(), last: undefined, has: false, close: null };
        subs.set(path, s);
        s.close = open(path, (val) => {
          s.last = val;
          s.has = true;
          for (const f of [...s.cbs]) { try { f(val); } catch (e) { console.error("[livepage] watch callback", e); } }
        });
      }
      s.cbs.add(cb);
      if (s.has) setTimeout(() => s.cbs.has(cb) && cb(s.last), 0);
      return function unsubscribe() {
        s.cbs.delete(cb);
        if (!s.cbs.size) { subs.delete(path); try { s.close && s.close(); } catch (e) {} }
      };
    };
  }

  async function artifact() {
    if (!(window.claude && typeof window.claude.use === "function")) return null;
    const [db, user] = await Promise.all([window.claude.use("db").catch(() => null), window.claude.use("user").catch(() => null)]);
    if (!db) return null;
    const uid = user ? await user.id().catch(() => null) : null;
    const a = { kind: "artifact", readOnly: false, onStatus: null };
    const status = (s, detail) => a.onStatus && a.onStatus(s, detail);
    const asDoc = (s) => (s && s.exists ? { id: s.id, data: s.data(), version: null, fromCache: s.metadata && s.metadata.fromCache } : null);

    function open(path, emit) {
      let unsub = null, retry = null, dead = false;
      const start = () => {
        const onErr = (e) => {

          if (e && e.code === "unavailable" && !dead) retry = setTimeout(start, 5000);
          else status("error", e && e.code);
        };
        if (isDocPath(path)) unsub = db.doc(path).onSnapshot((s) => { emit(asDoc(s)); if (!s.metadata.fromCache) status("live"); }, onErr);
        else unsub = db.collection(path).onSnapshot((q) => { emit(q.docs.map(asDoc)); if (!q.metadata.fromCache) status("live"); }, onErr);
      };
      start();
      return () => { dead = true; clearTimeout(retry); unsub && unsub(); };
    }

    const send = async (op, path, data) => {
      const ref = db.doc(path);
      try {
        if (op === "set") return await ref.set(data);
        if (op === "update") return await ref.update(data);
        return await ref.delete();
      } catch (e) {

        if (e && e.code === "invalid_argument" && !path.startsWith("data/users/")) { a.readOnly = true; status("readonly"); }
        if (e && e.code === "unavailable") { await new Promise((r) => setTimeout(r, 400 + Math.random() * 600)); return op === "remove" ? ref.delete() : ref[op](data); }
        throw e;
      }
    };
    const enqueue = makeWriteQueue(send);
    const hub = makeHub(open);
    Object.assign(a, {
      uid: async () => uid,
      watchDoc: hub,
      watchCollection: hub,
      get: async (path) => (isDocPath(path) ? asDoc(await db.doc(path).get()) : (await db.collection(path).get()).docs.map(asDoc)),
      set: (path, data) => enqueue("set", path, data),
      update: (path, data) => enqueue("update", path, data),
      remove: (path) => enqueue("remove", path),
    });
    return a;
  }

  function local(opts) {
    const base = (opts && opts.base) || "";
    const page = (opts && opts.page) || "demo";
    const emitters = new Map();
    let es = null, reopenTimer = null;
    const a = { kind: "local", readOnly: false, page, onStatus: null };
    const status = (s) => a.onStatus && a.onStatus(s);

    function reopen() {
      clearTimeout(reopenTimer);
      reopenTimer = setTimeout(() => {
        const old = es;
        if (!emitters.size) { old && old.close(); es = null; return; }
        const paths = [...emitters.keys()].join(",");
        const next = new EventSource(base + "/db/watch?page=" + encodeURIComponent(page) + "&paths=" + encodeURIComponent(paths));
        next.onmessage = (ev) => {
          if (old && old.readyState !== 2) old.close();
          const m = JSON.parse(ev.data);
          const emit = emitters.get(m.path);
          if (emit) emit("docs" in m ? m.docs : m.doc);
        };
        next.onopen = () => status("live");
        next.onerror = () => { if (next.readyState !== 1) status("offline"); };
        es = next;
      }, 15);
    }
    const hub = makeHub((path, emit) => {
      emitters.set(path, emit);
      reopen();
      return () => { emitters.delete(path); reopen(); };
    });

    async function post(url, body) {
      const r = await fetch(base + url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!r.ok) throw Object.assign(new Error(url + " HTTP " + r.status), { status: r.status });
      return r.json();
    }
    const send = (op, path, data) => post("/db/" + op, { page, path, data });
    const enqueue = makeWriteQueue(send);

    let bridgeES = null;
    Object.assign(a, {
      uid: async () => "me",
      watchDoc: hub,
      watchCollection: hub,
      get: async (path) => {
        const r = await fetch(base + (isDocPath(path) ? "/db/doc" : "/db/col") + "?page=" + encodeURIComponent(page) + "&path=" + encodeURIComponent(path));
        if (r.status === 404) return null;
        return r.json();
      },
      set: (path, data) => enqueue("set", path, data),
      update: (path, data) => enqueue("update", path, data),
      remove: (path) => enqueue("remove", path),
    });

    if (!(opts && opts.site)) Object.assign(a, {
      bridge: {
        send: (ev) => post("/bridge/from-page", Object.assign({ page }, ev)).catch(() => {}),
        listen(cb) {
          bridgeES = new EventSource(base + "/bridge/sse?page=" + encodeURIComponent(page));
          bridgeES.onmessage = (ev) => { try { cb(JSON.parse(ev.data)); } catch (e) { console.error("[livepage] bridge", e); } };
          return () => bridgeES.close();
        },
      },
    });
    return a;
  }

  function memory(seed) {
    const docs = new Map();
    for (const w of (seed && seed.writes) || []) docs.set(w.collection + "/" + w.doc_id, { data: w.data, version: 1 });
    const emitters = new Map();
    const parentOf = (p) => p.split("/").slice(0, -1).join("/");
    const docOut = (p) => { const d = docs.get(p); return d ? { id: p.split("/").pop(), data: d.data, version: d.version } : null; };
    const colOut = (p) => [...docs.keys()].filter((k) => parentOf(k) === p).sort().map(docOut);
    const valueOf = (p) => (isDocPath(p) ? docOut(p) : colOut(p));
    const fire = (p) => {
      for (const target of [p, parentOf(p)]) for (const emit of emitters.get(target) || []) emit(valueOf(target));
    };
    const hub = makeHub((path, emit) => {
      if (!emitters.has(path)) emitters.set(path, new Set());
      emitters.get(path).add(emit);
      setTimeout(() => emit(valueOf(path)), 0);
      return () => emitters.get(path).delete(emit);
    });
    const later = (fn) => new Promise((res, rej) => setTimeout(() => { try { res(fn()); } catch (e) { rej(e); } }, 0));
    return {
      kind: "memory",
      readOnly: false,
      uid: async () => "me",
      watchDoc: hub,
      watchCollection: hub,
      get: (p) => later(() => valueOf(p)),
      set: (p, data) => later(() => { docs.set(p, { data, version: ((docs.get(p) || {}).version || 0) + 1 }); fire(p); }),
      update: (p, data) => later(() => {
        const cur = docs.get(p);
        if (!cur) throw new Error("update on a missing doc: " + p);
        docs.set(p, { data: merge(cur.data, data), version: cur.version + 1 });
        fire(p);
      }),
      remove: (p) => later(() => { docs.delete(p); fire(p); }),
    };
  }

  function choose(opts) {
    if (window.claude && typeof window.claude.use === "function") return { kind: "artifact", make: artifact };
    if (window.LP_LOCAL) return { kind: "local", make: async () => local(Object.assign({}, window.LP_LOCAL, opts || {})) };
    return { kind: "memory", make: async () => memory(opts && opts.seed) };
  }

  LP.adapters = { artifact, local, memory, choose, merge };
})();
