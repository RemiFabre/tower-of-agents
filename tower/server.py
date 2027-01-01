#!/usr/bin/env python3
"""Session Tower"""
import base64
import fnmatch
import glob
import hashlib
import hmac
import html
import json
import mimetypes
import os
import queue
import re
import select
import shlex
import socket
import subprocess
import threading
import time
import unicodedata
import datetime as dt
import fcntl
from urllib.parse import unquote, parse_qs, urlsplit, quote
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
for _d in ('/usr/bin', '/bin', '/usr/sbin', '/sbin'):
    if _d not in os.environ.get('PATH', '').split(':'):
        os.environ['PATH'] = os.environ.get('PATH', '') + ':' + _d
HOME = os.path.expanduser('~')
HERE = os.path.dirname(os.path.abspath(__file__))
SESSIONS_DIR = HOME + '/.claude/sessions'
PROJECTS_DIR = HOME + '/.claude/projects'
SECRETARY = HOME + '/tower-of-agents/secretary/runtime/secretary'
STATE_DIR = HERE + '/state'
SEEN_FILE = STATE_DIR + '/seen.json'
TITLES_FILE = STATE_DIR + '/titles.json'
NAMER = os.environ.get('TOWER_NAMER', '1') != '0' and (not os.path.exists(STATE_DIR + '/namer.off'))
PORT = int(os.environ.get('TOWER_PORT', '7788'))
YABAI = next((p for p in ('/opt/homebrew/bin/yabai', '/usr/local/bin/yabai') if os.path.exists(p)), 'yabai')
PRICES = [('claude-fable-5-2', 8, 0.025), ('claude-fable-5-1', 10, 0.025), ('claude-fable-5', 10, 0.1), ('claude-opus-5-5', 4, 0.05), ('claude-opus', 5, 0.1), ('claude-sonnet-5-5', 2, 0.05), ('claude-sonnet-5', 2, 0.1), ('claude-sonnet', 3, 0.1), ('claude-haiku-5-5', 0.1, 0.1), ('claude-haiku', 1, 0.1)]
W1H = 2.0
PING_PREFIX = 'banana (automatic keep-warm ping'

def user_words(text, kind=None, meta=False):
    t = (text or '').lstrip()
    if not t or meta or t.startswith(PING_PREFIX):
        return False
    if t.startswith('[Dictated by the user'):
        return True
    if t.startswith('<'):
        return t.startswith('<cross-session-message') and '[Voice via secretary]' in t[:800]
    if t.startswith('[From the secretary]') or t.startswith('[Agent report]') or ', not from the user]' in t.split('\n', 1)[0][:120]:
        return False
    return kind in ('human', 'queued', None)
TTL_1H, TTL_5M = (3600, 300)
ROTATION_SAMPLES = [{'name': 'sample cold', 'date': 'sample', 'kind': 'cold', 'role': 'sample', 'note_usd': 0.0, 'onboard_usd': 0.76, 'base': 10, 'fresh_context': 55000}, {'name': 'sample warm', 'date': 'sample', 'kind': 'warm', 'role': 'sample', 'note_usd': 0.67, 'onboard_usd': 1.44, 'base': 10, 'fresh_context': 90000}]
SAFETY = 2.0
PAYBACK_DAYS = 1.0
WORK_DAY_H = 10
DEFAULT_CALLS_PER_DAY = 120
GRAVITY_MAX = 700000

def rotation_model(kind, role=None):
    own = [x for x in ROTATION_SAMPLES if x['role'] == role]
    ss = [x for x in own if x['kind'] == kind] or own or [x for x in ROTATION_SAMPLES if x['kind'] == kind] or ROTATION_SAMPLES
    onboard = sum(((x['note_usd'] + x['onboard_usd']) / (W1H * x['base']) * 1000000.0 for x in ss)) / len(ss)
    return (onboard, sum((x['fresh_context'] for x in ss)) / len(ss), len(ss), bool(own))

def rhythm(tr, now):
    days = {d: v for d, v in (tr.days if tr else {}).items() if v[2] > now - 7 * 86400}
    if not days:
        return (DEFAULT_CALLS_PER_DAY, 1.0, False)
    today = time.strftime('%Y-%m-%d', time.localtime(now))
    calls = []
    for d, (n, cold, first) in days.items():
        grow = min(4.0, max(1.0, WORK_DAY_H * 3600 / max(1.0, now - first))) if d == today else 1.0
        calls.append(n * grow)
    return (sum(calls) / len(calls), max(1.0, sum((v[1] for v in days.values())) / len(days)), True)

def rotation(ctx, warm, base, rd, calls_day, cold_day, role=None):
    on_cold, fresh_cold, _, _ = rotation_model('cold', role)
    on_warm, fresh_warm, n, own = rotation_model('warm', role)
    ls = limit_share()
    read_w = ls['read_w'] if ls else rd
    per_token_day = read_w * calls_day + W1H * cold_day
    usd_token_day = (rd * calls_day + W1H * cold_day) * base / 1000000.0
    cold_tick = on_cold * SAFETY
    warm_tick = max(cold_tick, fresh_warm + on_warm * W1H / (per_token_day * PAYBACK_DAYS))
    onboard_usd = (on_warm if warm else on_cold) * W1H * base / 1000000.0
    saving_day = max(0.0, ctx - fresh_warm) * per_token_day
    return {'cold_tick': cold_tick, 'warm_tick': warm_tick, 'onboard_usd': onboard_usd, 'stay_per_day': ctx * usd_token_day, 'fresh_saves': ctx * W1H * base / 1000000.0 - on_cold * W1H * base / 1000000.0, 'night_saves': ctx * W1H * base / 1000000.0 - on_warm * W1H * base / 1000000.0, 'payback_days': on_warm * W1H / saving_day if saving_day > 0 else None, 'fresh_usd': on_cold * W1H * base / 1000000.0, 'calls_per_day': calls_day, 'cold_per_day': cold_day, 'own_samples': own, 'samples': n}
CLOSE_IDLE_S, CLOSE_COST = (24 * 3600, 1.0)

def price(model):
    for prefix, base, rd in PRICES:
        if (model or '').startswith(prefix):
            return (base, rd)
    return (5, 0.1)

def parse_ts(s):
    try:
        return dt.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()
    except Exception:
        return None

def run(cmd, timeout=6):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:
        return ''
LP_WRITE = re.compile('\\s(publish|kit|set|update|batch|str-replace|needs|state|delete|import-db)\\b|\\ssection\\s.*--(html|remove)\\b')

def page_write(name, inp):
    inp = inp if isinstance(inp, dict) else {}
    if name == 'Artifact':
        return (inp.get('action') or 'publish') == 'publish'
    if name == 'ArtifactData':
        return inp.get('action') in ('set', 'update', 'str_replace', 'delete', 'batch')
    if name == 'Bash':
        cmd = str(inp.get('command') or '')
        return 'lp.mjs' in cmd and bool(LP_WRITE.search(cmd)) or '/api/page/unread' in cmd
    n = str(name or '').lower()
    return n.startswith('mcp__') and ('artifact' in n and any((w in n for w in ('publish', 'edit', 'update'))) or ('claude_docs' in n and n.rsplit('__', 1)[-1] in ('batch', 'update', 'create')))

class Transcript:
    MARKERS = ('"queued_command"', '"turn_duration"', '"assistant"', '"ai-title"', '"custom-title"', '"last-prompt"', '"away_summary"', '"type":"user"', '"cost-state"', '"compact_boundary"')
    MCP_PUBLISH = re.compile('^mcp__.*artifact.*__(publish|edit|copy|create|update|write|replace|save)[a-z_]*$', re.I)

    def __init__(self, path):
        self.path, self.offset = (path, 0)
        self.title = self.last_prompt = self.away = self.model = None
        self.text = self.text_ts = self.tool = None
        self.usage = self.call_ts = self.first_ts = self.user_ts = None
        self.user_ts = None
        self.saw_1h = False
        self.calls = self.turns = 0
        self.cwd = self.first_prompt = self.cost = None
        self.last_mid = None
        self.in_ping = False
        self.turn_news = False
        self.news_ts = None
        self.news_ends = []
        self.turn_user = None
        self.turn_quick = False
        self.limit_stop = None
        self.turn_paged = False
        self.unpaged = None
        self.real_call_ts = None
        self.warm_returns = []
        self.ping_calls = []
        self.days = {}
        self.cold_wakes = 0
        self.artifacts = {}
        self.page_labels = {}
        self.page_descs = {}
        self.mcp_pages = {}
        self.subs = SubPages(self)
    BLOCK = 16 << 20

    def refresh(self):
        try:
            size = os.path.getsize(self.path)
        except OSError:
            return
        if size < self.offset:
            self.__init__(self.path)
        self.subs.refresh()
        if size == self.offset:
            return
        with open(self.path, 'rb') as f:
            block = self.BLOCK
            while self.offset < size:
                f.seek(self.offset)
                chunk = f.read(min(block, size - self.offset))
                end = chunk.rfind(b'\n')
                if end < 0:
                    if len(chunk) < block:
                        return
                    block *= 2
                    continue
                self.offset += end + 1
                for raw in chunk[:end].split(b'\n'):
                    line = raw.decode('utf-8', 'ignore')
                    if not any((m in line[:4000] or m in line[-600:] for m in self.MARKERS)):
                        continue
                    try:
                        d = json.loads(line)
                    except Exception:
                        continue
                    self.ingest(d)

    def artifact(self, r, ts, label=None, desc=None):
        if r.get('opened') or not (r.get('artifact_id') or r.get('created_from_type')) or (not ts):
            return
        url = r['url']
        a = self.artifacts.setdefault(url, {'url': url, 'title': None, 'n': 0, 'kind': 'updated' if r.get('updated') else 'created', 'imp_ts': 0})
        a['title'] = r.get('title') or a['title'] or os.path.splitext(os.path.basename(r.get('path') or ''))[0] or None
        asked = news_label(label)
        quiet = bool(label and QUIET_LABEL.match(label)) or (ts >= NEWS_RULE_SINCE and (not asked))
        if quiet and a['n'] > 0:
            a['touched'] = max(ts, a.get('touched') or 0)
            a['path'] = r.get('path') or a.get('path')
            return
        a['ts'], a['n'] = (max(ts, a.get('ts') or 0), a['n'] + 1)
        if a['n'] == 1:
            a['born'] = ts
        if ts - a['born'] <= MOVED_FOR:
            a['born_last'] = ts
        else:
            a['later'] = ts
            if label and IMPORTANT_LABEL.match(label):
                a['later_imp'] = ts
        a['label'] = NEW_LABEL.sub('', IMPORTANT_LABEL.sub('', label or '')).strip() or None
        a['path'] = r.get('path') or a.get('path')
        a['desc'] = desc or a.get('desc')
        if a['label'] and a['label'] not in a.setdefault('labels', []):
            a['labels'] = (a['labels'] + [a['label']])[-12:]
        if label and IMPORTANT_LABEL.match(label):
            a['imp_ts'], a['imp_label'] = (ts, a['label'])
        if a['n'] > 1:
            a['kind'] = 'updated'

    def page_call(self, b):
        name, inp = (b.get('name') or '', b.get('input') or {})
        mcp = bool(self.MCP_PUBLISH.match(name))
        if mcp:
            self.mcp_pages[b.get('id')] = mcp_page_file(inp, self.cwd)
        if name == 'Artifact' or mcp:
            if isinstance(inp.get('label'), str):
                self.page_labels[b.get('id')] = inp['label'][:80]
            if isinstance(inp.get('description'), str):
                self.page_descs[b.get('id')] = inp['description'][:300]

    def page_result(self, d):
        r = d.get('toolUseResult')
        if not isinstance(r, (dict, list)):
            return
        c = (d.get('message') or {}).get('content')
        tid = next((b.get('tool_use_id') for b in c if isinstance(b, dict) and b.get('type') == 'tool_result'), None) if isinstance(c, list) else None
        if isinstance(r, dict):
            if str(r.get('url') or '').startswith('https://claude.ai/'):
                self.artifact(r, parse_ts(d.get('timestamp', '')), self.page_labels.pop(tid, None), self.page_descs.pop(tid, None))
        elif tid in self.mcp_pages:
            path, page = (self.mcp_pages.pop(tid), mcp_page(r))
            if page:
                page['path'] = path
                self.artifact(page, parse_ts(d.get('timestamp', '')), self.page_labels.pop(tid, None), self.page_descs.pop(tid, None))

    def ingest(self, d):
        t = d.get('type')
        if not self.cwd and d.get('cwd'):
            self.cwd = d['cwd']
        if t == 'user':
            self.page_result(d)
        if t == 'cost-state':
            try:
                self.cost = float(d.get('totalCostUSD'))
            except (TypeError, ValueError):
                pass
        elif t == 'ai-title':
            self.title = d.get('aiTitle') or self.title
        elif t == 'custom-title':
            self.title = d.get('customTitle') or d.get('title') or self.title
        elif t == 'last-prompt':
            self.last_prompt = d.get('lastPrompt') or self.last_prompt
        elif t == 'system' and d.get('subtype') == 'turn_duration' and (not d.get('isSidechain')):
            self.turns += 1
            end = parse_ts(d.get('timestamp', ''))
            if self.turn_paged:
                self.unpaged = None
            elif self.turn_user and end and (not self.turn_quick):
                self.unpaged = (self.turn_user, end)
            self.turn_user, self.turn_paged, self.turn_quick = (None, False, False)
            if self.turn_news:
                self.news_ts = parse_ts(d.get('timestamp', '')) or self.news_ts
                if self.news_ts and (not self.news_ends or self.news_ends[-1] != self.news_ts):
                    self.news_ends = (self.news_ends + [self.news_ts])[-400:]
            self.turn_news = False
        elif t == 'system' and d.get('subtype') == 'away_summary':
            self.away = d.get('content')
        elif t == 'system' and d.get('subtype') == 'compact_boundary' and (not d.get('isSidechain')):
            post = (d.get('compactMetadata') or {}).get('postTokens')
            self.usage = {'input_tokens': post} if post else {}
        elif t == 'user' and (not d.get('isSidechain')) and (not d.get('isCompactSummary')):
            origin = d.get('origin') or {}
            c = (d.get('message') or {}).get('content')
            is_text = isinstance(c, str) or (isinstance(c, list) and any((b.get('type') == 'text' for b in c if isinstance(b, dict))))
            if is_text:
                first = c if isinstance(c, str) else next((b.get('text', '') for b in c if isinstance(b, dict) and b.get('type') == 'text'), '')
                self.in_ping = first.lstrip().startswith(PING_PREFIX)
                if self.in_ping:
                    return
            kind = origin.get('kind')
            if kind in ('task-notification', 'auto-continuation'):
                self.turn_news = True
            if kind == 'human' or (kind == 'peer' and '[Voice' in (origin.get('body') or (c if isinstance(c, str) else ''))[:400]) or (kind is None and is_text and (not d.get('isMeta'))):
                self.turn_news = True
                self.user_ts = parse_ts(d.get('timestamp', '')) or self.user_ts
                if user_words(origin.get('body') or first, kind, d.get('isMeta')):
                    self.user_ts = parse_ts(d.get('timestamp', '')) or self.user_ts
                    self.turn_user = self.turn_user or self.user_ts
                    self.turn_quick = self.turn_quick or bool(QUICK_ANSWER_RE.search(origin.get('body') or first or ''))
                if not self.first_prompt:
                    body = origin.get('body') or (c if isinstance(c, str) else next((b.get('text', '') for b in c if isinstance(b, dict) and b.get('type') == 'text'), ''))
                    self.first_prompt = body.strip()[:300] or None
        elif t == 'attachment' and (d.get('attachment') or {}).get('type') == 'queued_command':
            prompt = str((d.get('attachment') or {}).get('prompt') or '')
            if 'cross-session-message' not in prompt[:200] or '[Voice' in prompt[:600]:
                self.turn_news = True
                self.user_ts = parse_ts(d.get('timestamp', '')) or self.user_ts
            if user_words(prompt, 'queued'):
                self.user_ts = parse_ts(d.get('timestamp', '')) or self.user_ts
                self.turn_user = self.turn_user or self.user_ts
                self.turn_quick = self.turn_quick or bool(QUICK_ANSWER_RE.search(prompt))
        elif t == 'assistant' and (not d.get('isSidechain')):
            m = d.get('message') or {}
            ts = parse_ts(d.get('timestamp', ''))
            if m.get('model') == '<synthetic>' and ts:
                txt = ' '.join((b.get('text', '') for b in m.get('content') or [] if isinstance(b, dict)))
                if 'hit your' in txt and 'limit' in txt:
                    self.limit_stop = ts
            if m.get('model') == '<synthetic>' or not ts:
                return
            self.limit_stop = None
            if not self.turn_paged and any((isinstance(b, dict) and b.get('type') == 'tool_use' and page_write(b.get('name'), b.get('input')) for b in m.get('content') or [])):
                self.turn_paged = True
            self.first_ts = self.first_ts or ts
            u = m.get('usage') or {}
            if u:
                day = self.days.setdefault(time.strftime('%Y-%m-%d', time.localtime(ts)), [0, 0, ts])
                if self.call_ts and ts - self.call_ts > (TTL_1H if self.saw_1h else TTL_5M):
                    self.cold_wakes += 1
                    day[1] += 1
                self.usage, self.call_ts, self.model = (u, ts, m.get('model'))
                if not self.in_ping and m.get('id') != self.last_mid and self.ping_calls and self.real_call_ts and (self.ping_calls[-1][0] > self.real_call_ts) and (ts - self.real_call_ts > TTL_1H) and (ts - self.ping_calls[-1][0] < TTL_1H):
                    self.warm_returns.append((ts, sum((u.get(k) or 0 for k in ('input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens')))))
                if self.in_ping:
                    if m.get('id') != self.last_mid:
                        self.ping_calls = (self.ping_calls + [(ts, u.get('cache_read_input_tokens') or 0, u.get('cache_creation_input_tokens') or 0)])[-50:]
                else:
                    self.real_call_ts = ts
                if m.get('id') != self.last_mid:
                    self.calls += 1
                    if not self.in_ping:
                        day[0] += 1
                self.last_mid = m.get('id')
                if (u.get('cache_creation') or {}).get('ephemeral_1h_input_tokens'):
                    self.saw_1h = True
            for b in m.get('content') or []:
                if not isinstance(b, dict):
                    continue
                if self.in_ping:
                    continue
                if b.get('type') == 'text' and b.get('text', '').strip():
                    self.text, self.text_ts, self.tool = (b['text'], ts, None)
                elif b.get('type') == 'tool_use':
                    inp = b.get('input') or {}
                    self.page_call(b)
                    detail = inp.get('description') or inp.get('file_path') or inp.get('pattern') or inp.get('skill') or ''
                    self.tool = (b.get('name', 'tool') + (': ' + str(detail) if detail else ''))[:140]

class SubPages:

    def __init__(self, owner):
        self.owner, self.offsets = (owner, {})

    def refresh(self):
        base = self.owner.path[:-6] + '/subagents'
        try:
            names = os.listdir(base)
        except OSError:
            return
        for n in sorted(names):
            if not n.endswith('.jsonl'):
                continue
            p = base + '/' + n
            try:
                size = os.path.getsize(p)
            except OSError:
                continue
            off = self.offsets.get(p, 0)
            if size < off:
                off = 0
            if size == off:
                continue
            with open(p, 'rb') as f:
                block = Transcript.BLOCK
                while off < size:
                    f.seek(off)
                    chunk = f.read(min(block, size - off))
                    end = chunk.rfind(b'\n')
                    if end < 0:
                        if len(chunk) < block:
                            break
                        block *= 2
                        continue
                    off += end + 1
                    for raw in artifact_lines(chunk[:end + 1]):
                        try:
                            d = json.loads(raw)
                        except Exception:
                            continue
                        if d.get('type') == 'assistant':
                            for b in (d.get('message') or {}).get('content') or []:
                                if isinstance(b, dict) and b.get('type') == 'tool_use':
                                    self.owner.page_call(b)
                        elif d.get('type') == 'user':
                            self.owner.page_result(d)
            self.offsets[p] = off

def artifact_lines(data):
    i = 0
    while True:
        k = data.find(b'rtifact', i)
        if k < 0:
            return
        e = data.find(b'\n', k)
        if e < 0:
            return
        yield data[data.rfind(b'\n', 0, k) + 1:e]
        i = e + 1

def mcp_page(result):
    for blk in result:
        text = blk.get('text') if isinstance(blk, dict) else None
        if not isinstance(text, str) or not text.lstrip().startswith('{'):
            continue
        try:
            j = json.loads(text)
        except Exception:
            continue
        url = str(j.get('url') or '') if isinstance(j, dict) else ''
        if PAGE_URL.match(url):
            return {'url': url, 'artifact_id': j.get('slug') or url, 'title': j.get('title'), 'updated': bool(j.get('appliedOver')) or (j.get('seq') or 1) > 1}
    return None

def mcp_page_file(inp, cwd):
    files = [f for f in inp.get('files') or [] if isinstance(f, dict) and isinstance(f.get('path'), str)] if isinstance(inp.get('files'), list) else []
    page = next((f['path'] for f in files if (f.get('as') or f['path']).endswith('index.html')), None) or next((f['path'] for f in files if f['path'].endswith('.html')), None) or inp.get('file_path')
    if not isinstance(page, str):
        return None
    return page if os.path.isabs(page) or not cwd else os.path.join(cwd, page)
TRANSCRIPTS = {}
MOVED_FOR = 30 * 60

def transcript_for(sid, cwd, base=None):
    tr = TRANSCRIPTS.get(sid)
    if tr is None:
        base = base or PROJECTS_DIR
        path = '%s/%s/%s.jsonl' % (base, re.sub('[^A-Za-z0-9]', '-', cwd), sid)
        if not os.path.exists(path):
            hits = glob.glob('%s/*/%s.jsonl' % (base, sid))
            if not hits:
                return None
            path = hits[0]
        tr = TRANSCRIPTS[sid] = Transcript(path)
    tr.refresh()
    return tr
ITERM_SCRIPT = 'if application "iTerm2" is not running then return ""\ntell application "iTerm2"\nset out to ""\nrepeat with w in windows\nset cur to ""\ntry\nset cur to unique id of current session of w\nend try\nrepeat with t in tabs of w\nrepeat with s in sessions of t\nset out to out & (id of w) & "|" & (tty of s) & "|" & (unique id of s) & "|" & ((unique id of s) is cur) & "|" & (name of s) & linefeed\nend repeat\nend repeat\nend repeat\nreturn out\nend tell'
_iterm = {'at': 0, 'map': {}}

def iterm_map(max_age=12):
    if time.time() - _iterm['at'] > max_age:
        if max_age > 0 and _iterm['map']:
            if not _iterm_busy.locked():
                threading.Thread(target=_iterm_refresh, daemon=True).start()
            return _iterm['map']
        _iterm_refresh()
    return _iterm['map']
_iterm_busy = threading.Lock()

def _iterm_refresh():
    with _iterm_busy:
        m = {}
        for line in run(['osascript', '-e', ITERM_SCRIPT]).splitlines():
            p = line.split('|', 4)
            if len(p) == 5:
                t = p[1].replace('/dev/', '')
                m[t] = {'window': int(p[0]), 'iterm_id': p[2], 'current': p[3].strip() == 'true', 'name': p[4], 'tty': t}
        for c in sorted(tmux_state(max_age=0)['clients'], key=lambda c: c['activity']):
            if c['tty'] in m and c['pane_tty']:
                m[c['pane_tty']] = dict(m[c['tty']], via_tmux=c['session'])
        _iterm.update(at=time.time(), map=m)
TTMUX = HERE + '/bin/ttmux'
_tmux = {'at': 0, 'panes': {}, 'clients': []}

def tmux_state(max_age=1.5):
    if time.time() - _tmux['at'] > max_age:
        panes, clients = ({}, [])
        for line in run([TTMUX, 'list-panes', '-a', '-F', '#{pane_tty}|#{pane_id}|#{session_name}'], timeout=3).splitlines():
            p = line.split('|')
            if len(p) == 3 and p[0].startswith('/dev/'):
                panes[p[0][5:]] = {'pane': p[1], 'session': p[2]}
        for line in run([TTMUX, 'list-clients', '-F', '#{client_tty}|#{session_name}|#{pane_tty}|#{client_activity}'], timeout=3).splitlines():
            p = line.split('|')
            if len(p) == 4 and p[0].startswith('/dev/'):
                clients.append({'tty': p[0][5:], 'session': p[1], 'pane_tty': p[2].replace('/dev/', ''), 'activity': int(p[3] or 0)})
        _tmux.update(at=time.time(), panes=panes, clients=clients)
    return _tmux

def is_pane(h):
    return isinstance(h, str) and re.match('^%\\d+$', h) is not None

def term_handle(s, win=None):
    if s.get('tmux'):
        return s['tmux']['pane']
    win = win or (iterm_map().get(s.get('tty') or '') or iterm_map(max_age=0).get(s.get('tty') or '') if s.get('tty') else None)
    return win['iterm_id'] if win else None

def tmux_enter(pane):
    return 'sent' if subprocess.run([TTMUX, 'send-keys', '-t', pane, 'Enter'], capture_output=True, timeout=5).returncode == 0 else 'not found'

def tmux_paste(pane, text):
    buf = 'tower-%d' % threading.get_ident()
    try:
        if subprocess.run([TTMUX, 'load-buffer', '-b', buf, '-'], input=text.encode(), capture_output=True, timeout=5).returncode:
            return 'not found'
        r = subprocess.run([TTMUX, 'paste-buffer', '-p', '-d', '-b', buf, '-t', pane], capture_output=True, timeout=5)
        return 'sent' if r.returncode == 0 else 'not found'
    except Exception:
        return 'not found'

def term_enter(h):
    if is_pane(h):
        return tmux_enter(h)
    return run(['osascript', '-e', ITERM_BY_ID % (h, 'tell s to write text (ASCII character 13) newline NO\nreturn "sent"')], timeout=10).strip()

def yabai_windows():
    try:
        return {w['id']: w for w in json.loads(run([YABAI, '-m', 'query', '--windows']) or '[]')}
    except Exception:
        return {}

def window_state(wid):
    try:
        return json.loads(run([YABAI, '-m', 'query', '--windows', '--window', str(wid)]) or '{}')
    except Exception:
        return {}

def secretary_iterm():
    try:
        return open(SECRETARY + '/secretary_iterm_session').read().strip()
    except OSError:
        return ''

def focus_secretary():
    sid, iid = (secretary_sid(), secretary_iterm())
    snap = _snap['data'] or snapshot()
    s = next((x for x in snap['sessions'] if x['sid'] == sid), None)
    tty = s.get('tty') if s else None
    if not tty and iid.startswith('tmux:'):
        r = subprocess.run([TTMUX, 'display-message', '-p', '-t', iid[5:], '#{pane_tty}'], capture_output=True, text=True, timeout=5)
        tty = r.stdout.strip().replace('/dev/', '') or None
    elif not tty and iid:
        tty = next((t for t, w in iterm_map(max_age=0).items() if w['iterm_id'] == iid), None)
    if not tty:
        return (False, 'No secretary window found: the registration names %s, which iTerm does not have.' % (iid or 'nothing'), None)
    ok = focus_session(s) if s else focus_tty(tty)
    return (ok, 'The secretary is in front.' if ok else 'The secretary window did not come forward. Click again.', (s or {}).get('space'))

def focus_session(s):
    tty = s.get('tty')
    if not tty:
        return False
    if focus_tty(tty):
        return True
    tm = s.get('tmux') or tmux_state(max_age=0)['panes'].get(tty)
    if not tm:
        return False
    out = run([HERE + '/bin/spawn-session', '--title', s.get('terminal_label') or s.get('title') or '', '--attach', tm['session']], timeout=40).strip()
    log_action('new-window', s['sid'], s.get('title'), out)
    _iterm['at'] = 0
    return out.startswith('window=')

def focus_tty(tty):
    win = iterm_map().get(tty) or iterm_map(max_age=0).get(tty)
    if not win:
        return False
    wid, tty = (win['window'], win['tty'])
    select = 'tell application "iTerm2"\nset w to (first window whose id is %d)\nrepeat with t in tabs of w\nrepeat with s in sessions of t\nif (tty of s) is "/dev/%s" then\ntell t to select\ntell s to select\nend if\nend repeat\nend repeat\nselect w\nactivate\nend tell' % (wid, tty)
    run(['open', '-a', 'iTerm'])
    run(['osascript', '-e', select])
    start, retried = (time.time(), False)
    while time.time() - start < 2.5:
        st = window_state(wid)
        if st.get('has-focus'):
            return True
        if st.get('is-visible'):
            run([YABAI, '-m', 'window', '--focus', str(wid)])
        elif not retried and time.time() - start > 0.9:
            run(['osascript', '-e', select])
            retried = True
        time.sleep(0.06)
    return bool(window_state(wid).get('has-focus'))
ACTIONS_LOG = HERE + '/logs/actions.log'
CLOSED_FILE = STATE_DIR + '/closed.json'
_tickets = {}
_tickets_lock = threading.Lock()
TICKET_TTL = 60

def log_action(*parts):
    try:
        os.makedirs(os.path.dirname(ACTIONS_LOG), exist_ok=True)
        with open(ACTIONS_LOG, 'a') as f:
            f.write('\t'.join([dt.datetime.now().isoformat(timespec='seconds')] + [str(p) for p in parts]) + '\n')
    except OSError:
        pass

def new_ticket(kind, sid):
    with _tickets_lock:
        now = time.time()
        for k in [k for k, v in _tickets.items() if v['until'] < now]:
            del _tickets[k]
        t = os.urandom(12).hex()
        _tickets[t] = {'kind': kind, 'sid': sid, 'until': now + TICKET_TTL}
        return t

def use_ticket(t, kind, sid, consume=True):
    with _tickets_lock:
        v = _tickets.get(t or '')
        ok = bool(v and v['kind'] == kind and (v['sid'] == sid) and (v['until'] >= time.time()))
        if ok and consume:
            del _tickets[t]
        return ok

def secretary_sid():
    s = next((x for x in (_snap.get('data') or {}).get('sessions', []) if x.get('is_secretary')), None)
    if s:
        return s['sid']
    try:
        return open(SECRETARY + '/secretary_claude_session').read().strip()
    except OSError:
        return ''

def live_check(sid, pid, tty):
    try:
        meta = json.load(open('%s/%d.json' % (SESSIONS_DIR, pid)))
        os.kill(pid, 0)
    except Exception:
        return (None, 'That session is no longer running.')
    if meta.get('sessionId') != sid:
        return (None, 'That process now belongs to another session. Nothing was closed.')
    p = run(['ps', '-o', 'tty=,command=', '-p', str(pid)]).strip().split(None, 1)
    if len(p) < 2 or not re.search('(^|/)claude(\\s|$)', p[1]) or 'bg-spare' in p[1]:
        return (None, 'That process is not a Claude session any more. Nothing was closed.')
    if p[0] != tty:
        return (None, 'That session moved to another terminal. Nothing was closed.')
    return (meta, None)

def active_reason(meta):
    return {'busy': 'working', 'shell': 'shell'}.get(meta.get('status') or '')
CLOSE_SCRIPT = 'tell application "iTerm2"\nrepeat with w in windows\nrepeat with t in tabs of w\nrepeat with s in sessions of t\nif (unique id of s) is "%s" then\nif (tty of s) is not "/dev/%s" then return "tty changed"\ntell s to close\nreturn "closed"\nend if\nend repeat\nend repeat\nend repeat\nreturn "not found"\nend tell'

def close_session(s, confirm_active):
    sid, pid, tty = (s['sid'], s['pid'], s.get('tty'))
    if s.get('is_secretary') or sid == secretary_sid():
        return (403, {'error': 'The secretary is never closed from the Tower.'})
    if s.get('host'):
        if not s.get('can_talk_remote'):
            return (409, {'error': 'It was started on the %s itself. Close it there.' % s.get('host_label', 'other machine')})
        if s.get('status') == 'busy' and (not confirm_active):
            return (409, {'needs_confirm': 'working', 'error': 'It is working right now.'})
        r = REMOTES.get(s['host']) or {}
        try:
            p = subprocess.run([r['bin'], 'stop', s.get('name') or ''], capture_output=True, text=True, timeout=60)
            ok = p.returncode == 0
            if ok:
                subprocess.run([r['bin'], 'mirror', r['dir']], capture_output=True, text=True, timeout=60)
                ok = sid not in remote_live_sids()
        except Exception:
            ok = False
        log_action('close', sid, s.get('name'), s.get('terminal_label') or s.get('title'), 'host=%s' % s['host'], 'closed' if ok else 'failed')
        return (200, {'ok': True, 'exited': True, 'title': s.get('title')}) if ok else (409, {'error': 'The %s did not end it. Nothing else was tried.' % s.get('host_label', 'other machine')})
    if not tty:
        return (409, {'error': 'This session has no terminal window (background job). Nothing was closed.'})
    meta, why = live_check(sid, pid, tty)
    if not meta:
        return (409, {'error': why})
    active = active_reason(meta)
    if active and (not confirm_active):
        return (409, {'needs_confirm': active, 'error': 'It is working right now.' if active == 'working' else 'It has a background shell running.'})
    tm = tmux_state(max_age=0)['panes'].get(tty)
    if tm:
        r = subprocess.run([TTMUX, 'kill-session', '-t', '=' + tm['session']], capture_output=True, text=True, timeout=10)
        out = 'closed' if r.returncode == 0 else r.stderr.strip() or 'no answer'
    else:
        win = iterm_map(max_age=0).get(tty)
        if not win or not re.match('^[0-9A-Fa-f-]{8,}$', win['iterm_id']) or (not re.match('^ttys?\\d+$', tty)):
            return (409, {'error': 'Its iTerm window was not found. Nothing was closed.'})
        out = run(['osascript', '-e', CLOSE_SCRIPT % (win['iterm_id'], tty)], timeout=10).strip()
    log_action('close', sid, s.get('name'), s.get('terminal_label') or s.get('title'), 'active=%s' % active, out or 'no answer')
    if out != 'closed':
        return (409, {'error': 'iTerm did not close it (%s). Nothing else was tried.' % (out or 'no answer')})
    gone = False
    for _ in range(70):
        try:
            os.kill(pid, 0)
        except OSError:
            gone = True
            break
        time.sleep(0.15)
    try:
        closed = json.load(open(CLOSED_FILE))
    except Exception:
        closed = {}
    closed[sid] = {'at': time.time(), 'title': s.get('terminal_label') or s.get('title'), 'name': s.get('name'), 'cwd': s.get('cwd')}
    json.dump(closed, open(CLOSED_FILE + '.tmp', 'w'), indent=1)
    os.replace(CLOSED_FILE + '.tmp', CLOSED_FILE)
    _iterm['at'] = 0
    return (200, {'ok': True, 'exited': gone, 'title': s.get('title')})
