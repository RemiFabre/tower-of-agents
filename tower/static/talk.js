
(function () {
  'use strict';
  var script = document.currentScript;
  var src; try { src = new URL(script && script.src || location.href); } catch (e) { return; }
  var base = src.origin.indexOf('http') === 0 ? src.origin : 'http://localhost:' + (window.TOWER_PORT || 7788);
  var q = src.searchParams;
  var cfg = { sid: script.dataset.sid || q.get('sid') || '', project: script.dataset.project || q.get('project') || '',
              token: script.dataset.token || q.get('token') || '' };
  if (!cfg.sid && !cfg.project) return;
  var key = 'tower-talk:' + (cfg.sid || cfg.project);
  var remembered = ''; try { remembered = localStorage.getItem(key) || ''; } catch (e) {}

  var host = document.createElement('tower-talk');
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<style>' +
    ':host{position:fixed;right:18px;bottom:18px;z-index:2147483000;font:14px/1.45 -apple-system,"Helvetica Neue",Arial,sans-serif;' +
    '--strip:#FAFBFC;--ink:#15202A;--ink2:#3D4C59;--muted:#5F6F7C;--line:#C9D2D9;--accent:#0E6F7C;--accent-ink:#fff;' +
    '--needs:#C2540A;--working:#2460A7;--idle:#6B7A87;--ok:#2F8A68;--crit:#C23B3B;--shadow:0 1px 0 rgba(21,32,42,.06),0 6px 24px rgba(21,32,42,.14)}' +
    '@media(prefers-color-scheme:dark){:host{--strip:#151E27;--ink:#E3EAEF;--ink2:#B9C5CF;--muted:#8495A2;--line:#27343F;--accent:#56BDC9;--accent-ink:#062126;' +
    '--needs:#F08A3C;--working:#6AA5E8;--idle:#8495A2;--ok:#5CC49A;--crit:#F0706B;--shadow:0 1px 0 rgba(0,0,0,.4),0 8px 28px rgba(0,0,0,.5)}}' +
    '*{box-sizing:border-box}[hidden]{display:none!important}button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}' +
    '.pill,.panel{background:var(--strip);color:var(--ink);border:1px solid var(--line);border-radius:6px;box-shadow:var(--shadow)}' +
    '.pill{display:flex;align-items:center;gap:9px;padding:9px 14px 9px 12px;max-width:340px;font-weight:500}' +
    '.pill:hover{border-color:var(--accent);color:var(--accent)}' +
    '.pill span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.dot{flex:none;width:9px;height:9px;border-radius:50%;background:var(--idle)}' +
    '.dot.working{background:var(--working)}.dot.needs_you{background:var(--needs)}.dot.gone{background:var(--crit)}' +
    '.panel{width:min(360px,calc(100vw - 36px));padding:12px 12px 10px}' +
    '.head{display:flex;align-items:center;gap:8px;margin-bottom:9px;min-width:0}' +
    '.head b{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}' +
    '.head i{font-style:normal;color:var(--muted);font-size:12px;white-space:nowrap}' +
    '.head .go{margin-left:auto;font-size:12px;color:var(--ink2);border:1px solid var(--line);border-radius:3px;padding:3px 8px;white-space:nowrap}' +
    '.head .go:hover{border-color:var(--accent);color:var(--accent)}' +
    '.head .fold{color:var(--muted);font-size:16px;line-height:1;padding:2px 4px}.head .fold:hover{color:var(--ink)}' +
    'textarea{display:block;width:100%;min-height:64px;max-height:40vh;resize:vertical;font:inherit;color:var(--ink);background:transparent;' +
    'border:1px solid var(--line);border-radius:4px;padding:8px 10px;outline:none}textarea:focus{border-color:var(--accent)}' +
    'textarea::placeholder{color:var(--muted)}' +
    '.foot{display:flex;align-items:center;gap:10px;margin-top:8px}' +
    '.send{background:var(--accent);color:var(--accent-ink);font-weight:600;font-size:13px;border-radius:3px;padding:6px 14px}' +
    '.send:hover{filter:brightness(1.08)}.send[disabled]{opacity:.55;cursor:default;filter:none}' +
    '.status{font-size:12px;color:var(--muted);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '.status.ok{color:var(--ok)}.status.bad{color:var(--crit)}' +
    '</style>' +
    '<button class="pill" part="pill"><span class="dot"></span><span class="label">Talk to the agent</span></button>' +
    '<div class="panel" hidden>' +
      '<div class="head"><span class="dot"></span><b class="title">Agent</b><i class="state"></i>' +
        '<button class="go" title="Bring its terminal to the front">Go to window</button>' +
        '<button class="fold" title="Fold (Escape)">&#x2715;</button></div>' +
      '<textarea rows="3" placeholder="Type or dictate here. Enter sends, shift+Enter for a new line."></textarea>' +
      '<div class="foot"><button class="send">Send</button><span class="status"></span></div>' +
    '</div>';

  var $ = function (sel) { return root.querySelector(sel); };
  var pill = $('.pill'), panel = $('.panel'), box = $('textarea'), sendBtn = $('.send'), status = $('.status');
  var dots = root.querySelectorAll('.dot'), label = $('.label'), title = $('.title'), stateEl = $('.state');
  var info = null, gone = false, timer = null;

  function words(s) { return { working: 'working', needs_you: 'waiting for you', idle: 'idle' }[s] || s || ''; }
  function paint() {
    var st = gone ? 'gone' : (info && info.state) || '';
    for (var i = 0; i < dots.length; i++) dots[i].className = 'dot ' + st;
    var name = info ? info.title : (cfg.project || 'the agent');
    label.textContent = gone ? 'Agent closed: ' + name : 'Talk to ' + name;
    title.textContent = name;
    stateEl.textContent = gone ? 'not running' : words(info && info.state);
    sendBtn.disabled = gone;
  }
  function setStatus(text, cls) { status.textContent = text || ''; status.className = 'status ' + (cls || ''); }
  function url(path) { return base + path + (cfg.sid ? 'sid=' + encodeURIComponent(cfg.sid) : 'project=' + encodeURIComponent(cfg.project)); }
  function refresh() {
    fetch(url('/api/talk?token=' + encodeURIComponent(cfg.token) + '&'), { cache: 'no-store' }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, status: r.status, j: j }; }); })
      .then(function (x) { gone = !x.ok; if (x.ok) info = x.j; paint(); if (x.status === 403) setStatus(x.j.error, 'bad'); })
      .catch(function () { gone = true; paint(); setStatus('The Tower is not answering (bin/tower start).', 'bad'); });
  }
  function post(path, body) {
    body.sid = cfg.sid || undefined; body.project = cfg.sid ? undefined : cfg.project;
    return fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || ('error ' + r.status)); return j; }); });
  }
  function open(on) {
    panel.hidden = !on; pill.hidden = on;
    try { localStorage.setItem(key, on ? 'open' : 'folded'); } catch (e) {}
    if (on) { refresh(); setTimeout(function () { box.focus(); }, 30); }
  }
  function send() {
    var text = box.value.trim();
    if (!text || sendBtn.disabled) return;
    sendBtn.disabled = true; setStatus('Sending…');
    post('/api/say', { text: text, token: cfg.token })
      .then(function (j) { box.value = ''; setStatus(j.note || 'Sent.', j.stuck ? 'bad' : 'ok'); refresh(); })
      .catch(function (e) { setStatus(e.message, 'bad'); })
      .then(function () { sendBtn.disabled = gone; });
  }
  function go() {
    setStatus('Bringing the window forward…');
    post('/api/focus', {}).then(function () { setStatus('Its window is in front.', 'ok'); })
      .catch(function (e) { setStatus(e.message, 'bad'); });
  }

  pill.addEventListener('click', function () { open(true); });
  $('.fold').addEventListener('click', function () { open(false); });
  $('.go').addEventListener('click', go);
  sendBtn.addEventListener('click', send);
  box.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
    else if (e.key === 'Escape') { open(false); }
  });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(); });

  (document.body || document.documentElement).appendChild(host);
  paint(); refresh();
  timer = setInterval(function () { if (!document.hidden) refresh(); }, 8000);
  if (remembered === 'open') open(true);
})();
