#!/usr/bin/env python3
"""Hand one of the user's TYPED messages, verbatim, to the Claude session that must act on it."""
import argparse
import base64
import binascii
import datetime
import glob
import hashlib
import json
import os
import re
import sys
import time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import deliver_dictation as dd
MAX_AGE_S = int(os.getenv('SECRETARY_TYPED_MAX_AGE_S', '1800'))
FORWARDS = os.path.join(dd.RUNTIME, 'typed_forwards.log')
IMAGES = os.path.join(dd.RUNTIME, 'typed_images')
IMAGE_EXT = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp'}
OFF_SWITCH = os.path.join(dd.RUNTIME, 'no_typed_forwarding')
ID_RE = re.compile('^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')
NOT_USER = re.compile('^\\s*(\\[|<|/|banana \\(automatic keep-warm ping|coconut)', re.I)
PLACEHOLDER = re.compile('\\[Image #\\d+\\]\\s*')
TAGS = ('<pasted_content', '<cross-session-message', '<command-name', '<local-command', '<system-reminder', '<task-notification', '[Voice]', '[Agent report]', '[Dictated by', '[Typed by')

def log(msg):
    stamp = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    for path in (FORWARDS + '.events', os.path.join(dd.RUNTIME, 'secretary.log')):
        try:
            with open(path, 'a') as f:
                f.write(f'{stamp} deliver_typed: {msg}\n')
        except OSError:
            pass

def fail(code, msg):
    print(msg, file=sys.stderr)
    log('refused: ' + msg.splitlines()[0])
    sys.exit(code)
dd.fail = fail

def user_blocks(content):
    if isinstance(content, str):
        return (content, [])
    if not isinstance(content, list):
        return None
    texts, images = ([], [])
    for b in content:
        if not isinstance(b, dict):
            return None
        if b.get('type') == 'text' and isinstance(b.get('text'), str):
            texts.append(b['text'])
        elif b.get('type') == 'image' and isinstance(b.get('source'), dict):
            images.append(b['source'])
        else:
            return None
    return ('\n'.join(texts), images)

def user_typed(transcript, now=None):
    now = time.time() if now is None else now
    out = []
    try:
        lines = open(transcript, errors='ignore').read().splitlines()
    except OSError:
        return out
    for line in lines:
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if not isinstance(r, dict) or r.get('isMeta') or r.get('isSidechain'):
            continue
        if r.get('type') == 'user':
            if r.get('promptSource') not in ('typed', 'queued') or (r.get('origin') or {}).get('kind') != 'human':
                continue
            content = (r.get('message') or {}).get('content')
        elif r.get('type') == 'attachment':
            q = r.get('attachment') or {}
            if q.get('type') != 'queued_command' or q.get('commandMode') != 'prompt' or q.get('isMeta') or (q.get('humanTurn') is not True) or ((q.get('origin') or {}).get('kind') != 'human'):
                continue
            content = q.get('prompt')
        else:
            continue
        blocks = user_blocks(content)
        if blocks is None:
            continue
        text, images = (blocks[0].strip(), blocks[1])
        probe = PLACEHOLDER.sub('', text).strip()
        if not probe and (not images):
            continue
        if probe and (NOT_USER.match(probe) or any((t in probe[:200] for t in TAGS))):
            continue
        try:
            at = datetime.datetime.fromisoformat(r['timestamp'].replace('Z', '+00:00')).timestamp()
        except (KeyError, ValueError, AttributeError):
            continue
        if now - at > MAX_AGE_S or not ID_RE.fullmatch(str(r.get('uuid', ''))):
            continue
        out.append((r['uuid'], at, text, images))
    return out

def save_images(mid, images):
    os.makedirs(IMAGES, mode=448, exist_ok=True)
    os.chmod(IMAGES, 448)
    paths, lost = ([], 0)
    for n, src in enumerate(images, 1):
        ext = IMAGE_EXT.get(src.get('media_type'))
        if src.get('type') != 'base64' or not ext:
            lost += 1
            continue
        path = os.path.join(IMAGES, f'{mid}-{n}.{ext}')
        if not os.path.exists(path):
            try:
                data = base64.b64decode(src.get('data') or '', validate=True)
            except (ValueError, binascii.Error):
                lost += 1
                continue
            tmp = path + '.part'
            with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 384), 'wb') as f:
                f.write(data)
            os.replace(tmp, path)
        paths.append(path)
    return (paths, lost)

