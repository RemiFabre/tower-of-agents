

function voiceNotes(data, gone) {
  return [...(data.voice_inbox || []), ...(data.voice_said || [])].filter(m => !gone.has(m.id)).sort((a, b) => b.ts - a.ts);
}

function voiceForget(data, gone) {
  const listed = new Set([...(data.voice_inbox || []), ...(data.voice_said || []), ...(data.voice_saying || [])].map(m => m.id));
  for (const id of gone) if (!listed.has(id)) gone.delete(id);
}
const mss = s => s == null ? '' : Math.floor(s / 60) + ':' + String(Math.round(s % 60)).padStart(2, '0');
function saidTag(m) {
  if (!m.said) return '';
  const cut = m.stopped && m.heard_s != null && m.total_s ? ` at ${mss(m.heard_s)} of ${mss(m.total_s)}` : '';
  return m.said === 'cut' ? `<span class="tag cut">Cut off${cut}</span>` : `<span class="tag said">Spoken to you${m.stopped ? ', stopped' + cut : ''}</span>`;
}

function voiceReadToast(ids, j) {
  if (ids.every(i => i.startsWith('said-') || i.startsWith('saying-'))) return ids.length === 1 ? 'Marked read' : ids.length + ' marked read';
  return j.read === 1 ? 'Marked read' : j.read + ' notes marked read';
}

const topicSlug = t => String(t || 'Other').toLowerCase().replace(/[^a-z]+/g, '-');
const VPAGE_ICON = '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 1.5h5.5L11 4v8.5H3z M8.5 1.5V4H11 M5 7h4M5 9.5h4"/></svg>';

const ENV_SHUT = '<svg viewBox="0 0 16 14" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="1" y="2.5" width="14" height="9.5" rx="1"/><path d="m1.5 3.3 6.5 5 6.5-5"/></svg>';
const ENV_OPEN = '<svg viewBox="0 0 16 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M1 6.2 8 1.5l7 4.7V13H1z"/><path d="m1.4 6.6 6.6 4.2 6.6-4.2"/></svg>';
const AGENT_ICON = '<svg viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="1.5" y="2.5" width="11" height="9" rx="1"/><path d="m4 6 2 1.5L4 9M7.5 9H10"/></svg>';

const VLINK = /\bhttps?:\/\/[^\s<>"]+|\b(?:[a-z0-9-]+\.)+(?:com|co|org|net|io|ai|app|dev|fr|me|tv|gg|ly|so|page|site)(?:\/[^\s<>"]*)?/gi;
function linkText(s) {
  let out = '', at = 0;
  for (const mt of String(s || '').matchAll(VLINK)) {
    let u = mt[0].replace(/[.,;:!?)\]'"]+$/, '');
    if (!u.includes('/') && !/^https?:/i.test(u)) continue;
    out += esc(s.slice(at, mt.index)) + `<a class="vlink" href="${esc(/^https?:/i.test(u) ? u : 'https://' + u)}" target="_blank" rel="noopener">${esc(u)}</a>`;
    at = mt.index + u.length;
  }
  return out + esc(String(s || '').slice(at));
}

const whyText = w => String(w).replace(/^auto: the user moved on: the user’s words of (\S+) \([^)]*\) reached (\S+) after this note$/,
  'automatic, not by you: you spoke to $2 at $1, after this note came, so the secretary counted it as dealt with');
