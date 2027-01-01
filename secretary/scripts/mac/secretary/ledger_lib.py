"""Attention ledger shared by the hooks"""
import glob
import json
import os
import re
import time
LEDGER_DIR = os.path.expanduser('~/tower-of-agents/secretary/runtime/secretary/ledger')
ATTENTION_PATTERNS = re.compile('\\?\\s*$|\\b(let me know|tell me|your call|should i|do you want|would you like|can you confirm|waiting for you|need(s)? (your|a) (decision|answer|input|go-ahead)|please (confirm|decide|choose|review)|which (one|option)|say (yes|the word))\\b', re.I)
SECRETARY_RUNTIME = os.getenv('SECRETARY_RUNTIME', os.path.expanduser('~/tower-of-agents/secretary/runtime/secretary'))
SECRETARY_DIR = os.getenv('SECRETARY_DIR', os.path.expanduser('~/tower-of-agents/secretary/secretary'))
if os.getenv('SECRETARY_RUNTIME'):
    LEDGER_DIR = os.path.join(SECRETARY_RUNTIME, 'ledger')
PING_PREFIX = 'banana (automatic keep-warm ping'
PING_DIR = os.path.join(SECRETARY_RUNTIME, 'pings')
PING_MARK_MAX_S = 900

def is_ping_prompt(prompt):
    return (prompt or '').lstrip().lower().startswith(PING_PREFIX)

def _ping_mark_path(session_id):
    return os.path.join(PING_DIR, re.sub('[^A-Za-z0-9_-]', '_', session_id or 'unknown'))

def ping_mark(session_id):
    os.makedirs(PING_DIR, exist_ok=True)
    with open(_ping_mark_path(session_id), 'w') as f:
        f.write(str(time.time()))

def is_ping_answer(msg):
    m = re.sub('[^a-z]', '', (msg or '').lower())
    return m == 'coconut'

def ping_take(session_id, msg):
    path = _ping_mark_path(session_id)
    try:
        fresh = time.time() - os.stat(path).st_mtime < PING_MARK_MAX_S
        os.remove(path)
    except OSError:
        return False
    return fresh and is_ping_answer(msg)

def is_secretary(cwd, session_id=''):
    if os.path.realpath((cwd or '').rstrip('/') or '/') == os.path.realpath(SECRETARY_DIR):
        return True
    try:
        known = open(os.path.join(SECRETARY_RUNTIME, 'secretary_claude_session')).read().strip()
    except OSError:
        known = ''
    return bool(known) and known == session_id

def own_target():
    pane, tmux = (os.getenv('TMUX_PANE', ''), os.getenv('TMUX', ''))
    if pane and '/' + os.getenv('TOWER_TMUX_SOCKET', 'tower-of-agents') + ',' in tmux:
        return 'tmux:' + pane
    v = os.getenv('ITERM_SESSION_ID', '')
    return v.split(':')[-1] if v else ''

def secretary_retired(target=None, now=None):
    import time
    target = own_target() if target is None else target
    now = time.time() if now is None else now
    try:
        for line in open(os.path.join(SECRETARY_RUNTIME, 'retired_secretaries')):
            t, _, who = line.rstrip('\n').partition('\t')
            if target and who == target and (now - float(t) < 3600):
                return True
    except (OSError, ValueError):
        pass
    return False

def register_secretary_window(scripts_dir, session_id):
    import subprocess
    if not (os.getenv('ITERM_SESSION_ID') or os.getenv('TMUX_PANE')):
        return
    subprocess.run([os.path.join(scripts_dir, 'register_secretary.sh'), '--quiet', '--claude-session', session_id], check=False, capture_output=True, timeout=10)

def project_name(cwd):
    base = os.path.basename((cwd or '').rstrip('/')) or 'an agent'
    if base == 'tower-of-agents/secretary':
        return 'the secretary'
    if base == 'secretary':
        return 'the secretary'
    return base.replace('-', ' ').replace('_', ' ')