def images_note(paths, lost):
    n = len(paths) + lost
    if not n:
        return ''
    s = 's' if n > 1 else ''
    where = f": saved at {', '.join(paths)}; open {('them' if len(paths) > 1 else 'it')} with your Read tool" if paths else ''
    missing = f'; {lost} of them could not be saved (not a PNG, JPEG, GIF or WebP the user pasted)' if lost and paths else ' but it could not be saved (not a PNG, JPEG, GIF or WebP the user pasted)' if lost else ''
    return f'(Routing note, not the user’s words: the user attached {n} image{s} to this message{where}{missing}.)'

def images_label(images):
    return f"  [+{len(images)} image{('s' if len(images) > 1 else '')}]" if images else ''

def forwarded(mid):
    try:
        return [l.split('\t')[1] for l in open(FORWARDS) if l.startswith(mid + '\t')]
    except OSError:
        return []

def given(mid, name, sid=None):
    try:
        lines = [l.rstrip('\n').split('\t') for l in open(FORWARDS) if l.startswith(mid + '\t')]
    except OSError:
        return False
    for f in lines:
        if len(f) < 2:
            continue
        if sid and len(f) >= 6 and f[5]:
            if f[5] == sid:
                return True
        elif f[1] == name:
            return True
    return False
FROM_PICK = ('--from-tmux', '--from-cwd')

def source_transcript(name, tmux=None, cwd=None):
    found = dd.live_session(name, tmux, cwd, pick=FROM_PICK)
    if not found:
        fail(3, f'no live session called {name} to read the user’s typed messages from')
    t = dd.transcript_of(found[0])
    if not t:
        fail(3, f'no transcript found for {name}')
    return t

def live_secretary():
    for path in glob.glob(os.path.join(dd.SESSIONS, '*.json')):
        try:
            info = json.load(open(path))
            os.kill(int(info.get('pid') or 0), 0)
        except (OSError, ValueError):
            continue
        if str(info.get('name', '')).startswith('secretary-'):
            return info['name']
    return None

