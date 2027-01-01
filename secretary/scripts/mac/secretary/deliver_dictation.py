#!/usr/bin/env python3
import datetime
import glob
import json
import os
import re
import shlex
import subprocess
import sys
import time
ROOT = os.path.expanduser('~/tower-of-agents/secretary')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import deliver_lib as vt
vt.send_escape_to_iterm_session = lambda session_id: None
RUNTIME = os.getenv('SECRETARY_RUNTIME', os.path.join(ROOT, 'runtime', 'secretary'))
SESSIONS = os.getenv('CLAUDE_SESSIONS_DIR', os.path.expanduser('~/.claude/sessions'))
PROMPT_WAIT_S = float(os.getenv('SECRETARY_DICTATION_PROMPT_WAIT_S', '30'))
NAME_RE = re.compile('^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$')
TITLE_RE = re.compile('(?=.{1,100}$)\\w[\\w .,:#()+/@&!?-]*(?<! )')
NOTE_NAME_RE = re.compile('(?=.{1,80}$)\\w[\\w .#-]*(?<! )')
REF_RE = re.compile('^(.+?)\\s+\\[[0-9a-f]{6}\\]$')
TMUX_RE = re.compile('^[A-Za-z0-9_.-]{1,80}(:@\\d+\\.%\\d+)?$')
LOG = os.path.join(RUNTIME, 'dictation_deliveries.log')

def name_ok(name):
    return bool(name) and bool(NAME_RE.fullmatch(name) or TITLE_RE.fullmatch(name))

def note_name_ok(name):
    return bool(name) and NOTE_NAME_RE.fullmatch(name) is not None

def note_name(name):
    return name if NAME_RE.fullmatch(name) else '"%s"' % name

def log(msg):
    stamp = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    for path in (LOG, os.path.join(RUNTIME, 'secretary.log')):
        try:
            with open(path, 'a') as f:
                f.write(f'{stamp} deliver_dictation: {msg}\n')
        except OSError:
            pass

def fail(code, msg):
    print(msg, file=sys.stderr)
    log('refused: ' + msg.splitlines()[0])
    sys.exit(code)

def live_sessions():
    out = []
    for path in glob.glob(os.path.join(SESSIONS, '*.json')):
        try:
            info = json.load(open(path))
            pid = int(info.get('pid') or 0)
            if pid <= 0:
                continue
            os.kill(pid, 0)
        except (OSError, ValueError, TypeError, AttributeError):
            continue
        if isinstance(info, dict):
            out.append((pid, info))
    return out

def known():
    try:
        k = json.load(open(KNOWN))
    except (OSError, ValueError):
        return {}
    return {sid: v for sid, v in k.items() if isinstance(v, dict)} if isinstance(k, dict) else {}

def resolve(name, tmux=None, cwd=None, aliases=True, pick=('--tmux', '--cwd')):
    live = live_sessions()

    def narrow(hits):
        if tmux:
            hits = [h for h in hits if str(h[1].get('tmux') or '').split(':')[0] == tmux.split(':')[0]]
        if cwd:
            want = os.path.realpath(os.path.expanduser(cwd))
            hits = [h for h in hits if os.path.realpath(h[1].get('cwd') or '/nonexistent') == want]
        return hits
    hits = narrow([(p, i, False) for p, i in live if i.get('name') == name])
    if not hits and aliases:
        tower = known()
        sids = {sid for sid, v in tower.items() if v.get('name') == name}
        renamed = narrow([(p, i, True) for p, i in live if i.get('sessionId') in sids])
        if len(sids) == 1 or (len(renamed) == 1 and (tmux or cwd)):
            hits = renamed
        elif renamed:
            live_sids = {i.get('sessionId') for _, i, _ in renamed}
            rows = [f"  live as {i.get('name')!r}   {pick[0]} {str(i.get('tmux') or '?').split(':')[0]}   folder {i.get('cwd')}   session {str(i.get('sessionId'))[:8]}" for _, i, _ in renamed]
            rows += [f"  closed   session {s[:8]}   Tower: {tower[s].get('title') or '?'}" for s in sorted(sids - live_sids)]
            fail(3, f'{name} was the name of {len(sids)} sessions, {len(renamed)} of them live under another name now: nothing typed. Name the live one by its name now (or this name with its {pick[0]}); a closed one is reopened from the Tower:\n' + '\n'.join(rows))
        else:
            hits = []
    if len(hits) > 1:
        tower = known()
        rows = [f"  {pick[0]} {str(i.get('tmux') or '?').split(':')[0]}   folder {i.get('cwd')}   pid {p}   session {str(i.get('sessionId') or '?')[:8]}   Tower: {(tower.get(i.get('sessionId')) or {}).get('title') or '?'}" for p, i, _ in hits]
        fail(3, f'several live sessions are called {name} ({len(hits)}): nothing typed. Name one with {pick[0]} (or {pick[1]}):\n' + '\n'.join(rows))
    return hits[0] if hits else None