def spoken_text(msg, limit=70):
    m = re.search('(?ms)^\\**Spoken:?\\**\\s*(.+?)(?=^\\**Notify:|\\Z)', msg or '')
    if m:
        return re.sub('\\s*\\n\\s*', ' ', m.group(1)).strip()
    plain = re.sub('```.*?```', ' ', msg or '', flags=re.S)
    plain = re.sub('[`*_#>|]', '', plain)
    plain = re.sub('\\[([^\\]]+)\\]\\([^)]*\\)', '\\1', plain)
    words = re.sub('\\s+', ' ', plain).strip().split()
    return ' '.join(words[:limit]) + (' ... more on screen.' if len(words) > limit else '')

def needs_attention(msg):
    text = (msg or '').strip()
    if not text:
        return False
    tail = ' '.join(text.split()[-60:])
    return bool(ATTENTION_PATTERNS.search(tail))

def _path(session_id):
    safe = re.sub('[^A-Za-z0-9_-]', '_', session_id or 'unknown')[:80]
    return os.path.join(LEDGER_DIR, safe + '.json')

def load(session_id):
    try:
        return json.load(open(_path(session_id)))
    except Exception:
        return {}

def write(session_id, **fields):
    os.makedirs(LEDGER_DIR, exist_ok=True)
    entry = load(session_id)
    entry.update(fields)
    entry['session_id'] = session_id
    entry['updated'] = time.time()
    tmp = _path(session_id) + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(entry, f, indent=1)
    os.replace(tmp, _path(session_id))
    return entry

def entries(max_age_hours=24):
    out = []
    cutoff = time.time() - max_age_hours * 3600
    for p in glob.glob(os.path.join(LEDGER_DIR, '*.json')):
        try:
            e = json.load(open(p))
        except Exception:
            continue
        if e.get('updated', 0) >= cutoff:
            out.append(e)
    out.sort(key=lambda e: (not e.get('needs_attention'), -e.get('updated', 0)))
    return out

def age_text(ts):
    s = int(time.time() - ts)
    if s < 90:
        return 'just now'
    if s < 3600:
        return f'{s // 60} minutes ago'
    if s < 86400:
        return f'{s // 3600} hours ago'
    return f'{s // 86400} days ago'
OVERRIDES_PATH = os.path.expanduser('~/tower-of-agents/secretary/secretary/notify_overrides.json')
PROBLEM_PATTERNS = re.compile('\\b(failed|failure|error|crash|cannot|can.t|couldn.t|blocked|broken|security|vulnerab|leak|data loss|lost)\\b', re.I)
NOTIFY_MARKER = re.compile('(?m)^\\**Notify( the user)?:?\\**\\s*(.+)$', re.I)

def policy_for(project):
    try:
        table = json.load(open(OVERRIDES_PATH)).get('projects', {})
    except Exception:
        table = {}
    return table.get(project, 'secretary-decides')

def classify(msg):
    if NOTIFY_MARKER.search(msg or ''):
        return 'asked to notify'
    if needs_attention(msg):
        return 'waiting on the user'
    if PROBLEM_PATTERNS.search(spoken_text(msg, 120)):
        return 'possible problem'
    return ''

def forward_to_secretary(scripts_dir, project, session_id, reason, text):
    import subprocess
    reports = os.path.join(SECRETARY_RUNTIME, 'reports')
    os.makedirs(reports, exist_ok=True)
    path = os.path.join(reports, '%s-%d.txt' % (session_id[:8], int(time.time())))
    with open(path, 'w') as f:
        f.write(text + '\n')

    def written_at(p):
        try:
            return os.path.getmtime(p)
        except OSError:
            return 0
    for old_report in sorted(glob.glob(os.path.join(reports, '*.txt')), key=written_at)[:-200]:
        if old_report != path:
            try:
                os.remove(old_report)
            except OSError:
                pass
    body = '[Agent report] project: %s | session: %s | why: %s | words: %d | full text: %s\n%s\n(Decide: if the user should hear this, run inbox_post.sh --from "%s" < that file, or with the spoken text; otherwise stay silent. The ledger already has it.)' % (project, session_id[:8], reason, len(text.split()), path, text, project)
    if os.getenv('SECRETARY_FORWARD_DRY_RUN') == '1':
        print(body)
        return True
    env = dict(os.environ, ASK_SECRETARY_QUIET='1', ASK_SECRETARY_WAIT_FOR_DRAFT='1')
    r = subprocess.run([os.path.join(scripts_dir, 'ask_secretary.sh'), body], capture_output=True, text=True, env=env)
    return r.returncode == 0