def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--to')
    ap.add_argument('--from', dest='src')
    ap.add_argument('--id')
    ap.add_argument('--list', action='store_true')
    ap.add_argument('--resume', action='store_true')
    ap.add_argument('--tmux', help='which of several live sessions of that name: its tmux session, as ListAgents shows it')
    ap.add_argument('--cwd', help='which of several live sessions of that name: its folder')
    ap.add_argument('--from-tmux', help='which of several live sessions called like the source: its tmux session')
    ap.add_argument('--from-cwd', help='which of several live sessions called like the source: its folder')
    a = ap.parse_args()
    if os.path.exists(OFF_SWITCH):
        fail(6, 'typed forwarding is switched off (runtime/secretary/no_typed_forwarding)')
    src = a.src or live_secretary()
    if not src or not dd.note_name_ok(src):
        fail(2, 'no source session, or not a plain name (it goes into the header): name it with --from')
    if a.from_tmux is not None and (not dd.TMUX_RE.fullmatch(a.from_tmux)):
        fail(2, f'not a tmux session: {a.from_tmux!r}')
    if a.from_cwd is not None and (not os.path.isdir(os.path.expanduser(a.from_cwd))):
        fail(2, f'no such folder: {a.from_cwd!r}')
    msgs = user_typed(source_transcript(src, a.from_tmux, a.from_cwd))
    if a.list:
        for mid, at, text, images in msgs:
            sent = ', '.join(forwarded(mid)) or 'nobody yet'
            print(f"{mid}  {datetime.datetime.fromtimestamp(at):%H:%M}  forwarded to: {sent}{images_label(images)}  | {' '.join(text.split()[:14])}")
        return
    if a.to and dd.REF_RE.match(a.to):
        fail(2, f'{a.to!r} is a ListAgents label: give the name alone and, when several sessions share it, --tmux <its tmux session> from the same ListAgents line')
    if not dd.name_ok(a.to):
        fail(2, 'usage: deliver_typed.sh --to <session> [--from <session>] [--id <message id>] [--tmux T | --cwd D]')
    if a.tmux is not None and (not dd.TMUX_RE.fullmatch(a.tmux)):
        fail(2, f'not a tmux session: {a.tmux!r}')
    if a.id is not None and (not ID_RE.fullmatch(a.id)):
        fail(2, f'not a message id: {a.id!r}')
    if a.to == src and (not (a.tmux or a.cwd or a.from_tmux or a.from_cwd)):
        fail(2, f'{a.to} is where the user typed it: it already has it')
    if a.to.startswith('secretary-'):
        fail(3, 'the secretary already has the user’s typed messages')
    if a.id:
        pick = [m for m in msgs if m[0] == a.id]
        if not pick:
            fail(2, f'no fresh message {a.id} typed by the user in {src} (older than {MAX_AGE_S // 60} min, or not their own typing): see --list')
    else:
        if not msgs:
            fail(2, f'no message typed by the user in {src} in the last {MAX_AGE_S // 60} min: see --list')
        pick = msgs[-1:]
    mid, at, text, images = pick[0]
    hit = dd.live_session(a.to, a.tmux, a.cwd, aliases_ok=False)
    if not hit and dd.NAME_RE.fullmatch(a.to) and (not (a.tmux or a.cwd)) and dd.remote_session(a.to):
        fail(3, f'{a.to} is on another machine: typed forwarding does not reach it yet')
    if not hit:
        hit = dd.live_session(a.to, a.tmux, a.cwd)
    sid = hit[1].get('sessionId') if hit else None
    src_hit = dd.live_session(src, a.from_tmux, a.from_cwd, pick=FROM_PICK)
    if hit and src_hit and (hit[0] == src_hit[0] or (sid and sid == src_hit[1].get('sessionId'))):
        fail(2, f'{a.to} is {src} itself (renamed), where the user typed it: it already has it')
    if given(mid, a.to, sid):
        fail(2, f'message {mid} was already given to {a.to}')
    pid, pane, iterm, info = dd.open_target_info(a.to, a.resume, a.tmux, a.cwd)
    sid = info.get('sessionId') or sid
    lock = os.path.join(dd.RUNTIME, f'typed_forwarding.{mid}')
    try:
        os.mkdir(lock)
    except FileExistsError:
        fail(2, f'message {mid} is being forwarded right now')
    try:
        if given(mid, a.to, sid):
            fail(2, f'message {mid} was already given to {a.to}')
        paths, lost = save_images(mid, images) if images else ([], 0)
        note = images_note(paths, lost)
        message = f"[Typed by the user at {datetime.datetime.fromtimestamp(at):%H:%M} in {dd.note_name(src)}, forwarded here by the secretary] {text}{(chr(10) * 2 if text and note else '')}{note}"
        digest = hashlib.sha256(text.encode()).hexdigest()[:16]
        ok = dd.type_into(message, pid, pane, iterm)
        with open(FORWARDS, 'a') as f:
            f.write(f"{mid}\t{a.to}\t{datetime.datetime.now():%Y-%m-%d %H:%M:%S}\t{digest}\t{('taken' if ok else 'typed, not seen taken')}\t{sid or ''}\n")
        log(f"{mid} ({src}) -> {a.to} (pid {pid}, {('tmux ' + pane if pane else iterm)}) sha256:{digest}{(f' images:{len(paths)} saved, {lost} not' if images else '')} {('delivered' if ok else 'typed but not seen in its transcript')}")
    finally:
        os.rmdir(lock)
    if not ok:
        fail(4, f'typed into {a.to} but not seen taken: check that window')
    print(f"delivered their {datetime.datetime.fromtimestamp(at):%H:%M} message from {src} to {a.to}{(f' with {len(paths)} image(s)' if paths else '')}")
if __name__ == '__main__':
    main()