def live_session(name, tmux=None, cwd=None, aliases_ok=True, pick=('--tmux', '--cwd')):
    hit = resolve(name, tmux, cwd, aliases_ok, pick)
    return hit[:2] if hit else None
KNOWN = os.getenv('TOWER_KNOWN_JSON', os.path.expanduser('~/tower-of-agents/tower/state/known.json'))
PROJECTS = os.getenv('CLAUDE_PROJECTS_DIR', os.path.expanduser('~/.claude/projects'))
SPAWN = os.getenv('SECRETARY_SPAWN', os.path.expanduser('~/tower-of-agents/tower/bin/spawn-session'))
RESUME_WAIT_S = float(os.getenv('SECRETARY_RESUME_WAIT_S', '90'))

def closed_session(name):
    try:
        known = json.load(open(KNOWN))
    except (OSError, ValueError):
        return None
    best = None
    live = {i.get('sessionId') for _, i in live_sessions()}
    for sid, v in known.items():
        if (v or {}).get('name') != name or not re.fullmatch('[0-9a-f-]{36}', sid) or sid in live:
            continue
        for path in glob.glob(os.path.join(PROJECTS, '*', sid + '.jsonl')):
            m = os.path.getmtime(path)
            if best is None or m > best[2]:
                best = (sid, path, m)
    if not best:
        return None
    cwd = None
    with open(best[1], errors='ignore') as f:
        for _, line in zip(range(200), f):
            try:
                cwd = json.loads(line).get('cwd')
            except ValueError:
                continue
            if cwd:
                break
    if not cwd or not os.path.isdir(cwd):
        return None
    return (best[0], cwd, best[2])

def resume_session(name, sid, cwd):
    names = '--name %s' % shlex.quote(name) + ''
    cmd = 'cd %s && claude --resume %s %s --effort xhigh --dangerously-skip-permissions' % (shlex.quote(cwd), sid, names)
    r = subprocess.run([SPAWN, '--windowless', '--title', name, cmd], capture_output=True, text=True, timeout=90)
    m = re.search('tmux=(\\S+)', r.stdout)
    if not m or m.group(1) == 'none':
        fail(3, f'could not reopen {name}: {(r.stdout + r.stderr).strip()[-160:]}')
    pane = subprocess.run(vt.TOWER_TMUX + ['list-panes', '-t', '=' + m.group(1), '-F', '#{pane_id}'], capture_output=True, text=True, timeout=5).stdout.split()
    log(f'{name} reopened (session {sid}, tmux {m.group(1)})')
    renamed = False
    deadline = time.time() + RESUME_WAIT_S
    while time.time() < deadline:
        found = next(((p, i) for p, i in live_sessions() if i.get('sessionId') == sid), None) or live_session(name)
        ready = bool(pane) and vt.claude_screen_has_prompt(pane_screen(pane[0]))
        own = bool(found) and found[1].get('name') == name
        if found and ready and (own or renamed):
            return found
        if ready and (not own) and (not renamed):
            subprocess.run(vt.TOWER_TMUX + ['send-keys', '-t', pane[0], '-l', '/rename ' + name], timeout=5)
            time.sleep(0.4)
            subprocess.run(vt.TOWER_TMUX + ['send-keys', '-t', pane[0], 'Enter'], timeout=5)
            renamed = True
        time.sleep(1)
    fail(3, f'{name} was reopened but did not show its prompt within {RESUME_WAIT_S:.0f} s: nothing typed')

