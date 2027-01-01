

const CTX_SCALE = 1000000;
const money = v => v >= 10 ? '$' + v.toFixed(1) : '$' + v.toFixed(2);
const pctNum = l => l.pct < 0.05 ? '0%' : (l.pct < 10 ? l.pct.toFixed(1) : Math.round(l.pct)) + '%';
let GRAVITY_MAX = 700000;

const RAMP = [[0, 'ok'], [80000, 'ok'], [150000, 'watch'], [260000, 'high'], [450000, 'crit'], [700000, 'max']];
function gravityColor(n) {
  n = Math.min(n, GRAVITY_MAX);
  for (let i = 1; i < RAMP.length; i++) {
    if (n <= RAMP[i][0]) {
      const t = (n - RAMP[i - 1][0]) / (RAMP[i][0] - RAMP[i - 1][0]);
      return `color-mix(in oklab, var(--${RAMP[i][1]}) ${Math.round(t * 100)}%, var(--${RAMP[i - 1][1]}))`;
    }
  }
  return 'var(--max)';
}
function span(days) {
  if (days == null) return null;
  const h = days * 10;
  return h < 1 ? 'under an hour' : h < 10 ? Math.round(h) + ' h of work' : days < 1.5 ? 'a day' : Math.round(days) + ' days';
}
function ctxAdvice(s) {
  const r = s.rotation, n = s.context, L = s.limit || {};
  const pc = l => l && l.pct >= 0.05 ? ` (${pctNum(l)} of 5 h)` : '';
  if (n >= GRAVITY_MAX) return ['rotate now', 'compaction is near: memory goes either way, write the handoff'];
  if (!s.warm) return n >= r.cold_tick ? ['rotate, it is cold', `fresh start saves about ${money(Math.max(0, r.fresh_saves))}${r.fresh_saves > 0 ? pc(L.fresh_saves) : ''}`]
                                       : ['fine', r.fresh_saves > 0 ? `fresh start would save ${money(r.fresh_saves)}${pc(L.fresh_saves)}` : 'cheaper to wake than to restart'];
  const stay = `staying costs ${money(r.stay_per_day)}${pc(L.stay_day)} a day`;
  if (n >= r.warm_tick) {

    const night = r.night_saves > 0 ? `a fresh start saves ${money(r.night_saves)}${pc(L.night_saves)} on tomorrow's cold wake` : stay;
    return [n >= 450000 ? 'rotate' : 'rotation pays off', `${stay} · payback ${span(r.payback_days)}`];
  }
  return [n >= r.cold_tick ? 'fine while warm' : 'roomy', r.payback_days != null && r.payback_days <= 5 ? `${stay} · payback ${span(r.payback_days)}` : stay];
}
function ctxCell(s) {
  const [tag, advice] = ctxAdvice(s), R = s.rotation;
  const pct = Math.min(100, s.context / CTX_SCALE * 100);
  const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return `<span class="cell ctxk" style="--lvl:${gravityColor(s.context)}">
    <span class="v">${s.context ? Math.round(s.context / 1000) + 'k' : 'n/a'} <span class="tag">${s.context ? tag : ''}</span></span>
    <span class="meter" role="img" aria-label="Context ${Math.round(s.context / 1000)} thousand tokens"><i style="width:${pct}%"></i><u class="${s.warm ? '' : 'on'}" style="left:${R.cold_tick / CTX_SCALE * 100}%" title="Cold: past ${Math.round(R.cold_tick / 1000)}k, waking costs more than twice what a fresh agent needs to get up to date"></u><u class="${s.warm ? 'on' : ''}" style="left:${Math.min(100, R.warm_tick / CTX_SCALE * 100)}%" title="Warm: past ${Math.round(R.warm_tick / 1000)}k, rotating pays for itself within a day of this session's rhythm: about ${Math.round(R.calls_per_day)} calls and ${R.cold_per_day.toFixed(1)} cold starts per day${R.rhythm_measured ? '' : ' (default, not measured yet)'}, onboarding from ${R.own_samples ? 'its own measured rotations' : 'the other sessions\' measured rotations'} (${R.samples})"></u></span>
    <span class="k">${s.context ? esc(advice) : 'no calls yet'}</span>
  </span>`;
}