HISTORY_FILE = STATE_DIR + '/history.json'
HISTORY_VERSION = 5
MCP_PAGES_SINCE = time.mktime(time.strptime('2026-11-02', '%Y-%m-%d'))
KNOWN_FILE = STATE_DIR + '/known.json'
UUID_RE = re.compile('^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
_hist = {'items': None, 'scanning': False, 'done': 0, 'total': 0, 'at': 0}
_hist_lock = threading.Lock()
_known = {'map': None}

def load_json(path, default):
    try:
        return json.load(open(path))
    except Exception:
        return default

def save_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    json.dump(data, open(path + '.tmp', 'w'))
    os.replace(path + '.tmp', path)

def remember_labels(sessions):
    if _known['map'] is None:
        _known['map'] = load_json(KNOWN_FILE, {})
    dirty = False
    for s in sessions:
        label = s.get('terminal_label') or s.get('title')
        if label and (_known['map'].get(s['sid']) or {}).get('title') != label:
            _known['map'][s['sid']] = {'title': label, 'name': s.get('name')}
            dirty = True
    if dirty:
        save_json(KNOWN_FILE, _known['map'])

def live_sids():
    out = set()
    for f in glob.glob(SESSIONS_DIR + '/*.json'):
        try:
            d = json.load(open(f))
            os.kill(int(d['pid']), 0)
            out.add(d['sessionId'])
        except Exception:
            continue
    return out

def summarize(path, st):
    tr = Transcript(path)
    tr.refresh()
    u = tr.usage or {}
    return {'sid': os.path.basename(path)[:-6], 'path': path, 'mtime': st.st_mtime, 'size': st.st_size, 'cwd': tr.cwd, 'ai_title': tr.title, 'first_prompt': clean(tr.first_prompt, 160), 'latest': clean(tr.text or tr.away, 320), 'model': tr.model, 'context': sum((u.get(k) or 0 for k in ('input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'))), 'first_ts': tr.first_ts, 'last_ts': tr.call_ts, 'user_ts': tr.user_ts, 'calls': tr.calls, 'turns': tr.turns, 'cost': tr.cost, 'saw_1h': tr.saw_1h, 'cold_wakes': tr.cold_wakes, 'pages': [{k: a.get(k) for k in ('url', 'title', 'ts', 'n', 'label', 'labels', 'path', 'desc', 'kind', 'imp_ts', 'born', 'born_last', 'later', 'touched')} for a in tr.artifacts.values()], 'v': HISTORY_VERSION}

def tail_context(path, limit=16 << 20):
    try:
        with open(path, 'rb') as f:
            f.seek(0, 2)
            pos = end = f.tell()
            part = b''
            while pos > 0 and end - pos < limit:
                step = min(1 << 20, pos)
                pos -= step
                f.seek(pos)
                lines = (f.read(step) + part).split(b'\n')
                part = lines[0] if pos > 0 else b''
                for line in reversed(lines[1:] if pos > 0 else lines):
                    if b'"isSidechain":false' not in line:
                        continue
                    if b'"compact_boundary"' in line:
                        m = re.search(b'"postTokens":(\\d+)', line)
                        return int(m.group(1)) if m else None
                    if b'"type":"assistant"' in line and b'"usage"' in line:
                        return None
    except OSError:
        pass
    return None

def history_scan():
    with _hist_lock:
        if _hist['scanning']:
            return
        _hist['scanning'] = True
    try:
        if _hist['items'] is None:
            _hist['items'] = load_json(HISTORY_FILE, {})
        items, live, found, todo = (_hist['items'], live_sids() | remote_live_sids(), set(), [])
        upgraded = False
        remote_dirs = {r['dir'] + '/projects/': r['label'] for r in REMOTES.values()}
        for path in glob.glob(PROJECTS_DIR + '/*/*.jsonl') + [p for d in remote_dirs for p in glob.glob(d + '*/*.jsonl')]:
            try:
                st = os.stat(path)
            except OSError:
                continue
            found.add(path)
            c = items.get(path)
            if c and c.get('v') in (2, 3) and (c['mtime'] < MCP_PAGES_SINCE) and (not os.path.isdir(path[:-6] + '/subagents')):
                c['v'] = 4
            if c and c.get('v') == 4 and (c['mtime'] == st.st_mtime) and (c['size'] == st.st_size):
                post = tail_context(path)
                if post:
                    c['context'] = post
                c['v'] = HISTORY_VERSION
                upgraded = True
            if os.path.basename(path)[:-6] not in live and (not (c and c['mtime'] == st.st_mtime and (c['size'] == st.st_size) and (c.get('v') == HISTORY_VERSION))):
                todo.append((path, st))
        todo.sort(key=lambda x: -x[1].st_mtime)
        _hist.update(done=0, total=len(todo))
        for i, (path, st) in enumerate(todo):
            try:
                items[path] = summarize(path, st)
                host = next((label for d, label in remote_dirs.items() if path.startswith(d)), None)
                if host:
                    items[path]['host_label'] = host
            except Exception as e:
                print('history: could not read', path, e, flush=True)
            _hist['done'] = i + 1
            if i % 10 == 9:
                save_json(HISTORY_FILE, items)
        gone = [k for k in items if k not in found]
        for k in gone:
            del items[k]
        if todo or gone or upgraded:
            save_json(HISTORY_FILE, items)
        _hist['at'] = time.time()
    finally:
        _hist['scanning'] = False

def history_item(sid):
    for it in (_hist['items'] or load_json(HISTORY_FILE, {})).values():
        if it['sid'] == sid:
            return it
    hits = glob.glob('%s/*/%s.jsonl' % (PROJECTS_DIR, sid)) if UUID_RE.match(sid or '') else []
    return summarize(hits[0], os.stat(hits[0])) if hits else None

def hist_title(it, k, c, project):
    prompt_title = re.sub('^\\[Voice[^\\]]*\\]\\s*', '', it.get('first_prompt') or '')[:80]
    return c.get('title') or k.get('title') or it.get('ai_title') or prompt_title or project

def decorate(it, now, known, closed):
    base, rd = price(it.get('model') or '')
    ctx, last = (it.get('context') or 0, it.get('last_ts') or it['mtime'])
    warm = bool(it.get('last_ts') and it['last_ts'] + (TTL_1H if it.get('saw_1h') else TTL_5M) > now)
    cwd = it.get('cwd') or ''
    project = 'home' if cwd.rstrip('/') == HOME else os.path.basename(cwd.rstrip('/')) or '?'
    k, c = (known.get(it['sid']) or {}, closed.get(it['sid']) or {})
    on_cold = rotation_model('cold', project)[0]
    return {'sid': it['sid'], 'title': hist_title(it, k, c, project), 'name': k.get('name') or c.get('name'), 'project': project, 'cwd': cwd.replace(HOME, '~'), 'model': (it.get('model') or '').replace('claude-', ''), 'context': ctx, 'last': last, 'first': it.get('first_ts'), 'closed_at': c.get('at'), 'turns': it.get('turns'), 'calls': it.get('calls'), 'cost': it.get('cost'), 'latest': it.get('latest'), 'first_prompt': it.get('first_prompt'), 'size': it.get('size'), 'warm': warm, 'wake_cost': ctx * base * (rd if warm else W1H) / 1000000.0, 'fresh_cost': on_cold * W1H * base / 1000000.0, 'wake_limit': limit_pct(it.get('model'), **{'read': ctx} if warm else {'w1': ctx}), 'fresh_limit': limit_pct(it.get('model'), w1=on_cold), 'host_label': it.get('host_label'), 'resumable': bool(cwd and os.path.isdir(cwd)) and (not it.get('host_label'))}

def history_payload():
    if not _hist['scanning'] and time.time() - _hist['at'] > 30:
        threading.Thread(target=history_scan, daemon=True).start()
    now, live = (time.time(), live_sids())
    known, closed = (load_json(KNOWN_FILE, {}), load_json(CLOSED_FILE, {}))
    rows = [decorate(it, now, known, closed) for it in list((_hist['items'] or load_json(HISTORY_FILE, {})).values()) if it['sid'] not in live and (it.get('calls') or 0) >= 2]
    rows.sort(key=lambda r: -r['last'])
    return {'now': now, 'sessions': rows, 'scanning': _hist['scanning'], 'done': _hist['done'], 'total': _hist['total'], 'fresh_samples': rotation_model('cold')[2], 'limit_share': limit_share()}

def resume_session(sid):
    it = history_item(sid) if UUID_RE.match(sid or '') else None
    if not it:
        return (404, {'error': 'No transcript for that session.'})
    if sid in live_sids():
        return (409, {'error': 'That session is already running. Find it on the Tower.'})
    if it.get('host_label'):
        return (409, {'error': 'It ran on the %s. Resume it there.' % it['host_label']})
    cwd = it.get('cwd') or ''
    if not os.path.isdir(cwd):
        return (409, {'error': 'Its folder no longer exists: %s' % (cwd or 'unknown')})
    row = decorate(it, time.time(), load_json(KNOWN_FILE, {}), load_json(CLOSED_FILE, {}))
    title = re.sub('[\\x00-\\x1f\\x7f|"\\\\]', ' ', row['title'])[:90]
    flags = ''
    if re.fullmatch('[A-Za-z0-9_-]{1,64}', row.get('name') or ''):
        flags += ' -n %s' % row['name']
    if re.fullmatch('[a-z0-9.-]{3,40}', row.get('model') or ''):
        flags += ' --model claude-%s' % row['model']
    cmd = 'cd %s && claude --resume %s --dangerously-skip-permissions%s' % (shlex.quote(cwd), sid, flags)
    acct = load_json(STATE_DIR + '/usage/model/%s.json' % sid, {}).get('account')
    acct = ['--account', acct] if acct and acct != default_account() and re.fullmatch('[a-z0-9-]{1,40}', acct) else []
    out = run([HERE + '/bin/spawn-session'] + acct + ['--title', title, cmd], timeout=40).strip()
    log_action('resume', sid, title, out or 'no answer')
    if 'iterm=' not in out:
        return (409, {'error': 'The window did not open. Nothing was started.'})
    m = re.search('space=(\\d+)', out)
    _iterm['at'] = 0
    return (200, {'ok': True, 'space': int(m.group(1)) if m else None, 'title': title})
REBOOT_FILE = STATE_DIR + '/reboot.json'
REBOOT_AUTO_DELAY = 90
REBOOT_AUTO_WINDOW = 3 * 3600
REBOOT_KEEP_DAYS = 7
REBOOT_READY_H = 12

def rotate_advice(s, now):
    r, ctx = (s['rotation'], s['context'])
    warm = bool(s.get('cache_expires') and s['cache_expires'] > now)
    k = '%dk context' % round(ctx / 1000)
    if warm:
        verdict, why = ('keep', 'warm until %s, %s' % (time.strftime('%H:%M', time.localtime(s['cache_expires'])), k))
    elif not ctx or not s.get('cache_expires'):
        verdict, why = ('keep', 'no call yet, nothing to save')
    elif ctx >= r['cold_tick']:
        verdict, why = ('rotate', 'cold, %s: waking costs about %.1f dollars, a fresh one about %.1f' % (k, s['cold_cost'], r['fresh_usd']))
    else:
        verdict, why = ('keep', 'cold but small, %s: waking costs about %.1f dollars' % (k, s['cold_cost']))
    t = load_json(SECRETARY_TARGET_FILE, {}) if s.get('is_secretary') else {}
    cur = s.get('account')
    if t.get('target') and cur and (t['target'] != cur) and (now - t.get('at', 0) < 1800):
        verdict, why = ('rotate', 'account: on %s, the next one on %s (%s)' % (cur, t['target'], t.get('why') or ''))
    return {'verdict': verdict, 'reason': why, 'line': verdict + ' ' + why, 'sid': s['sid'], 'name': s.get('name'), 'warm': warm, 'cache_expires': s.get('cache_expires'), 'context': ctx, 'cold_tick': r['cold_tick'], 'cold_cost': s['cold_cost'], 'fresh_usd': r['fresh_usd'], 'saves_usd': s['cold_cost'] - r['fresh_usd'], 'limit': s.get('limit'), 'snapshot_age': now - s.get('_at', now)}

def tool_detail(name, inp):
    if not isinstance(inp, dict):
        return ''
    bits = [str(inp[k]) for k in ('description', 'file_path', 'pattern', 'command', 'skill', 'to', 'query', 'url', 'prompt') if inp.get(k)]
    return ' · '.join(bits[:2])[:400]

class TurnReader:

    def __init__(self, path, max_text=30000, start=0):
        self.path, self.max_text, self.off, self.cut = (path, max_text, start, start > 0)
        self.turns, self.cur, self.open_turn, self.skip_ping = ([], None, False, False)
        self.queue = []

    def start(self, kind, text, ts, who=None):
        self.cur = {'kind': kind, 'who': who, 'text': (text or '')[:self.max_text], 'ts': ts, 'steps': [], 'final': None}
        self.turns.append(self.cur)
        self.open_turn = True

    def refresh(self):
        with open(self.path, 'rb') as f:
            f.seek(self.off)
            chunk = f.read()
        chunk = chunk[:chunk.rfind(b'\n') + 1]
        self.off += len(chunk)
        lines = chunk.splitlines()
        if self.cut and lines:
            lines, self.cut = (lines[1:], False)
        for raw in lines:
            self.feed(raw)

    def feed(self, raw):
        max_text = self.max_text
        if b'"isSidechain":true' in raw[:300]:
            return
        head = raw[:6000]
        if b'"turn_duration"' in head:
            self.open_turn = False
            return
        if b'"queue-operation"' in head:
            try:
                d = json.loads(raw)
            except Exception:
                return
            op, text = (d.get('operation'), str(d.get('content') or '')[:3000])
            if op == 'enqueue':
                self.queue = (self.queue + [(text, parse_ts(d.get('timestamp', '')))])[-20:]
            elif op == 'dequeue' and self.queue:
                self.queue.pop(0)
            elif op == 'remove':
                self.queue = [q for q in self.queue if q[0] != text]
            return
        if not (b'"type":"user"' in head or b'"type":"assistant"' in head or b'queued_command' in head or (b'"type":"user"' in raw[-800:]) or (b'"type":"assistant"' in raw[-800:])):
            return
        try:
            d = json.loads(raw)
        except Exception:
            return
        t, ts = (d.get('type'), parse_ts(d.get('timestamp', '')))
        if d.get('isSidechain'):
            return
        if t == 'user':
            c = (d.get('message') or {}).get('content')
            text = c if isinstance(c, str) else '\n'.join((b.get('text', '') for b in c or [] if isinstance(b, dict) and b.get('type') == 'text'))
            if not text.strip():
                return
            origin = d.get('origin') or {}
            if text.lstrip().startswith(PING_PREFIX):
                self.skip_ping = True
                return
            self.skip_ping = False
            if d.get('isCompactSummary'):
                self.start('compact', text, ts)
            elif origin.get('kind') == 'peer':
                body = origin.get('body') or text
                self.start('voice' if '[Voice' in body[:400] else 'agent', body, ts, origin.get('name'))
            elif d.get('isMeta') or text.lstrip().startswith(('<task-notification', '<system-reminder', '<local-command', '<command-name', 'Caveat:')):
                if self.cur is not None and self.open_turn:
                    self.cur['steps'].append({'k': 'sys', 'text': text[:600], 'ts': ts})
                else:
                    self.start('system', text, ts)
            else:
                self.start('you', text, ts)
        elif t == 'attachment' and (d.get('attachment') or {}).get('type') == 'queued_command':
            prompt = str((d.get('attachment') or {}).get('prompt') or '')
            if self.cur is None:
                self.start('system', '', ts)
            kind = 'voice' if '[Voice' in prompt[:600] else 'agent' if 'cross-session-message' in prompt[:200] else 'system' if prompt.lstrip().startswith('<') else 'you'
            self.cur['steps'].append({'k': 'queued', 'kind': kind, 'text': prompt[:max_text], 'ts': ts})
        elif t == 'assistant':
            m = d.get('message') or {}
            if m.get('model') == '<synthetic>' or self.skip_ping:
                return
            if self.cur is None:
                self.start('system', '', ts)
            for b in m.get('content') or []:
                if not isinstance(b, dict):
                    continue
                if b.get('type') == 'text' and b.get('text', '').strip():
                    self.cur['steps'].append({'k': 'text', 'text': b['text'][:max_text], 'ts': ts})
                elif b.get('type') == 'tool_use':
                    self.cur['steps'].append({'k': 'tool', 'name': b.get('name', 'tool'), 'detail': tool_detail(b.get('name'), b.get('input')), 'ts': ts})

    def view(self, last=None):
        return [dict(t, steps=t['steps'][:-1], final=t['steps'][-1]) if t['steps'] and t['steps'][-1]['k'] == 'text' else dict(t) for t in (self.turns[-last:] if last else self.turns)]

def read_transcript(path, max_text=30000):
    r = TurnReader(path, max_text)
    r.refresh()
    return r.view()
LIMIT_SAMPLES_FILE = STATE_DIR + '/usage/limit_samples.json'
W5M, WOUT = (1.25, 5.0)
CLASSES = ('fresh', 'w5', 'w1', 'read', 'out')

def _weighted(c, read_w):
    return c['fresh'] + W5M * c['w5'] + W1H * c['w1'] + WOUT * c['out'] + read_w * c['read']
READ_GRID = (0.0, 0.005, 0.01, 0.015, 0.02, 0.025, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.09, 0.1, 0.11, 0.12, 0.14, 0.16, 0.2)
MIN_SEGMENTS = 12
READ_PRIOR = 0.025
_spend = {}
_limit = {'at': 0, 'value': None}
_limit_lock = threading.Lock()

def spend_scan(since):
    for path in glob.glob(PROJECTS_DIR + '/*/*.jsonl') + glob.glob(PROJECTS_DIR + '/*/*/**/*.jsonl', recursive=True):
        try:
            st = os.stat(path)
        except OSError:
            continue
        if st.st_mtime < since:
            continue
        rec = _spend.setdefault(path, {'offset': 0, 'calls': {}, 'hits': []})
        if st.st_size < rec['offset']:
            rec.update(offset=0, calls={}, hits=[])
        if st.st_size == rec['offset']:
            continue
        with open(path, 'rb') as f:
            f.seek(rec['offset'])
            for raw in f:
                if not raw.endswith(b'\n'):
                    break
                rec['offset'] += len(raw)
                if b'"usage"' not in raw or b'"assistant"' not in raw:
                    continue
                try:
                    d = json.loads(raw)
                except Exception:
                    continue
                m = d.get('message') or {}
                u, mid, ts = (m.get('usage'), m.get('id'), parse_ts(d.get('timestamp', '')))
                if d.get('type') != 'assistant' or not ts:
                    continue
                if m.get('model') == '<synthetic>':
                    text = ' '.join((b.get('text', '') for b in m.get('content') or [] if isinstance(b, dict)))
                    if 'hit your session limit' in text:
                        rec['hits'].append((ts, text[:120]))
                    continue
                if not u or not mid:
                    continue
                cc = u.get('cache_creation') or {}
                cw = u.get('cache_creation_input_tokens') or 0
                c1h = cc.get('ephemeral_1h_input_tokens') or 0
                c = {'fresh': u.get('input_tokens') or 0, 'w5': (cc.get('ephemeral_5m_input_tokens', cw - c1h) if cc else cw) or 0, 'w1': c1h, 'read': u.get('cache_read_input_tokens') or 0, 'out': u.get('output_tokens') or 0}
                old = rec['calls'].get(mid)
                if not old or c['out'] >= old[2]['out']:
                    rec['calls'][mid] = (ts, m.get('model') or '', c)

def consumed_between(t0, t1):
    seen, by_model = (set(), {})
    for rec in _spend.values():
        for mid, (ts, model, c) in rec['calls'].items():
            if t0 <= ts <= t1 and mid not in seen:
                seen.add(mid)
                tot = by_model.setdefault(model, dict.fromkeys(CLASSES, 0))
                for k in CLASSES:
                    tot[k] += c[k]
    return (by_model, len(seen))

def hit_reset_time(ts, text):
    m = re.search('resets (\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)(?: \\(([^)]+)\\))?', text)
    if not m:
        return None
    try:
        from zoneinfo import ZoneInfo
        tz = ZoneInfo(m.group(4)) if m.group(4) else None
    except Exception:
        return None
    hour = int(m.group(1)) % 12 + (12 if m.group(3) == 'pm' else 0)
    local = dt.datetime.fromtimestamp(ts, tz)
    reset = local.replace(hour=hour, minute=int(m.group(2) or 0), second=0, microsecond=0)
    if reset <= local:
        reset += dt.timedelta(days=1)
    return reset.timestamp()

def limit_points(log_only=False):
    pts = []
    try:
        for line in open(STATE_DIR + '/usage/calibration.jsonl'):
            try:
                d = json.loads(line)
            except Exception:
                continue
            pts.append((d.get('at'), d.get('five_hour') or {}))
    except OSError:
        pass
    for f in [] if log_only else glob.glob(STATE_DIR + '/usage/*.json'):
        d = load_json(f, {})
        if isinstance(d, dict) and d.get('rate_limits'):
            pts.append((d.get('at'), (d['rate_limits'] or {}).get('five_hour') or {}))
    out = []
    for at, fh in pts:
        pct, resets = (fh.get('used_percentage'), fh.get('resets_at'))
        if at and pct is not None and resets and (resets - 5 * 3600 <= at <= resets):
            out.append((int(round(resets / 60.0)) * 60, at, float(pct)))
    return out

def units(by_model, r):
    return sum((_weighted(c, r) for c in by_model.values())) / 1000000.0

def limit_estimate(samples):
    good = [v for v in samples.values() if isinstance(v, dict) and v.get('pct', 0) >= 3 and v.get('by_model')]
    if not good:
        return None

    def med(xs):
        xs = sorted(xs)
        n = len(xs)
        return xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2
    segs = [x for v in samples.values() if isinstance(v, dict) for x in v.get('segments') or []]
    fit, scale = ({}, {})
    if len(segs) >= 4:
        for r in READ_GRID:
            den = sum(((o + r * x) ** 2 for _, o, x in segs))
            k = sum((p * (o + r * x) for p, o, x in segs)) / den if den else 0
            fit[r] = (sum(((p - k * (o + r * x)) ** 2 for p, o, x in segs)) / len(segs)) ** 0.5
            scale[r] = 1 / k if k else None
    best_r = min(fit, key=fit.get) if fit else READ_PRIOR
    allowed = [r for r in READ_GRID if fit and fit[r] <= 1.25 * fit[best_r]] or [READ_PRIOR]

    def per_pct(r):
        per = sorted((units(v['by_model'], r) / v['pct'] for v in good))
        if len(per) >= 4:
            return (med(per), med(per[:len(per) // 2]), med(per[(len(per) + 1) // 2:]))
        return (med(per), per[0], per[-1])
    sw = account_switch()
    own = [x for v in samples.values() if isinstance(v, dict) and v.get('resets_at', 0) > sw for x in v.get('segments') or []]
    if sw and len(own) >= 6 and (len(segs) >= MIN_SEGMENTS):
        for r in READ_GRID:
            den = sum(((o + r * x) ** 2 for _, o, x in own))
            k = sum((p * (o + r * x) for p, o, x in own)) / den if den else 0
            if k:
                scale[r] = 1 / k
    if len(segs) >= MIN_SEGMENTS:
        r_mid, source = (best_r, 'steps')
        table = {str(r): (scale[r], scale[r], scale[r]) for r in allowed}
    else:
        allowed = sorted(set(allowed) | {0.0, READ_PRIOR, 0.05})
        r_mid, source = (READ_PRIOR, 'windows')
        table = {str(r): per_pct(r) for r in sorted({r_mid, min(allowed), max(allowed)})}
    return {'read_w': r_mid, 'read_low': min(allowed), 'read_high': max(allowed), 'read_fit': best_r, 'segments': len(segs), 'source': source, 'per_pct': table, 'windows_per_pct': per_pct(r_mid)[0], 'windows': len(good), 'hits': sum((1 for v in good if v.get('kind') == 'limit_hit')), 'updated': time.time()}

def limit_refresh():
    with _limit_lock:
        samples = load_json(LIMIT_SAMPLES_FILE, {})
        best, points = ({}, limit_points())
        for resets, at, pct in points:
            b = best.get(resets)
            if not b or pct > b[1] or (pct == b[1] and at < b[0]):
                best[resets] = (at, pct)
        todo = {r: v for r, v in best.items() if v[1] >= 3 and ('segments' not in (samples.get(str(r)) or {'segments': 0}) or (not (samples.get(str(r)) or {}).get('frozen') and (samples.get(str(r)) or {}).get('pct') != v[1]))}
        seeded = samples.get('seeded')
        now = time.time()
        if todo or not seeded:
            spend_scan(0 if not seeded else min(list(todo) + [now]) - 5 * 3600)
            for resets, (at, pct) in todo.items():
                by_model, calls = consumed_between(resets - 5 * 3600, at)
                if calls:
                    env = [(resets - 5 * 3600, 0.0)]
                    for a, p in sorted(((a, p) for r, a, p in limit_points(log_only=True) if r == resets)):
                        if p > env[-1][1]:
                            env.append((a, p))
                    segments = []
                    for (a0, p0), (a1, p1) in zip(env, env[1:]):
                        bm, _ = consumed_between(a0, a1)
                        segments.append((p1 - p0, units(bm, 0.0), sum((c['read'] for c in bm.values())) / 1000000.0))
                    samples[str(resets)] = {'kind': 'report', 'resets_at': resets, 'at': at, 'pct': pct, 'calls': calls, 'by_model': by_model, 'segments': segments}
            for ts, text in sorted((h for rec in _spend.values() for h in rec['hits'])):
                resets = hit_reset_time(ts, text)
                if not resets or resets - ts > 5 * 3600:
                    continue
                key = str(int(round(resets / 60.0)) * 60)
                if (samples.get(key) or {}).get('kind') == 'limit_hit':
                    continue
                by_model, calls = consumed_between(resets - 5 * 3600, ts)
                if calls:
                    samples[key] = {'kind': 'limit_hit', 'resets_at': resets, 'at': ts, 'pct': 100.0, 'calls': calls, 'by_model': by_model, 'frozen': True}
            samples['seeded'] = True
            for k, v in samples.items():
                if isinstance(v, dict) and v.get('resets_at', 0) < now - 600:
                    v['frozen'] = True
            save_json(LIMIT_SAMPLES_FILE, samples)
            for path in [p for p, rec in _spend.items() if not any((ts > now - 6 * 3600 for ts, _, _ in rec['calls'].values()))]:
                _spend[path]['calls'] = {}
        _limit.update(at=now, value=limit_estimate(samples))
        return _limit['value']
MODEL_READINGS = STATE_DIR + '/usage/model_readings.jsonl'
ACCOUNT_SWITCH = STATE_DIR + '/usage/account_switch'

def account_switch():
    try:
        return float(open(ACCOUNT_SWITCH).read().strip())
    except Exception:
        return 0.0
FAMILIES = {'fable': ('fable',)}

def family_units(t0, t1, prefixes, r):
    bm, _ = consumed_between(t0, t1)
    return sum((_weighted(c, r) / 1000000.0 for m, c in bm.items() if any((p in (m or '') for p in prefixes))))
USAGE_READ_EVERY = 20 * 60

def usage_read_loop():
    time.sleep(30)
    while True:
        try:
            subprocess.run([HERE + '/bin/tower-usage-read'], capture_output=True, text=True, timeout=120)
        except Exception as e:
            print('usage read:', e, flush=True)
        time.sleep(USAGE_READ_EVERY)

def model_limit_estimate(resets_at):
    try:
        readings = [json.loads(l) for l in open(MODEL_READINGS) if l.strip()]
    except OSError:
        return []
    v, now, out = (_limit['value'], time.time(), [])
    start = max(resets_at - 7 * 86400, account_switch())
    r = v['read_w'] if v else READ_PRIOR
    for fam, prefixes in FAMILIES.items():
        rs = [x for x in readings if x.get('model') == fam and start <= x.get('at', 0) <= now and x.get('pct')]
        if not rs:
            if account_switch() > resets_at - 7 * 86400:
                out.append({'key': fam + '_week', 'label': fam + ' weekly', 'used': None, 'resets_at': resets_at, 'stale': True, 'estimate': 'no /usage reading yet on this account: bin/tower reading %s <percent>' % fam})
            continue
        last = max(rs, key=lambda x: x['at'])
        if last.get('source') == 'usage screen' and now - last['at'] < USAGE_READ_EVERY + 600:
            out.append({'key': fam + '_week', 'label': fam.capitalize() + ' weekly', 'used': float(last['pct']), 'resets_at': resets_at, 'stale': False, 'source': "read off Claude's /usage screen at %s" % time.strftime('%H:%M', time.localtime(last['at'])), 'reading_at': last['at']})
            continue
        spend_scan(start - 3600)
        at_reading = family_units(start, last['at'], prefixes, r)
        if at_reading <= 0:
            continue
        limit = at_reading / (last['pct'] / 100.0)
        used = family_units(start, now, prefixes, r) / limit * 100
        out.append({'key': fam + '_week', 'label': fam + ' weekly', 'used': min(999.0, used), 'resets_at': resets_at, 'stale': False, 'estimate': 'estimated from your /usage reading of %d%% on %s; refine it with: bin/tower reading %s <percent>' % (last['pct'], time.strftime('%a %d %b %H:%M', time.localtime(last['at'])), fam), 'reading_at': last['at']})
    return out

def limit_share():
    return _limit['value']

def limit_pct(model_id, **tokens):
    v = _limit['value']
    if not v:
        return None
    c = dict(dict.fromkeys(CLASSES, 0), **tokens)
    out = []
    for r, (mid, low, high) in v['per_pct'].items():
        u = _weighted(c, float(r)) / 1000000.0
        out += [u / high, u / low] + ([u / mid] if float(r) == v['read_w'] else [])
    mid = v['per_pct'][str(v['read_w'])][0]
    return {'pct': _weighted(c, v['read_w']) / 1000000.0 / mid, 'low': min(out), 'high': max(out)}
KEEPWARM_CUTOFF_H = 4.0
KEEPWARM_HOURS = (8, 23)
KEEPWARM_MIN_CONTEXT = 100000
KEEPWARM_MAX_CONTEXT = 200000
KEEPWARM_LEAD_S = (330, 60)
KEEPWARM_MAX_5H = 90
KEEPWARM_OFF = STATE_DIR + '/keepwarm.off'
KEEPWARM_LOG = HERE + '/logs/keepwarm.jsonl'
PING_TEXT = PING_PREFIX + ' from the Session Tower, not from the user: reply with the single word coconut and nothing else, no tools, no Spoken paragraph)'
_warm = {'pending': {}, 'disabled': {}, 'last_try': {}}

def keepwarm_log(**rec):
    try:
        with open(KEEPWARM_LOG, 'a') as f:
            f.write(json.dumps(dict(rec, at=round(time.time()))) + '\n')
    except OSError:
        pass

def input_box_empty(iterm_id):
    out = screen_text(iterm_id) if is_pane(iterm_id) else run(['osascript', '-e', 'tell application "iTerm2"\nrepeat with w in windows\nrepeat with t in tabs of w\nrepeat with s in sessions of t\nif (unique id of s) is "%s" then return contents of s\nend repeat\nend repeat\nend repeat\nreturn ""\nend tell' % iterm_id], timeout=8)
    lines = [l.rstrip() for l in out.splitlines() if l.strip()]
    tail = lines[-8:]
    rules = [i for i, l in enumerate(tail) if l.strip().startswith('─' * 10)]
    if len(rules) < 2 or rules[-1] - rules[-2] != 2:
        return False
    box = tail[rules[-2] + 1].replace('\xa0', ' ').strip()
    return box in ('❯', '>')

def screen_box(out):
    lines = [l.rstrip().replace('\xa0', ' ') for l in out.splitlines() if l.strip()]
    tail = lines[-14:]
    rules = [i for i, l in enumerate(tail) if l.strip().startswith('─' * 10)]
    if len(rules) < 2:
        return ('other', '', lines[-10:])
    box = [l.strip() for l in tail[rules[-2] + 1:rules[-1]]]
    if not box or not box[0].startswith(('❯', '>')) or re.match('^[❯>]\\s*\\d+\\.\\s', box[0]):
        return ('other', '', lines[-10:])
    text = '\n'.join([box[0][1:].strip()] + box[1:]).strip()
    top = len(lines) - len(tail) + rules[-2]
    return ('draft' if text else 'empty', text, lines[max(0, top - 5):top] + tail[rules[-2]:rules[-1] + 1])

def screen_text(iterm_id):
    if is_pane(iterm_id):
        return tmux_screen(iterm_id)
    return run(['osascript', '-e', ITERM_BY_ID % (iterm_id, 'return contents of s')], timeout=8)
SGR = re.compile('\\x1b\\[([0-9;:]*)([A-Za-z])')

def tmux_screen(pane):
    out = []
    for line in run([TTMUX, 'capture-pane', '-p', '-e', '-t', pane], timeout=5).splitlines():
        plain, bright, dim, at = ([], [], False, 0)
        for m in SGR.finditer(line):
            text = line[at:m.start()]
            plain.append(text)
            if not dim:
                bright.append(text)
            if m.group(2) == 'm':
                for c in (m.group(1) or '0').replace(':', ';').split(';'):
                    if c in ('', '0', '22'):
                        dim = False
                    elif c == '2':
                        dim = True
            at = m.end()
        plain.append(line[at:])
        if not dim:
            bright.append(line[at:])
        plain, bright = (''.join(plain), ''.join(bright))
        out.append(bright if plain.lstrip().startswith(('❯', '>')) and bright.strip() in ('❯', '>') else plain)
    return '\n'.join(out)

def input_box(iterm_id):
    state, text, _ = screen_box(screen_text(iterm_id))
    return (state, text)

def send_ping(iterm_id, tty):
    if is_pane(iterm_id):
        if subprocess.run([TTMUX, 'send-keys', '-t', iterm_id, '-l', PING_TEXT], capture_output=True, timeout=5).returncode:
            return 'not found'
        time.sleep(0.6)
        return tmux_enter(iterm_id)
    script = 'tell application "iTerm2"\nrepeat with w in windows\nrepeat with t in tabs of w\nrepeat with s in sessions of t\nif (unique id of s) is "%s" and (tty of s) is "/dev/%s" then\ntell s to write text "%s" newline NO\ndelay 0.6\ntell s to write text ""\nreturn "sent"\nend if\nend repeat\nend repeat\nend repeat\nreturn "not found"\nend tell' % (iterm_id, tty, PING_TEXT)
    return run(['osascript', '-e', script], timeout=10).strip()

def keepwarm_pass(sessions, imap, usage, now):
    if os.path.exists(KEEPWARM_OFF):
        return
    hour = time.localtime(now).tm_hour
    five = next((l['used'] for l in (usage or {}).get('limits', []) if l['key'] == 'five_hour' and (not l['stale'])), 0)
    for s in sessions:
        sid, tr = (s['sid'], TRANSCRIPTS.get(s['sid']))
        pend = _warm['pending'].get(sid)
        if pend and tr:
            hit = next((c for c in tr.ping_calls if c[0] >= pend['at'] - 5), None)
            if hit:
                ok = hit[2] < 5000 and hit[1] > 0.8 * pend['context']
                keepwarm_log(event='ping_ok' if ok else 'ping_MISS', sid=sid, name=s.get('name'), context=pend['context'], read=hit[1], write=hit[2])
                if not ok:
                    _warm['disabled'][sid] = 'a ping rewrote the cache (%d tokens written)' % hit[2]
                del _warm['pending'][sid]
            elif now - pend['at'] > 180:
                keepwarm_log(event='ping_unanswered', sid=sid, name=s.get('name'))
                _warm['disabled'][sid] = 'a ping got no answer'
                del _warm['pending'][sid]
        win = imap.get(s.get('tty') or '')
        left = (s.get('cache_expires') or 0) - now
        real = (tr.real_call_ts if tr else None) or 0
        s['keepwarm'] = {'pings': len([c for c in (tr.ping_calls if tr else []) if c[0] > real]), 'disabled': _warm['disabled'].get(sid), 'until': real + KEEPWARM_CUTOFF_H * 3600 if real else None}
        if sid in _warm['disabled'] or sid in _warm['pending'] or s['is_secretary'] or (not (win or s.get('tmux'))) or (s['status'] != 'idle') or (s['state'] == 'working') or (s['context'] < KEEPWARM_MIN_CONTEXT) or (s['context'] >= KEEPWARM_MAX_CONTEXT) or (not KEEPWARM_HOURS[0] <= hour < KEEPWARM_HOURS[1]) or (five >= KEEPWARM_MAX_5H) or (not KEEPWARM_LEAD_S[1] <= left <= KEEPWARM_LEAD_S[0]) or (not real) or (now - real > KEEPWARM_CUTOFF_H * 3600) or (now - _warm['last_try'].get(sid, 0) < 120):
            continue
        _warm['last_try'][sid] = now
        h = term_handle(s, win)
        if not input_box_empty(h):
            keepwarm_log(event='skipped_input_not_empty', sid=sid, name=s.get('name'))
            continue
        meta, why = live_check(sid, s['pid'], s['tty'])
        if not meta or meta.get('status') != 'idle':
            continue
        out = send_ping(h, s['tty'])
        keepwarm_log(event='ping_sent', sid=sid, name=s.get('name'), context=s['context'], idle_h=round((now - real) / 3600, 2), result=out)
        if out == 'sent':
            _warm['pending'][sid] = {'at': now, 'context': s['context']}

def keepwarm_report(days=7):
    since, ev = (time.time() - days * 86400, [])
    try:
        ev = [json.loads(l) for l in open(KEEPWARM_LOG)]
    except OSError:
        pass
    ev = [e for e in ev if e.get('at', 0) >= since]
    oks = [e for e in ev if e['event'] == 'ping_ok']
    ping_pct = sum(((limit_pct('', read=e['read']) or {'pct': 0})['pct'] for e in oks))
    saved, returns = (0.0, 0)
    for tr in TRANSCRIPTS.values():
        for ts, ctx in getattr(tr, 'warm_returns', []):
            if ts >= since:
                returns += 1
                saved += (limit_pct('', w1=ctx) or {'pct': 0})['pct']
    return {'enabled': not os.path.exists(KEEPWARM_OFF), 'days': days, 'pings': len(oks), 'misses': sum((1 for e in ev if e['event'] == 'ping_MISS')), 'unanswered': sum((1 for e in ev if e['event'] == 'ping_unanswered')), 'skipped_draft': sum((1 for e in ev if e['event'] == 'skipped_input_not_empty')), 'pings_cost_pct': round(ping_pct, 2), 'cold_wakes_avoided': returns, 'avoided_pct': round(saved, 2), 'net_pct': round(saved - ping_pct, 2), 'cutoff_h': KEEPWARM_CUTOFF_H, 'hours': KEEPWARM_HOURS, 'disabled': _warm['disabled']}
GLYPH = {'working': '◐', 'needs_you': '⚑', 'idle': '✳'}

def terminal_label(s, duplicates):
    project = re.sub('[_-]+', ' ', s['project']).strip()
    title = (s['title'] or '').strip()
    if s['is_secretary']:
        label = 'secretary'
    elif s['title_source'] == 'born' or title.lower().startswith(project.lower() + ':'):
        label = title
    elif not title or re.sub('[\\W_]+', '', title.lower()) == re.sub('[\\W_]+', '', project.lower()) or s['title_source'] == 'project':
        label = title or project
    else:
        label = title if project == 'home' else '%s: %s' % (project, title)
    if duplicates.get(label, 0) > 1 and s.get('name'):
        label += ' (%s)' % s['name'].rsplit('-', 1)[-1]
    return re.sub('[\\x00-\\x1f\\x7f|"\\\\]', ' ', label)[:90]

def apply_names(sessions, imap, ywin):
    counts = {}
    labels = {s['sid']: terminal_label(s, {}) for s in sessions}
    for l in labels.values():
        counts[l] = counts.get(l, 0) + 1
    renames = []
    for s in sessions:
        win = imap.get(s.get('tty') or '')
        if not win:
            continue
        label = terminal_label(s, counts)
        s['terminal_label'] = label
        if not win['name'].startswith(label):
            renames.append((win['iterm_id'], label))
        want = '%s %s' % (GLYPH[s['state']], label)
        yw = ywin.get(win['window'])
        if win['current'] and yw is not None and (yw.get('title') != want):
            try:
                fd = os.open('/dev/' + s['tty'], os.O_WRONLY | os.O_NOCTTY | os.O_NONBLOCK)
                try:
                    os.write(fd, ('\x1b]2;%s\x07' % want).encode())
                finally:
                    os.close(fd)
            except OSError:
                pass
    now = time.time()
    renames = [r for r in renames if now - _renamed.get(r, 0) > RENAME_EVERY]
    if renames and (not _rename_busy.locked()):
        for r in renames:
            _renamed[r] = now
        body = ''.join(('if (unique id of s) is "%s" then tell s to set name to "%s"\n' % r for r in renames))

        def go():
            with _rename_busy:
                run(['osascript', '-e', 'tell application "iTerm2"\nrepeat with w in windows\nrepeat with t in tabs of w\nrepeat with s in sessions of t\n%send repeat\nend repeat\nend repeat\nend tell' % body])
        threading.Thread(target=go, daemon=True).start()
RENAME_EVERY = 300
_renamed = {}
_rename_busy = threading.Lock()
_seen_lock = threading.Lock()

def load_seen():
    try:
        return json.load(open(SEEN_FILE))
    except Exception:
        return {}

def save_seen(seen):
    os.makedirs(STATE_DIR, exist_ok=True)
    tmp = SEEN_FILE + '.tmp'
    json.dump(seen, open(tmp, 'w'))
    os.replace(tmp, SEEN_FILE)
PAGES_SEEN_FILE = STATE_DIR + '/pages_seen.json'
PAGE_URL = re.compile('^https://claude\\.ai/(code/)?artifact/[A-Za-z0-9_-]+$')
SITE_PAGE_URL = re.compile('^http://127\\.0\\.0\\.1:%d/p/([A-Za-z0-9_.-]{1,80})/$' % int(os.environ.get('TOWER_SITE_PORT') or 7795))

def row_url_ok(u):
    return bool(PAGE_URL.match(u or '') or SITE_PAGE_URL.match(u or ''))

def text_key(url):
    m = SITE_PAGE_URL.match(url or '')
    return 'site-' + m.group(1) if m else (url or '').rsplit('/', 1)[-1]
IMPORTANT_LABEL = re.compile('^\\s*important\\b[\\s:,.!-]*', re.I)
QUIET_LABEL = re.compile('^\\s*quiet\\b[\\s:,.!-]*', re.I)
NEW_LABEL = re.compile('^\\s*new\\b[\\s:,.!-]*', re.I)
DONE_ONLY = re.compile('^\\s*new\\b[\\s:,.!-]*(done|fait|terminé|termine|applied|appliqué)\\b|nothing (else )?waits on you|rien ne vous attend', re.I)

def news_label(label):
    label = label or ''
    return bool(IMPORTANT_LABEL.match(label) or (NEW_LABEL.match(label) and (not DONE_ONLY.search(label))))
NEWS_RULE_SINCE = 1795293449
_pages = {'seen': None}
_pages_lock = threading.Lock()

def load_pages_seen():
    if _pages['seen'] is None:
        d = load_json(PAGES_SEEN_FILE, None)
        if not isinstance(d, dict) or 'since' not in d:
            d = {'since': time.time(), 'seen': {}}
            save_json(PAGES_SEEN_FILE, d)
        _pages['seen'] = d
    return _pages['seen']
MOVE_LABEL = re.compile('\\b(mov(ed|e)|switch|account|seat|copy|copied|republish)', re.I)

def page_view(a, seen_at, move=None):
    ts, imp, kind = (a['ts'], a['imp_ts'], a['kind'])
    if move:
        ts, imp = (max(a.get('later') or 0, move.get('ts') or 0) or ts, max(a.get('later_imp') or 0, move.get('imp_ts') or 0))
        kind = 'updated' if a.get('later') else move.get('kind') or kind
        if a.get('imp_ts') and (not MOVE_LABEL.search(a.get('imp_label') or 'moved')):
            imp = max(imp, a['imp_ts'])
            ts = max(ts, a['imp_ts'])
    level = 'important' if imp > seen_at else 'minor' if ts > seen_at else None
    if not move and level == 'important' and (a['ts'] > a['imp_ts']):
        level = 'minor'
    level = forced_level(a['url'], level, (move or {}).get('from'))
    return {'url': a['url'], 'title': a['title'] or 'page', 'ts': ts, 'kind': kind, 'publishes': a['n'], 'touched': a['touched'] if (a.get('touched') or 0) > ts else None, 'unseen': bool(level), 'level': level, 'label': a.get('imp_label') if move and level == 'important' else a.get('label')}

def account_switches():
    return []
MOVE_WINDOW = 12 * 3600
PAGE_MOVES_FILE = STATE_DIR + '/page_moves.json'
_moves = {'d': None, 'checked': set()}
_moves_lock = threading.Lock()

def page_project(cwd):
    return os.path.basename(os.path.expanduser((cwd or '').rstrip('/'))) or '?'

def page_moves():
    return {}

def forced_level(url, level, old=None):
    u = load_pages_seen().get('unread') or {}
    f = u.get(url) or (u.get(old) if old else None)
    if not f or level == 'important':
        return level
    return 'important' if f.get('level') == 'important' else level or 'minor'

def mark_pages_unread(url, important):
    with _pages_lock:
        d = load_pages_seen()
        d.setdefault('unread', {})[url] = {'level': 'important' if important else 'minor', 'at': time.time()}
        save_json(PAGES_SEEN_FILE, d)
    _snap['at'] = 0

def drop_unread_mark(url, upto):
    with _pages_lock:
        d = load_pages_seen()
        m = (d.get('unread') or {}).get(url)
        if not m or (m.get('at') or 0) > upto:
            return
        d['unread'].pop(url, None)
        save_json(PAGES_SEEN_FILE, d)
    _snap['at'] = 0
    log_action('page-unread-dropped-done', url)
PAGES_TRIAGE_FILE = STATE_DIR + '/pages_triage.json'
PAGES_TRIAGE_KEEP = 7 * 86400
PAGES_TRIAGE_TEXT = 'Triage the unread pages in their Pages list now: mark read, with a one-line reason, every page whose unread mark is outdated: what it says waits on them is done, answered or decided (on another page, by voice, by a box the user ticked), superseded by a later page, or it only reports finished work. Keep what still needs them and fresh answers the user has not read. Each page with its owner, label, top line and dates: curl -s http://127.0.0.1:' + str(PORT) + '/api/pages/triage. Mark read in one call: POST http://127.0.0.1:' + str(PORT) + '/api/page/seen with {"urls": [...], "by": "secretary", "why": {"<url>": "<reason>"}}; they go to Marked read in their Pages list, with Put back. When a page itself still says it waits on them, tell its agent in one line if you judge it worth it. %d pages unread, oldest first: %s'

def unread_page_rows():
    rows = [p for p in pages_payload(snapshot()) if (p.get('level') or p.get('answered')) and (not p.get('archived'))]
    return sorted(rows, key=lambda p: p.get('ts') or 0)

def pages_triage_list():
    hm = lambda t: time.strftime('%d %b %H:%M', time.localtime(t)) if t else None
    return [{'url': p['url'], 'open': p.get('site_url') or p['url'], 'title': p.get('title'), 'owner': p.get('session'), 'owner_live': bool(p.get('live')), 'level': 'answered' if p.get('answered') and (not p.get('level')) else p.get('level'), 'label': p.get('label'), 'top_line': p.get('update'), 'updated': hm(p.get('ts')), 'user_last_read': hm(p.get('read')), 'publishes': p.get('publishes'), 'projects': p.get('projects')} for p in unread_page_rows()]

def pages_triage_request():
    snap = _snap['data'] or snapshot()
    sec = next((x for x in (snap or {}).get('sessions') or [] if x.get('is_secretary') and x.get('name')), None)
    if not sec:
        return (503, {'error': 'No secretary session is running.'})
    rows = unread_page_rows()
    if not rows:
        return (200, {'queued': False, 'empty': True})
    room, items = (3400, [])
    for p in rows:
        it = '%s (%s, %s)' % (' '.join((p.get('title') or '').split())[:60], p.get('session') or 'no session', time.strftime('%d %b %H:%M', time.localtime(p.get('ts') or 0)))
        if room - len(it) < 0:
            items.append('and %d more in the list' % (len(rows) - len(items)))
            break
        items.append(it)
        room -= len(it) + 2
    body = {'owner': sec['name'], 'key': 'pages-triage-%d' % (time.time() * 1000), 'source': 'pages-triage', 'text': PAGES_TRIAGE_TEXT % (len(rows), '; '.join(items)), 'from': 'user', 'what': 'pressed "Clear what\'s outdated" in their Pages list'}
    return wake_session_queue(body)

def record_pages_triage(urls, why, info):
    now = time.time()
    with _pages_lock:
        tri = load_json(PAGES_TRIAGE_FILE, {})
        for u in urls:
            t, lv = info.get(u) or ('', None)
            tri[u] = {'at': now, 'why': ' '.join(str((why.get(u) if isinstance(why, dict) else why) or '').split())[:300], 'title': (t or '')[:200], 'level': lv}
        save_json(PAGES_TRIAGE_FILE, {k: v for k, v in tri.items() if (v or {}).get('at', 0) > now - PAGES_TRIAGE_KEEP})

def pages_triaged(rows):
    tri = load_json(PAGES_TRIAGE_FILE, {})
    if not tri:
        return []
    by = {p['url']: p for p in rows}
    cut = time.time() - PAGES_TRIAGE_KEEP
    out = [{'url': u, 'title': (by.get(u) or {}).get('title') or m.get('title') or u, 'why': m.get('why') or '', 'at': m['at'], 'level': m.get('level'), 'live': bool((by.get(u) or {}).get('live'))} for u, m in tri.items() if (m or {}).get('at', 0) > cut and (not ((by.get(u) or {}).get('level') or (by.get(u) or {}).get('answered')))]
    return sorted(out, key=lambda x: -x['at'])

def site_page_done(url):
    m = SITE_PAGE_URL.match(url or '')
    for sp in site_pages(fresh=True) or []:
        if isinstance(sp, dict) and (m and sp.get('name') == m.group(1) or url in (sp.get('replaces') or [])):
            return str(sp.get('update') or '').lstrip().lower().startswith('done')
    return False

def mark_pages_seen(urls):
    now = time.time()
    with _pages_lock:
        d = load_pages_seen()
        for u in urls:
            d['seen'][u] = now
            (d.get('unread') or {}).pop(u, None)
        save_json(PAGES_SEEN_FILE, d)
    if _snap['data']:
        flip_read(_snap['data'], {u: now for u in urls})
PAGES_ARCHIVED_FILE = STATE_DIR + '/pages_archived.json'
PAGES_PINNED_FILE = STATE_DIR + '/pages_pinned.json'
PAGES_OPENED_FILE = STATE_DIR + '/pages_opened.json'
_opened = {'d': None}

def load_pages_opened():
    if _opened['d'] is None:
        d = load_json(PAGES_OPENED_FILE, {})
        _opened['d'] = d if isinstance(d, dict) else {}
    return _opened['d']

def page_opened(url, snap):
    p, s = next(((p, s) for s in snap['sessions'] for p in s['pages'] if p['url'] == url), (None, None))
    m = SITE_PAGE_URL.match(url)
    if m and (not p):
        sp = next((x for x in site_pages() or [] if isinstance(x, dict) and x.get('name') == m.group(1)), {})
        p, s = ({'title': sp.get('title'), 'unseen': True}, site_owner(url, snap))
    with _pages_lock:
        d = load_pages_opened()
        old = d.get(url) or {}
        d[url] = {'at': time.time(), 'title': p['title'] if p else old.get('title'), 'session': s['title'] if s else old.get('session')}
        save_json(PAGES_OPENED_FILE, d)
    if p and p['unseen']:
        mark_pages_seen([url])
PAGE_ASKS_FILE = STATE_DIR + '/page_asks.json'
_sound_lock = threading.Lock()
READER_LOG = HERE + '/logs/reader.log'
READER_SNAP = HERE + '/logs/reader-snap'
_agent_turns = {}
_agent_lock = threading.Lock()
_answer_at = {}

def load_page_asks():
    d = load_json(PAGE_ASKS_FILE, {})
    return d if isinstance(d, dict) else {}
SUCC_FILE = STATE_DIR + '/successions.json'
_succ = {'mtime': None, 'data': {'links': {}, 'pending': []}}
_succ_lock = threading.Lock()

def successions():
    try:
        m = os.path.getmtime(SUCC_FILE)
    except OSError:
        m = None
    with _succ_lock:
        if m != _succ['mtime']:
            d = load_json(SUCC_FILE, {}) if m else {}
            _succ.update(mtime=m, data={'links': d.get('links') or {}, 'pending': d.get('pending') or []})
        return _succ['data']

def succession_chain(sid):
    links, out = (successions()['links'], [sid])
    while len(out) < 20:
        nxt = (links.get(out[-1]) or {}).get('new')
        if not nxt or nxt in out:
            break
        out.append(nxt)
    return out

def heir(sid, live):
    return next((x for x in reversed(succession_chain(sid)) if x in live), None)

def resolve_successions(sessions):
    if not successions()['pending']:
        return
    with open(SUCC_FILE + '.lock', 'a') as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        d = load_json(SUCC_FILE, {})
        links, keep, now = (d.get('links') or {}, [], time.time())
        for p in d.get('pending') or []:
            s = next((x for x in sessions if (x.get('tty') or '').replace('/dev/', '') == p.get('tty') and x['sid'] != p.get('old') and ((x.get('started') or 0) >= (p.get('at') or 0) - 120)), None)
            if s and p.get('old'):
                links[p['old']] = {'new': s['sid'], 'at': p.get('at'), 'via': 'spawn-session'}
                log_action('succession', p['old'], s['sid'])
            elif now - (p.get('at') or 0) < 900:
                keep.append(p)
        if keep != (d.get('pending') or []) or links != (d.get('links') or {}):
            save_json(SUCC_FILE, {'links': links, 'pending': keep})

def page_session(snap, url=None, sid=None):
    if sid:
        s = next((x for x in snap['sessions'] if x['sid'] == sid), None)
        if s or not url:
            return (s, None)
    if not url:
        return (None, None)
    if SITE_PAGE_URL.match(url):
        s = site_owner(url, snap)
        m = SITE_PAGE_URL.match(url)
        sp = next((x for x in site_pages() or [] if isinstance(x, dict) and x.get('name') == m.group(1)), {})
        if not s:
            it = closed_page_item(url)
            h = heir(it['sid'], {x['sid']: x for x in snap['sessions']}) if it else None
            s = next((x for x in snap['sessions'] if x['sid'] == h), None) if h else None
        return (s, {'url': url, 'title': sp.get('title')}) if s else (None, None)
    live = {x['sid']: x for x in snap['sessions']}
    hits = [(x, p) for x in snap['sessions'] for p in x['pages'] if p['url'] == url]
    if hits:
        s, p = max(hits, key=lambda h: max(h[1].get('ts') or 0, h[1].get('touched') or 0))
        start = s['sid']
    else:
        it = closed_page_item(url)
        if not it:
            return (None, None)
        s, start = (None, it['sid'])
        p = next(({'url': url, 'title': a.get('title')} for a in it.get('pages') or [] if a.get('url') == url), {'url': url, 'title': None})
    h = heir(start, live)
    if not h:
        return (None, None)
    if s and h == s['sid']:
        return (s, p)
    s = live[h]
    return (s, next((q for q in s['pages'] if q['url'] == url), p))

def agent_turns(sid):
    tr = TRANSCRIPTS.get(sid)
    if not tr or not os.path.exists(tr.path):
        return ([], [])
    with _agent_lock:
        r = _agent_turns.get(tr.path)
        if r is None:
            r = _agent_turns[tr.path] = TurnReader(tr.path, 60000, start=max(0, os.path.getsize(tr.path) - 8000000))
        r.refresh()
        del r.turns[:-60]
        return (r.view(last=30), list(r.queue))

def session_model(sid):
    try:
        with open(STATE_DIR + '/usage/model/%s.json' % sid) as f:
            m = json.load(f)
        if m.get('model'):
            return {'model': m.get('name') or m['model'], 'model_id': m['model'], 'effort': m.get('effort')}
    except (OSError, ValueError):
        pass
    tr = TRANSCRIPTS.get(sid)
    mid = getattr(tr, 'model', None) if tr else None
    return {'model': None, 'model_id': mid, 'effort': None} if mid else {}

def closed_page_item(url):
    items = list((_hist['items'] or load_json(HISTORY_FILE, {})).values())
    best = None
    for it in items:
        for a in it.get('pages') or []:
            if a.get('url') == url and (best is None or (a.get('ts') or 0) > best[0]):
                best = (a.get('ts') or 0, it)
    if best:
        return best[1]
    m = SITE_PAGE_URL.match(url or '')
    if not m:
        return None
    sp = next((x for x in site_pages() or [] if isinstance(x, dict) and x.get('name') == m.group(1)), None) or {}
    owner = sp.get('owner')
    if owner:
        sids = {sid for f in (KNOWN_FILE, CLOSED_FILE) for sid, v in load_json(f, {}).items() if isinstance(v, dict) and v.get('name') == owner}
        hits = [it for it in items if it.get('sid') in sids]
        if hits:
            return max(hits, key=lambda it: it.get('mtime') or 0)
    return next((it for it in map(closed_page_item, [u for u in sp.get('replaces') or [] if not SITE_PAGE_URL.match(u)]) if it), None)

def agent_payload(snap, url=None, sid=None):
    s, p = page_session(snap, url, sid)
    if not s:
        o = load_pages_opened().get(url or '') or {}
        out = {'live': False, 'session': o.get('session'), 'page': {'url': url, 'title': o.get('title')} if url else None, 'turns': [], 'build': int(os.path.getmtime(HERE + '/static/agent.html'))}
        it = closed_page_item(url) if url else None
        last = succession_chain(it['sid'])[-1] if it else None
        if it and last != it['sid']:
            it = next((x for x in list((_hist['items'] or {}).values()) if x.get('sid') == last), it)
        if it and it['sid'] not in live_sids():
            row = decorate(it, time.time(), load_json(KNOWN_FILE, {}), load_json(CLOSED_FILE, {}))
            out['session'] = row['title']
            out['closed'] = {k: row.get(k) for k in ('sid', 'title', 'name', 'model', 'context', 'last', 'warm', 'wake_cost', 'wake_limit', 'resumable', 'host_label', 'cwd')}
        return out
    turns = []
    seen, queue = agent_turns(s['sid'])
    for t in seen:
        if t['kind'] in ('you', 'voice', 'agent'):
            turns.append({'kind': t['kind'], 'who': t['who'], 'text': t['text'], 'ts': t['ts']})
        turns += [{'kind': x['kind'], 'who': None, 'text': x['text'], 'ts': x['ts'], 'queued': True} for x in t['steps'] if x['k'] == 'queued' and x['kind'] in ('you', 'voice')]
        if t['final']:
            turns.append({'kind': 'answer', 'final': t['final']['text'], 'ts': t['final']['ts'] or t['ts'], 'tools': sum((1 for x in t['steps'] if x['k'] == 'tool'))})
    return {'live': True, 'sid': s['sid'], 'session': s['title'], 'state': s['state'], 'latest': s['latest'] if s['state'] == 'working' else None, 'space': s.get('space'), 'can_talk': bool(s.get('tty')), 'page': {'url': p['url'], 'title': p['title']} if p else None, 'turns': turns, 'queued': [{'text': q[0], 'ts': q[1]} for q in queue], 'term': terminal_view(s) if s.get('tty') else None, 'tmux': s['tmux']['session'] if s.get('tmux') else None, 'context': s.get('context') or 0, 'warm': s.get('warm'), 'rotation': s.get('rotation'), 'limit': s.get('limit'), 'gravity_max': GRAVITY_MAX, 'brain': session_model(s['sid']), 'account': s.get('account_label'), 'host_label': s.get('host_label'), 'build': int(os.path.getmtime(HERE + '/static/agent.html'))}

def page_working(s, asks, tr):
    if s['state'] != 'working' or not s['pages'] or (s.get('last_prompt') or '').startswith(PING_PREFIX):
        return (None, None)
    since = s.get('finished') or s.get('started') or 0
    for p in s['pages']:
        path = ((tr.artifacts.get(p['url']) if tr else None) or {}).get('path')
        try:
            m = os.path.getmtime(os.path.join(os.path.expanduser(s.get('cwd') or '~'), os.path.expanduser(path))) if path else 0
        except OSError:
            m = 0
        if max(m, p['ts'] or 0) > since:
            return (p['url'], 'it is updating this page')
    for p in s['pages']:
        a = asks.get(p['url']) or {}
        if a.get('sid') == s['sid'] and (a.get('at') or 0) > since:
            return (p['url'], 'you asked about this page')
    said = (s.get('last_prompt') or '').lower()
    for p in s['pages']:
        if p['url'].rsplit('/', 1)[-1].lower() in said or (len(p['title']) > 8 and p['title'].lower() in said):
            return (p['url'], 'its latest instruction names this page')
    if time.time() - (s['pages'][0]['ts'] or 0) < 3 * 3600:
        return (s['pages'][0]['url'], 'this is its latest page')
    return (None, None)
_page_proj = {}
_rows_every = {}

def open_key(url):
    u = str(url or '').split('#')[0]
    m = re.match('^(http://127\\.0\\.0\\.1:\\d+/p/[A-Za-z0-9_.-]{1,80}/)', u)
    return m.group(1) if m else u

def open_info(url):
    k = open_key(url)
    if not row_url_ok(k):
        return None
    p = _rows_every.get(k)
    if p:
        return dict(p, why='archived' if p.get('archived') else 'listed')
    m = SITE_PAGE_URL.match(k)
    sp = next((x for x in list(_site['gone']) if m and x.get('name') == m.group(1)), None)
    o = load_pages_opened().get(k) or {}
    pin = load_json(PAGES_PINNED_FILE, {}).get(k)
    return {'url': k, 'title': (sp or {}).get('title') or o.get('title') or (m.group(1) if m else 'This page'), 'ts': o.get('at'), 'opened': o.get('at'), 'session': (sp or {}).get('owner') or o.get('session'), 'live': False, 'unseen': False, 'level': None, 'label': None, 'pinned': pin, 'archived': None, 'why': 'retired' if sp else 'unlisted'}
_page_noproj = {}

def pages_payload(snap, q='', archived=False):
    opened, asks, out, have = (load_pages_opened(), load_page_asks(), [], set())
    newest_ask = {}
    for a in asks.values():
        if isinstance(a, dict) and a.get('sid'):
            newest_ask[a['sid']] = max(newest_ask.get(a['sid'], 0), a.get('at') or 0)
    for s in snap['sessions']:
        tr = TRANSCRIPTS.get(s['sid'])
        wurl, why = page_working(s, asks, tr)
        for p in s['pages']:
            if p['url'] not in have:
                have.add(p['url'])
                a = asks.get(p['url']) or {}
                answered = bool(a and a.get('sid') == s['sid'] and (a['at'] >= newest_ask.get(s['sid'], 0)) and ((s['finished'] or 0) > a['at']))
                if answered:
                    ends = tr.news_ends if tr else []
                    if ends:
                        first = next((x for x in ends if x > a['at']), None)
                        if len(ends) >= 400 and ends[0] > a['at']:
                            first = None
                    else:
                        first = _answer_at.setdefault((p['url'], a['at']), s['finished'])
                    answered = bool(first) and first > (a.get('seen') or 0)
                t = tr.artifacts.get(p['url']) if tr else None
                out.append(dict(p, opened=(opened.get(p['url']) or {}).get('at'), sid=s['sid'], session=s['title'], project=s.get('cwd'), live=True, host_label=s.get('host_label'), answered=answered, path=(t or {}).get('path'), labels=(t or {}).get('labels'), desc=(t or {}).get('desc'), working=why if p['url'] == wurl else None, doing=s['latest'] if p['url'] == wurl else None, _quiet=(t or {}).get('born_last') or (t or {}).get('born')))
    if not _hist['scanning'] and time.time() - _hist['at'] > 120:
        threading.Thread(target=history_scan, daemon=True).start()
    live, closed_pages = ({s['sid'] for s in snap['sessions']}, {})
    known, closed = (load_json(KNOWN_FILE, {}), load_json(CLOSED_FILE, {}))
    for it in list((_hist['items'] or {}).values()):
        if it['sid'] in live or not it.get('pages'):
            continue
        cwd = (it.get('cwd') or '').rstrip('/')
        project = 'home' if cwd == HOME else os.path.basename(cwd) or '?'
        for a in it['pages']:
            url = a.get('url') or ''
            if url in have or not PAGE_URL.match(url) or (closed_pages.get(url) or {}).get('ts', 0) > (a.get('ts') or 0):
                continue
            closed_pages[url] = {'url': url, 'title': a.get('title') or 'page', 'ts': a.get('ts'), 'publishes': a.get('n') or 1, 'opened': (opened.get(url) or {}).get('at'), 'session': hist_title(it, known.get(it['sid']) or {}, closed.get(it['sid']) or {}, project), 'project': project, 'sid': it['sid'], 'live': False, 'unseen': bool(forced_level(url, None)), 'level': forced_level(url, None), 'label': a.get('label'), 'labels': a.get('labels'), 'path': a.get('path'), 'desc': a.get('desc'), 'host_label': it.get('host_label'), '_quiet': a.get('born_last') or a.get('born'), '_later': a.get('later')}
    have.update(closed_pages)
    out += closed_pages.values()
    rows = site_rows(snap, have, opened, load_pages_seen())
    have.update((r['url'] for r in rows))
    out += rows
    for url, o in opened.items():
        if url not in have and PAGE_URL.match(url):
            out.append({'url': url, 'title': o.get('title') or 'page', 'ts': o.get('at'), 'opened': o.get('at'), 'session': o.get('session'), 'sid': None, 'live': False, 'unseen': False, 'level': None, 'label': None})
    moves, gone = (page_moves(), set())
    for p in out:
        quiet, later, m = (p.pop('_quiet', None), p.pop('_later', None), moves.get(p['url']))
        if not m:
            continue
        mine = p['opened'] if (p['opened'] or 0) > (quiet or 0) + 300 else 0
        p['opened'] = max((opened.get(m['from']) or {}).get('at') or 0, mine or 0) or None
        if not p['live']:
            p['ts'] = max(later or 0, m.get('ts') or 0) or p['ts']
        p['moved_from'] = m['from']
        gone.add(m['from'])
    out = [p for p in out if p['url'] not in gone]
    retired = site_retired()
    if retired:
        pins = load_json(PAGES_PINNED_FILE, {})
        out = [p for p in out if pins.get(p['url']) or pins.get(p.get('moved_from')) or (p['url'] not in retired and p.get('moved_from') not in retired)]
    seen = load_pages_seen()['seen']
    bumps = dict(_site_bumps)
    for p in out:
        p['read'] = max(seen.get(p['url'], 0), seen.get(p.get('moved_from'), 0)) or None
        b = bumps.get(p['url'])
        if b and b['at'] > (p['ts'] or 0):
            p['ts'], p['label'], p['kind'] = (b['at'], b.get('label') or p.get('label'), 'updated')
    site, names = ({}, {x.get('name'): x['sid'] for x in snap['sessions'] if x.get('name')})
    for sp in site_pages() or []:
        if isinstance(sp, dict):
            for u in (sp.get('replaces') or []) + [SITE + '/p/%s/' % sp.get('name')]:
                site.setdefault(u, sp)
    for p in out:
        sp = site.get(p['url']) or site.get(p.get('moved_from'))
        p['site_url'] = SITE + '/p/%s/' % sp.get('name') if sp and sp.get('name') else None
        if sp:
            cur = re.sub('^\\s*(New|Important|Quiet)\\b[\\s:,.!-]*', '', str(sp.get('label') or ''), flags=re.I).strip()
            if cur:
                p['label'] = cur
            p['update'] = str(sp.get('update') or '')[:120] or None
            p['update_at'] = ua = iso_ts(sp.get('update_at')) if sp.get('update_at') else None
            their = max([TRANSCRIPTS[x].user_ts or 0 for x in {p.get('sid'), names.get(sp.get('owner'))} if x in TRANSCRIPTS] or [0])
            p['needs'] = bool(sp.get('needs')) and (not (ua and their > ua))
            p['answered_at'] = their if sp.get('needs') and (not p['needs']) else None
            p['words'] = sp.get('words') if isinstance(sp.get('words'), int) else None
        else:
            p['update'], p['needs'], p['update_at'], p['words'] = (None, False, None, page_words(p))
    out.sort(key=lambda p: -max(p['opened'] or 0, p['ts'] or 0, p['read'] or 0))
    arch, pins = (load_json(PAGES_ARCHIVED_FILE, {}), load_json(PAGES_PINNED_FILE, {}))
    for p in out:
        at = arch.get(p['url']) or arch.get(p.get('moved_from')) or 0
        p['pinned'] = pins.get(p['url']) or pins.get(p.get('moved_from')) or None
        p['archived'] = at if at and (at >= (p['ts'] or 0) or not p.get('unseen')) and (not p['pinned']) else None
    regs, projs, noproj = (load_regions(), load_projects(), {})
    other = [x['path'] for x in projs if x.get('fallback')]
    for p in out:
        p['region'], p['sub'] = page_region(p, regs)
        real = page_projects(p, projs)
        p['projects'] = real or other
        for u in (p.get('url'), p.get('site_url'), p.get('moved_from')):
            if u:
                _page_proj[u.split('#')[0]] = real
        if not real and (not p['archived']) and projs:
            k = p.get('site_url') or p['url']
            m = re.search('/p/([^/]+)/', p.get('site_url') or '')
            noproj[k] = {'title': p.get('title') or '', 'sid': p.get('sid'), 'owner': p.get('owner'), 'name': m.group(1) if m else p['url'], 'ts': p.get('ts') or 0, 'seen': (_page_noproj.get(k) or {}).get('seen') or time.time()}
    _page_noproj.clear()
    _page_noproj.update(noproj)
    every = {}
    for p in out:
        for u in (p.get('url'), p.get('site_url'), p.get('moved_from')):
            if u:
                every.setdefault(u, p)
    _rows_every.clear()
    _rows_every.update(every)
    if q.strip():
        return site_hits(search_pages(out, q), out, q)
    return [p for p in out if bool(p['archived']) == archived]
REGIONS_FILE = HERE + '/regions.json'
MAP_SPOTS_FILE = STATE_DIR + '/map_spots.json'
_regions = {'mtime': None, 'data': None, 'memo': {}}

def load_regions():
    try:
        m = os.path.getmtime(REGIONS_FILE)
        if m != _regions['mtime']:
            d = json.load(open(REGIONS_FILE))
            if isinstance(d, dict) and isinstance(d.get('groups'), list):
                _regions.update(mtime=m, data=d, memo={})
    except Exception:
        pass
    return _regions['data'] or {'groups': [], 'pages': {}}

def _folders(path, file=False):
    p = (path or '').strip()
    if p.startswith(HOME):
        p = p[len(HOME):]
    parts = [x.lower() for x in p.split('/') if x and x != '~']
    return parts[:-1] if file else parts

def page_region(p, regs):
    key = (p.get('url'), p.get('project'), p.get('path'), p.get('session'))
    memo = _regions['memo']
    if key in memo:
        return memo[key]
    projects = [(g.get('name'), pr) for g in regs.get('groups') or [] for pr in g.get('projects') or []]
    site = re.search('/p/([^/]+)/', p.get('site_url') or p.get('url') or '')
    hand = regs.get('pages') or {}
    hit = None
    want = hand.get(p.get('url')) or (hand.get(site.group(1)) if site else None)
    if want:
        g, _, pr = str(want).partition('/')
        hit = next(((gn, x.get('name')) for gn, x in projects if gn == g and (not pr or x.get('name') == pr) or x.get('name') == g), None)
    if not hit:
        for folder in list(reversed(_folders(p.get('project')))) + list(reversed(_folders(p.get('path'), file=True))):
            hit = next(((gn, x.get('name')) for gn, x in projects if any((fnmatch.fnmatchcase(folder, g.lower()) for g in x.get('folders') or []))), None)
            if hit:
                break
    if not hit:
        title = (p.get('session') or '').lower()
        hit = next(((gn, x.get('name')) for gn, x in projects if any((fnmatch.fnmatchcase(title, g.lower()) for g in x.get('titles') or []))), None)
    memo[key] = hit = hit or ('Other', 'Other')
    return hit
PROJECTS_FILE = HERE + '/projects.json'
_projects = {'mtime': None, 'flat': [], 'memo': {}}

def load_projects():
    try:
        m = os.path.getmtime(PROJECTS_FILE)
        if m != _projects['mtime']:
            d = json.load(open(PROJECTS_FILE))
            flat = []

            def walk(nodes, parent, depth):
                for n in nodes if isinstance(nodes, list) else []:
                    name = str((n or {}).get('name') or '').replace('/', '-').strip() if isinstance(n, dict) else ''
                    if not name:
                        continue
                    path = parent + '/' + name if parent else name
                    rules = {k: [str(g).lower() for g in n.get(k) or [] if isinstance(g, str)] for k in ('pages', 'folders', 'titles', 'sessions')}
                    flat.append({'path': path, 'name': name, 'depth': depth, 'lead': n.get('lead') or '', 'rules': rules, 'tag': str(n.get('tag') or '').strip(), 'fallback': bool(n.get('fallback'))})
                    walk(n.get('projects'), path, depth + 1)
            walk(d.get('projects') if isinstance(d, dict) else None, '', 0)
            _projects.update(mtime=m, flat=flat, memo={})
    except Exception:
        pass
    return _projects['flat']
PROJECT_KIND_RANK = {'pages': 4, 'titles': 3, 'sessions': 2, 'folders': 1}

def page_projects(p, flat):
    key = (p.get('url'), p.get('project'), p.get('path'), p.get('session'), p.get('title'), p.get('moved_from'))
    memo = _projects['memo']
    if key in memo:
        return memo[key]
    names = set()
    for u in (p.get('site_url'), p.get('url'), p.get('moved_from')):
        m = re.search('/p/([^/]+)/', u or '')
        if m:
            names.add(m.group(1).lower())
        if u:
            names.add(u.lower())
    folders = set(_folders(p.get('project'))) | set(_folders(p.get('path'), file=True))
    values = {'pages': names, 'folders': folders, 'titles': [(p.get('title') or '').lower()], 'sessions': [(p.get('session') or '').lower()]}
    best = {}
    for i, pr in enumerate(flat):
        for kind, rank in PROJECT_KIND_RANK.items():
            for g in pr['rules'][kind]:
                if any((fnmatch.fnmatchcase(v, g) for v in values[kind])):
                    literal = len(re.sub('[*?\\[\\]]', '', g))
                    score = (rank, not any((c in g for c in '*?[')), literal)
                    if score > best.get(pr['path'], ((0,), 0))[0]:
                        best[pr['path']] = (score, i)
    paths = [x for x in best if not any((y.startswith(x + '/') for y in best))]
    out = [max(paths, key=lambda x: (best[x][0], x.count('/'), -best[x][1]))] if paths else []
    memo[key] = out
    return out

def site_hits(found, pages, q):
    try:
        with urllib.request.urlopen(SITE + '/api/search?' + urllib.parse.urlencode({'q': q, 'limit': 60}), timeout=1.5) as r:
            hits = json.loads(r.read().decode())
    except Exception:
        return found
    if not isinstance(hits, list):
        return found
    by_url = {}
    for p in pages:
        by_url.setdefault(p['url'], p)
        if p.get('moved_from'):
            by_url.setdefault(p['moved_from'], p)
    have, out = ({r['url']: r for r in found}, list(found))
    for h in hits:
        p = next((by_url[u] for u in (h.get('replaces') or []) + [SITE + '/p/%s/' % h.get('page')] if u in by_url), None) if isinstance(h, dict) else None
        if not p or (have.get(p['url']) or {}).get('site_hit'):
            continue
        r = have.get(p['url'])
        if r is None:
            r = have[p['url']] = dict(p, hit='text')
            out.append(r)
        r['site_hit'] = {'where': h.get('where'), 'path': h.get('path')}
        if h.get('snippet') and (not r.get('snippet') or r.get('hit') == 'text'):
            r['snippet'] = str(h['snippet'])[:240]
    return out[:80]
PAGE_TEXT_DIR = STATE_DIR + '/page_text'
SEARCH_TIERS = (('title', 10), ('label', 5), ('session', 4), ('text', 2))
SEARCH_SKIP = set('a an the and or of to in on at for from with by about after before into over is are was it its this that my our your le la les l de des du d un une et ou pour sur avec en au aux dans par ce cette mon ma mes notre'.split())
_FOLD = {c: unicodedata.normalize('NFKD', chr(c))[0] for c in range(192, 592) if unicodedata.normalize('NFKD', chr(c))[0].isascii()}
_FOLD.update({304: 'I', 8217: "'", 8216: "'"})
_ptext = {}

def fold(t):
    return (t or '').translate(_FOLD).lower()

def html_text(raw):
    raw = re.sub('(?is)<(script|style|svg|noscript|template)\\b.*?</\\1\\s*>', ' ', raw)
    raw = re.sub('(?s)<!--.*?-->', ' ', raw)
    raw = re.sub('<[^>]+>', ' ', raw)
    return re.sub('\\s+', ' ', html.unescape(raw)).strip()

def _file_text(path):
    try:
        mtime = os.path.getmtime(path)
    except OSError:
        return None
    c = _ptext.get(path)
    if not c or c[0] != mtime:
        with open(path, errors='replace') as f:
            raw = f.read(4000000)
        text = (html_text(raw) if path.endswith(('.html', '.htm')) else re.sub('\\s+', ' ', raw))[:400000]
        folded = fold(text)
        c = _ptext[path] = (mtime, text, folded if len(folded) == len(text) else text.lower())
    return c

def page_text(p):
    path = p.get('path') or ''
    own = _file_text(path) if path.endswith(('.html', '.htm', '.md', '.txt')) and os.path.isfile(path) else None
    seen = _file_text(PAGE_TEXT_DIR + '/' + text_key(p['url']) + '.txt')
    if seen and own and (len(seen[1]) > 2 * len(own[1])):
        key = ('both', path, own[0], seen[0])
        c = _ptext.get(key)
        if not c:
            for k in [k for k in _ptext if isinstance(k, tuple) and k[1] == path]:
                del _ptext[k]
            c = _ptext[key] = (0, seen[1] + ' ' + own[1], seen[2] + ' ' + own[2])
        return (c[1], c[2])
    c = own or seen
    return (c[1], c[2]) if c else ('', '')
_pwords = {}

def page_words(p):
    try:
        text = page_text(p)[0]
    except Exception:
        return None
    if not text:
        return None
    c = _pwords.get(p['url'])
    if not c or c[0] != len(text):
        c = _pwords[p['url']] = (len(text), len(text.split()))
    return c[1]

def near(a, b):
    k = 1 if len(a) < 9 else 2
    if abs(len(a) - len(b)) > k or a[0] != b[0]:
        return False
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i] + [0] * len(b)
        for j, cb in enumerate(b, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb))
        if min(cur) > k:
            return False
        prev = cur
    return prev[-1] <= k

def search_pages(pages, q):
    words = []
    for w in re.findall('[a-z0-9]+', fold(q)):
        w = w[:-1] if len(w) > 3 and w.endswith('s') and (not w.endswith('ss')) else w
        if w not in words:
            words.append(w)
    words = [w for w in words if w not in SEARCH_SKIP] or words
    if not words:
        return pages
    pats = [(w, re.compile('\\b' + re.escape(w))) for w in words]
    found = []
    for rank, p in enumerate(pages):
        f = {'title': fold(p.get('title')), 'label': fold(' '.join(filter(None, [p.get('label'), p.get('desc')] + list(p.get('labels') or [])))), 'session': fold(' '.join(filter(None, [p.get('session'), p.get('project')])))}
        score, matched, hit, at = (0, 0, None, None)
        for w, pat in pats:
            best = 0
            for name, weight in SEARCH_TIERS:
                if name == 'text' and 'text' not in f:
                    f['orig'], f['text'] = page_text(p)
                m = pat.search(f[name])
                i = m.start() if m else f[name].find(w) if len(w) >= 3 else -1
                if i >= 0:
                    best = weight if m else weight / 2
                    if name == 'text' and at is None:
                        at = (i, len(w))
                    hit = hit or name
                    break
            if not best and len(w) >= 5 and any((near(w, x) for x in set(re.findall('[a-z0-9]+', f['title'] + ' ' + f['label'] + ' ' + f['session'])))):
                best, hit = (3, hit or 'title')
            if best:
                score, matched = (score + best, matched + 1)
        if matched:
            r = dict(p, hit=hit)
            if at:
                i, n, t = (at[0], at[1], f['orig'])
                a, b = (max(0, i - 70), min(len(t), i + n + 90))
                a = t.rfind(' ', 0, a) + 1 if a else 0
                r['snippet'] = ('… ' if a else '') + t[a:b].strip() + (' …' if b < len(t) else '')
            found.append((-score * (matched / len(words)) ** 2, rank, r))
    found.sort(key=lambda x: x[:2])
    return [x[2] for x in found[:80]]

def flip_read(data, marks):
    for s in data['sessions']:
        for p in s['pages']:
            if p['unseen'] and p['url'] in marks and (p['ts'] <= marks[p['url']]):
                p.update(unseen=False, level=None)
    data['pages_unseen'] = len({p['url'] for s in data['sessions'] for p in s['pages'] if p['unseen']})
    data['pages_important'] = len({p['url'] for s in data['sessions'] for p in s['pages'] if p['level'] == 'important'})

def clean(text, limit=420):
    if not text:
        return ''
    m = re.search('Spoken:\\s*(.+?)(?:\\n\\s*Notify:|\\Z)', text, re.S)
    if m:
        text = m.group(1)
    text = re.sub('```.*?```', ' ', text, flags=re.S)
    text = re.sub('[*_`#>|]+', '', text)
    text = re.sub('\\s+', ' ', text).strip()
    return text if len(text) <= limit else text[:limit].rsplit(' ', 1)[0] + ' …'

def voice_inbox():
    out = []
    for f in sorted(glob.glob(SECRETARY + '/inbox/*.txt')):
        try:
            head, _, text = open(f, errors='ignore').read(20000).partition('\n\n')
        except OSError:
            continue
        meta = dict((l.split('=', 1) for l in head.splitlines() if '=' in l))
        stem = os.path.basename(f)[:-4]
        ts = stem.split('-')[0]
        try:
            preparing = time.time() - os.path.getmtime(SECRETARY + '/inbox/' + stem + '.rendering') < 180
        except OSError:
            preparing = False
        out.append({'id': stem, 'from': (meta.get('from') or '?').strip(), 'lang': (meta.get('lang') or 'en').strip(), 'ts': int(ts) / 1000 if ts.isdigit() else os.path.getmtime(f), 'text': text.strip(), 'preparing': preparing})
    return out
_marked = {'key': None, 'data': []}
VOICE_MARKED_MAX = 400

def voice_marked(days=7):
    d = SECRETARY + '/spoken'
    try:
        key = (os.path.getmtime(d), int(time.time() // 60))
    except OSError:
        return []
    if _marked['key'] == key:
        return _marked['data']
    out, since = ([], time.time() - days * 86400)
    for f in glob.glob(d + '/*.txt'):
        try:
            if os.path.getmtime(f) < since:
                continue
            raw = open(f, errors='ignore').read(20000)
        except OSError:
            continue
        sts = re.findall('^status=(.*)$', raw, re.M)
        m = re.match('marked read via (secretary|tower-auto|tower) (\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d)', sts[-1]) if sts else None
        if not m:
            continue
        head, _, text = raw.partition('\n\n')
        meta = dict((l.split('=', 1) for l in head.splitlines() if '=' in l))
        stem = os.path.basename(f)[:-4]
        ts = stem.split('-')[0]
        at = time.mktime(time.strptime(m.group(2), '%Y-%m-%d %H:%M:%S'))
        out.append({'id': stem, 'from': (meta.get('from') or '?').strip(), 'lang': (meta.get('lang') or 'en').strip(), 'ts': int(ts) / 1000 if ts.isdigit() else at, 'at': at, 'by': {'tower': 'you', 'tower-auto': 'auto'}.get(m.group(1), 'secretary'), 'text': re.sub('^status=.*\\n?', '', text, flags=re.M).strip(), 'why': ''})
        out[-1]['why'] = (load_json(VOICE_RETIRED_FILE, {}).get(stem) or {}).get('why') or ''
        try:
            out[-1]['why'] = out[-1]['why'] or open(SECRETARY + '/triage/' + stem + '.why', errors='ignore').read(600).strip().splitlines()[0]
        except (OSError, IndexError):
            pass
    out.sort(key=lambda m: (-m['at'], -m['ts']))
    _marked.update(key=key, data=out[:VOICE_MARKED_MAX])
    return _marked['data']
VOICE_SAID_FILE = SECRETARY + '/said.jsonl'
VOICE_SAID_READ_FILE = STATE_DIR + '/voice_said_read.json'
VOICE_SAID_TRIAGE_FILE = STATE_DIR + '/voice_said_triage.json'
_said = {'key': None, 'data': []}

def voice_said(days=3):
    try:
        st = os.stat(VOICE_SAID_FILE)
    except OSError:
        return []
    key = (st.st_mtime, st.st_size, int(time.time() // 600))
    if _said['key'] != key:
        try:
            with open(VOICE_SAID_FILE, 'rb') as f:
                f.seek(max(0, st.st_size - 2000000))
                raw = f.read().decode('utf-8', 'replace')
        except OSError:
            return []
        out, since = ([], time.time() - days * 86400)
        for line in raw.splitlines():
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if not isinstance(d, dict) or not str(d.get('text') or '').strip():
                continue
            at = iso_ts(d.get('at')) or 0
            how, stopped = (d.get('how'), d.get('end') == 'stopped')
            if at < since or d.get('end') == 'read' or (not (how == 'direct' or (how == 'inbox' and stopped))):
                continue
            num = lambda v: round(float(v), 1) if isinstance(v, (int, float)) else None
            out.append({'id': 'said-' + (re.sub('[^0-9A-Za-z_-]', '', str(d.get('id') or '')) or str(int(at * 1000)))[:60], 'from': str(d.get('from') or 'secretary').strip() or 'secretary', 'lang': str(d.get('lang') or 'en'), 'ts': at, 'text': str(d['text']).strip()[:4000], 'said': 'direct' if how == 'direct' else 'cut', 'stopped': stopped, 'heard_s': num(d.get('heard_s')), 'total_s': num(d.get('total_s'))})
        _said.update(key=key, data=out[-150:])
    read, early = (load_json(VOICE_SAID_READ_FILE, {}), load_json(VOICE_SAYING_READ_FILE, {}))
    return [m for m in _said['data'] if m['id'] not in read and (not any((m['id'].endswith('-' + p) and m['ts'] >= at - 600 for p, at in early.items())))]
_saying = {}
VOICE_SAYING_READ_FILE = STATE_DIR + '/voice_saying_read.json'

def pid_alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, ValueError):
        return False

def voice_saying():
    now, seen = (time.time(), {})
    for f in glob.glob(SECRETARY + '/deferred/*.txt'):
        try:
            head, _, text = open(f, errors='ignore').read(20000).partition('\n\n')
        except OSError:
            continue
        meta = dict((l.split('=', 1) for l in head.splitlines() if '=' in l))
        if text.strip() and pid_alive(os.path.basename(f)[:-4]):
            seen[os.path.basename(f)[:-4]] = {'text': text.strip(), 'lang': (meta.get('lang') or 'en').strip(), 'state': 'Voice coming after the current audio'}
    for f in glob.glob(SECRETARY + '/saying/*.json'):
        d = load_json(f, {})
        if isinstance(d, dict) and str(d.get('text') or '').strip() and pid_alive(os.path.basename(f)[:-5]):
            seen[os.path.basename(f)[:-5]] = {'text': str(d['text']).strip(), 'lang': str(d.get('lang') or 'en'), 'from': str(d.get('from') or 'secretary'), 'state': 'Voice coming'}
    try:
        pid, state = (open(SECRETARY + '/tts.pid').read().strip(), open(SECRETARY + '/tts.state').read().strip() if os.path.exists(SECRETARY + '/tts.state') else '')
    except OSError:
        pid, state = ('', '')
    try:
        lang, _, text = open(SECRETARY + '/tts.text', errors='ignore').read(20000).split('\n', 2)
        if pid.isdigit() and text.strip() and pid_alive(pid):
            seen[pid] = {'text': text.strip(), 'lang': lang.strip() or 'en', 'state': 'Voice coming'}
    except (OSError, ValueError):
        pass
    for p, d in seen.items():
        _saying[p] = dict(_saying.get(p) or {'ts': now, 'from': 'secretary'}, **d)
    if pid in _saying and state in ('playing', 'paused'):
        _saying[pid]['state'] = 'Speaking now' if state == 'playing' else 'Paused'
    voice_said()
    for p in list(_saying):
        m = _saying[p]
        done = any((s['id'].endswith('-' + p) and s['ts'] >= m['ts'] - 30 for s in _said['data'][-20:]))
        if done or (p not in seen and (not pid_alive(p))):
            del _saying[p]
    early = load_json(VOICE_SAYING_READ_FILE, {})
    return [{'id': 'saying-' + p, 'from': m['from'], 'lang': m['lang'], 'ts': m['ts'], 'text': m['text'][:4000], 'saying': m['state']} for p, m in sorted(_saying.items(), key=lambda x: -x[1]['ts']) if not early.get(p, 0) >= m['ts'] - 600]

def voice_said_marked():
    tri, rd = (load_json(VOICE_SAID_TRIAGE_FILE, {}), load_json(VOICE_SAID_READ_FILE, {}))
    if not tri and (not rd):
        return []
    voice_said()
    return [dict(m, at=(tri[m['id']] or {}).get('at') or m['ts'], why=(tri[m['id']] or {}).get('why') or '', by='secretary') if m['id'] in tri else dict(m, at=rd[m['id']], why='', by='you') for m in _said['data'] if m['id'] in tri or m['id'] in rd]
VOICE_TRIAGE_FILE = STATE_DIR + '/voice_triage.json'
VOICE_TRIAGE_TEXT = 'Triage the voice notes waiting in their panel now: mark read, with a one-line reason, every note that is outdated (already handled, answered on a page the user has read, superseded by a later note), and keep what still needs them. Queue notes: inbox_mark_read.sh --by secretary, with triage/<stem>.why. Spoken ones (ids said-...): POST http://127.0.0.1:' + str(PORT) + '/api/voice/read with {"ids": [...], "by": "secretary", "why": {"<id>": "<reason>"}}. Both go to the fold of notes marked read in their panel, with Put back. %d notes wait, oldest first: %s'

def voice_triage_request(by_user, new=0, since=0):
    snap = _snap['data']
    sec = next((x for x in (snap or {}).get('sessions') or [] if x.get('is_secretary') and x.get('name')), None)
    if not sec:
        return (503, {'error': 'No secretary session is running.'})
    notes = sorted((snap.get('voice_inbox') or []) + (snap.get('voice_said') or []), key=lambda m: m['ts'])
    if not notes:
        return (200, {'queued': False, 'empty': True})
    hm = lambda t: time.strftime('%d %b %H:%M', time.localtime(t))
    listing = '; '.join(('%s, from %s, %s: %s' % (m['id'], m['from'], hm(m['ts']), ' '.join(m['text'].split())[:80]) for m in notes))
    body = {'owner': sec['name'], 'key': 'voice-triage-%d' % (time.time() * 1000), 'source': 'voice-triage', 'text': VOICE_TRIAGE_TEXT % (len(notes), listing)}
    if by_user:
        body.update({'from': 'user', 'what': 'pressed "Clear what\'s outdated" in the voice notes'})
    else:
        body.update({'from': 'triage', 'what': '%d new voice note%s since %s' % (new, '' if new == 1 else 's', time.strftime('%H:%M', time.localtime(since)))})
    return wake_session_queue(body)

def voice_triage_watchdog(snap):
    if not snap:
        return
    st, now = (load_json(VOICE_TRIAGE_FILE, {}), time.time())
    last = st.get('at') or 0
    if now - last < 3600:
        return
    save_json(VOICE_TRIAGE_FILE, dict(st, at=now))
    new = [m for m in (snap.get('voice_inbox') or []) + (snap.get('voice_said') or []) if m['ts'] > last]
    if not new:
        log_action('voice-triage-skip', 'no new note since', time.strftime('%H:%M', time.localtime(last)) if last else 'start')
        return
    code, out = voice_triage_request(False, len(new), last or now - 3600)
    log_action('voice-triage', 'hourly', len(new), code)
PUT_BACK = 'source "$1/lib.sh"; stem="$2"; f="$SPOKEN_DIR/$stem.txt"\n[[ -f "$f" ]] || { echo gone; exit 0; }\nlocked=0; inbox_lock && locked=1\ngrep -v \'^status=\' "$f" > "$INBOX_DIR/$stem.tmp" && mv "$INBOX_DIR/$stem.tmp" "$INBOX_DIR/$stem.txt" && rm -f "$f" && log "inbox: put back by the tower: $stem" && echo back\n[[ "$locked" == 1 ]] && inbox_unlock'

def put_voice_back(stem):
    return run(['/bin/bash', '-c', PUT_BACK, 'put-back', os.path.dirname(INBOX_MARK_READ), stem], timeout=15).strip()
SECRETARY_TRANSCRIPTS = PROJECTS_DIR + '/' + re.sub('[^A-Za-z0-9]', '-', HOME + '/tower-of-agents/secretary/secretary')
REPORT_MSG = re.compile('^\\[Agent report\\] project: ([^|\\n]+?) \\| session: ([0-9a-f]{8})', re.M)
PEER_MSG = re.compile('<cross-session-message from="uds:[^"]*?(\\d+)\\.sock" from-name="([^"]*)"')
POST_CALL = re.compile('inbox_post\\.sh((?:\\s+--\\w+(?:\\s+(?:"(?:[^"\\\\]|\\\\.)*"|\\\'[^\\\']*\\\'|[^\\s-]\\S*))?)*)')
POST_FROM = re.compile('--from\\s+("(?:[^"\\\\]|\\\\.)*"|\\\'[^\\\']*\\\'|\\S+)')
REPORT_FILE = re.compile('reports/([0-9a-f]{8})-\\d+\\.txt')
_posts = {}

def name_words(name):
    name = re.sub('-[0-9a-f]{2}$', '', (name or '').strip().lower()).replace('tower-of-agents/secretary', 'secretary')
    return set(re.findall('[a-z0-9]+', name)) - {'the'}

def likeness(a, b):
    a, b = (name_words(a), name_words(b))
    return len(a & b) / len(a | b) if a and b else 0

def scan_posts(since):
    try:
        paths = [p for p in glob.glob(SECRETARY_TRANSCRIPTS + '/*.jsonl') if os.path.getmtime(p) >= since - 60]
    except OSError:
        paths = []
    for p in set(_posts) - set(paths):
        if not os.path.exists(p):
            del _posts[p]
    for p in paths:
        st = _posts.setdefault(p, {'off': 0, 'asks': [], 'posts': []})
        try:
            with open(p, 'rb') as f:
                f.seek(st['off'])
                chunk = f.read()
        except OSError:
            continue
        chunk = chunk[:chunk.rfind(b'\n') + 1]
        st['off'] += len(chunk)
        for raw in chunk.splitlines():
            if not (b'inbox_post' in raw or b'[Agent report]' in raw or b'cross-session-message' in raw):
                continue
            try:
                d = json.loads(raw)
            except Exception:
                continue
            if d.get('isSidechain'):
                continue
            ts, t = (parse_ts(d.get('timestamp', '')), d.get('type'))
            if t == 'user' or (t == 'attachment' and (d.get('attachment') or {}).get('type') == 'queued_command'):
                c = (d.get('message') or {}).get('content') if t == 'user' else (d.get('attachment') or {}).get('prompt')
                text = c if isinstance(c, str) else '\n'.join((b.get('text', '') for b in c or [] if isinstance(b, dict) and b.get('type') == 'text'))
                st['asks'] += [{'ts': ts, 'sid8': sid8, 'name': proj.strip()} for proj, sid8 in REPORT_MSG.findall(text)]
                st['asks'] += [{'ts': ts, 'pid': int(pid), 'name': name} for pid, name in PEER_MSG.findall(text)]
                del st['asks'][:-40]
            elif t == 'assistant':
                for b in (d.get('message') or {}).get('content') or []:
                    if not (isinstance(b, dict) and b.get('type') == 'tool_use' and (b.get('name') == 'Bash')):
                        continue
                    cmd = str((b.get('input') or {}).get('command') or '')
                    for m in POST_CALL.finditer(cmd):
                        fm = POST_FROM.search(m.group(1))
                        sender = fm.group(1).strip('"\'') if fm else 'agent'
                        rf = REPORT_FILE.search(cmd, m.end(), m.end() + 300)
                        if rf:
                            ask = {'sid8': rf.group(1), 'name': sender}
                        else:
                            cands = [a for a in st['asks'] if a['ts'] and ts and (ts - 3600 < a['ts'] <= ts) and (likeness(sender, a['name']) > 0)]
                            ask = max(cands, key=lambda a: (ts - a['ts'] < 120, likeness(sender, a['name']), a['ts']), default=None)
                        st['posts'].append({'ts': ts, 'from': sender, 'ask': ask})

def voice_targets(notes, sessions):
    if not notes:
        return notes
    scan_posts(min((m['ts'] for m in notes)))
    posts = [p for st in _posts.values() for p in st['posts']]
    live = [s for s in sessions if not s['is_secretary'] and (not s['retired_secretary'])]
    for m in notes:
        post = max((p for p in posts if p['from'] == m['from'] and p['ts'] and (m['ts'] - 600 <= p['ts'] <= m['ts'] + 5)), key=lambda p: p['ts'], default=None)
        ask = post['ask'] if post else None
        if m['from'].strip().lower() == 'secretary':
            s, exact = (next((x for x in sessions if x['is_secretary']), None), True)
        else:
            s = ask and next((x for x in live if (x['sid'].startswith(ask['sid8']) if ask.get('sid8') else x['pid'] == ask['pid'] and (x['name'] or ask['name']) == ask['name'])), None)
            exact = bool(s)
            if not s:
                name = ask['name'] if ask else m['from']
                s = max((x for x in live if likeness(name, x['project']) > 0), key=lambda x: (likeness(name, x['project']), x['ranked']), default=None)
        m.update(sid=s['sid'] if s else None, to=s['title'] if s else None, space=s.get('space') if s else None, exact=exact if s else False)
        m['topic'] = voice_topic(m, s, sessions)
    return notes
VOICE_TOPICS = []
_voice_pg = {'at': 0, 'list': [], 'memo': {}, 'busy': threading.Lock()}

def voice_page_refresh():
    if not _voice_pg['busy'].acquire(blocking=False):
        return
    try:
        snap = _snap['data']
        if not snap:
            return
        _voice_pg['at'] = time.time()
        ev = {}
        try:
            with open(ACTIONS_LOG, errors='ignore') as f:
                for line in f:
                    if '\tsite-published\t' in line:
                        parts = line.split('\t')
                        try:
                            ev.setdefault(parts[2], []).append(time.mktime(time.strptime(parts[0], '%Y-%m-%dT%H:%M:%S')))
                        except (ValueError, IndexError):
                            pass
        except OSError:
            pass
        out = []
        for p in pages_payload(snap) + pages_payload(snap, archived=True):
            if not (p.get('url') and p.get('title')):
                continue
            name = p.get('site') or (re.search('/p/([^/]+)/', p.get('site_url') or '') or [None, None])[1]
            tr = TRANSCRIPTS.get(p.get('sid')) if p.get('sid') else None
            a = (tr.artifacts.get(p['url']) if tr else None) or {}
            times = sorted({t for t in [p.get('ts'), a.get('born'), a.get('born_last'), a.get('later'), a.get('ts')] + ev.get(name, []) if t})
            out.append({'url': p['url'], 'title': ' '.join(str(p['title']).split()), 'ts': p.get('ts') or 0, 'times': times, 'sid': p.get('sid'), 'owner': p.get('owner') or ''})
        _voice_pg['list'], _voice_pg['memo'] = (out, {})
    except Exception as e:
        log_action('voice-pages-error', repr(e)[:200])
    finally:
        _voice_pg['busy'].release()
EXTERNAL_SITES = {'drive.google.com': 'Google Drive', 'docs.google.com': 'Google Docs', 'youtube.com': 'YouTube', 'github.com': 'GitHub', 'notion.so': 'Notion'}

def note_page_line(mid, pages):
    pg = (note_head(mid).get('page') or '').strip()
    base = pg.split('#')[0].split('?')[0]
    if PAGE_URL.match(base) or SITE_PAGE_URL.match(base):
        p = next((p for p in pages if p['url'] == base), None)
        return {'url': p['url'], 'title': p['title']} if p else {'url': base, 'title': 'its page'}
    if re.match('^https?://[^\\s<>"]+$', pg):
        u = urllib.parse.urlsplit(pg)
        host = (u.hostname or '').lower()
        host = host[4:] if host.startswith('www.') else host
        if host in ('127.0.0.1', 'localhost'):
            name = 'the Session Tower' if u.port == PORT else 'a page on this Mac (port %s)' % u.port if u.port else 'a page on this Mac'
        else:
            name = EXTERNAL_SITES.get(host) or host or 'the link'
        return {'url': pg, 'title': name, 'external': True}
    return None

def voice_page_for(m, pages, heads=False):
    hd = note_headers(m['id']) if heads and VOICE_ID.match(m.get('id') or '') else {}
    if PAGE_URL.match(hd.get('page', '')) or SITE_PAGE_URL.match(hd.get('page', '')):
        p = next((p for p in pages if p['url'] == hd['page']), None)
        return p or {'url': hd['page'], 'title': 'its page', 'ts': 0}
    text = ' '.join((m.get('text') or '').lower().split())
    named = [p for p in pages if len(p['title']) >= 12 and p['title'].lower() in text]
    if named:
        return max(named, key=lambda p: (len(p['title']), p['ts']))
    if (m.get('from') or '').strip().lower() == 'secretary':
        return None
    mine = [p for p in pages if m.get('exact') and m.get('sid') and (p['sid'] == m['sid'])]
    mine = mine or [p for p in pages if p['owner'] and likeness(m.get('from'), p['owner']) >= 0.5]
    if not mine:
        return None
    last = [(max((t for t in p['times'] if t <= m['ts'] + 600), default=0), p) for p in mine]
    t, p = max(last, key=lambda x: x[0])
    return p if t else min(mine, key=lambda p: p['times'][0] if p['times'] else p['ts'])
VOICE_PAGES_FILE = STATE_DIR + '/voice_note_pages.json'
_voice_fixed = {'d': None}

def voice_pages(notes, heads=False):
    now = time.time()
    if now - _voice_pg['at'] > 60 and (not _voice_pg['busy'].locked()):
        threading.Thread(target=voice_page_refresh, daemon=True).start()
    memo = _voice_pg.setdefault('memo', {})
    if _voice_fixed['d'] is None:
        _voice_fixed['d'] = load_json(VOICE_PAGES_FILE, {})
    fixed, changed = (_voice_fixed['d'], False)
    for m in notes:
        mid = m.get('id') or ''
        line = note_page_line(mid, _voice_pg['list']) if heads and VOICE_ID.match(mid) else None
        if line:
            m['page'] = line
            continue
        if mid in fixed:
            m['page'] = fixed[mid].get('page')
            continue
        k = (mid, m.get('sid'), m.get('exact'))
        if k not in memo:
            p = voice_page_for(m, _voice_pg['list'], heads)
            memo[k] = {'url': p['url'], 'title': p['title']} if p else None
        m['page'] = memo[k]
        if mid and _voice_pg['list'] and (now - (m.get('ts') or now) > 600):
            fixed[mid], changed = ({'page': memo[k], 'at': now}, True)
    if changed:
        for k in [k for k, v in fixed.items() if now - v.get('at', 0) > 30 * 86400]:
            del fixed[k]
        save_json(VOICE_PAGES_FILE, fixed)
    return notes

def project_tag(s, frm=''):
    flat = load_projects()
    folders = set(_folders((s or {}).get('project')))
    names = [str(x).lower().replace('_', ' ') for x in ((s or {}).get('title'), (s or {}).get('name'), frm) if x]
    hits = [pr for pr in flat if any((fnmatch.fnmatchcase(f, g) for f in folders for g in pr['rules']['folders'])) or any((fnmatch.fnmatchcase(n, g) for n in names for g in pr['rules']['sessions']))]
    if not hits:
        return None
    top = hits[0]['path'].split('/')[0]
    for h in sorted((h for h in hits if h['path'].split('/')[0] == top), key=lambda h: -h['depth']):
        if h['tag']:
            return h['tag']
    node = next((x for x in flat if x['path'] == top), None)
    return node and (node['tag'] or node['name'])
_note_hd = {}

def note_head(mid):
    if mid not in _note_hd:
        if len(_note_hd) > 3000:
            _note_hd.clear()
        _note_hd[mid] = note_headers(mid) if VOICE_ID.match(mid or '') else {}
    return _note_hd[mid]

def paths_tag(paths, flat):
    if not paths:
        return None
    top = paths[0].split('/')[0]
    for path in sorted((x for x in paths if x.split('/')[0] == top), key=lambda x: -x.count('/')):
        node = next((x for x in flat if x['path'] == path), None)
        if node and node['tag']:
            return node['tag']
    node = next((x for x in flat if x['path'] == top), None)
    return node and (node['tag'] or node['name'])

def voice_topic(m, s=None, sessions=()):
    frm = (m.get('from') or '').strip().lower()
    if frm != 'secretary':
        t = project_tag(s, m.get('from') or '')
        if t:
            return t
    hd = note_head(m.get('id') or '')
    name = hd.get('session')
    if name:
        t = project_tag(next((x for x in sessions if x.get('name') == name), None), name)
        if t:
            return t
    pg = m.get('page') if isinstance(m.get('page'), dict) else {}
    url = (hd.get('page') or pg.get('url') or '').split('#')[0]
    if url:
        flat = load_projects()
        t = paths_tag(_page_proj.get(url) or page_projects({'url': url}, flat), flat)
        if t:
            return t
    if frm != 'secretary':
        name = ' '.join((x for x in (m.get('from'), m.get('to'), s and s.get('project'), s and s.get('title')) if x)).lower().replace('_', ' ')
        for label, words, _ in VOICE_TOPICS:
            if any((w in name for w in words)):
                return label
    return ''
INBOX_MARK_READ = HOME + '/tower-of-agents/secretary/scripts/mac/secretary/inbox_mark_read.sh'
VOICE_ID = re.compile('^\\d+-[A-Za-z0-9_-]+$')
VOICE_RETIRED_FILE = STATE_DIR + '/voice_retired.json'
VOICE_RETIRE_GRACE = 5
_retire = {'at': 0, 'busy': threading.Lock()}

def note_headers(stem):
    head = None
    for d in ('inbox', 'spoken'):
        try:
            head = open(SECRETARY + '/' + d + '/' + stem + '.txt', errors='ignore').read(4000).partition('\n\n')[0]
            break
        except OSError:
            continue
    if head is None:
        return {}
    return {k.strip(): v.strip() for k, v in (l.split('=', 1) for l in head.splitlines() if '=' in l)}

def retire_reasons(notes, sessions):
    seen, opened = (load_pages_seen()['seen'], load_pages_opened())
    hm = lambda t: time.strftime('%H:%M', time.localtime(t))
    out = []
    for m in notes:
        if m.get('preparing'):
            continue
        hd = note_headers(m['id'])
        sid = m['sid'] if m.get('exact') else None
        if hd.get('session'):
            want = hd['session'].lower()
            s = next((x for x in sessions if x['sid'].startswith(want) or (x.get('name') or '').lower() == want), None)
            sid = s['sid'] if s else None
        s = next((x for x in sessions if x['sid'] == sid), None) if sid else None
        if s and (s['is_secretary'] or s['retired_secretary']):
            continue
        t0, why = (m['ts'] + VOICE_RETIRE_GRACE, None)
        tr = TRANSCRIPTS.get(sid) if sid else None
        urls = [hd['page']] if PAGE_URL.match(hd.get('page', '')) else list(tr.artifacts) if tr else []
        for u in urls:
            r = max(seen.get(u, 0), (opened.get(u) or {}).get('at') or 0)
            if r > t0:
                a = tr.artifacts.get(u) if tr else None
                why = 'you read its page%s at %s' % (' "' + a['title'] + '"' if a and a.get('title') else '', hm(r))
                break
        if not why and tr and ((tr.user_ts or 0) > t0):
            why = 'you wrote to %s at %s, after this note' % (s['title'] if s else 'its session', hm(tr.user_ts))
        if why:
            out.append((m['id'], why, sid))
    return out

def retire_voice_notes(notes, sessions):
    if not notes or os.path.exists(STATE_DIR + '/voice_retire.off') or time.time() - _retire['at'] < 20 or _retire['busy'].locked():
        return
    _retire['at'] = time.time()
    hits = retire_reasons(notes, sessions)
    if not hits or not os.path.exists(INBOX_MARK_READ):
        return

    def go():
        with _retire['busy']:
            lines = {tuple(l.split()) for l in run(['/bin/bash', INBOX_MARK_READ, '--by', 'tower-auto'] + [h[0] for h in hits], timeout=15).splitlines()}
            done = [h for h in hits if ('read', h[0]) in lines]
            if not done:
                return
            with _pages_lock:
                d = load_json(VOICE_RETIRED_FILE, {})
                for stem, why, sid in done:
                    d[stem] = {'why': why, 'at': time.time(), 'sid': sid}
                save_json(VOICE_RETIRED_FILE, d)
            for stem, why, sid in done:
                log_action('voice-retired', stem, why)
            ids = {h[0] for h in done}
            if _snap['data']:
                _snap['data']['voice_inbox'] = [m for m in _snap['data']['voice_inbox'] if m['id'] not in ids]
            _marked['key'] = None
    threading.Thread(target=go, daemon=True).start()

def mark_voice_read(ids):
    if not os.path.exists(INBOX_MARK_READ):
        return None
    lines = {tuple(l.split()) for l in run(['/bin/bash', INBOX_MARK_READ, '--by', 'tower'] + ids, timeout=15).splitlines()}
    read, gone = ([i for i in ids if ('read', i) in lines], [i for i in ids if ('gone', i) in lines])
    if _snap['data']:
        _snap['data']['voice_inbox'] = [m for m in _snap['data']['voice_inbox'] if m['id'] not in read + gone]
    return (read, gone)

def headset():

    def read(name):
        try:
            return open('%s/%s' % (SECRETARY, name)).read().strip()
        except OSError:
            return None
    problems = []
    for f in sorted(glob.glob(SECRETARY + '/health/*')):
        if os.path.basename(f) == 'memory':
            continue
        try:
            parts = open(f, errors='ignore').read().strip().split('\t', 1)
        except OSError:
            continue
        if len(parts) == 2 and parts[1].strip().lower() != 'ok':
            problems.append({'topic': os.path.basename(f), 'since': parts[0], 'problem': parts[1].strip()})
    return {'state': read('headset_state'), 'problems': problems}
MEMORY_LOG = SECRETARY + '/memory.log'
MEMORY_LEVELS = {1: 'normal', 2: 'warning', 4: 'critical'}
_mem_episode = {'since': None}

def memory_alert():
    try:
        when, text = open(SECRETARY + '/health/memory', errors='ignore').read().strip().split('\t', 1)
    except (OSError, ValueError):
        return None
    text = text.strip()
    if not text or text.lower() == 'ok':
        _mem_episode['since'] = None
        return None
    try:
        at = time.mktime(time.strptime(when[:19], '%Y-%m-%d %H:%M:%S'))
    except ValueError:
        at = time.time()
    _mem_episode['since'] = min(_mem_episode['since'] or at, at)
    n = re.search('for (\\d+) minutes', text)
    since = min(_mem_episode['since'], at - int(n.group(1)) * 60) if n else _mem_episode['since']
    m = re.search('pressure level (\\d+), (\\d+) percent compressed', text)
    b = re.search('the biggest: (.+)$', text)
    level = int(m.group(1)) if m else None
    a = {'since': time.strftime('%H:%M', time.localtime(since)), 'problem': text.split(' (')[0], 'level': level, 'level_name': MEMORY_LEVELS.get(level), 'compressed': int(m.group(2)) if m else None, 'biggest': b.group(1) if b else None, 'biggest_at': None}
    log = memory_log_biggest()
    if log:
        a['biggest'], a['biggest_at'] = log
    return a

def memory_log_biggest(max_age=420):
    try:
        with open(MEMORY_LOG, 'rb') as f:
            f.seek(0, 2)
            f.seek(max(0, f.tell() - 8192))
            line = f.read().decode('utf-8', 'ignore').strip().splitlines()[-1]
        at = time.mktime(time.strptime(line[:19], '%Y-%m-%d %H:%M:%S'))
    except (OSError, IndexError, ValueError):
        return None
    if time.time() - at > max_age:
        return None
    sizes = {}
    for part in line.split(' | ')[1:]:
        m = re.match('\\s*\\d+\\s+([\\d.]+)([KMG])[+-]?\\s+(.*)$', part)
        if not m:
            continue
        mb, cmd = (float(m.group(1)) * {'K': 1 / 1024, 'M': 1, 'G': 1024}[m.group(2)], m.group(3))
        app = re.search('/([^/]+)\\.app/', cmd)
        argv = cmd.split()
        name = app.group(1) if app else os.path.basename(argv[0]) if argv else '?'
        if name == 'Python' or (not app and name.startswith('python')):
            script = argv[2] if argv[1:2] == ['-m'] and len(argv) > 2 else argv[1] if len(argv) > 1 and (not argv[1].startswith('-')) else None
            if script:
                name = 'python ' + os.path.basename(script)
        sizes[name] = sizes.get(name, 0) + mb
    if not sizes:
        return None
    top = sorted(sizes.items(), key=lambda x: -x[1])[:4]
    return (', '.join(('%s %s' % (n, '%.1f GB' % (mb / 1024) if mb >= 1024 else '%d MB' % mb) for n, mb in top)), time.strftime('%H:%M', time.localtime(at)))
WINDOWS = {'five_hour': ('5 hour', 5 * 3600), 'seven_day': ('weekly', 7 * 86400)}
ACCOUNTS_FILE = STATE_DIR + '/accounts.json'
_acct = {'mtime': None, 'key': None, 'key_at': 0}

def accounts():
    d = load_json(ACCOUNTS_FILE, {})
    return [a for a in (d.get('accounts') if isinstance(d, dict) else None) or [] if isinstance(a, dict) and a.get('id')]

def default_account():
    if time.time() - _acct['key_at'] > 60:
        _acct.update(key=account_key(), key_at=time.time())
    return next((a['id'] for a in accounts() if _acct['key'] and a.get('login_key') == _acct['key']), None)

def session_account(sid, default):
    aid = load_json(STATE_DIR + '/usage/model/%s.json' % sid, {}).get('account') or default
    label = next((a.get('label') or a['id'] for a in accounts() if a['id'] == aid), aid)
    return (aid, label)

def usage_limits(best, now):
    limits = []
    for key, v in (best.get('rate_limits') or {}).items():
        if not isinstance(v, dict) or v.get('used_percentage') is None:
            continue
        label, length = WINDOWS.get(key) or ((key[len('seven_day_'):].replace('_', ' ').title() + ' weekly', 7 * 86400) if key.startswith('seven_day_') else (key.replace('_', ' '), None))
        used, resets = (float(v['used_percentage']), v.get('resets_at'))
        item = {'key': key, 'label': label, 'used': used, 'resets_at': resets, 'stale': bool(resets and resets < now)}
        if length and resets and (resets > now):
            elapsed = max(0.02, 1 - (resets - now) / length)
            item['projected'] = min(999.0, used / elapsed)
        limits.append(item)
    return limits

def usage_by_account():
    default, best = (default_account(), {})
    for f in glob.glob(STATE_DIR + '/usage/*.json') + glob.glob(STATE_DIR + '/usage/by-account/*.json'):
        try:
            d = json.load(open(f))
        except Exception:
            continue
        aid = d.get('account') or default or '?'
        if aid not in best or d.get('at', 0) > best[aid].get('at', 0):
            best[aid] = d
    for f in glob.glob(STATE_DIR + '/usage/api/*.json'):
        try:
            d = json.load(open(f))
        except Exception:
            continue
        aid, cur = (d.get('account'), best.get(d.get('account')))
        if not aid:
            continue
        if not cur or d.get('at', 0) > cur.get('at', 0):
            best[aid] = d
        elif time.time() - d.get('at', 0) < 3600:
            extra = {k: v for k, v in (d.get('rate_limits') or {}).items() if k not in (cur.get('rate_limits') or {})}
            if extra:
                best[aid] = dict(cur, rate_limits=dict(cur.get('rate_limits') or {}, **extra))
    return best

def subscription_usage():
    by = usage_by_account()
    best = by.get(default_account() or '?') or (max(by.values(), key=lambda d: d.get('at', 0)) if by and (not accounts()) else None)
    if not best:
        return None
    now = time.time()
    limits = usage_limits(best, now)
    week = next((l for l in limits if l['key'] == 'seven_day' and (not l['stale'])), None)
    if week and (not any((k not in WINDOWS for k in best.get('rate_limits') or {}))):
        try:
            for item in model_limit_estimate(week['resets_at']):
                if item.get('used') is not None:
                    elapsed = max(0.02, 1 - (week['resets_at'] - now) / (7 * 86400))
                    item['projected'] = min(999.0, item['used'] / elapsed)
                limits.append(item)
        except Exception as e:
            print('model limit error:', e, flush=True)
    return {'at': best.get('at'), 'limits': limits}
_tokens = {'at': 0, 'have': set()}

def account_tokens():
    if time.time() - _tokens['at'] > 60:
        have = set()
        for a in accounts():
            r = subprocess.run(['security', 'find-generic-password', '-s', 'Session Tower: Claude account', '-a', a['id']], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if r.returncode == 0:
                have.add(a['id'])
        _tokens.update(at=time.time(), have=have)
    return _tokens['have']

def gemini_credit():
    return None

def usage_accounts():
    by, now, default, tokens = (usage_by_account(), time.time(), default_account(), account_tokens())
    out = []
    for a in accounts():
        d = by.get(a['id'])
        full = bool((load_json(STATE_DIR + '/accounts/%s/config/.claude.json' % a['id'], {}).get('oauthAccount') or {}).get('accountUuid'))
        out.append({'id': a['id'], 'label': a.get('label') or a['id'], 'plan': a.get('plan'), 'default': a['id'] == default, 'usable': a['id'] == default or a['id'] in tokens or full, 'full': full or a['id'] == default, 'at': d.get('at') if d else None, 'limits': usage_limits(d, now) if d else []})
    return out

def account_signin(aid):
    a = next((x for x in accounts() if x['id'] == aid), None)
    if not a or not re.fullmatch('[a-z0-9-]{1,40}', aid):
        return (404, {'error': 'No such account.'})
    how = 'login' if aid in account_tokens() else 'add'
    out = run([HERE + '/bin/spawn-session', '--no-tmux', '--no-flip', '--no-tile', '--title', 'Sign in: %s' % (a.get('label') or aid), '%s %s %s' % (shlex.quote(HERE + '/bin/tower-account'), how, aid)], timeout=40).strip()
    _tokens['at'] = 0
    log_action('account-signin', aid, out[-80:])
    return (200, {'ok': True}) if 'iterm=' in out else (409, {'error': 'The terminal window did not open.'})
UNATTENDED_NAMES = {'tower-usage'}

def build_snapshot():
    now = time.time()
    metas = []
    for f in glob.glob(SESSIONS_DIR + '/*.json'):
        try:
            d = json.load(open(f))
            os.kill(int(d['pid']), 0)
            metas.append(d)
        except Exception:
            continue
    ttys, spares = ({}, set())
    if metas:
        for line in run(['ps', '-o', 'pid=,tty=,command=', '-p', ','.join((str(m['pid']) for m in metas))]).splitlines():
            p = line.split(None, 2)
            if len(p) < 3:
                continue
            if 'bg-spare' in p[2]:
                spares.add(int(p[0]))
            elif p[1] != '??':
                ttys[int(p[0])] = p[1]
    metas = [m for m in metas if int(m['pid']) not in spares and (m.get('name') or '').strip() not in UNATTENDED_NAMES]
    try:
        for i, m in enumerate(remote_metas()):
            m['pid'] = REMOTE_PID0 + i
            if m['shadow']:
                ttys[m['pid']] = m['shadow']['tty']
            metas.append(m)
    except Exception as e:
        print('remote sessions:', e, flush=True)
    imap, ywin, panes = (iterm_map(), yabai_windows(), tmux_state()['panes'])
    if any((t not in imap for t in ttys.values() if t not in panes)):
        imap = iterm_map(max_age=0)
    try:
        secretary_sid = open(SECRETARY + '/secretary_claude_session').read().strip()
    except OSError:
        secretary_sid = ''
    if not any((m['sessionId'] == secretary_sid for m in metas)):
        reg = secretary_iterm()
        if reg.startswith('tmux:%'):
            at = next((t for t, pn in panes.items() if pn.get('pane') == reg[5:]), None)
            secretary_sid = next((m['sessionId'] for m in metas if at and ttys.get(int(m['pid'])) == at), secretary_sid)
    try:
        born_titles = json.load(open(TITLES_FILE))
    except Exception:
        born_titles = {}
    with _seen_lock:
        seen, dirty = (load_seen(), False)
        pages_seen = load_pages_seen()
        moves = page_moves()
        new_of = {m['from']: new for new, m in moves.items()}
        sessions = []
        for m in metas:
            sid, pid, cwd = (m['sessionId'], int(m['pid']), m.get('cwd', ''))
            tr = transcript_for(sid, cwd, m.get('base'))
            try:
                led = json.load(open('%s/ledger/%s.json' % (SECRETARY, sid)))
            except Exception:
                led = {}
            tty = ttys.get(pid)
            win = imap.get(tty) if tty else None
            yw = ywin.get(win['window']) if win else None
            usage = (tr.usage if tr else None) or {}
            ctx = sum((usage.get(k) or 0 for k in ('input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens')))
            call_ts = tr.call_ts if tr else None
            ttl = TTL_1H if tr and tr.saw_1h or not tr else TTL_5M
            expires = call_ts + ttl if call_ts else None
            base, rd = price(tr.model if tr else '')
            cold_cost = ctx * base * W1H / 1000000.0
            warm_cost = ctx * base * rd / 1000000.0
            warm = bool(expires and expires > now)
            status = m.get('status') or 'idle'
            if tr and tr.in_ping and tr.real_call_ts:
                activity = tr.real_call_ts
                if str(led.get('summary') or '').strip().lower().startswith('coconut'):
                    led = dict(led, summary=None)
            else:
                activity = max([x for x in (call_ts, led.get('updated'), (m.get('statusUpdatedAt') or 0) / 1000 if status != 'busy' else None) if x] or [m.get('startedAt', 0) / 1000])
            needs = bool(led.get('needs_attention')) and status != 'busy'
            if status == 'waiting':
                needs = True
                led = dict(led, reason='waiting for you: %s' % m.get('waitingFor') if m.get('waitingFor') else 'a question is waiting in its terminal')
            state = 'working' if status == 'busy' else 'needs_you' if needs else 'idle'
            focused = bool(yw and yw.get('has-focus') and win.get('current'))
            if sid not in seen:
                seen[sid] = 0 if needs else activity
                dirty = True
            if focused and state != 'working' and (seen[sid] < activity):
                seen[sid] = activity
                dirty = True
            unseen = state != 'working' and activity > seen[sid] + 1
            if state == 'working':
                latest = (tr.tool if tr and tr.tool else '') or clean(tr.text if tr else '', 200) or led.get('state', '')
            else:
                latest = clean(led.get('summary')) or clean(tr.text if tr else '') or clean(tr.away if tr else '')
            project = os.path.basename(cwd.rstrip('/')) or 'home'
            if cwd.rstrip('/') == HOME:
                project = 'home'
            idle_for = now - activity
            born = (born_titles.get(win['iterm_id']) if win else None) or born_titles.get(sid) or born_titles.get(m.get('name') or '') or (born_titles.get(panes[tty]['session']) if tty and panes.get(tty) else None)
            named = (tr.title if tr and tr.title else None) or (m.get('name') if m.get('nameSource') != 'derived' else None)
            mid_ = tr.model if tr else ''
            project = 'home' if cwd.rstrip('/') == HOME else os.path.basename(cwd.rstrip('/')) or 'home'
            calls_day, cold_day, measured = rhythm(tr, now)
            rot = rotation(ctx, warm, base, rd, calls_day, cold_day, project)
            rot['rhythm_measured'] = measured
            share = {'warm': limit_pct(mid_, read=ctx), 'cold': limit_pct(mid_, w1=ctx), 'stay_day': limit_pct(mid_, read=ctx * calls_day, w1=ctx * cold_day), 'fresh_saves': limit_pct(mid_, w1=max(0, ctx - rotation_model('cold', project)[0])), 'night_saves': limit_pct(mid_, w1=max(0, ctx - rotation_model('warm', project)[0]))} if ctx and limit_share() else None
            sessions.append({'sid': sid, 'pid': pid, 'name': m.get('name'), 'kind': m.get('kind'), 'tty': tty, 'title': born or named or (led.get('project') if sid == secretary_sid else None) or project.replace('_', ' '), 'title_source': 'born' if born else 'claude' if named else 'project', 'project': project, 'cwd': cwd.replace(HOME, '~'), 'is_secretary': sid == secretary_sid, 'retired_secretary': sid != secretary_sid and cwd.rstrip('/') == HOME + '/tower-of-agents/secretary/secretary', 'state': state, 'status': status, 'reason': led.get('reason') or '', 'latest': latest, 'last_prompt': clean(tr.last_prompt if tr else '', 200), 'activity': activity, 'unseen': unseen, 'focused': focused, 'interacted': (tr.user_ts if tr else None) or m.get('startedAt', 0) / 1000, 'finished': tr.news_ts if tr else None, 'started': m.get('startedAt', 0) / 1000, 'model': (tr.model or '').replace('claude-', '') if tr else '', 'account': session_account(sid, default_account())[0], 'account_label': session_account(sid, default_account())[1], 'context': ctx, 'calls': tr.calls if tr else 0, 'rotation': rot, 'limit': share, 'cache_expires': expires, 'cache_ttl': ttl, 'warm': warm, 'wake_cost': warm_cost if warm else cold_cost, 'cold_cost': cold_cost, 'space': yw.get('space') if yw else None, 'display': yw.get('display') if yw else None, 'can_focus': bool(win) or bool(tty and panes.get(tty)), 'tmux': panes.get(tty) if tty else None, 'close_candidate': state == 'idle' and (not warm) and (idle_for > CLOSE_IDLE_S) and (cold_cost >= CLOSE_COST), 'near_wall': ctx > 900000, 'pages': sorted((page_view(a, max(pages_seen['since'], pages_seen['seen'].get(a['url'], 0), pages_seen['seen'].get((moves.get(a['url']) or {}).get('from'), 0)), moves.get(a['url'])) for a in tr.artifacts.values() if new_of.get(a['url']) not in tr.artifacts), key=lambda p: -p['ts']) if tr else []})
            if m.get('host'):
                s_ = sessions[-1]
                s_.update(host=m['host'], host_label=m['host_label'], pid=None, remote_pid=m.get('remote_pid'), can_talk_remote=bool(m.get('shadow')))
                suffix = ' (%s)' % m['host_label']
                if s_['title'].endswith(suffix):
                    s_['title'] = s_['title'][:-len(suffix)]
                if m.get('stale_since') is not None:
                    s_.update(state='idle', status='unreachable', latest='%s unreachable%s' % (m['host_label'], ' since %s' % time.strftime('%H:%M', time.localtime(m['stale_since'])) if m['stale_since'] else ''))
        if dirty:
            save_seen(seen)
    if NAMER:
        try:
            apply_names([x for x in sessions if not x.get('host')], imap, ywin)
        except Exception as e:
            print('namer error:', e, flush=True)
    usage_now = subscription_usage()
    try:
        keepwarm_pass([x for x in sessions if not x.get('host')], imap, usage_now, now)
    except Exception as e:
        print('keepwarm error:', e, flush=True)
    try:
        remember_labels(sessions)
    except Exception as e:
        print('labels error:', e, flush=True)
    try:
        resolve_successions([x for x in sessions if not x.get('host')])
    except Exception as e:
        print('successions error:', e, flush=True)
    for s in sessions:
        s['ranked'] = max([s['interacted'], s['finished'] or 0] + [p['ts'] for p in s['pages'][:1]])
    sessions.sort(key=lambda s: -s['ranked'])
    return {'now': now, 'sessions': sessions, 'build': int(os.path.getmtime(HERE + '/static/index.html')), 'gravity_max': GRAVITY_MAX, 'pages_unseen': len({p['url'] for s in sessions for p in s['pages'] if p['unseen']}), 'pages_important': len({p['url'] for s in sessions for p in s['pages'] if p['level'] == 'important'}), 'app_outdated': app_outdated(), 'server_outdated': server_outdated(), 'secretary_missing': secretary_missing(sessions), 'rotation_samples': [{'kind': x['kind'], 'role': x['role'], 'onboard_tokens': (x['note_usd'] + x['onboard_usd']) / (W1H * x['base']) * 1000000.0, 'fresh_context': x['fresh_context']} for x in ROTATION_SAMPLES], 'evening': time.localtime(now).tm_hour >= 19 or time.localtime(now).tm_hour < 5, 'voice_inbox': voice_pages(voice_inbox_current(sessions), heads=True), 'voice_marked': voice_pages(voice_targets(sorted(voice_marked() + voice_said_marked(), key=lambda m: (-m['at'], -m['ts']))[:VOICE_MARKED_MAX], sessions), heads=True), 'voice_said': voice_pages(voice_targets(voice_said(), sessions)), 'voice_saying': voice_targets(voice_saying(), sessions), 'voice_triage': True, 'voice_mode': os.path.exists(SECRETARY + '/voice_mode.on'), 'headset': headset(), 'memory': memory_alert(), 'claude_version': claude_version(), 'claude_min': CLAUDE_MIN_VERSION, 'usage': subscription_usage(), 'usage_accounts': usage_accounts(), 'limit_share': limit_share(), 'gemini': gemini_credit()}

def voice_inbox_current(sessions):
    notes = voice_targets(voice_inbox(), sessions)
    try:
        retire_voice_notes(notes, sessions)
    except Exception as e:
        log_action('voice-retire-error', repr(e)[:200])
    return notes
_snap = {'at': 0, 'data': None}
_show = {'url': None, 'title': None, 'at': 0}
APP_VERSION = 48
_app = {'old': 0, 'new': 0, 'reader': 0, 'check': 0}
_snap_lock = threading.Lock()

def app_outdated():
    return _app['old'] > _app['new'] and time.time() - _app['old'] < 20
SERVER_STARTED = time.time()

def server_outdated():
    try:
        m = os.path.getmtime(os.path.abspath(__file__))
    except OSError:
        return ''
    return time.strftime('%H:%M', time.localtime(m)) if m > SERVER_STARTED + 1 and time.time() - m > 90 else ''
APP_PROC = 'Session Tower.app/Contents/MacOS/SessionTower'

def full_restart(server=True):
    app = subprocess.run(['pgrep', '-f', APP_PROC], capture_output=True).returncode == 0
    clean = 'env -i HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" SHELL="$SHELL" TMPDIR="$TMPDIR" LANG="${LANG:-en_US.UTF-8}"'
    tower = shlex.quote(HERE + '/bin/tower')
    sh = 'sleep 0.5; '
    if app:
        sh += 'pkill -f %s; for i in $(seq 1 20); do pgrep -f %s >/dev/null || break; sleep 0.2; done; ' % (shlex.quote(APP_PROC), shlex.quote(APP_PROC))
    if server:
        sh += '%s stop; sleep 1; %s /bin/bash -lc %s; ' % (tower, clean, shlex.quote(HERE + '/bin/tower start'))
        sh += 'for i in $(seq 1 120); do curl -sf -m 2 -o /dev/null http://127.0.0.1:%d/ && break; sleep 0.5; done; ' % PORT
    if app:
        sh += 'open -a "$HOME/Applications/Session Tower.app"'
    subprocess.Popen(['/bin/bash', '-c', sh], cwd=HERE, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    return app
REMOTES = {}
REMOTE_PID0 = 10 ** 9

def remote_last_ok(r):
    return 0

def remote_session_files(r):
    return []

def remote_live_sids():
    return set()

def remote_shadows():
    return []

def remote_metas():
    return []

def snapshot(max_age=2.5):
    with _snap_lock:
        if not _snap['data'] or time.time() - _snap['at'] > max_age:
            t0 = time.time()
            data = build_snapshot()
            late = {u: t for u, t in list(load_pages_seen()['seen'].items()) if t >= t0}
            if late:
                flip_read(data, late)
            _snap.update(at=t0, data=data)
        return _snap['data']
MEMORY_GUARD = HOME + '/tower-of-agents/secretary/scripts/mac/secretary/memory_guard.sh'
_guard = {'at': 0, 'proc': None}
COMPACT_LOG = HOME + '/Library/Logs/claude-compactions/compactions.jsonl'
_compact = {}

def compaction_problem(snap):
    why = []
    for path in (HOME + '/.claude/settings.json', HOME + '/.claude.json'):
        try:
            d = json.load(open(path))
        except (OSError, ValueError):
            continue
        if d.get('autoCompactEnabled') is False:
            why.append('autoCompactEnabled is false in %s' % path.replace(HOME, '~'))
        env = d.get('env') if isinstance(d.get('env'), dict) else {}
        for k in ('DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT'):
            if str(env.get(k, '')).strip().lower() not in ('', '0', 'false'):
                why.append('%s is set in %s' % (k, path.replace(HOME, '~')))
    if why:
        return 'auto-compact is off: ' + '; '.join(why)
    if snap:
        try:
            with open(COMPACT_LOG, 'rb') as f:
                f.seek(max(0, os.path.getsize(COMPACT_LOG) - 4096))
                last = max((json.loads(l).get('at', 0) for l in f.read().decode(errors='ignore').splitlines()[1:] if l.strip()))
        except Exception:
            last = None
        now = time.time()
        missed = sorted((x for x in snap.get('sessions', []) if not x.get('host') and x['state'] != 'working' and ((x.get('context') or 0) > 200000) and (70 * 60 < now - (x.get('activity') or now) < 12 * 3600)), key=lambda x: x['activity'])
        if len(missed) >= 2 and last is not None and (last < missed[0]['activity'] + 55 * 60):
            lim = [(l.get('label') or l.get('key'), l['used']) for l in (snap.get('usage') or {}).get('limits') or [] if isinstance(l.get('used'), (int, float)) and (not l.get('stale'))]
            high = [(k, u) for k, u in lim if u >= 80]
            why = 'most likely the plan near its limit (%s), which makes Claude Code hold it back' % ', '.join(('%s at %d%%' % (k, u) for k, u in high)) if high else "not the plan's limit (%s); cause not known yet" % ', '.join(('%s at %d%%' % (k, u) for k, u in lim[:2])) if lim else 'cause not known yet'
            return 'idle compaction is not happening (the setting is on; %s): no compaction anywhere since %s, while %s sat idle above 200k past their compaction time' % (why, time.strftime('%d %b %H:%M', time.localtime(last)), ', '.join((x.get('name') or x['title'] for x in missed[:3])))
    return None

def compaction_guard(snap):
    p = compaction_problem(snap)
    if 'last' not in _compact:
        try:
            told = open(SECRETARY + '/health/compaction').read().strip().split('\t', 1)[1]
            _compact['last'] = None if told.strip().lower() == 'ok' else told
        except (OSError, IndexError):
            _compact['last'] = ''
    same = lambda a, b: re.sub(' at \\d+%', '', a or '') == re.sub(' at \\d+%', '', b or '')
    if same(p, _compact['last']):
        return
    _compact['last'] = p
    os.makedirs(SECRETARY + '/health', exist_ok=True)
    with open(SECRETARY + '/health/compaction.tmp', 'w') as f:
        f.write('%s\t%s\n' % (time.strftime('%Y-%m-%d %H:%M:%S'), p or 'ok'))
    os.replace(SECRETARY + '/health/compaction.tmp', SECRETARY + '/health/compaction')
    log_action('compaction-guard', p or 'ok')

def memory_guard():
    if time.time() - _guard['at'] < 60 or not os.path.exists(MEMORY_GUARD):
        return
    if _guard['proc'] is not None and _guard['proc'].poll() is None:
        return
    _guard['at'] = time.time()
    _guard['proc'] = subprocess.Popen(['/bin/bash', MEMORY_GUARD], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
_cli = {'at': 0, 'version': ''}
CLAUDE_MIN_VERSION = os.environ.get('TOWER_MIN_CLAUDE_VERSION', '2.1.280')

def claude_version(max_age=300):
    if time.time() - _cli['at'] > max_age:
        out = run([os.path.expanduser('~/.local/bin/claude'), '--version'], timeout=10) or run(['claude', '--version'], timeout=10)
        m = re.search('\\d+(\\.\\d+)+', out or '')
        _cli.update(at=time.time(), version=m.group(0) if m else '')
    return _cli['version']

def version_older(have, need):
    try:
        return [int(x) for x in have.split('.')] < [int(x) for x in need.split('.')]
    except ValueError:
        return False
QUICK_ANSWER_RE = re.compile('quick (answer|question)|curiosit|r[ée]ponse rapide|question rapide|petite question', re.I)
PAGE_NUDGE_SINCE = time.mktime((2026, 11, 28, 17, 30, 0, 0, 0, -1))
PAGE_NUDGE_ON = STATE_DIR + '/page-nudge.on'
PAGE_NUDGE_FILE = STATE_DIR + '/page_nudges.json'
PAGE_NUDGE_TEXT = 'Your answer to the user\'s words of %s went only to your terminal, and the user reads pages, not terminals. Put it on your page now: at the top, the user’s words quoted with your answer right below, then publish it labelled New: (or Important: if the user has to decide). No page yet: make one (the kit-pages skill). If the user’s words needed no answer (a bare go, a fix the user sees in place), reply only: no page needed.'
HUBS_FILE = STATE_DIR + '/hubs.json'
_hubs = {'at': 0}

def site_boxes(page):
    with urllib.request.urlopen(SITE + '/db/col?page=%s&path=needs' % quote(page), timeout=3) as r:
        return {d['id']: d.get('data') or {} for d in json.load(r) or [] if isinstance(d, dict) and d.get('id')}

def hub_sync():
    if time.time() - _hubs['at'] < 60:
        return
    _hubs['at'] = time.time()
    for hub, boxes in (load_json(HUBS_FILE, {}) or {}).items():
        try:
            mine, seen = (site_boxes(hub), {})
            for box, refs in boxes.items():
                if box not in mine or mine[box].get('done') or (not refs):
                    continue
                done = True
                for page, ref in refs:
                    if page not in seen:
                        seen[page] = site_boxes(page)
                    done = done and bool((seen[page].get(ref) or {}).get('done'))
                if done:
                    body = json.dumps({'page': hub, 'path': 'needs/' + box, 'src': 'agent', 'data': {'done': True, 'done_by': 'agent', 'done_at': time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime()) + 'Z'}}).encode()
                    urllib.request.urlopen(urllib.request.Request(SITE + '/db/update', data=body, headers={'Content-Type': 'application/json'}), timeout=3).read()
                    log_action('hub-tick', hub, box, ' '.join(('%s/%s' % (pg, r) for pg, r in refs)))
        except Exception as e:
            log_action('hub-sync-error', hub, str(e)[:120])

def page_nudges(snap):
    if not snap:
        return
    now, done = (time.time(), None)
    for s in snap.get('sessions') or []:
        name = s.get('name') or ''
        if not name or s.get('host') or s.get('is_secretary') or s.get('retired_secretary') or name.startswith(('secretary', 'fast-secretary')) or (s.get('state') == 'working'):
            continue
        tr = TRANSCRIPTS.get(s['sid'])
        u = tr.unpaged if tr else None
        if not u or u[1] < PAGE_NUDGE_SINCE or (not 600 <= now - u[1] <= 3 * 3600):
            continue
        done = done if done is not None else load_json(PAGE_NUDGE_FILE, {})
        key = 'page-nudge-%s-%d' % (s['sid'][:8], u[0])
        if key in done or any((k.startswith('page-nudge-%s-' % s['sid'][:8]) and now - t < 1800 for k, t in done.items())):
            continue
        done[key] = now
        save_json(PAGE_NUDGE_FILE, {k: t for k, t in done.items() if now - t < 7 * 86400})
        hm = time.strftime('%H:%M', time.localtime(u[0]))
        if not os.path.exists(PAGE_NUDGE_ON):
            log_action('page-nudge-dry', name, hm)
            continue
        code, out = wake_session_queue({'owner': name, 'key': key, 'from': 'tower', 'source': 'page-nudge', 'what': 'your answer to their %s is not on your page' % hm, 'text': PAGE_NUDGE_TEXT % hm})
        log_action('page-nudge', name, hm, code)
PROJECT_NUDGE_FILE = STATE_DIR + '/project_nudges.json'
PROJECT_NUDGE_SINCE = time.mktime((2026, 12, 11, 12, 30, 0, 0, 0, -1))
PROJECT_NUDGE_TEXT = 'Your page "%s" (%s) is in none of the projects of the user\'s Pages list, so it only shows under Other Put it in the right one now: ~/tower-of-agents/tower/bin/tower-project add "<Project/Sub-project>" --page %s (tower-project list shows the projects; if none fits, a new one: tower-project add "<Parent>/<New name>" --new --page %s; if you really cannot tell, leave it in Other). Nothing to tell them and no page update needed.'

def project_nudges(snap):
    if not snap or not _page_noproj:
        return
    now, done = (time.time(), None)
    live = {s['sid']: s for s in snap.get('sessions') or [] if s.get('name') and (not s.get('host'))}
    named = {s['name']: s for s in live.values()}
    for url, p in list(_page_noproj.items()):
        if p['ts'] < PROJECT_NUDGE_SINCE or now - p['seen'] < 600:
            continue
        s = live.get(p['sid']) or named.get(p['owner'] or '')
        if not s or s.get('is_secretary') or s['name'].startswith(('secretary', 'fast-secretary')):
            continue
        done = done if done is not None else load_json(PROJECT_NUDGE_FILE, {})
        if url in done:
            continue
        done[url] = now
        save_json(PROJECT_NUDGE_FILE, {k: t for k, t in done.items() if now - t < 30 * 86400})
        code, out = wake_session_queue({'owner': s['name'], 'key': 'project-nudge-' + hashlib.sha1(url.encode()).hexdigest()[:10], 'from': 'tower', 'source': 'project-nudge', 'what': 'your page "%s" is in no project' % p['title'][:80], 'text': PROJECT_NUDGE_TEXT % (p['title'][:120], url, p['name'], p['name'])})
        log_action('project-nudge', s['name'], url, code)

def background():
    while True:
        try:
            snapshot(max_age=4)
        except Exception as e:
            print('snapshot error:', e, flush=True)
        try:
            memory_guard()
        except Exception as e:
            print('memory guard error:', e, flush=True)
        try:
            compaction_guard(_snap['data'])
        except Exception as e:
            print('compaction guard error:', e, flush=True)
        try:
            page_nudges(_snap['data'])
        except Exception as e:
            print('page nudge error:', e, flush=True)
        try:
            project_nudges(_snap['data'])
        except Exception as e:
            print('project nudge error:', e, flush=True)
        try:
            voice_triage_watchdog(_snap['data'])
        except Exception as e:
            print('voice triage error:', e, flush=True)
        try:
            hub_sync()
        except Exception as e:
            print('hub sync error:', e, flush=True)
        try:
            pass
        except Exception as e:
            print('reboot auto error:', e, flush=True)
        if time.time() - _limit['at'] > 300:
            try:
                limit_refresh()
            except Exception as e:
                print('limit share error:', e, flush=True)
                _limit['at'] = time.time()
        time.sleep(5)
TALK_TOKEN_FILE = STATE_DIR + '/talk.token'
WIDGET_ORIGIN = re.compile('^(null|file://.*|https?://(localhost|127\\.0\\.0\\.1)(:\\d+)?)$')
ITERM_BY_ID = 'tell application "iTerm2"\nrepeat with w in windows\nrepeat with t in tabs of w\nrepeat with s in sessions of t\nif (unique id of s) is "%s" then\n%s\nend if\nend repeat\nend repeat\nend repeat\nreturn "not found"\nend tell'

def talk_token():
    try:
        t = open(TALK_TOKEN_FILE).read().strip()
        if len(t) >= 20:
            return t
    except OSError:
        pass
    import secrets
    t = secrets.token_urlsafe(24)
    os.makedirs(STATE_DIR, exist_ok=True)
    with open(TALK_TOKEN_FILE, 'w') as f:
        f.write(t + '\n')
    os.chmod(TALK_TOKEN_FILE, 384)
    return t

def talk_target(snap, sid=None, project=None):
    rows = snap['sessions']
    if sid:
        return next((x for x in rows if x['sid'] == sid), None)
    if project:
        p = project.strip().rstrip('/')
        p = os.path.basename(p) if '/' in p else p
        cands = [x for x in rows if not x['is_secretary'] and x['project'] in (p, p.replace('_', ' '))]
        cands.sort(key=lambda x: -(x.get('interacted') or 0))
        return cands[0] if cands else None
    return None

def talk_token_ok(value):
    return hmac.compare_digest(str(value or '').encode(), talk_token().encode())

def talk_view(s):
    return {'sid': s['sid'], 'title': s['title'], 'project': s['project'], 'state': s['state'], 'status': s['status'], 'space': s.get('space'), 'can_focus': s.get('can_focus'), 'context': s.get('context')}
_drafts = {}
SECRETARY_SCRIPTS = HOME + '/tower-of-agents/secretary/scripts/mac/secretary'
_sec_missing = {'since': None}

def secretary_missing(sessions):
    if sessions is None:
        return None
    if any((x.get('is_secretary') for x in sessions)):
        _sec_missing['since'] = None
        return None
    _sec_missing['since'] = _sec_missing['since'] or time.time()
    return _sec_missing['since'] if time.time() - _sec_missing['since'] > 60 else None
SECRETARY_REVIVED_NOTE = '[Session Tower check, not from the user] You are the registered secretary again since %s (the user pressed "Bring the secretary back"; no live session was registered since about %s). Dictations in that time reached nobody: secretary.log says "is gone: recording to disk", and the receipts say NOT RECEIVED. Find those recordings, read them, and route or do them as usual. Then check you stay registered (secretary_iterm_session is your pane).'

def secretary_revive():
    snap = snapshot(max_age=0)
    sessions = snap.get('sessions') or []
    if any((x.get('is_secretary') for x in sessions)):
        return (409, {'error': 'The secretary is running.'})
    since = time.strftime('%H:%M', time.localtime(_sec_missing['since'] or time.time()))
    sec_dir = HOME + '/tower-of-agents/secretary/secretary'
    cands = sorted((x for x in sessions if os.path.expanduser(x.get('cwd') or '').rstrip('/') == sec_dir and x.get('pid')), key=lambda x: -(x.get('started') or 0))
    if cands:
        c = cands[0]
        target = 'tmux:%s' % c['tmux']['pane'] if c.get('tmux') else (iterm_map(max_age=0).get(c.get('tty')) or {}).get('iterm_id')
        if not target:
            return (409, {'error': 'Its terminal was not found.'})
        out = run(['/bin/bash', SECRETARY_SCRIPTS + '/register_secretary.sh', '--iterm', target, '--claude-session', c['sid'], '--pid', str(c['pid'])], timeout=20).strip()
        _snap['at'] = 0
        log_action('secretary-revive', 'registered', c.get('name'), target, out[-80:])
        code, _ = say_to_session(c, SECRETARY_REVIVED_NOTE % (time.strftime('%H:%M'), since), auto=True)
        if code != 200:
            _wakes['retry'].append((time.time() + 15, named_wake_note, c.get('name'), SECRETARY_REVIVED_NOTE % (time.strftime('%H:%M'), since)))
        return (200, {'ok': True, 'how': 'registered', 'name': c.get('name')})
    out = run(['/bin/bash', SECRETARY_SCRIPTS + '/start_secretary.sh'], timeout=150).strip()
    log_action('secretary-revive', 'started', out[-120:])
    note = SECRETARY_REVIVED_NOTE % (time.strftime('%H:%M'), since)
    _wakes['retry'].append((time.time() + 30, secretary_note, note, 0))
    _snap['at'] = 0
    return (200, {'ok': True, 'how': 'started'}) if 'started' in out or 'running' in out else (409, {'error': out[-160:] or 'It did not start.'})

def named_wake_note(name, note):
    s = next((x for x in (_snap['data'] or {}).get('sessions') or [] if x.get('name') == name), None)
    if s:
        say_to_session(s, note, auto=True)

def secretary_note(note, tries):
    s = next((x for x in snapshot().get('sessions') or [] if x.get('is_secretary')), None)
    code = say_to_session(s, note, auto=True)[0] if s else 404
    if code != 200 and tries < 6:
        _wakes['retry'].append((time.time() + 20, secretary_note, note, tries + 1))
    else:
        log_action('secretary-revive-note', s.get('name') if s else 'none', code)

def say_to_session(s, text, auto=False):
    text = (text or '').strip()
    if not text:
        return (400, {'error': 'Nothing to send.'})
    if len(text) > 60000:
        return (413, {'error': 'Too long for one message.'})
    iid = term_handle(s)
    if not iid:
        return (409, {'error': 'This session has no terminal window.'})
    if not input_box_empty(iid):
        state, draft = input_box(iid)
        prev = _drafts.get(s['sid'])
        if state == 'draft' and (not is_pane(iid)) and iterm_only_suggestion(iid):
            _drafts.pop(s['sid'], None)
            log_action('say-suggestion', s['sid'], s['title'], 'suggestion in the box ignored: %d chars' % len(draft))
        elif auto:
            return (409, {'error': 'Its terminal has a line typed but not sent.' if state == 'draft' else 'A question or a menu is open in its terminal.', 'busy': True})
        elif state == 'draft' and prev and (prev[0] == draft) and (time.time() - prev[1] < 120):
            _drafts.pop(s['sid'], None)
            term_enter(iid)
            log_action('say-draft', s['sid'], s['title'], '%d chars' % len(draft))
            for _ in range(12):
                time.sleep(0.5)
                if input_box_empty(iid):
                    break
            else:
                return (409, {'error': 'Its line was sent, but its input box did not come back empty. Send yours again in a moment.'})
        elif state == 'draft':
            _drafts[s['sid']] = (draft, time.time())
            shown = draft if len(draft) <= 200 else draft[:200] + '…'
            return (409, {'error': 'Its terminal has a line typed but not sent: “%s”. Press Send again to send that line first, then yours.' % shown, 'draft': draft})
        else:
            return (409, {'error': 'A question or a menu is open in its terminal: answer it there (its terminal, at the top of this panel).'})
    paste = '\n' in text or len(text.encode()) >= 900
    if is_pane(iid):
        out = tmux_paste(iid, text)
        if out == 'sent':
            time.sleep(0.4 if paste else 0.15)
            out = tmux_enter(iid)
        return said(s, iid, text, paste, out)
    esc = text.replace('\\', '\\\\').replace('"', '\\"')
    if len(text.encode()) < 900 and '\n' not in text:
        body = 'tell s to write text "%s" newline NO\ndelay 0.6\ntell s to write text ""\nreturn "sent"' % esc
    else:
        body = 'tell s to write text (ASCII character 27) & "[200~" & "%s" & (ASCII character 27) & "[201~" newline NO\ndelay 0.4\ntell s to write text (ASCII character 13) newline NO\nreturn "sent"' % esc
    out = run(['osascript', '-e', ITERM_BY_ID % (iid, body)], timeout=15).strip()
    return said(s, iid, text, paste, out)

def iterm_only_suggestion(iid):
    if run(['osascript', '-e', ITERM_BY_ID % (iid, 'tell s to write text " " newline NO\nreturn "sent"')], timeout=8).strip() != 'sent':
        return False
    time.sleep(0.4)
    state, _ = input_box(iid)
    run(['osascript', '-e', ITERM_BY_ID % (iid, 'tell s to write text (ASCII character 127) newline NO\nreturn "sent"')], timeout=8)
    time.sleep(0.3)
    return state == 'empty'

def said(s, iid, text, paste, out):
    log_action('say', s['sid'], s['title'], '%d chars%s' % (len(text), ' through tmux' if is_pane(iid) else ''), out)
    if out != 'sent':
        return (409, {'error': 'The terminal did not take the text (%s).' % (out or 'no answer')})
    _sends[s['sid']] = {'at': time.time(), 'state': 'checking'}
    threading.Thread(target=watch_send, args=(s, iid, text, paste), daemon=True).start()
    _snap['at'] = 0
    return (200, {'ok': True, 'title': s['title'], 'note': 'Pasted into its terminal, with Enter.' if is_pane(iid) else 'Typed into its terminal, with Enter.'})
_sends = {}
SEND_CHECKS = (1.0, 2.5, 5.0, 10.0)

def squash(t):
    return re.sub('\\s+', '', t or '')

def watch_send(s, iid, text, paste):
    t0, again, sid = (time.time(), 0, s['sid'])
    for at in SEND_CHECKS:
        time.sleep(max(0, t0 + at - time.time()))
        state, draft, _ = screen_box(screen_text(iid))
        if state == 'empty':
            _sends[sid] = {'at': time.time(), 'state': 'sent', 'again': again}
            log_action('say-check', sid, s['title'], 'prompt line empty after %.1f s%s' % (at, ', Enter pressed again %d time%s' % (again, 's' if again > 1 else '') if again else ''))
            return
        ours = state == 'draft' and (squash(draft) == squash(text) or (paste and re.fullmatch('\\[Pasted text #\\d+(?: \\+\\d+ lines)?\\]', draft.strip())))
        if ours and again < 2:
            term_enter(iid)
            again += 1
            log_action('say-enter-again', sid, s['title'], 'its text was still in the prompt line after %.1f s' % at)
            continue
        if not ours:
            why = 'a dialog or a menu is open' if state == 'other' else 'another line is in its prompt: ' + ' '.join(draft.split())[:80]
            _sends[sid] = {'at': time.time(), 'state': 'other', 'note': why}
            log_action('say-check', sid, s['title'], why + ' (after %.1f s)' % at)
            return
    _sends[sid] = {'at': time.time(), 'state': 'stuck', 'again': again}
    log_action('say-check', sid, s['title'], 'its text stayed in the prompt line after Enter pressed again %d times' % again)
_term = {}

def terminal_view(s):
    h = term_handle(s)
    if not h:
        return None
    c = _term.get(s['sid'])
    if c and time.time() - c[0] < 1.0:
        return c[1]
    state, text, lines = screen_box(screen_text(h))
    v = {'state': state, 'text': text[:3000], 'lines': [l[:400] for l in lines], 'check': _sends.get(s['sid'])}
    _term[s['sid']] = (time.time(), v)
    return v

def press_enter(s, text):
    h = term_handle(s)
    if not h:
        return (409, {'error': 'This session has no terminal window.'})
    state, draft, _ = screen_box(screen_text(h))
    if state != 'draft' or squash(draft) != squash(text):
        return (409, {'error': 'Its prompt line changed: look again.'})
    term_enter(h)
    log_action('say-line', s['sid'], s['title'], '%d chars' % len(draft))
    _term.pop(s['sid'], None)
    return (200, {'ok': True})
LIVE_OUT_MAX = 20000
LIVE_IN_MAX = 65536
LIVE_BEAT = 15
LIVE_PAGES = 200
_live_lock = threading.Lock()
_live_focus = {}
_live_subs = set()
_live_streams = {}

class LiveQueue:

    def __init__(self, page=None):
        self.page, self.q, self.sent, self.dropped, self.stopped = (page, queue.Queue(maxsize=2000), 0, 0, False)

    def put(self, item):
        try:
            self.q.put_nowait(item)
        except queue.Full:
            self.dropped += 1

    def stop(self):
        self.stopped = True
        self.put(b'')

def live_event(raw, limit):
    if isinstance(raw, str):
        if len(raw) >= limit:
            return None
        try:
            raw = json.loads(raw)
        except ValueError:
            return None
    if not isinstance(raw, dict) or not isinstance(raw.get('type'), str) or (not 0 < len(raw['type']) <= 40):
        return None
    return raw

def live_page_ok(page):
    return isinstance(page, str) and 0 < len(page) <= 2048 and page.startswith(('https://', 'http://'))

def live_json(x):
    return json.dumps(x, ensure_ascii=False, separators=(',', ':'))
_owners_lock = threading.Lock()
_owners = {'snap': None, 'live': {}, 'by_sid': {}, 'hist': None, 'closed': {}}

def page_owner(url):
    snap, hist = (_snap['data'], (_hist['at'], _hist['items'] is None))
    with _owners_lock:
        if snap is not _owners['snap']:
            live, by_sid = ({}, {})
            for s in (snap or {}).get('sessions') or []:
                by_sid[s['sid']] = (s['title'], s.get('name'))
                for p in s.get('pages') or []:
                    t = max(p.get('ts') or 0, p.get('touched') or 0)
                    if p['url'] not in live or live[p['url']][3] < t:
                        live[p['url']] = (s['title'], s.get('name'), s['sid'], t)
            _owners.update(snap=snap, live=live, by_sid=by_sid)
        if hist != _owners['hist']:
            items = [it for it in list((_hist['items'] or {}).values()) if it.get('pages')]
            known, closed = (load_json(KNOWN_FILE, {}), load_json(CLOSED_FILE, {})) if items else ({}, {})
            best = {}
            for it in items:
                for a in it['pages']:
                    u, ts = (a.get('url') or '', a.get('ts') or 0)
                    if PAGE_URL.match(u) and (u not in best or best[u][0] <= ts):
                        best[u] = (ts, it)
            closed_owner = {}
            for u, (ts, it) in best.items():
                cwd = (it.get('cwd') or '').rstrip('/')
                project = 'home' if cwd == HOME else os.path.basename(cwd) or '?'
                k, c = (known.get(it['sid']) or {}, closed.get(it['sid']) or {})
                closed_owner[u] = (hist_title(it, k, c, project), k.get('name') or c.get('name'), it['sid'])
            _owners.update(hist=hist, closed=closed_owner)
        by_sid = _owners.get('by_sid') or {}
        hit = _owners['live'].get(url) or _owners['closed'].get(url)
    if not hit and SITE_PAGE_URL.match(url or ''):
        name = url.rstrip('/').split('/')[-1]
        sp = next((x for x in site_pages() or [] if isinstance(x, dict) and x.get('name') == name), None) or {}
        hit = next((_owners['live'].get(u) or _owners['closed'].get(u) for u in sp.get('replaces') or [] if _owners['live'].get(u) or _owners['closed'].get(u)), None)
        if not hit and sp.get('owner'):
            sid = next((k for k, v in by_sid.items() if v[1] == sp['owner']), None)
            if not sid:
                return (sp['owner'], False, sp['owner'])
            hit = (by_sid[sid][0], sp['owner'], sid)
    if not hit:
        return ((load_pages_opened().get(url) or {}).get('session') or None, False, None)
    chain = succession_chain(hit[2])
    if len(chain) > 1:
        h = next((x for x in reversed(chain) if x in by_sid), None)
        if h:
            return (by_sid[h][0], True, by_sid[h][1])
        k = load_json(KNOWN_FILE, {}).get(chain[-1]) or {}
        if k.get('title') or k.get('name'):
            return (k.get('title') or k.get('name'), False, k.get('name'))
    return (hit[0], hit[2] in by_sid, hit[1])
CONTEXT_FILE = STATE_DIR + '/context.jsonl'
CONTEXT_MAX = 20 * 1024 * 1024
CONTEXT_KINDS = ('front', 'away', 'read', 'hover', 'select', 'clear', 'helper')
_context_lock = threading.Lock()
_context_pulse = {'helper': 0}

def context_add(kind, page, owner=None, owner_live=None, owner_name=None, at=None, **extra):
    if kind not in CONTEXT_KINDS:
        return
    now = int(time.time() * 1000)
    at = at if isinstance(at, (int, float)) and abs(at - now) < 600000 else now
    ev = {'at_ms': int(at), 'kind': kind, 'page': page, 'owner': owner, 'owner_name': owner_name}
    if owner_live is not None:
        ev['owner_live'] = owner_live
    for k in ('quote', 'prefix', 'suffix', 'text'):
        if isinstance(extra.get(k), str) and extra[k]:
            ev[k] = extra[k][:2000]
    if isinstance(extra.get('frac'), (int, float)):
        ev['frac'] = round(max(0.0, min(1.0, float(extra['frac']))), 3)
    if isinstance(extra.get('via'), str):
        ev['via'] = extra['via'][:20]
    line = live_json(ev) + '\n'
    try:
        with _context_lock:
            if os.path.exists(CONTEXT_FILE) and os.path.getsize(CONTEXT_FILE) > CONTEXT_MAX:
                os.replace(CONTEXT_FILE, CONTEXT_FILE[:-len('.jsonl')] + '.1.jsonl')
            with open(CONTEXT_FILE, 'a') as f:
                f.write(line)
        if kind == 'helper':
            _context_pulse['helper'] = now
    except OSError as e:
        print('context log:', e, flush=True)
RECORDER_STATE = '/tmp/tower-of-agents/secretary_quick_autopaste.'

def recorder_state():
    base = RECORDER_STATE
    try:
        pid = int(open(base + 'pid').read().strip())
        os.kill(pid, 0)
    except (OSError, ValueError):
        return {'on': False}

    def read(ext):
        try:
            return open(base + ext).read()
        except OSError:
            return ''
    return {'on': True, 'cursor': 'type_at_cursor=1' in read('meta'), 'phase': read('phase').strip()[:20]}

def context_owner(page):
    try:
        return page_owner(page)
    except Exception:
        return (None, False, None)

def context_events(since=0, until=None, kinds=None, limit=2000):
    until = until or 1 << 62
    out = []
    for path in (CONTEXT_FILE[:-len('.jsonl')] + '.1.jsonl', CONTEXT_FILE):
        try:
            with open(path, 'rb') as f:
                f.seek(0, 2)
                size = f.tell()
                if path != CONTEXT_FILE and since > os.path.getmtime(path) * 1000:
                    continue
                f.seek(max(0, size - 8 * 1024 * 1024))
                data = f.read().decode('utf-8', 'replace').split('\n')
        except OSError:
            continue
        for line in data:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if isinstance(ev, dict) and since <= ev.get('at_ms', 0) <= until and (not kinds or ev.get('kind') in kinds):
                out.append(ev)
    return out[-limit:]

def context_at(at):
    evs = context_events(at - 6 * 3600 * 1000, at)
    st = {'at_ms': at, 'front': None, 'read': None, 'hover': None, 'select': None, 'helper': None}
    for ev in evs:
        k = ev['kind']
        if k == 'front':
            st.update(front=ev, read=None, hover=None, select=None)
        elif k == 'away':
            st['front'] = None
            st['select'] = None
        elif k == 'clear':
            st['select'] = None
        elif k in st:
            st[k] = ev
    return st
SEEN_DIR = STATE_DIR + '/page_seen'
_seen_lock = threading.Lock()

def seen_path(page):
    return os.path.join(SEEN_DIR, hashlib.sha1(page.encode()).hexdigest()[:20] + '.json')

def seen_get(page):
    try:
        with open(seen_path(page)) as f:
            d = json.load(f)
        return d if isinstance(d, dict) and isinstance(d.get('blocks'), dict) else None
    except (OSError, ValueError):
        return None

def seen_add(page, blocks, at=None):
    if not isinstance(blocks, list):
        return
    blocks = [b for b in blocks[:400] if isinstance(b, str) and 0 < len(b) <= 16]
    if not blocks:
        return
    now = int(at) if isinstance(at, (int, float)) and abs(at / 1000 - time.time()) < 300 else int(time.time() * 1000)
    with _seen_lock:
        d = seen_get(page) or {'page': page, 'blocks': {}}
        for b in blocks:
            d['blocks'].setdefault(b, now)
        if len(d['blocks']) > 20000:
            d['blocks'] = dict(sorted(d['blocks'].items(), key=lambda kv: kv[1])[-20000:])
        d['last_ms'] = now
        os.makedirs(SEEN_DIR, exist_ok=True)
        save_json(seen_path(page), d)

def live_out(page, raw):
    ev = live_event(raw, LIVE_OUT_MAX) if isinstance(raw, str) else None
    if ev is None or not live_page_ok(page):
        return False
    try:
        owner, owner_live, owner_name = page_owner(page)
    except Exception as e:
        print('page owner:', e, flush=True)
        owner, owner_live, owner_name = (None, False, None)
    ev = dict(ev, page=page, page_id=ev.get('page'), owner=owner, owner_live=owner_live, owner_name=owner_name)
    if ev['type'] == 'seen':
        seen_add(page, ev.get('blocks'), ev.get('at'))
        return True
    if ev['type'] in ('focus', 'context') and ev.get('kind') in CONTEXT_KINDS:
        context_add(ev['kind'], page, owner, owner_live, owner_name, ev.get('at'), quote=ev.get('quote'), prefix=ev.get('prefix'), suffix=ev.get('suffix'), frac=ev.get('frac'), via=ev.get('via'))
    data = ('data: ' + live_json(ev) + '\n\n').encode()
    with _live_lock:
        if ev['type'] == 'focus':
            _live_focus.pop(page, None)
            _live_focus[page] = ev
            while len(_live_focus) > LIVE_PAGES:
                _live_focus.pop(next(iter(_live_focus)))
        subs = list(_live_subs)
    for s in subs:
        s.put(data)
    return True

def live_in(page, events):
    lines, refused = ([], 0)
    for raw in events[:200]:
        ev = live_event(raw, LIVE_IN_MAX)
        line = live_json({k: v for k, v in ev.items() if k != 'page'}) if ev is not None else ''
        if not line or len(line) >= LIVE_IN_MAX:
            refused += 1
            continue
        lines.append((live_json({'page': page, 'event': line}) + '\n').encode())
    with _live_lock:
        streams = [s for s in _live_streams.values() if s.page == page]
    for s in streams:
        for line in lines:
            s.put(line)
    return {'ok': bool(lines), 'events': len(lines), 'refused': refused, 'delivered': len(streams), 't': int(time.time() * 1000)}
REVEAL_ROOTS = ('~',)
FOCUS_PAGE = '<!doctype html><meta charset="utf-8"><title>%(title)s</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#E8ECEF;color:#15202A;font:15px/1.5 -apple-system,"Helvetica Neue",Arial,sans-serif}@media(prefers-color-scheme:dark){body{background:#0D141A;color:#E3EAEF}}p{max-width:36em;padding:0 24px;text-align:center}b{display:block;font-size:22px;margin-bottom:6px}</style><p><b>%(head)s</b>%(body)s</p><script>setTimeout(function(){try{window.close()}catch(e){}},1200)</script>'

class Handler(BaseHTTPRequestHandler):

    def log_message(self, *a):
        pass

    def send(self, code, body, ctype='application/json', cors=False):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        if cors:
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if ctype.startswith('text/html'):
            self.send_header('Content-Security-Policy', "frame-ancestors 'none'")
            self.send_header('X-Frame-Options', 'DENY')
        self.end_headers()
        self.wfile.write(data)

    def local_host(self):
        ok = re.match('^(localhost|127\\.0\\.0\\.1):%d$' % PORT, self.headers.get('Host') or '')
        if not ok:
            self.send(403, {'error': 'forbidden'})
        return bool(ok)

    def live_query(self):
        return {k: v[0] for k, v in parse_qs(urlsplit(self.path).query).items()}

    def not_cross_site(self):
        origin, site = (self.headers.get('Origin') or '', self.headers.get('Sec-Fetch-Site') or 'none')
        return (not origin or bool(re.match('^http://(localhost|127\\.0\\.0\\.1):%d$' % PORT, origin))) and site in ('none', 'same-origin')

    def live_gone(self):
        try:
            r, _, _ = select.select([self.connection], [], [], 0)
            return bool(r) and (not self.connection.recv(1, socket.MSG_PEEK))
        except OSError:
            return True

    def live_pump(self, sub, ctype, beat):
        self.send_response(200)
        self.send_header('Content-Type', ctype)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.close_connection = True
        try:
            self.wfile.write(beat())
            last = time.time()
            while not sub.stopped:
                try:
                    item = sub.q.get(timeout=1)
                except queue.Empty:
                    item = b''
                if item:
                    self.wfile.write(item)
                    sub.sent += 1
                if time.time() - last >= LIVE_BEAT:
                    self.wfile.write(beat())
                    last = time.time()
                elif not item and self.live_gone():
                    return 'gone'
            return 'replaced'
        except OSError:
            return 'gone'

    def livepage_get(self, path):
        q = self.live_query()
        if not self.not_cross_site():
            return self.send(403, {'error': 'forbidden'})
        if path == '/api/livepage/stream':
            page, window = (q.get('page', ''), q.get('window', 'app')[:100])
            if not live_page_ok(page):
                return self.send(400, {'error': 'No page.'})
            sub = LiveQueue(page)
            with _live_lock:
                old, _live_streams[window] = (_live_streams.get(window), sub)
            if old:
                old.stop()
            log_action('livepage-stream', page, 'open')
            context_add('front', page, *context_owner(page))
            why = self.live_pump(sub, 'application/x-ndjson; charset=utf-8', lambda: (live_json({'heartbeat': int(time.time())}) + '\n').encode())
            with _live_lock:
                if _live_streams.get(window) is sub:
                    del _live_streams[window]
                still = any((q.page == page for q in _live_streams.values()))
            log_action('livepage-stream', page, why, '%d events' % sub.sent, '%d dropped' % sub.dropped)
            if not still:
                context_add('away', page, *context_owner(page))
            return
        if not talk_token_ok(q.get('token')):
            return self.send(403, {'error': 'No valid talk token.'})
        if path == '/api/livepage/focus':
            with _live_lock:
                ev = _live_focus.get(q.get('page', ''))
            return self.send(200 if ev else 404, ev)
        if path == '/api/livepage/events':
            sub = LiveQueue()
            with _live_lock:
                _live_subs.add(sub)
            log_action('livepage-events', 'open')
            why = self.live_pump(sub, 'text/event-stream; charset=utf-8', lambda: b': heartbeat\n\n')
            with _live_lock:
                _live_subs.discard(sub)
            log_action('livepage-events', why, '%d events' % sub.sent, '%d dropped' % sub.dropped)
            return
        return self.send(404, {'error': 'not found'})

    def livepage_post(self, path, body):
        if path == '/api/livepage/out':
            if not live_out(body.get('url'), body.get('event')):
                return self.send(400, {'error': 'Not a live page event.'})
            return self.send(200, {'ok': True})
        if path == '/api/livepage/in':
            q = self.live_query()
            if not talk_token_ok(body.get('token') or q.get('token')):
                return self.send(403, {'error': 'No valid talk token.'})
            page = body.get('page') or q.get('page')
            events = body['events'] if isinstance(body.get('events'), list) else [body['event']] if 'event' in body else []
            if not live_page_ok(page):
                return self.send(400, {'error': 'No page.'})
            out = live_in(page, events)
            return self.send(200 if out['ok'] else 400, out)
        return self.send(404, {'error': 'not found'})

    def do_GET(self):
        if not self.local_host():
            return
        if self.path.split('?')[0] == '/api/sessions':
            return self.send(200, snapshot())
        path = self.path.split('?')[0]
        if path.startswith('/api/livepage/'):
            return self.livepage_get(path)
        if path == '/api/context/pulse':
            return self.send(200, {'helper_at': _context_pulse['helper'], 'recorder': recorder_state()})
        if path == '/api/context/seen':
            q = self.live_query()
            if not talk_token_ok(q.get('token')):
                return self.send(403, {'error': 'No valid talk token.'})
            page = q.get('page') or ''
            if not live_page_ok(page):
                return self.send(400, {'error': 'Want page, its address.'})
            d = seen_get(page) or {}
            return self.send(200, {'page': page, 'blocks': d.get('blocks') or {}, 'last_ms': d.get('last_ms'), 'hash': 'FNV-1a 32-bit over UTF-16 code units, base 36, of the whole text of the block, with whitespace runs made one space and trimmed'})
        if path == '/api/wake-session':
            q = self.live_query()
            if not talk_token_ok(q.get('token')):
                return self.send(403, {'error': 'No valid talk token.'})
            r = wake_session_view(q.get('key') or '')
            return self.send(200 if r else 404, r or {'state': 'unknown', 'error': 'No wake with that key since the Tower started.'})
        if path == '/api/context':
            q = self.live_query()
            if not talk_token_ok(q.get('token')):
                return self.send(403, {'error': 'No valid talk token.'})
            try:
                if 'at' in q:
                    return self.send(200, context_at(int(float(q['at']))))
                kinds = [k for k in q.get('kind', '').split(',') if k] or None
                since = int(float(q.get('since') or (time.time() - 600) * 1000))
                until = int(float(q['until'])) if q.get('until') else None
                return self.send(200, {'events': context_events(since, until, kinds, min(int(q.get('limit') or 2000), 20000))})
            except ValueError:
                return self.send(400, {'error': 'at, since and until are times in ms.'})
        if path in ('/', '/index.html'):
            return self.send(200, open(HERE + '/static/index.html', 'rb').read(), 'text/html; charset=utf-8')
        if path == '/api/keepwarm':
            return self.send(200, keepwarm_report())
        if path == '/agent':
            return self.send(200, open(HERE + '/static/agent.html', 'rb').read(), 'text/html; charset=utf-8')
        if path == '/api/agent':
            if re.search('[?&]secretary=1', self.path):
                snap = _snap['data'] or snapshot()
                s = next((x for x in snap['sessions'] if x['is_secretary']), None)
                out = agent_payload(snap, sid=s['sid']) if s else {'live': False, 'session': 'No secretary running', 'page': None, 'turns': [], 'build': int(os.path.getmtime(HERE + '/static/agent.html'))}
                return self.send(200, dict(out, secretary=True, name=(s or {}).get('name')))
            q = dict(re.findall('[?&](page|sid)=([^&]*)', self.path))
            return self.send(200, agent_payload(_snap['data'] or snapshot(), url=unquote(q.get('page', '')) or None, sid=q.get('sid')))
        if path == '/voice':
            return self.send(200, open(HERE + '/static/voice.html', 'rb').read(), 'text/html; charset=utf-8')
        if path == '/api/voice':
            d = snapshot()
            return self.send(200, {'now': time.time(), 'voice_inbox': d.get('voice_inbox', []), 'voice_marked': d.get('voice_marked', []), 'voice_said': d.get('voice_said', []), 'voice_saying': d.get('voice_saying', []), 'voice_mode': d.get('voice_mode'), 'headset': d.get('headset'), 'voice_triage': True})
        if path == '/pages':
            return self.send(200, open(HERE + '/static/pages.html', 'rb').read(), 'text/html; charset=utf-8')
        if path == '/api/pages':
            q = unquote((re.search('[?&]q=([^&]*)', self.path) or [None, ''])[1].replace('+', ' '))
            arch = 'archived=1' in self.path
            pages = pages_payload(snapshot(), q, arch)
            ou = unquote((re.search('[?&]open=([^&]*)', self.path) or [None, ''])[1])
            op = open_info(ou) if ou and (not any((open_key(ou) in (p.get('url'), p.get('site_url'), p.get('moved_from')) for p in pages))) else None
            return self.send(200, {'now': time.time(), 'q': q, 'pages': pages, 'open': op, 'app_outdated': app_outdated(), 'server_outdated': server_outdated(), 'secretary_missing': secretary_missing((_snap['data'] or {}).get('sessions')), 'archive': arch, 'memory': memory_alert(), 'archived': len(load_json(PAGES_ARCHIVED_FILE, {})), 'page_triage': True, 'triaged': [] if q or arch else pages_triaged(pages), 'build': int(os.path.getmtime(HERE + '/static/pages.html'))})
        if path == '/api/pages/triage':
            return self.send(200, {'now': time.time(), 'pages': pages_triage_list()})
        if path == '/map':
            return self.send(200, open(HERE + '/static/map.html', 'rb').read(), 'text/html; charset=utf-8')
        if path == '/api/map':
            regs, snap = (load_regions(), snapshot())
            return self.send(200, {'now': time.time(), 'pages': pages_payload(snap), 'archived': pages_payload(snap, archived=True), 'spots': load_json(MAP_SPOTS_FILE, {}), 'groups': [{'name': g.get('name'), 'hue': g.get('hue'), 'projects': [x.get('name') for x in g.get('projects') or []]} for g in regs.get('groups') or []], 'tree': [{k: x[k] for k in ('path', 'name', 'depth', 'lead')} for x in load_projects()], 'app_outdated': app_outdated(), 'server_outdated': server_outdated(), 'build': int(os.path.getmtime(HERE + '/static/map.html'))})
        if path == '/api/badge':
            m = re.search('app=(\\d+)', self.path)
            v = int(m.group(1)) if m else 0
            _app['new' if v >= APP_VERSION else 'old'] = time.time()
            if v >= 4:
                _app['reader'] = time.time()
            d = snapshot(max_age=4)
            imp, total = (d.get('pages_important', 0), d.get('pages_unseen', 0))
            out = {'pages': total, 'important': imp, 'minor': total - imp, 'memory': bool(memory_alert()), 'voice': len(d.get('voice_inbox') or []) + len(d.get('voice_said') or []), 'reader_js': int(max(os.path.getmtime(HERE + '/static/reader-page.js'), site_map() and _site['changed'] or 0))}
            if v >= 4 and _show['url'] and (time.time() - _show['at'] < 30):
                out.update(show=_show['url'], show_title=_show['title'])
                _show.update(url=None)
            if v >= 7 and _app['check'] and (time.time() - _app['check'] < 30):
                out['check'] = True
                _app['check'] = 0
            return self.send(200, out)
        if path == '/talk.js':
            return self.send(200, open(HERE + '/static/talk.js', 'rb').read(), 'application/javascript; charset=utf-8', cors=True)
        if path == '/api/talk':
            q = dict(re.findall('[?&]([a-z]+)=([^&]*)', self.path))
            if not talk_token_ok(unquote(q.get('token', ''))):
                return self.send(403, {'error': 'This page has no valid talk token. Run bin/talk-snippet again.'}, cors=True)
            s = talk_target(_snap['data'] or snapshot(), sid=q.get('sid'), project=unquote(q.get('project', '')) or None)
            if not s:
                return self.send(404, {'error': 'That session is not running.'}, cors=True)
            return self.send(200, talk_view(s), cors=True)
        m = re.match('^/focus/([^/?]+)$', path)
        if m:
            if (self.headers.get('Sec-Fetch-Dest') or 'document') != 'document':
                return self.send(403, {'error': 'Open this as a link.'})
            key = unquote(m.group(1))
            s = talk_target(snapshot(), sid=key if UUID_RE.match(key) else None, project=None if UUID_RE.match(key) else key)
            if not s:
                page = FOCUS_PAGE % {'title': 'Not running', 'head': 'That session is not running.', 'body': 'Look for it on the Tower.'}
                return self.send(404, page.encode(), 'text/html; charset=utf-8')
            ok = focus_session(s)
            log_action('focus-link', s['sid'], s['title'], 'ok' if ok else 'failed')
            page = FOCUS_PAGE % {'title': html.escape(s['title'] or ''), 'head': html.escape(s['title'] or ''), 'body': 'is in front of you now. This tab closes itself.' if ok else 'did not come forward. Find it on the Tower.'}
            return self.send(200 if ok else 409, page.encode(), 'text/html; charset=utf-8')
        if path == '/reveal':
            if (self.headers.get('Sec-Fetch-Dest') or 'document') != 'document':
                return self.send(403, {'error': 'Open this as a link.'})
            want = unquote((re.search('[?&]path=([^&]*)', self.path) or [None, ''])[1].replace('+', ' '))
            real = os.path.realpath(os.path.expanduser(want)) if want else ''
            roots = [os.path.realpath(os.path.expanduser(r)) for r in REVEAL_ROOTS]
            if not real or not any((real.startswith(root + os.sep) for root in roots)) or (not os.path.exists(real)):
                page = FOCUS_PAGE % {'title': 'Not opened', 'head': 'Not opened.', 'body': 'Only an existing folder or file in your home folder can be shown from a link.'}
                return self.send(404, page.encode(), 'text/html; charset=utf-8')
            r = subprocess.run(['open', real] if os.path.isdir(real) else ['open', '-R', real], capture_output=True, timeout=10)
            log_action('reveal-link', '', real, 'ok' if r.returncode == 0 else 'failed')
            name = html.escape(os.path.basename(real))
            page = FOCUS_PAGE % {'title': name, 'head': name, 'body': 'is open in Finder. This tab closes itself.' if r.returncode == 0 else 'did not open in Finder.'}
            return self.send(200 if r.returncode == 0 else 500, page.encode(), 'text/html; charset=utf-8')
        if path == '/report':
            return self.send(200, open(HERE + '/static/limit-report.html', 'rb').read(), 'text/html; charset=utf-8')
        if path == '/history':
            return self.send(200, open(HERE + '/static/history.html', 'rb').read(), 'text/html; charset=utf-8')
        if path == '/api/rotate-advice':
            snap, now = (_snap['data'] or snapshot(), time.time())
            want = (re.search('[?&]session=([0-9a-f-]{36})', self.path) or [None, None])[1]
            s = next((x for x in snap['sessions'] if (x['sid'] == want if want else x['is_secretary'])), None)
            if not s:
                return self.send(404, {'error': 'no such live session', 'line': 'keep session not found on the Tower'})
            return self.send(200, rotate_advice(dict(s, _at=snap['now']), now))
        if path == '/api/history':
            return self.send(200, history_payload())
        m = re.match('^/(session|api/transcript)/([0-9a-f-]{36})$', path)
        if m and UUID_RE.match(m.group(2)):
            if m.group(1) == 'session':
                return self.send(200, open(HERE + '/static/reader.html', 'rb').read(), 'text/html; charset=utf-8')
            it = history_item(m.group(2))
            if not it:
                return self.send(404, {'error': 'No transcript for that session.'})
            row = decorate(it, time.time(), load_json(KNOWN_FILE, {}), load_json(CLOSED_FILE, {}))
            row['live'] = it['sid'] in live_sids()
            return self.send(200, {'session': row, 'turns': read_transcript(it['path']), 'fresh_samples': rotation_model('cold')[2], 'limit_share': limit_share()})
        static = {'/tower.css': 'text/css; charset=utf-8', '/context.js': 'application/javascript; charset=utf-8', '/listening.js': 'application/javascript; charset=utf-8', '/voice-notes.js': 'application/javascript; charset=utf-8', '/voice-notes.css': 'text/css; charset=utf-8', '/reader-page.js': 'application/javascript; charset=utf-8', '/manifest.json': 'application/manifest+json', '/shortcuts-add.json': 'application/json; charset=utf-8', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png', '/fonts.css': 'text/css; charset=utf-8'}
        fm = re.match('^/fonts/([A-Za-z]+-\\d{3}-latin(?:-ext)?\\.woff2)$', self.path.split('?')[0])
        if fm and os.path.isfile(HERE + '/static/fonts/' + fm.group(1)):
            return self.send(200, open(HERE + '/static/fonts/' + fm.group(1), 'rb').read(), 'font/woff2')
        if self.path.split('?')[0] in static:
            name = self.path.split('?')[0]
            raw = open(HERE + '/static' + name, 'rb').read()
            if name == '/reader-page.js':
                raw = raw.replace(b'__LOCAL_PAGES__', b'http://localhost:%d' % LOCAL_PAGES_PORT)
                raw = raw.replace(b'__REPLACED__', base64.b64encode(json.dumps(site_map()).encode()))
            return self.send(200, raw, static[name])
        self.send(404, {'error': 'not found'})

    def do_OPTIONS(self):
        if not self.local_host():
            return
        if self.path.split('?')[0] in ('/api/say', '/api/focus', '/api/talk'):
            self.send_response(204)
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type')
            self.send_header('Access-Control-Max-Age', '600')
            self.end_headers()
            return
        self.send(404, {'error': 'not found'})

    def do_POST(self):
        if not self.local_host():
            return
        origin = self.headers.get('Origin') or ''
        widget = self.path in ('/api/say', '/api/focus')
        tabs = self.path == '/api/page/viewed' and origin.startswith('moz-extension://')
        if origin and (not re.match('^http://(localhost|127\\.0\\.0\\.1):%d$' % PORT, origin)) and (not (widget and WIDGET_ORIGIN.match(origin))) and (not tabs):
            return self.send(403, {'error': 'forbidden'})
        cors = widget and bool(origin)
        n = int(self.headers.get('Content-Length') or 0)
        try:
            body = json.loads(self.rfile.read(n) or b'{}')
        except Exception:
            body = {}
        if self.path.split('?')[0] == '/api/context':
            if not isinstance(body, dict) or not talk_token_ok(body.get('token')):
                return self.send(403, {'error': 'No valid talk token.'})
            page = body.get('page') or ''
            if body.get('kind') != 'helper' or not live_page_ok(page) or (not isinstance(body.get('text'), str)):
                return self.send(400, {'error': 'Want kind "helper", a page address and a text.'})
            context_add('helper', page, *context_owner(page), text=body['text'], quote=body.get('quote'), via=str(body.get('via') or 'helper'))
            return self.send(200, {'ok': True})
        if self.path.split('?')[0] == '/api/wake-session':
            if not isinstance(body, dict) or not talk_token_ok(body.get('token')):
                return self.send(403, {'error': 'No valid talk token.'})
            return self.send(*wake_session_queue(body))
        if self.path == '/api/secretary/revive':
            return self.send(*secretary_revive())
        if self.path == '/api/account/signin':
            return self.send(*account_signin(str((body or {}).get('id') or '')))
        if self.path.split('?')[0] == '/api/page/answer':
            if not isinstance(body, dict) or not talk_token_ok(body.get('token')):
                return self.send(403, {'error': 'No valid talk token.'})
            return self.send(*page_answer(body))
        if self.path.split('?')[0].startswith('/api/livepage/'):
            return self.livepage_post(self.path.split('?')[0], body if isinstance(body, dict) else {})
        snap = _snap['data'] or snapshot()
        by_sid = {s['sid']: s for s in snap['sessions']}
        if self.path == '/api/seen':
            sids = list(by_sid) if body.get('all') else [body.get('sid')]
            with _seen_lock:
                seen = load_seen()
                for sid in sids:
                    if sid in by_sid:
                        seen[sid] = time.time()
                save_seen(seen)
            _snap['at'] = 0
            return self.send(200, {'ok': True})
        if self.path == '/api/page/seen':
            urls = [p['url'] for s in snap['sessions'] for p in s['pages'] if p['unseen']] + list(load_pages_seen().get('unread') or {})
            srows = site_rows(snap, set(), load_pages_opened(), load_pages_seen())
            urls += [r['url'] for r in srows if r['unseen']]
            want = {u for u in body.get('urls') or [] if isinstance(u, str)} | ({body['url']} if isinstance(body.get('url'), str) else set())
            if not body.get('all'):
                urls = [u for u in urls if u in want]
            urls = list(dict.fromkeys(urls))
            if body.get('by') == 'secretary' and urls:
                lv = {u: m.get('level') for u, m in (load_pages_seen().get('unread') or {}).items()}
                info = {p['url']: (p.get('title'), lv.get(p['url']) or p.get('level') or ('minor' if p.get('unseen') else None)) for p in [p for s in snap['sessions'] for p in s['pages']] + srows}
                record_pages_triage(urls, body.get('why'), info)
                log_action('page-triage', *urls)
            mark_pages_seen(urls)
            with _pages_lock:
                asks = load_page_asks()
                hit = [u for u in asks if body.get('all') or u in want]
                for u in hit:
                    asks[u]['seen'] = time.time()
                if hit:
                    save_json(PAGE_ASKS_FILE, asks)
            return self.send(200, {'ok': True, 'marked': len(urls)})
        if self.path == '/api/page/unread':
            url = str(body.get('url') or '')
            if not row_url_ok(url):
                return self.send(400, {'error': 'Not a claude.ai page address.'})
            if not origin and (not body.get('important')) and site_page_done(url):
                log_action('page-unread-ignored-done', url)
                return self.send(200, {'ok': True, 'ignored': 'its page says it is done'})
            mark_pages_unread(url, bool(body.get('important')))
            with _pages_lock:
                tri = load_json(PAGES_TRIAGE_FILE, {})
                if tri.pop(url, None) is not None:
                    save_json(PAGES_TRIAGE_FILE, tri)
            log_action('page-unread-important' if body.get('important') else 'page-unread', url)
            return self.send(200, {'ok': True})
        if self.path == '/api/pages/triage':
            code, out = pages_triage_request()
            log_action('pages-triage', 'button', code, out.get('state') or ('empty' if out.get('empty') else ''))
            return self.send(code, out)
        if self.path == '/api/page/putback':
            url = str(body.get('url') or '')
            with _pages_lock:
                tri = load_json(PAGES_TRIAGE_FILE, {})
                m = tri.pop(url, None)
                if m is not None:
                    save_json(PAGES_TRIAGE_FILE, tri)
            if m is None:
                return self.send(404, {'error': 'That page is not among the pages the secretary marked read.'})
            mark_pages_unread(url, (m or {}).get('level') == 'important')
            log_action('page-putback', url)
            return self.send(200, {'ok': True})
        if self.path == '/api/map/spot':
            url = str(body.get('url') or '')
            if not row_url_ok(url):
                return self.send(400, {'error': 'Not a page address.'})
            i, j = (body.get('i'), body.get('j'))
            with _pages_lock:
                spots = load_json(MAP_SPOTS_FILE, {})
                if body.get('clear'):
                    spots.pop(url, None)
                elif isinstance(i, int) and isinstance(j, int) and (abs(i) <= 300) and (abs(j) <= 900):
                    spots = {u: c for u, c in spots.items() if c != [i, j]}
                    spots[url] = [i, j]
                    pins = load_json(PAGES_PINNED_FILE, {})
                    pins.setdefault(url, time.time())
                    save_json(PAGES_PINNED_FILE, pins)
                    arch = load_json(PAGES_ARCHIVED_FILE, {})
                    if arch.pop(url, None):
                        save_json(PAGES_ARCHIVED_FILE, arch)
                else:
                    return self.send(400, {'error': 'No cell.'})
                save_json(MAP_SPOTS_FILE, spots)
            log_action('map-spot', url, 'clear' if body.get('clear') else '%s,%s' % (i, j))
            return self.send(200, {'ok': True})
        if self.path == '/api/page/pin':
            url, on = (str(body.get('url') or ''), bool(body.get('pinned', True)))
            if not row_url_ok(url):
                return self.send(400, {'error': 'Not a claude.ai page address.'})
            with _pages_lock:
                pins = load_json(PAGES_PINNED_FILE, {})
                if on:
                    pins.setdefault(url, time.time())
                else:
                    pins.pop(url, None)
                    pins.pop((page_moves().get(url) or {}).get('from'), None)
                    spots = load_json(MAP_SPOTS_FILE, {})
                    if spots.pop(url, None):
                        save_json(MAP_SPOTS_FILE, spots)
                save_json(PAGES_PINNED_FILE, pins)
                arch = load_json(PAGES_ARCHIVED_FILE, {})
                if on and arch.pop(url, None):
                    save_json(PAGES_ARCHIVED_FILE, arch)
            log_action('page-pin' if on else 'page-unpin', url)
            return self.send(200, {'ok': True})
        if self.path == '/api/page/archive' and body.get('site'):
            name = str(body.get('site') or '')
            sp = next((x for x in site_pages() or [] if isinstance(x, dict) and x.get('name') == name), None)
            if not sp or not re.match('^[A-Za-z0-9_.-]{1,80}$', name):
                return self.send(404, {'error': 'No page of that name on the page server.'})
            urls = [u for u in sp.get('replaces') or [] if PAGE_URL.match(u or '')] + [SITE + '/p/%s/' % name]
            with _pages_lock:
                arch, pins = (load_json(PAGES_ARCHIVED_FILE, {}), load_json(PAGES_PINNED_FILE, {}))
                kept = [u for u in urls if pins.get(u)]
                for u in urls:
                    if not pins.get(u):
                        arch[u] = time.time()
                save_json(PAGES_ARCHIVED_FILE, arch)
            log_action('page-archive-by-owner', name, str(body.get('by') or '?')[:40], 'kept pinned' if kept else '')
            return self.send(200, {'ok': True, 'archived': [u for u in urls if u not in kept], 'pinned_kept': kept})
        if self.path == '/api/page/archive':
            url, on = (str(body.get('url') or ''), bool(body.get('archived', True)))
            if not row_url_ok(url):
                return self.send(400, {'error': 'Not a claude.ai page address.'})
            with _pages_lock:
                arch = load_json(PAGES_ARCHIVED_FILE, {})
                if on:
                    arch[url] = time.time()
                else:
                    arch.pop(url, None)
                save_json(PAGES_ARCHIVED_FILE, arch)
                pins = load_json(PAGES_PINNED_FILE, {})
                if on and pins.pop(url, None):
                    save_json(PAGES_PINNED_FILE, pins)
            if on:
                mark_pages_seen([u for u in [url] if SITE_PAGE_URL.match(u) or any((p['url'] == u and p['unseen'] for s in snap['sessions'] for p in s['pages']))])
            log_action('page-archive' if on else 'page-restore', url)
            return self.send(200, {'ok': True})
        if self.path == '/api/page/show':
            url = str(body.get('url') or '')
            if not row_url_ok(url):
                return self.send(400, {'error': 'Not a claude.ai page address.'})
            if time.time() - _app['reader'] > 10:
                return self.send(409, {'error': 'The Tower app with the page reader is not running.'})
            title = next((p['title'] for s in snap['sessions'] for p in s['pages'] if p['url'] == url), None) or (load_pages_opened().get(url) or {}).get('title')
            _show.update(url=url, title=title, at=time.time())
            log_action('page-show', url)
            return self.send(200, {'ok': True})
        if self.path == '/api/agent/say':
            url, text, quote = (str(body.get('page') or ''), str(body.get('text') or '').strip(), ' '.join(str(body.get('quote') or '').split())[:1500])
            s, p = page_session(snap, url or None, body.get('sid'))
            if not s:
                return self.send(404, {'error': 'The session that made this page is not running.'})
            if not text:
                return self.send(400, {'error': 'Nothing to send.'})
            title = (p or {}).get('title') or (load_pages_opened().get(url) or {}).get('title')
            head = '[the user, typed in the Tower page reader%s]' % (', on your page "%s" (%s)' % (title, url) if title and url else '')
            msg = head + ('\nAbout this passage: "%s"' % quote if quote else '') + '\n' + text
            code, out = say_to_session(s, msg)
            if code == 200 and url:
                with _pages_lock:
                    asks = load_page_asks()
                    asks[url] = {'at': time.time(), 'sid': s['sid'], 'seen': time.time()}
                    save_json(PAGE_ASKS_FILE, asks)
            return self.send(code, out)
        if self.path == '/api/agent/enter':
            s, _ = page_session(snap, None, body.get('sid'))
            if not s:
                return self.send(404, {'error': 'That session is not running.'})
            return self.send(*press_enter(s, str(body.get('text') or '')))
        if self.path == '/api/agent/seen':
            url = str(body.get('page') or '')
            with _pages_lock:
                asks = load_page_asks()
                if url in asks:
                    asks[url]['seen'] = time.time()
                    save_json(PAGE_ASKS_FILE, asks)
            return self.send(200, {'ok': True})
        if self.path == '/api/reader/diag':
            line = json.dumps({'at': time.strftime('%Y-%m-%d %H:%M:%S'), **{k: str(v)[:600] for k, v in body.items()}})
            try:
                if os.path.getsize(READER_LOG) > 2000000:
                    os.replace(READER_LOG, READER_LOG + '.1')
            except OSError:
                pass
            with open(READER_LOG, 'a') as f:
                f.write(line + '\n')
            return self.send(200, {'ok': True})
        if self.path == '/api/page/text':
            url, text = (str(body.get('url') or ''), str(body.get('text') or ''))
            if not row_url_ok(url) or not text.strip():
                return self.send(400, {'error': 'No page text.'})
            path = PAGE_TEXT_DIR + '/' + text_key(url) + '.txt'
            try:
                if time.time() - os.path.getmtime(path) < 60 and os.path.getsize(path) > len(text.encode()):
                    return self.send(200, {'ok': True, 'kept': 'longer'})
            except OSError:
                pass
            os.makedirs(PAGE_TEXT_DIR, exist_ok=True)
            with open(path, 'w') as f:
                f.write(text[:400000])
            return self.send(200, {'ok': True})
        if self.path == '/api/reader/check':
            _app['check'] = time.time()
            return self.send(200, {'ok': True})
        if self.path == '/api/reader/snap':
            try:
                png = base64.b64decode(str(body.get('png') or ''), validate=True)
            except ValueError:
                return self.send(400, {'error': 'Not a picture.'})
            if not png.startswith(b'\x89PNG'):
                return self.send(400, {'error': 'Not a picture.'})
            with open(READER_SNAP + '.png', 'wb') as f:
                f.write(png)
            save_json(READER_SNAP + '.json', {'at': time.strftime('%Y-%m-%d %H:%M:%S'), 'page': str(body.get('page') or ''), 'url': str(body.get('url') or '')})
            return self.send(200, {'ok': True})
        if self.path == '/api/page/opened':
            url = str(body.get('url') or '')
            if not row_url_ok(url):
                return self.send(400, {'error': 'Not a claude.ai page address.'})
            page_opened(url, snap)
            log_action('page-reader', url)
            return self.send(200, {'ok': True})
        if self.path == '/api/voice/read':
            saying = [i[7:] for i in dict.fromkeys((str(x) for x in body.get('ids') or [])) if re.fullmatch('saying-\\d{1,9}', str(i))]
            if saying:
                with _pages_lock:
                    d = load_json(VOICE_SAYING_READ_FILE, {})
                    d.update({p: time.time() for p in saying})
                    save_json(VOICE_SAYING_READ_FILE, {k: v for k, v in d.items() if v > time.time() - 86400})
                if _snap.get('data'):
                    _snap['data']['voice_saying'] = [m for m in _snap['data'].get('voice_saying', []) if m['id'][7:] not in saying]
                log_action('voice-saying-read', *saying)
                if not [i for i in body.get('ids') or [] if not str(i).startswith('saying-')]:
                    return self.send(200, {'ok': True, 'read': len(saying), 'gone': 0})
            said = [i for i in dict.fromkeys((str(x) for x in body.get('ids') or [])) if i.startswith('said-')]
            if said:
                with _pages_lock:
                    d = load_json(VOICE_SAID_READ_FILE, {})
                    have = {m['id'] for m in _said['data']}
                    d.update({i: time.time() for i in said if i in have})
                    cut = time.time() - 8 * 86400
                    save_json(VOICE_SAID_READ_FILE, {k: v for k, v in d.items() if v > cut})
                    if body.get('by') == 'secretary':
                        why, tri = (body.get('why'), load_json(VOICE_SAID_TRIAGE_FILE, {}))
                        for i in said:
                            if i in have:
                                tri[i] = {'at': time.time(), 'why': str((why.get(i) if isinstance(why, dict) else why) or '')[:300]}
                        save_json(VOICE_SAID_TRIAGE_FILE, {k: v for k, v in tri.items() if (v or {}).get('at', 0) > cut})
                if _snap.get('data'):
                    _snap['data']['voice_said'] = [m for m in _snap['data'].get('voice_said', []) if m['id'] not in said]
                log_action('voice-said-read', *said)
            queued = {m['id'] for m in voice_inbox()}
            ids = [i for i in dict.fromkeys((str(x) for x in body.get('ids') or [])) if VOICE_ID.match(i) and i in queued]
            if not ids:
                return self.send(200, {'ok': True, 'read': len(said), 'gone': 0})
            res = mark_voice_read(ids)
            if res is None:
                return self.send(503, {'error': 'The notes queue has no safe way to drop a note yet.'})
            log_action('voice-read', *res[0])
            return self.send(200, {'ok': True, 'read': len(res[0]) + len(said), 'gone': len(res[1])})
        if self.path == '/api/voice/triage':
            code, out = voice_triage_request(True)
            if out.get('queued'):
                st = load_json(VOICE_TRIAGE_FILE, {})
                save_json(VOICE_TRIAGE_FILE, dict(st, at=time.time()))
            log_action('voice-triage', 'button', code)
            return self.send(code, out)
        if self.path == '/api/voice/putback':
            stem = str(body.get('id') or '')
            if stem.startswith('said-'):
                with _pages_lock:
                    tri, rd = (load_json(VOICE_SAID_TRIAGE_FILE, {}), load_json(VOICE_SAID_READ_FILE, {}))
                    if stem not in tri and stem not in rd:
                        return self.send(404, {'error': 'That note is not among the notes marked read.'})
                    if tri.pop(stem, None) is not None:
                        save_json(VOICE_SAID_TRIAGE_FILE, tri)
                    rd.pop(stem, None)
                    save_json(VOICE_SAID_READ_FILE, rd)
                log_action('voice-putback', stem, 'said back')
                return self.send(200, {'ok': True})
            if not VOICE_ID.match(stem) or not any((m['id'] == stem for m in voice_marked())):
                return self.send(404, {'error': 'That note is not among the notes marked read.'})
            res = put_voice_back(stem)
            _marked['key'] = None
            log_action('voice-putback', stem, res)
            if not res.endswith('back'):
                return self.send(409, {'error': 'Not put back: it is no longer in the archive.'})
            return self.send(200, {'ok': True})
        if self.path == '/api/tower/restart':
            app = full_restart()
            log_action('tower-restart', 'their button', 'with the app' if app else 'server only')
            return self.send(200, {'ok': True, 'app': app})
        if self.path == '/api/app/restart':
            server = bool(server_outdated()) or os.path.getmtime(os.path.abspath(__file__)) > SERVER_STARTED + 1
            full_restart(server)
            log_action('app-restart', 'with the server' if server else '')
            return self.send(200, {'ok': True})
        if self.path == '/api/page/open':
            url = body.get('url') or ''
            if not PAGE_URL.match(url) or not any((p['url'] == url for s in snap['sessions'] for p in s['pages'])):
                return self.send(404, {'error': 'That page is not on the Tower.'})
            subprocess.Popen(['open', url], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            mark_pages_seen([url])
            log_action('page-open', url)
            return self.send(200, {'ok': True})
        if self.path == '/api/focus' and body.get('secretary'):
            ok, msg, space = focus_secretary()
            _snap['at'] = 0
            return self.send(200 if ok else 409, {'ok': ok, 'error': None if ok else msg, 'message': msg, 'space': space}, cors=cors)
        if self.path == '/api/focus':
            s = by_sid.get(body.get('sid')) or (talk_target(snap, project=body.get('project')) if body.get('project') else None) or (page_session(snap, url=str(body.get('page')))[0] if body.get('page') else None)
            if not s:
                return self.send(404, {'error': 'That session is no longer running.'}, cors=cors)
            if not s.get('tty'):
                return self.send(409, {'error': 'This session has no terminal window (background job).'}, cors=cors)
            if not focus_session(s):
                return self.send(409, {'error': 'The window did not come forward. Click again, and report it if it repeats.'}, cors=cors)
            with _seen_lock:
                seen = load_seen()
                seen[s['sid']] = time.time()
                save_seen(seen)
            _snap['at'] = 0
            return self.send(200, {'ok': True, 'space': s['space']}, cors=cors)
        if self.path == '/api/say':
            if not talk_token_ok(body.get('token')):
                return self.send(403, {'error': 'This page has no valid talk token. Run bin/talk-snippet again.'}, cors=cors)
            s = by_sid.get(body.get('sid')) or (talk_target(snap, project=body.get('project')) if body.get('project') else None)
            if not s:
                return self.send(404, {'error': 'That session is no longer running.'}, cors=cors)
            code, out = say_to_session(s, body.get('text'))
            return self.send(code, out, cors=cors)
        if self.path in ('/api/resume/prepare', '/api/resume'):
            sid = body.get('sid') or ''
            it = history_item(sid) if UUID_RE.match(sid) else None
            if not it:
                return self.send(404, {'error': 'No transcript for that session.'})
            if self.path.endswith('/prepare'):
                row = decorate(it, time.time(), load_json(KNOWN_FILE, {}), load_json(CLOSED_FILE, {}))
                if sid in live_sids():
                    return self.send(409, {'error': 'That session is already running. Find it on the Tower.'})
                if row.get('host_label'):
                    return self.send(409, {'error': 'It ran on the %s. Resume it there.' % row['host_label']})
                if not row['resumable']:
                    return self.send(409, {'error': 'Its folder no longer exists: %s' % (row['cwd'] or 'unknown')})
                return self.send(200, dict(row, ticket=new_ticket('resume', sid), ttl=TICKET_TTL))
            if not use_ticket(body.get('ticket'), 'resume', sid):
                return self.send(409, {'error': 'That confirmation expired. Click resume again.'})
            code, out = resume_session(sid)
            _snap['at'] = 0
            return self.send(code, out)
        if self.path == '/api/close/prepare':
            s = by_sid.get(body.get('sid'))
            if not s:
                return self.send(404, {'error': 'That session is no longer running.'})
            if s['is_secretary'] or s['sid'] == secretary_sid():
                return self.send(403, {'error': 'The secretary is never closed from the Tower.'})
            if s.get('host') and (not s.get('can_talk_remote')):
                return self.send(409, {'error': 'It was started on the %s itself. Close it there.' % s.get('host_label', 'other machine')})
            if s.get('host'):
                return self.send(200, {'ticket': new_ticket('close', s['sid']), 'title': s['title'], 'active': 'working' if s.get('status') == 'busy' else None, 'cold_cost': s['cold_cost'], 'ttl': TICKET_TTL})
            meta, why = live_check(s['sid'], s['pid'], s.get('tty') or '')
            if not meta:
                return self.send(409, {'error': why if s.get('tty') else 'This session has no terminal window (background job).'})
            return self.send(200, {'ticket': new_ticket('close', s['sid']), 'title': s['title'], 'active': active_reason(meta), 'cold_cost': s['cold_cost'], 'ttl': TICKET_TTL})
        if self.path == '/api/close':
            s = by_sid.get(body.get('sid'))
            if not s:
                return self.send(404, {'error': 'That session is no longer running.'})
            confirm_active = bool(body.get('confirm_active'))
            if not use_ticket(body.get('ticket'), 'close', s['sid'], consume=False):
                return self.send(409, {'error': 'That confirmation expired. Click close again.'})
            code, out = close_session(s, confirm_active)
            if not out.get('needs_confirm'):
                use_ticket(body.get('ticket'), 'close', s['sid'])
            _snap['at'] = 0
            return self.send(code, out)
        self.send(404, {'error': 'not found'})
SITE = 'http://127.0.0.1:%d' % int(os.environ.get('TOWER_SITE_PORT') or 7795)
SITE_EVENTS = HOME + '/tower-of-agents/state/pages-site/events.jsonl'
_site = {'at': 0, 'pages': [], 'map': {}, 'changed': 0, 'retired': set(), 'gone': [], 'lock': threading.Lock()}

def site_pages(fresh=False):
    with _site['lock']:
        if not fresh and time.time() - _site['at'] < 5:
            return _site['pages']
        _site['at'] = time.time()
    try:
        with urllib.request.urlopen(SITE + '/api/pages?all=1', timeout=1.5) as r:
            every = json.loads(r.read().decode())
        if not isinstance(every, list):
            return _site['pages']
    except Exception:
        return _site['pages']
    pages = [p for p in every if isinstance(p, dict) and (not p.get('retired'))]
    retired = set()
    for p in every:
        if isinstance(p, dict) and p.get('retired') and re.match('^[A-Za-z0-9_.-]{1,80}$', p.get('name') or ''):
            retired.update([SITE + '/p/' + p['name'] + '/'] + [u for u in p.get('replaces') or [] if isinstance(u, str)])
    m = {}
    for p in pages:
        name = p.get('name') or ''
        if not re.match('^[A-Za-z0-9_.-]{1,80}$', name):
            continue
        for u in p.get('replaces') or []:
            aid = (re.match('^https://claude\\.ai/(?:code/)?artifact/([A-Za-z0-9_-]+)', u or '') or [None, None])[1]
            if aid:
                m[aid] = SITE + '/p/' + name + '/'
    with _site['lock']:
        if m != _site['map']:
            _site['changed'] = time.time()
        _site.update(pages=pages, map=m, retired=retired, gone=[p for p in every if isinstance(p, dict) and p.get('retired')])
    return pages

def site_retired():
    site_pages()
    return set(_site['retired'])

def site_map():
    site_pages()
    return dict(_site['map'])

def site_rows(snap, have, opened, seen_d):
    names = {x.get('name'): x for x in snap['sessions'] if x.get('name')}
    seen, now, out = (seen_d.get('seen') or {}, time.time(), [])
    pins = load_json(PAGES_PINNED_FILE, {})
    for sp in (site_pages() or []) + [x for x in list(_site['gone']) if pins.get(SITE + '/p/%s/' % x.get('name'))]:
        name = sp.get('name') if isinstance(sp, dict) else None
        if not re.match('^[A-Za-z0-9_.-]{1,80}$', name or '') or any((u in have for u in sp.get('replaces') or [])):
            continue
        url = SITE + '/p/' + name + '/'
        if url in have:
            continue
        ts = iso_ts(sp.get('updated_at')) or iso_ts(sp.get('created_at')) or 0
        o = (opened.get(url) or {}).get('at') or 0
        read = max(seen.get(url, 0), o)
        label = str(sp.get('label') or '')
        level = None
        if (sp.get('version') or 1) <= 1 and (not read) and (now - ts < 2 * 86400):
            level = 'important' if IMPORTANT_LABEL.match(label) else 'minor'
        level = forced_level(url, level)
        s = names.get(sp.get('owner'))
        src = os.path.expanduser(str(sp.get('source') or ''))
        out.append({'url': url, 'title': sp.get('title') or name, 'ts': ts, 'publishes': sp.get('version') or 1, 'opened': o or None, 'session': s['title'] if s else sp.get('owner'), 'sid': s['sid'] if s else None, 'project': sp.get('project'), 'live': bool(s), 'host_label': s.get('host_label') if s else None, 'unseen': bool(level), 'level': level, 'label': re.sub('^\\s*(New|Important)\\b[\\s:,.!-]*', '', label, flags=re.I) or None, 'kind': 'updated' if (sp.get('version') or 1) > 1 else 'created', 'path': src if src.endswith(('.html', '.htm')) and os.path.isfile(src) else None, 'site': name, 'owner': sp.get('owner')})
    return out

def site_owner(url, snap):
    m = SITE_PAGE_URL.match(url or '')
    sp = next((x for x in site_pages() or [] if isinstance(x, dict) and m and (x.get('name') == m.group(1))), None)
    return next((x for x in snap['sessions'] if sp and x.get('name') and (x.get('name') == sp.get('owner'))), None)
_site_bumps = {}
SITE_OFFSET_FILE = STATE_DIR + '/site_events.offset'
_wakes = {'sent': {}, 'retry': []}

def iso_ts(v):
    if isinstance(v, (int, float)):
        return v / 1000 if v > 100000000000.0 else v
    try:
        return dt.datetime.fromisoformat(str(v).replace('Z', '+00:00')).timestamp()
    except ValueError:
        return None

def site_event(e):
    if e.get('type') == 'published':
        if e.get('why') == 'unretired':
            with _site['lock']:
                _site['at'] = 0
        page = next((p for p in site_pages() if p.get('name') == e.get('page')), None)
        label = str(e.get('label') or '')
        own = [SITE + '/p/%s/' % e['page']] if re.match('^[A-Za-z0-9_.-]{1,80}$', str(e.get('page') or '')) else []
        for u in ((page or {}).get('replaces') or []) + own:
            if not row_url_ok(u):
                continue
            _site_bumps[u] = {'at': iso_ts(e.get('at')) or time.time(), 'label': re.sub('^(New|Important):\\s*', '', label) or None}
            if news_label(label):
                mark_pages_unread(u, bool(IMPORTANT_LABEL.match(label)))
            elif e.get('done'):
                drop_unread_mark(u, iso_ts(e.get('at')) or time.time())
        log_action('site-published', e.get('page'), label[:80])
    elif e.get('type') == 'retired':
        if re.match('^[A-Za-z0-9_.-]{1,80}$', str(e.get('page') or '')):
            with _site['lock']:
                _site['retired'].add(SITE + '/p/%s/' % e['page'])
                _site['at'] = 0
        log_action('site-retired', e.get('page'))
    elif e.get('type') == 'wake':
        site_wake(e, 0)
RECEIPTS_FILE = HOME + '/tower-of-agents/secretary/runtime/secretary/receipts.jsonl'

def receipt(ev, rid, **kw):
    if not rid:
        return
    try:
        with open(RECEIPTS_FILE, 'a') as f:
            f.write(json.dumps(dict({'ev': ev, 'id': str(rid)[:200]}, **kw, at=time.time()), ensure_ascii=False) + '\n')
    except OSError as ex:
        print('receipt not written:', ex, flush=True)

def wake_where(w):
    if isinstance(w, dict):
        if w.get('field'):
            return 'the box %s' % w['field']
        if w.get('tid'):
            return 'the thread %s' % w['tid']
        return ', '.join(('%s %s' % kv for kv in sorted(w.items()) if kv[1])) or 'the page'
    return str(w or '') or 'the page'

def site_wake(e, tries):
    if e.get('by') not in (None, 'user'):
        return log_action('site-wake-probe', e.get('owner'), e.get('page'), e.get('kind'))
    text = ' '.join(str(e.get('text') or '').split())[:4000]
    key = (e.get('page'), e.get('kind'), json.dumps(e.get('where'), sort_keys=True, default=str), text)
    if not text or time.time() - _wakes['sent'].get(key, 0) < 600:
        return
    snap = _snap['data'] or {}
    s = next((x for x in snap.get('sessions') or [] if x.get('name') and x.get('name') == e.get('owner')), None)
    url = SITE + '/p/%s/' % e.get('page')
    what = {'send': 'the user pressed send in %s', 'thread': 'the user wrote in %s', 'field': 'the user typed in %s and stopped for 20 seconds, nothing sent', 'needs': 'the user changed a box at the top of the page (%s)'}.get(e.get('kind'), 'the user wrote in %s') % wake_where(e.get('where'))
    msg = '[the user, on your page "%s" (%s): %s]\n%s' % (e.get('title') or e.get('page'), url, what, text)
    s = s or owner_heir(e.get('owner'), snap) or answerer_session(e.get('page'), snap)
    if not s:
        ok, why = spawn_answerer(e, what, text)
        if ok:
            _wakes['sent'][key] = time.time()
            receipt('seen', e.get('id'), by=why)
            return log_action('site-wake-answerer', e.get('owner'), e.get('page'), e.get('kind'), why)
        if why == 'its fresh session is still starting' and tries < 8:
            return _wakes['retry'].append((time.time() + 20, site_wake, e, tries + 1))
        receipt('failed', e.get('id'), why=why)
        return log_action('site-wake-undelivered', e.get('owner'), e.get('page'), why)
    code, out = say_to_session(s, msg, auto=True)
    if code == 200:
        _wakes['sent'][key] = time.time()
        receipt('seen', e.get('id'), by=s.get('name') or e.get('owner'))
        log_action('site-wake', s.get('name') or e.get('owner'), e.get('page'), e.get('kind'))
    elif tries < 5:
        _wakes['retry'].append((time.time() + 15, site_wake, e, tries + 1))
    else:
        receipt('failed', e.get('id'), why=str(out.get('error') or 'not delivered')[:160])
        log_action('site-wake-undelivered', e.get('owner'), e.get('page'), str(out.get('error'))[:80])
ANSWERERS_DIR = STATE_DIR + '/answerers'
ANSWERERS_LOG = ANSWERERS_DIR + '/runs.jsonl'
ANSWERERS_PER_DAY, ANSWERERS_AT_ONCE, ANSWERER_IDLE_CLOSE = (12, 3, 15 * 60)
_answerers = {}
_answerers_lock = threading.Lock()

def owner_heir(owner, snap):
    if not owner:
        return None
    live = {x['sid']: x for x in (snap or {}).get('sessions') or []}
    for sid, k in load_json(KNOWN_FILE, {}).items():
        if (k or {}).get('name') == owner:
            h = heir(sid, live)
            if h:
                return live[h]
    return None

def answerer_session(page, snap):
    with _answerers_lock:
        a = _answerers.get(page)
    s = a and next((x for x in (snap or {}).get('sessions') or [] if x.get('name') == a['name']), None)
    if s:
        with _answerers_lock:
            a['last'] = time.time()
    return s

def answerer_cwd(page, owner):
    sids = [sid for sid, k in load_json(KNOWN_FILE, {}).items() if (k or {}).get('name') == owner] if owner else []
    for sid in reversed(sids):
        it = history_item(sid) or {}
        cwd = os.path.expanduser(it.get('cwd') or '')
        if cwd and cwd != HOME and os.path.isdir(cwd):
            return cwd
    d = os.path.expanduser(str(page.get('project') or ''))
    while d.startswith(HOME + '/'):
        if os.path.isdir(d) and any((os.path.exists(os.path.join(d, f)) for f in ('HANDOFF.md', 'HANDOVER.md', 'CLAUDE.md', 'BRIEF.md', '.git'))):
            return d
        d = os.path.dirname(d)
    return None
ANSWERER_BRIEF = '# A short job on one page (started by the Session Tower, {when})\n\nUser wrote on their page "{title}" ({url}). Its session, {owner}, is closed, so the Tower started you, a small fresh\nsession, to answer instead of reviving a big one\n\nWhat happened: {what}.\nThe user’s words, verbatim (a speech transcript can be misheard; fix obvious mishearings):\n\n> {text}\n\nDo this, and nothing more:\n1. `node ~/tower-of-agents/pages/tools/lp.mjs outline {page}`: the page in a few hundred tokens. Never read the whole page.\n2. `node ~/tower-of-agents/pages/tools/lp.mjs section {page} <id>`: only the section the user means ({where_hint}).\n3. Facts you need: only the files that hold them (this folder\'s HANDOFF.md or notes, the page\'s source folder\n   {project}). No new work here: if the user asks for real work (a render, a study, a fix, anything that goes out), say on the\n   page in one line that it needs its full session, and SendMessage the live `secretary-*` one line: "{page}: the user asks\n   for <what>; its session {owner} is closed".\n4. Answer on the page, short, starting with where it stands ("Done at", "Working", "Needs you"):\n   - a box the user ticked or unticked: tick or untick it to match what is true (`lp needs {page}`), then a one-line answer;\n   - the user wrote in a thread: answer in that thread, as `~/tower-of-agents/pages/the kit-pages skill` says from the line starting "1. **Open or\n     take the thread.**" to the end of that list;\n   - otherwise: `lp section {page} <id> --html - --label "New: <the answer in a few words>"` (replace the section the user\n     means, or add a short one with --top).\n5. End your turn with a short `Spoken:` paragraph. The Tower closes this session 15 minutes after your last turn; a new\n   remark of their on this page before then comes to you.\n'

def spawn_answerer(e, what, text):
    name = str(e.get('page') or '')
    page = next((p for p in site_pages() or [] if isinstance(p, dict) and p.get('name') == name), None)
    if not page:
        return (False, 'not a page of their page server')
    now = time.time()
    runs = []
    try:
        runs = [json.loads(l) for l in open(ANSWERERS_LOG) if l.strip()]
    except (OSError, ValueError):
        pass
    today = dt.date.today().isoformat()
    with _answerers_lock:
        if sum((1 for r in runs if r.get('day') == today and r.get('ev') == 'start')) >= ANSWERERS_PER_DAY:
            return (False, 'the %d fresh sessions of today are used' % ANSWERERS_PER_DAY)
        if len(_answerers) >= ANSWERERS_AT_ONCE:
            return (False, '%d fresh sessions are answering already' % ANSWERERS_AT_ONCE)
        a = _answerers.get(name)
        if a and now - a['at'] < 180:
            return (False, 'its fresh session is still starting')
    cwd = answerer_cwd(page, e.get('owner'))
    if not cwd:
        return (False, 'no folder to start a fresh session in')
    sname = ('page-%s-answer' % re.sub('[^A-Za-z0-9_-]', '-', name))[:64]
    w = e.get('where')
    where_hint = 'the user wrote beside section %s' % w['sid'] if isinstance(w, dict) and w.get('sid') else 'in thread %s' % w['tid'] if isinstance(w, dict) and w.get('tid') else 'find it from the outline and the user’s words'
    os.makedirs(ANSWERERS_DIR, exist_ok=True)
    brief = os.path.join(ANSWERERS_DIR, '%s-%s.md' % (sname, time.strftime('%Y%m%d-%H%M%S')))
    with open(brief, 'w') as f:
        f.write(ANSWERER_BRIEF.format(when=time.strftime('%d %b %H:%M'), title=page.get('title') or name, url=SITE + '/p/%s/' % name, owner=e.get('owner') or 'its owner', what=what, text=text, page=name, where_hint=where_hint, project=page.get('project') or 'unknown'))
    cmd = 'cd %s && claude --dangerously-skip-permissions -n %s %s' % (shlex.quote(cwd), sname, shlex.quote('Read %s and do what it says.' % brief))
    out = run([HERE + '/bin/spawn-session', '--windowless', '--title', '%s: answer' % (page.get('title') or name)[:60], cmd], timeout=40).strip()
    ok = 'tmux=' in out
    with open(ANSWERERS_LOG, 'a') as f:
        f.write(json.dumps({'ev': 'start' if ok else 'failed', 'day': today, 'at': now, 'page': name, 'name': sname, 'owner': e.get('owner'), 'cwd': cwd, 'brief': brief, 'out': out[-200:]}) + '\n')
    if not ok:
        return (False, 'the fresh session did not start (%s)' % (out[-80:] or 'no answer'))
    with _answerers_lock:
        _answerers[name] = {'name': sname, 'page': name, 'at': now, 'last': now, 'busy_at': now}
    return (True, sname)

def page_answer(body):
    m = SITE_PAGE_URL.match(str(body.get('url') or '').split('#')[0])
    text = ' '.join(str(body.get('text') or '').split())[:4000]
    sender = str(body.get('from') or 'user')
    if not m or not text or sender not in ('user', 'fast-secretary'):
        return (400, {'error': 'Want url (a page of their page server), text, and from "user" or "fast-secretary".'})
    name = m.group(1)
    page = next((p for p in site_pages() or [] if isinstance(p, dict) and p.get('name') == name), None)
    if not page:
        return (404, {'error': 'No such page on their page server.'})
    snap = _snap['data'] or snapshot()
    owner = page.get('owner')
    s = next((x for x in snap.get('sessions') or [] if owner and x.get('name') == owner), None) or owner_heir(owner, snap) or answerer_session(name, snap)
    where = body.get('where')
    url = SITE + '/p/%s/' % name
    if s:
        if sender == 'user':
            msg = '[the user, on your page "%s" (%s): about %s]\n%s' % (page.get('title') or name, url, wake_where(where), text)
        else:
            msg = '[Fast secretary, not from the user and not a go: the user, still speaking, about your page "%s" (%s), %s; their settled words follow as a page wake or a dictation]\n%s' % (page.get('title') or name, url, wake_where(where), text)
        code, out = say_to_session(s, msg, auto=True)
        log_action('page-answer', s.get('name'), name, sender, code)
        return (200, {'delivered': s.get('name')} if code == 200 else {'delivered': None, 'to': s.get('name'), 'reason': str(out.get('error') or code)[:160]})
    if not body.get('spawn') or sender != 'user':
        return (200, {'delivered': None, 'reason': 'no live session for this page' + ('' if sender == 'user' else '; the fast secretary never starts one')})
    ok, why = spawn_answerer({'page': name, 'owner': owner, 'title': page.get('title'), 'where': where}, 'the user spoke about %s' % wake_where(where), text)
    log_action('page-answer-spawn' if ok else 'page-answer-undelivered', owner, name, why)
    return (200, {'delivered': why, 'started': True} if ok else {'delivered': None, 'reason': why})
ACCOUNT_ALERTS_FILE = STATE_DIR + '/accounts/alerts.json'

def usage_poll_tick():
    subprocess.Popen([HERE + '/bin/usage-poll'] + (['--default', default_account()] if default_account() else []), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
SETTINGS_WATCH_FILE = STATE_DIR + '/accounts/compact-window.json'

def compact_window_tick():
    f = HOME + '/.claude/settings.json'
    try:
        m = os.path.getmtime(f)
    except OSError:
        return
    st = load_json(SETTINGS_WATCH_FILE, {})
    if st.get('mtime') == m:
        return
    try:
        ms = json.load(open(f)).get('modelSettings') or {}
    except Exception:
        return
    told = st.get('told') or {}
    found = {k: v.get('autoCompactWindow') for k, v in ms.items() if isinstance(v, dict) and v.get('autoCompactWindow')}
    for model, win in found.items():
        if told.get(model) == win:
            continue
        k = '%dk' % round(win / 1000) if isinstance(win, (int, float)) and win >= 1000 else str(win)
        text = ('Claude Code now compacts %s at %s, not at the size you set: its in-session offer was accepted. Say keep 500k or keep %s' % (model, k, k))[:160]
        r = subprocess.run(['node', HOME + '/tower-of-agents/pages/tools/lp.mjs', 'needs', 'tower-news', 'add', text, '--id', 'cw-' + re.sub('[^A-Za-z0-9]+', '-', model)[:40]], capture_output=True, text=True, timeout=30)
        log_action('compact-window', model, win, r.returncode)
        if r.returncode == 0:
            told[model] = win
    st = {'mtime': m, 'told': {k: v for k, v in told.items() if k in found}}
    save_json(SETTINGS_WATCH_FILE, st)
SECRETARY_TARGET_FILE = STATE_DIR + '/accounts/secretary-target.json'

def phone_marked():
    return False

def account_pins(default_id):
    return {}
BALANCE_FILE = STATE_DIR + '/accounts/balance.json'
BALANCE_OFF = STATE_DIR + '/accounts/balance.off'
BALANCE_RECENT = 3 * 3600
BALANCE_PAUSE = 5 * 60
BALANCE_USER = 15 * 60

def live_crons(s):
    import datetime
    recurring = deleted = ahead = 0
    now, started = (datetime.datetime.now(), s.get('started') if isinstance(s.get('started'), (int, float)) else None)
    pat = re.compile('"name":"CronCreate","input":\\{"cron":"([^"]*)"(,"recurring":(true|false))?')
    for f in glob.glob(os.path.expanduser('~/.claude/projects/*/%s.jsonl' % s['sid'])):
        for line in open(f, errors='ignore'):
            if 'Cron' not in line or '"type":"assistant"' not in line:
                continue
            ts = re.search('"timestamp":"([0-9T:.-]+)Z?"', line)
            try:
                if ts and started and (datetime.datetime.fromisoformat(ts.group(1)[:19]).replace(tzinfo=datetime.timezone.utc).timestamp() < started):
                    continue
            except ValueError:
                pass
            deleted += line.count('"name":"CronDelete"')
            for m in pat.finditer(line):
                if m.group(3) != 'false':
                    recurring += 1
                    continue
                try:
                    mi, h, d, mo = (int(x) for x in m.group(1).split()[:4])
                    if datetime.datetime(now.year, mo, d, h, mi) > now:
                        ahead += 1
                except ValueError:
                    ahead += 1
    return max(0, recurring - deleted) + ahead
IDLE_CLOSE_S = 72 * 3600
IDLE_CLOSE_OFF = STATE_DIR + '/idle-close.off'
_idle_close = {'at': time.time() - 3000}

def user_idle_s():
    try:
        out = subprocess.run(['ioreg', '-c', 'IOHIDSystem'], capture_output=True, text=True, timeout=5).stdout
        return int(re.search('"HIDIdleTime" = (\\d+)', out).group(1)) // 1000000000
    except Exception:
        return 0

def idle_close_tick(snap):
    now = time.time()
    if not snap or os.path.exists(IDLE_CLOSE_OFF) or now - _idle_close['at'] < 3600:
        return
    if user_idle_s() < 300:
        _idle_close['at'] = now - 3000
        return
    _idle_close['at'] = now
    pins, sec, done = (account_pins(''), secretary_sid(), [])
    for s in snap.get('sessions') or []:
        name = s.get('name') or ''
        last = max(s.get('activity') or 0, s.get('interacted') or 0, s.get('started') or 0)
        if s.get('host') or s.get('is_secretary') or s.get('retired_secretary') or (s.get('sid') == sec) or name.startswith(('secretary', 'fast-secretary')) or (name == 'bridge') or (name in pins) or ((s.get('tmux') or {}).get('session') or '').startswith('svc-') or (s.get('state') != 'idle') or (not s.get('tty')) or (not s.get('pid')) or (not last) or (now - last < IDLE_CLOSE_S):
            continue
        why = None
        kids = [l.split(None, 1)[-1] for l in run(['pgrep', '-lP', str(s['pid'])]).splitlines() if l.strip()]
        if [k for k in kids if k != 'caffeinate']:
            why = 'it runs %s' % ', '.join(kids[:3])
        elif live_crons(s):
            why = 'it has a session cron'
        else:
            h = term_handle(s)
            st = input_box(h)[0] if h else 'none'
            if st != 'empty':
                why = 'its input box is not empty (%s)' % st
        if not why:
            code, out = close_session(s, False)
            why = 'closed' if code == 200 else 'not closed: %s' % (out.get('error') or code)
        if why == 'closed':
            done.append(name)
        with open(HERE + '/logs/idle-close.log', 'a') as f:
            f.write('%s %s (idle since %s): %s\n' % (time.strftime('%Y-%m-%d %H:%M'), name or s.get('sid'), time.strftime('%d %b %H:%M', time.localtime(last)), why))
    if done:
        log_action('idle-close', len(done), ' '.join(done)[:300])
        _snap['at'] = 0
_boot = {'no_server': False, 'revived': False}

def boot_seconds():
    m = re.search('sec = (\\d+)', run(['/usr/sbin/sysctl', '-n', 'kern.boottime']))
    return time.time() - int(m.group(1)) if m else 1000000000.0

def boot_watch_tick(snap):
    if subprocess.run([HERE + '/bin/ttmux', 'list-sessions'], capture_output=True, timeout=10).returncode != 0:
        _boot['no_server'] = True
    elif _boot['no_server']:
        _boot['no_server'] = False

        def up():
            r = subprocess.run([HERE + '/bin/tower-service', 'up'], capture_output=True, text=True, timeout=120)
            log_action('boot-watch', 'tmux server is up again: tower-service up', ' | '.join((r.stdout or '').strip().splitlines())[:200])
        threading.Thread(target=up, daemon=True).start()
    since = secretary_missing((snap or {}).get('sessions'))
    if since and (not _boot['revived']) and (time.time() - since > 120) and (boot_seconds() < 1200):
        _boot['revived'] = True

        def revive():
            code, out = secretary_revive()
            log_action('boot-watch', 'secretary missing after the boot: brought back', code, str(out)[:160])
        threading.Thread(target=revive, daemon=True).start()

def answerers_tick():
    with _answerers_lock:
        items = list(_answerers.items())
    if not items:
        return
    snap = snapshot()
    now = time.time()
    for page, a in items:
        s = next((x for x in snap.get('sessions') or [] if x.get('name') == a['name']), None)
        if not s:
            if now - a['at'] > 300:
                with _answerers_lock:
                    _answerers.pop(page, None)
                log_action('answerer-gone', a['name'], page)
            continue
        if s.get('status') == 'busy':
            a['busy_at'] = now
            continue
        if now - max(a['busy_at'], a['last'], a['at']) < ANSWERER_IDLE_CLOSE:
            continue
        code, out = close_session(s, False)
        log_action('answerer-close', a['name'], page, code, str(out.get('error') or 'closed')[:80])
        if code == 200:
            with _answerers_lock:
                _answerers.pop(page, None)
            with open(ANSWERERS_LOG, 'a') as f:
                f.write(json.dumps({'ev': 'closed', 'day': dt.date.today().isoformat(), 'at': now, 'page': page, 'name': a['name']}) + '\n')
_named = {}
WAKE_SENDERS = {'user': None, 'room': 'Page server notice', 'tower': 'Session Tower check', 'triage': 'Triage watchdog', 'pages': 'Page server clean-up'}
_named_lock = threading.Lock()

def wake_session_queue(body):
    owner = str(body.get('owner') or '').strip()
    key = str(body.get('key') or '').strip()[:200]
    text = ' '.join(str(body.get('text') or '').split())[:4000]
    if not owner or not key or (not text):
        return (400, {'error': 'Want owner (a session name), text and key (yours, one per comment).'})
    sender = str(body.get('from') or 'user')
    if sender not in WAKE_SENDERS:
        return (400, {'error': 'from: one of %s.' % ', '.join(sorted(WAKE_SENDERS))})
    now = time.time()
    with _named_lock:
        for k in [k for k, r in _named.items() if now - r['queued_at'] > 86400]:
            del _named[k]
        if key in _named:
            return (200, dict(wake_session_view(key, locked=True), queued=_named[key]['state'] == 'trying'))
        first = next((r for r in _named.values() if r['owner'] == owner and r['text'] == text and (r['state'] in ('trying', 'delivered')) and (now - (r['at'] or r['queued_at']) < 600)), None)
        if first:
            r = {'key': key, 'owner': owner, 'source': str(body.get('source') or '')[:40], 'text': text, 'state': 'duplicate', 'queued_at': now, 'at': first['at'], 'tries': 0, 'reason': 'the same text went to %s under key %s' % (owner, first['key'])}
            _named[key] = r
            log_action('wake-session-duplicate', owner, r['source'], key)
            return (200, dict(wake_session_view(key, locked=True), queued=False))
        what = ' '.join(str(body.get('what') or '').replace('[', '(').replace(']', ')').split())[:240]
        url = str(body.get('url') or '').strip()
        url = url if re.match('^https?://[^\\s\\[\\]]{1,400}$', url) else ''
        r = {'key': key, 'owner': owner, 'source': str(body.get('source') or '')[:40], 'text': text, 'state': 'trying', 'queued_at': now, 'at': None, 'tries': 0, 'reason': None, 'from': sender, 'msg': '[the user, %s%s; their comment, not a go]\n%s' % (what or 'a comment on a page on this Mac', ' (%s)' % url if url else '', text) if sender == 'user' else '[%s, not from the user] %s%s\n%s' % (WAKE_SENDERS[sender], what or 'a notice', ' (%s)' % url if url else '', text)}
        _named[key] = r
    _wakes['retry'].append((now, named_wake, key, 0))
    return (200, {'queued': True, 'key': key, 'state': 'trying'})

def wake_session_view(key, locked=False):
    if not locked:
        with _named_lock:
            return wake_session_view(key, True)
    r = _named.get(key)
    return {k: v for k, v in r.items() if k not in ('msg', 'text')} if r else None

def named_wake(key, tries):
    with _named_lock:
        r = _named.get(key)
    if not r or r['state'] != 'trying':
        return
    snap = _snap['data']
    s = next((x for x in (snap or {}).get('sessions') or [] if x.get('name') == r['owner']), None)
    if s:
        code, out = say_to_session(s, r['msg'], auto=True)
    else:
        code, out = (409, {'error': 'The Tower is still reading its sessions.'}) if snap is None else (404, {})
    with _named_lock:
        r['tries'] = tries + 1
        if code == 200:
            r.update(state='delivered', at=time.time(), reason=None)
        elif code == 404:
            r.update(state='undelivered', reason='no running session is named %s' % r['owner'])
        elif code == 409 and tries < 5:
            r['reason'] = str(out.get('error') or '')[:160]
            _wakes['retry'].append((time.time() + 15, named_wake, key, tries + 1))
        else:
            r.update(state='undelivered', reason=str(out.get('error') or 'not delivered')[:160])
        state, reason = (r['state'], r['reason'])
    if state != 'trying':
        log_action('wake-session' if state == 'delivered' else 'wake-session-undelivered', r['owner'], r['source'], key, reason or '')

def account_key():
    try:
        a = json.load(open(HOME + '/.claude.json')).get('oauthAccount') or {}
    except (OSError, ValueError):
        return None
    return '%s:%s' % (a['accountUuid'], a.get('organizationUuid') or '') if a.get('accountUuid') else None

def site_events_loop():
    try:
        off = int(open(SITE_OFFSET_FILE).read().strip())
    except Exception:
        off = os.path.getsize(SITE_EVENTS) if os.path.exists(SITE_EVENTS) else 0
    tick = 0
    while True:
        time.sleep(1)
        tick += 1
        if tick % 60 == 0:
            try:
                answerers_tick()
            except Exception as ex:
                print('answerers error:', ex, flush=True)
            try:
                pass
            except Exception as ex:
                print('account alert error:', ex, flush=True)
            try:
                compact_window_tick()
            except Exception as ex:
                print('compact window error:', ex, flush=True)
            try:
                pass
            except Exception as ex:
                print('account winddown error:', ex, flush=True)
            try:
                pass
            except Exception as ex:
                print('secretary account error:', ex, flush=True)
            try:
                pass
            except Exception as ex:
                print('bridge watch error:', ex, flush=True)
            try:
                boot_watch_tick(_snap.get('data'))
            except Exception as ex:
                print('boot watch error:', ex, flush=True)
            try:
                idle_close_tick(_snap.get('data'))
            except Exception as ex:
                print('idle close error:', ex, flush=True)
        if tick % 180 == 5:
            try:
                usage_poll_tick()
            except Exception as ex:
                print('usage poll error:', ex, flush=True)
        if tick % 300 == 30:
            try:
                pass
            except Exception as ex:
                print('account balance error:', ex, flush=True)
        try:
            for item in [r for r in _wakes['retry'] if r[0] <= time.time()]:
                _wakes['retry'].remove(item)
                item[1](item[2], item[3])
            if not os.path.exists(SITE_EVENTS):
                continue
            size = os.path.getsize(SITE_EVENTS)
            if size < off:
                off = 0
            if size == off:
                continue
            with open(SITE_EVENTS, 'rb') as f:
                f.seek(off)
                chunk = f.read(min(size - off, 4 << 20))
            end = chunk.rfind(b'\n')
            if end < 0:
                continue
            off += end + 1
            for raw in chunk[:end].split(b'\n'):
                try:
                    e = json.loads(raw)
                except ValueError:
                    continue
                if isinstance(e, dict):
                    try:
                        site_event(e)
                    except Exception as ex:
                        print('site event error:', ex, str(raw[:200]), flush=True)
                        log_action('site-event-error', e.get('type'), e.get('page'), str(ex)[:80])
            with open(SITE_OFFSET_FILE, 'w') as f:
                f.write(str(off))
        except Exception as ex:
            print('site events error:', ex, flush=True)
LOCAL_PAGES_PORT = int(os.environ.get('TOWER_LOCAL_PAGES_PORT') or 7790)
STARTED = time.time()
LOCAL_ID = re.compile('^/p/([A-Za-z0-9_-]{6,40})/(.*)$')
LOCAL_LOCK = '<script>(()=>{const q="textarea,input,select,[contenteditable]:not([contenteditable=false])";const lock=()=>document.querySelectorAll(q).forEach(e=>{if(e.dataset.towerLocked)return;e.dataset.towerLocked=1;if(e.matches("[contenteditable]"))e.setAttribute("contenteditable","false");else if(/^(checkbox|radio|file|range|color)$/i.test(e.type||"")||e.tagName==="SELECT")e.disabled=true;else if(!/^(button|submit|reset|image|hidden)$/i.test(e.type||""))e.readOnly=true;e.title="Read-only copy: nothing typed here is kept"});document.addEventListener("DOMContentLoaded",lock);new MutationObserver(lock).observe(document.documentElement,{subtree:true,childList:true});lock()})()</script>'

def local_page_file(aid, info=False):
    url, best = ('https://claude.ai/artifact/' + aid, [])
    for tr in list(TRANSCRIPTS.values()):
        a = tr.artifacts.get(url)
        if a and a.get('path'):
            best.append((max(a.get('ts') or 0, a.get('touched') or 0), a['path'], a.get('born') or 0))
    for it in list((_hist['items'] or load_json(HISTORY_FILE, {})).values()):
        for a in it.get('pages') or []:
            if a.get('url') == url and a.get('path'):
                best.append((a.get('ts') or 0, a['path'], a.get('born') or 0))
    hit = next((b for b in sorted(best, reverse=True) if os.path.isfile(b[1])), None)
    if not info:
        return hit[1] if hit else None
    return (hit[1], hit[0], min((b[2] for b in best if b[2])) if any((b[2] for b in best)) else 0) if hit else (None, 0, 0)

def local_note(raw, ts, born):
    return ''

class LocalPages(BaseHTTPRequestHandler):

    def log_message(self, *a):
        pass

    def reply(self, code, body, ctype='text/html; charset=utf-8'):
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        if not re.match('^(localhost|127\\.0\\.0\\.1):%d$' % LOCAL_PAGES_PORT, self.headers.get('Host') or ''):
            return self.reply(403, b'forbidden', 'text/plain')
        m = LOCAL_ID.match(urlsplit(self.path).path)
        f, f_ts, f_born = local_page_file(m.group(1), info=True) if m else (None, 0, 0)
        if m and (not m.group(2)) and site_map().get(m.group(1)):
            f = f or '-'
        if not f:
            again = '<meta http-equiv=refresh content=3>' if time.time() - STARTED < 90 else ''
            return self.reply(404, ('<!doctype html><meta charset=utf-8>' + again + '<body style="font:15px/1.5 -apple-system,system-ui,sans-serif;margin:40px;max-width:560px">No copy of this page on this Mac. claude.ai shows it only to the seat that published it: ask its agent to publish it again.</body>').encode())
        rel = unquote(m.group(2))
        if not rel or rel == 'index.html':
            moved = site_map().get(m.group(1))
            if moved:
                self.send_response(302)
                self.send_header('Location', moved)
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Content-Length', '0')
                self.end_headers()
                return
            raw = open(f, 'rb').read()
            low = raw[:400].lower()
            if not low.lstrip().startswith(b'<!doctype'):
                raw = b'<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"></head><body>' + raw + b'</body></html>'
            i = raw.lower().find(b'<body')
            j = raw.find(b'>', i) + 1 if i >= 0 else 0
            raw = raw[:j] + (local_note(raw, f_ts, f_born) + LOCAL_LOCK).encode() + raw[j:]
            return self.reply(200, raw)
        base = os.path.realpath(os.path.dirname(f))
        full = os.path.realpath(os.path.join(base, rel))
        if not full.startswith(base + os.sep) or not os.path.isfile(full):
            return self.reply(404, b'not found', 'text/plain')
        ctype = mimetypes.guess_type(full)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype in ('application/javascript', 'application/json'):
            ctype += '; charset=utf-8'
        size = os.path.getsize(full)
        start, end = (0, size - 1)
        rng = re.match('^bytes=(\\d*)-(\\d*)$', self.headers.get('Range') or '')
        if rng and size:
            if rng.group(1):
                start, end = (int(rng.group(1)), min(int(rng.group(2) or size - 1), size - 1))
            elif rng.group(2):
                start = max(0, size - int(rng.group(2)))
            if start > end:
                self.send_response(416)
                self.send_header('Content-Range', 'bytes */%d' % size)
                self.end_headers()
                return
        self.send_response(206 if rng and size else 200)
        self.send_header('Content-Type', ctype)
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(end - start + 1 if size else 0))
        if rng and size:
            self.send_header('Content-Range', 'bytes %d-%d/%d' % (start, end, size))
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        if self.command == 'HEAD' or not size:
            return
        with open(full, 'rb') as fh:
            fh.seek(start)
            left = end - start + 1
            try:
                while left > 0:
                    chunk = fh.read(min(1 << 20, left))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    left -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass

def serve_local_pages():
    try:
        ThreadingHTTPServer(('127.0.0.1', LOCAL_PAGES_PORT), LocalPages).serve_forever()
    except OSError as e:
        print('local pages not started:', e, flush=True)
if __name__ == '__main__':
    threading.Thread(target=background, daemon=True).start()
    threading.Thread(target=serve_local_pages, daemon=True).start()
    threading.Thread(target=site_events_loop, daemon=True).start()
    threading.Thread(target=usage_read_loop, daemon=True).start()
    try:
        pass
    except Exception as e:
        pass
    print('Session Tower on http://localhost:%d' % PORT, flush=True)
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