def tty_of(pid):
    try:
        tty = subprocess.check_output(['ps', '-o', 'tty=', '-p', str(pid)], text=True).strip()
    except (OSError, subprocess.CalledProcessError):
        return ''
    return '' if not tty or tty.startswith('?') else '/dev/' + tty

def tower_pane(tty):
    try:
        out = subprocess.run(vt.TOWER_TMUX + ['list-panes', '-a', '-F', '#{pane_tty} #{pane_id}'], capture_output=True, text=True, timeout=3).stdout
    except Exception:
        return None
    return next((p[1] for p in (line.split() for line in out.splitlines()) if len(p) == 2 and p[0] == tty), None)

def pane_screen(pane):
    r = subprocess.run(vt.TOWER_TMUX + ['capture-pane', '-p', '-t', pane], capture_output=True, text=True, timeout=5)
    return r.stdout if r.returncode == 0 else ''

def pane_runs_claude(tty):
    try:
        ps = subprocess.check_output(['ps', '-t', os.path.basename(tty), '-o', 'stat=,comm='], text=True)
    except (OSError, subprocess.CalledProcessError):
        return False
    return vt.tty_foreground_is_claude(ps)

def transcript_of(pid):
    try:
        sid = json.load(open(os.path.join(SESSIONS, f'{pid}.json'))).get('sessionId')
    except (OSError, ValueError):
        return None
    hits = glob.glob(os.path.join(os.path.expanduser('~/.claude/projects'), '*', f'{sid}.jsonl')) if sid else []
    return hits[0] if hits else None

def deliver_through_tmux(text, pane, transcript):
    try:
        return vt.deliver_to_tmux_pane(text, pane, log, transcript)
    except RuntimeError as e:
        log(str(e))
        return False

def iterm_session_for_tty(tty):
    script = f'\ntell application "iTerm2"\n    repeat with w in windows\n        repeat with t in tabs of w\n            repeat with s in sessions of t\n                if (tty of s as text) is "{tty}" then return (unique id of s as text)\n            end repeat\n        end repeat\n    end repeat\nend tell\nreturn ""'
    r = subprocess.run(['osascript', '-e', script], capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else ''

def remote_session(name):
    return None

def open_target_info(name, resume=False, tmux=None, cwd=None):
    found = live_session(name, tmux, cwd)
    if not found and (tmux or cwd):
        fail(3, f"no live session called {name} {('in tmux ' + tmux if tmux else 'in ' + cwd)}: nothing typed")
    if not found:
        closed = closed_session(name)
        if not closed:
            fail(3, f'no live session called {name}, and no past one either')
        sid, cwd, used = closed
        if not resume:
            fail(5, f'{name} is closed (session {sid}, folder {cwd}, last used {datetime.datetime.fromtimestamp(used):%Y-%m-%d %H:%M}): add --resume to reopen it and deliver')
        found = resume_session(name, sid, cwd)
    pid, info = found
    if os.path.realpath(info.get('cwd', '')) == os.path.join(ROOT, 'secretary'):
        fail(3, f'{name} is the secretary')
    tty = tty_of(pid)
    pane = tower_pane(tty) if tty else None
    iterm = '' if pane or not tty else iterm_session_for_tty(tty)
    if not pane and (not iterm):
        fail(3, f'{name} has no iTerm window this script can type into')
    if not (pane_runs_claude(tty) if pane else vt.iterm_session_runs_claude(iterm)):
        fail(3, f'the window of {name} is not running Claude in the foreground')
    ready = (lambda: vt.claude_screen_has_prompt(pane_screen(pane))) if pane else lambda: vt.claude_input_ready(iterm)
    deadline = time.time() + PROMPT_WAIT_S
    while not ready():
        if time.time() > deadline:
            fail(3, f'the window of {name} shows no input prompt (a dialog is open) for {PROMPT_WAIT_S:.0f} s: nothing typed')
        time.sleep(1)
    return (pid, pane, iterm, info)

def type_into(message, pid, pane, iterm):
    return deliver_through_tmux(message, pane, transcript_of(pid)) if pane else vt.deliver_to_claude_session(message, iterm, lambda m: log(m))