function voiceGoHTML(m, now, when, readable) {
  const from = m.from.replace(/_/g, ' ');
  return '<div class="vgo">'
    + `<span class="from">${m.topic ? `<b class="topic" style="--c: var(--t-${topicSlug(m.topic)}, var(--muted))">${esc(m.topic)}</b>` : ''}<span class="vdate">${when}</span>`
    + (m.saying ? `<span class="tag coming">${esc(m.saying)}</span>` : '')
    + saidTag(m) + (m.lang === 'fr' ? '<span class="tag">French</span>' : '') + (m.preparing ? '<span class="tag">voice still being made</span>' : '')
    + `<span class="vsender">from ${from.trim().toLowerCase() === 'secretary' ? 'the secretary' : esc(from)}</span>`
    + `</span><span class="vtext">${linkText(m.text)}</span>`
    + (m.why ? `<span class="vwhy">Why marked read: ${esc(whyText(m.why))}</span>` : '')
    + '<span class="vacts">'

    + (m.page && readable ? '<span class="vsplit">' + (m.page.external
         ? `<a class="vact vpage vpread" href="${esc(m.page.url)}" target="_blank" rel="noopener" data-vpread="${esc(m.id)}" title="Opens the link and marks this note read">${ENV_OPEN}<span>Open<b>${esc(m.page.title)}</b></span></a>`
           + `<a class="vact vpage vkeep" href="${esc(m.page.url)}" target="_blank" rel="noopener" title="Opens the link; the note stays in your queue, unread">${ENV_SHUT}<span>Keep</span></a>`
         : `<button type="button" class="vact vpage vpread" data-vpage="${esc(m.page.url)}" data-vtitle="${esc(m.page.title)}" data-vpread="${esc(m.id)}" title="Opens the page and marks this note read">${ENV_OPEN}<span>Open<b>${esc(m.page.title)}</b></span></button>`
           + `<button type="button" class="vact vpage vkeep" data-vpage="${esc(m.page.url)}" data-vtitle="${esc(m.page.title)}" title="Opens the page; the note stays in your queue, unread">${ENV_SHUT}<span>Keep</span></button>`) + '</span>'
       : m.page && m.page.external ? `<a class="vact vpage" href="${esc(m.page.url)}" target="_blank" rel="noopener" title="Opens the link">${VPAGE_ICON}<span>Open<b>${esc(m.page.title)}</b></span></a>`
       : m.page ? `<button type="button" class="vact vpage" data-vpage="${esc(m.page.url)}" data-vtitle="${esc(m.page.title)}" title="Opens the page">${VPAGE_ICON}<span>Open<b>${esc(m.page.title)}</b></span></button>` : '')
    + (m.sid ? `<button type="button" class="vact vagent" data-vgo="${esc(m.sid)}" title="Goes to ${esc(m.to || 'its session')}${m.space ? ', space ' + m.space : ''}${m.exact ? '' : ' (the latest open session of that project)'}">${AGENT_ICON}<span>Agent<b>${esc(m.to || 'its session')}</b></span></button>`
             : '<span class="vto">No open session to go to</span>')
    + '</span></div>';
}

function voicePageClick(e) {
  const b = e.target.closest('[data-vpage], a[data-vpread]');
  return b ? { url: b.dataset.vpage || b.href, title: b.dataset.vtitle || '', read: b.dataset.vpread || '', external: b.tagName === 'A' } : null;
}

function noteDate(t, now) {
  const d = new Date(t * 1000), day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const back = Math.round((day(new Date(now * 1000)) - day(d)) / 864e5);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return (back === 0 ? 'Today' : back === 1 ? 'Yesterday' : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })) + ', ' + time;
}

let vmOpen = false;
const vmBack = new Set();
const markedList = data => (data.voice_marked || []).filter(m => !vmBack.has(m.id));
const BY = { you: 'by you', auto: 'automatically, not by you', secretary: 'by the secretary, not by you' };
function voiceMarkedHTML(data, now) {
  const ms = markedList(data);
  if (!ms.length) return `<div class="vempty">No note marked read in the last 7 days.</div>`;
  return ms.map(m => `<div class="vnote vm">` + voiceGoHTML(m, now, `Marked read ${BY[m.by] || BY.secretary}: ${noteDate(m.at, now)} · came ${noteDate(m.ts, now)}`)
        + `<button type="button" class="btn vread" data-vback="${esc(m.id)}" title="Back into your notes queue" aria-label="Put the note from ${esc(m.from.replace(/_/g, ' '))} back in the queue">Put back</button></div>`).join('');
}

