#!/usr/bin/env python3
"""Which of the user's Claude accounts a NEW session should run on"""
import argparse, json, sys, time
MAIN = 'main'
CAPACITY = {MAIN: 1.0}
MAIN_RESERVE = 85
FIVE_HOUR_WINDOW = {}
MAIN_KEEP_PER_DAY = 5
MAIN_DAMP_FROM, MAIN_DAMP_FULL = (70, 90)
WEEK_HARD, FIVE_HARD, FIVE_GRACE_S, STALE_S = (95, 70, 20 * 60, 6 * 3600)
FIVE_HARD_MOVE = 50

def evaluate(acc, model, kind, now):
    limits = [l for l in acc.get('limits', []) if not l.get('stale')]
    stale = len(limits) < len(acc.get('limits', []))
    week = [l for l in limits if str(l.get('key', '')).startswith('seven_day') and (l['key'] == 'seven_day' or (model and l['key'].split('_', 2)[-1] in model))]
    five = next((l for l in limits if l.get('key') == 'five_hour'), None)
    if five is None and FIVE_HOUR_WINDOW.get(acc['id'], True):
        five = {'key': 'five_hour', 'used': 0, 'resets_at': None}
    out = {'id': acc['id'], 'label': acc.get('label', acc['id'])}
    if not week:
        out.update(blocked=None, score=0.0, why='no weekly reading yet')
        return out
    wk = max(week, key=lambda l: l.get('used') or 0)
    used = wk.get('used') or 0
    hours = max(1.0, ((wk.get('resets_at') or now + 7 * 86400) - now) / 3600)
    keep = MAIN_KEEP_PER_DAY * hours / 24
    if acc['id'] == MAIN and kind not in ('needs-main', 'secretary') and (used >= MAIN_RESERVE or 100 - used < keep):
        out.update(blocked=wk.get('resets_at'), score=-1, why=f'the main account at {used}%, {100 - used:.0f}% left for {hours / 24:.1f} days: kept for the secretary and claude.ai work')
        return out
    if used >= WEEK_HARD:
        out.update(blocked=wk.get('resets_at'), score=-1, why=f'weekly bar at {used}%')
        return out
    hard5 = FIVE_HARD_MOVE if kind in ('move', 'secretary') else FIVE_HARD
    if five and (five.get('used') or 0) >= hard5 and ((five.get('resets_at') or now + 5 * 3600) - now > FIVE_GRACE_S):
        out.update(blocked=five.get('resets_at'), score=-1, why=f"5-hour window at {five['used']}%")
        return out
    cap = CAPACITY.get(acc['id'], 0.5)
    score = (100 - used) * cap / hours
    bar = 'weekly' if wk['key'] == 'seven_day' else wk['key'].split('_', 2)[-1].capitalize() + ' weekly'
    why = [f'{bar} {used}%, {(100 - used) * cap:.0f} points left, {hours:.0f} h to reset']
    if five:
        f = (five.get('used') or 0) / 100
        score *= 0.5 + 0.5 * (1 - f)
        why.append(f"5-hour {five.get('used') or 0}%")
        score *= 1.0 + 0.5 * (1 - f)
        if kind == 'long':
            score *= 0.8
            why.append('long work, mild preference for no 5-hour window')
    elif kind != 'secretary':
        pace = 0.0
        for l in week:
            gone = 1 - max(0.0, ((l.get('resets_at') or now + 7 * 86400) - now) / (7 * 86400))
            pace = max(pace, (l.get('used') or 0) / max(1 / 7, gone))
        f = min(1.0, max(0.0, (pace - MAIN_DAMP_FROM) / (MAIN_DAMP_FULL - MAIN_DAMP_FROM)))
        score *= 1.0 - 0.7 * f
        if f > 0:
            why.append(f'The main account on pace for {pace:.0f}% of its week: kept for the secretary and claude.ai work (x{1 - 0.7 * f:.2f})')
        else:
            why.append(f'The main account on pace for only {pace:.0f}% of its week: no longer held back')
    proj = max([l.get('projected') or 0 for l in week] + [0])
    if proj > 100:
        score *= max(0.2, 100 / proj)
        why.append(f'on pace for {proj:.0f}% by its reset')
    if stale or now - (acc.get('at') or 0) > STALE_S:
        score *= 0.8
        why.append('reading old or marked stale')
    out.update(blocked=None, score=round(score, 3), why='; '.join(why))
    return out

def pick(accounts, needs=None, kind='normal', model=None, now=None):
    now = now or time.time()
    accounts = [a for a in accounts if a.get('usable', True)]
    if needs in ('main', MAIN):
        u = next((a for a in accounts if a['id'] == MAIN), None)
        return ({'account': MAIN, 'reason': 'needs the main account (claude.ai artifacts, connectors, secretary or Tower)', 'ranking': [evaluate(u, model, 'needs-main', now)] if u else []}, 0)
    ranking = sorted((evaluate(a, model, kind, now) for a in accounts), key=lambda r: -r['score'])
    free = [r for r in ranking if r['blocked'] is None]
    if free:
        return ({'account': free[0]['id'], 'reason': free[0]['why'], 'ranking': ranking}, 0)
    first = min(ranking, key=lambda r: r['blocked'] or 9000000000000.0)
    return ({'account': first['id'], 'reason': 'every account is at a limit; this one frees up first', 'wait_until': first['blocked'], 'ranking': ranking}, 3)
if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--needs')
    ap.add_argument('--kind', default='normal')
    ap.add_argument('--model')
    ap.add_argument('--now', type=float)
    a = ap.parse_args()
    res, code = pick(json.load(sys.stdin), a.needs, a.kind, a.model, a.now)
    print(json.dumps(res, ensure_ascii=False))
    sys.exit(code)