function voiceTriageClick(e, post, toast) {
  const b = e.target.closest('[data-vtriage]');
  if (!b) return false;
  b.disabled = true;
  post('/api/voice/triage', {}).then(j => toast(j.empty ? 'No note is waiting' : j.state === 'duplicate' ? 'Already asked: the secretary is on it'
      : 'Asked the secretary: what is outdated goes to the fold below, with its reason'))
    .catch(err => toast(err.message)).finally(() => { b.disabled = false; });
  return true;
}

function voiceMarkedClick(e, post, toast, redraw) {
  const tab = e.target.closest('[data-vmtab]');
  if (tab) {
    const box = tab.closest('#vp, #vpanel');
    vmOpen = tab.dataset.vmtab === 'marked'; redraw();
    const l = box?.querySelector('.vlist'); if (l) l.scrollTop = 0;
    return true;
  }
  const b = e.target.closest('[data-vback]');
  if (!b) return false;
  const id = b.dataset.vback;
  vmBack.add(id); redraw();
  post('/api/voice/putback', { id }).then(() => toast('Put back'))
    .catch(err => { vmBack.delete(id); redraw(); toast(err.message); });
  return true;
}

function voiceNotesHTML(data, notes, now, err, gone = new Set()) {
  const hs = data.headset || {}, saying = (data.voice_saying || []).filter(m => !gone.has(m.id)), nm = markedList(data).length;
  const tabs = `<div class="vtabs" role="tablist">`
    + `<button type="button" role="tab" data-vmtab="wait" aria-selected="${!vmOpen}">Waiting<b>${notes.length + saying.length}</b></button>`
    + `<button type="button" role="tab" data-vmtab="marked" aria-selected="${vmOpen}">Marked read<b>${nm}</b></button></div>`;
  if (vmOpen) return `<div class="vhead"><h2>Voice notes</h2>${tabs}`
    + `<span class="vsub">Notes marked read in the last 7 days, by you, by the secretary or as outdated, the latest marked first. Put back returns one to the waiting notes. Waiting, above, goes back to the notes still waiting.</span></div>`
    + `<div class="vlist">${voiceMarkedHTML(data, now)}</div>` + (err ? `<div class="verr">${esc(err)}</div>` : '');
  return `<div class="vhead"><h2>Voice notes</h2>${tabs}`
    + (notes.length && data.voice_triage ? `<button type="button" class="btn go vtriage" data-vtriage title="The secretary marks read every note that is no longer current, each with its reason; they go to Marked read, with Put back. It also does this by itself every hour when new notes came">Clear what's outdated</button>` : '')
    + (notes.length > 1 ? `<button type="button" class="btn" data-vall>Mark all ${notes.length} read</button>` : '')
    + `<span class="vsub">Notes wait here, newest first, until you mark them read. Each note opens the page it is about, or goes to the agent that sent it. Clear what's outdated asks the secretary to mark read what is no longer current; it does so by itself every hour when new notes came. A note marked read stays 7 days in Marked read, with Put back.</span></div>`
    + `<div class="vlist">`

    + saying.map(m => `<div class="vnote coming">` + voiceGoHTML(m, now, noteDate(m.ts, now), true)
        + `<button type="button" class="btn vread vbig" data-vread="${esc(m.id)}" aria-label="Mark the note from ${esc(m.from.replace(/_/g, ' '))} read">${TICK}Mark read</button></div>`).join('')
    + (notes.length ? notes.map(m => `<div class="vnote${m.said ? ' ' + m.said : ''}">` + voiceGoHTML(m, now, noteDate(m.ts, now), true)
        + `<button type="button" class="btn vread vbig" data-vread="${esc(m.id)}" aria-label="Mark the note from ${esc(m.from.replace(/_/g, ' '))} read">${TICK}Mark read</button></div>`).join('')
      : saying.length ? '' : `<div class="vempty">No voice notes waiting. When an agent sends one, it shows here until you mark it read..</div>`)
    + `</div>`
    + (err ? `<div class="verr">${esc(err)}</div>` : '');
}
