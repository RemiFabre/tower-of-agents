import os
import re
import time
import subprocess
import json
from datetime import datetime
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..'))
SECRETARY_LOG = os.path.join(REPO_ROOT, 'runtime', 'secretary', 'secretary.log')

def apply_word_dictionary(text):
    return text

def secretary_log(message):
    try:
        with open(SECRETARY_LOG, 'a') as f:
            f.write(f"{datetime.now().strftime('%Y-%m-%d %H:%M:%S')} recorder: {message}\n")
    except OSError:
        pass

def _escape_applescript_string(s):
    return s.replace('\\', '\\\\').replace('"', '\\"')

def _run_iterm_session_applescript(session_id, action_lines):
    escaped_session = _escape_applescript_string(session_id)
    script = f'\ntell application "iTerm2"\n    repeat with w in windows\n        repeat with t in tabs of w\n            repeat with s in sessions of t\n                if (unique id of s as text) is "{escaped_session}" then\n                    tell s\n{action_lines}\n                    end tell\n                    return "ok"\n                end if\n            end repeat\n        end repeat\n    end repeat\nend tell\nreturn "not_found"\n'.strip()
    result = subprocess.run(['osascript', '-e', script], capture_output=True, text=True)
    status = (result.stdout or '').strip().lower()
    if result.returncode != 0 or status != 'ok':
        detail = (result.stderr or result.stdout or f'status={status}').strip()
        raise RuntimeError(detail)

def iterm_write_text_action(text, bracketed):
    escaped_text = _escape_applescript_string(text)
    if bracketed:
        return f'write text (ASCII character 27) & "[200~" & "{escaped_text}" & (ASCII character 27) & "[201~" newline NO'
    return f'write text "{escaped_text}" newline NO'

def _foreground_comms_from_ps(ps_output):
    comms = []
    for line in ps_output.splitlines():
        parts = line.split(None, 1)
        if len(parts) == 2 and '+' in parts[0]:
            comms.append(parts[1].strip())
    return comms

def tty_foreground_is_claude(ps_output):
    return any((os.path.basename(comm) == 'claude' or '/claude/versions/' in comm for comm in _foreground_comms_from_ps(ps_output)))
TMUX_TARGET_PREFIX = 'tmux:'

def tmux_pane_of(session_id):
    return session_id[len(TMUX_TARGET_PREFIX):] if session_id and session_id.startswith(TMUX_TARGET_PREFIX) else None

def tmux_pane_tty(pane):
    try:
        r = subprocess.run(TOWER_TMUX + ['display-message', '-p', '-t', pane, '#{pane_id} #{pane_tty}'], capture_output=True, text=True, timeout=3)
    except Exception:
        return ''
    parts = r.stdout.split()
    return parts[1] if r.returncode == 0 and len(parts) == 2 and (parts[0] == pane) else ''

def tmux_pane_contents(pane):
    try:
        r = subprocess.run(TOWER_TMUX + ['capture-pane', '-p', '-t', pane], capture_output=True, text=True, timeout=5)
    except Exception:
        return ''
    return r.stdout if r.returncode == 0 else ''

def deliver_to_tmux_pane(text, pane, log=None, transcript=None):
    log = log or (lambda m: None)
    tty = tmux_pane_tty(pane)
    if not tty:
        raise RuntimeError(f'tmux pane {pane} not found')
    transcript = transcript or claude_transcript_for_tty(tty)
    marker = ' '.join(next((l for l in text.splitlines() if l.strip()), '').split())[:40]
    pause, poll = delivery_pace()
    for attempt in (1, 2):
        for esc in range(3):
            if claude_screen_has_prompt(tmux_pane_contents(pane)):
                break
            log(f'pane {pane} shows no input prompt (a dialog?): pressing Escape before typing')
            send_escape_to_iterm_session(TMUX_TARGET_PREFIX + pane)
            time.sleep(0.4)
        if not claude_screen_has_prompt(tmux_pane_contents(pane)):
            log(f'pane {pane} still shows no input prompt: nothing typed')
            return False
        offset = os.path.getsize(transcript) if transcript and os.path.exists(transcript) else 0
        buf = f'dictation-{os.getpid()}'
        if pause:
            if subprocess.run(TOWER_TMUX + ['load-buffer', '-b', buf, '-'], input=text.encode(), capture_output=True, timeout=5).returncode or subprocess.run(TOWER_TMUX + ['paste-buffer', '-p', '-d', '-b', buf, '-t', pane], capture_output=True, timeout=5).returncode:
                return False
            time.sleep(pause)
            subprocess.run(TOWER_TMUX + ['send-keys', '-t', pane, 'Enter'], capture_output=True, timeout=5)
        elif subprocess.run(TOWER_TMUX + ['load-buffer', '-b', buf, '-', ';', 'paste-buffer', '-p', '-d', '-b', buf, '-t', pane, ';', 'send-keys', '-t', pane, 'Enter'], input=text.encode(), capture_output=True, timeout=5).returncode:
            return False
        deadline = time.time() + DELIVERY_VERIFY_SECONDS
        while time.time() < deadline:
            if transcript:
                if transcript_has_user_turn(transcript, marker, offset):
                    if attempt == 2:
                        log(f'delivered to tmux pane {pane} at the second attempt')
                    return True
            else:
                screen = tmux_pane_contents(pane)
                if claude_screen_has_prompt(screen) and marker not in '\n'.join(screen.splitlines()[-6:]):
                    return True
            time.sleep(poll if transcript else 0.25)
        log(f'message pasted into tmux pane {pane} was not consumed within {DELIVERY_VERIFY_SECONDS:.0f} s (attempt {attempt})')
    return False

def get_iterm_session_tty(session_id):
    if tmux_pane_of(session_id):
        return tmux_pane_tty(tmux_pane_of(session_id))
    escaped_session = _escape_applescript_string(session_id)
    script = f'\ntell application "iTerm2"\n    repeat with w in windows\n        repeat with t in tabs of w\n            repeat with s in sessions of t\n                if (unique id of s as text) is "{escaped_session}" then\n                    return tty of s\n                end if\n            end repeat\n        end repeat\n    end repeat\nend tell\nreturn ""\n'.strip()
    result = subprocess.run(['osascript', '-e', script], capture_output=True, text=True)
    return (result.stdout or '').strip() if result.returncode == 0 else ''
TOWER_TMUX = ['/opt/homebrew/bin/tmux', '-L', os.getenv('TOWER_TMUX_SOCKET', 'tower-of-agents')]

def tower_tmux_pane_tty(tty):
    try:
        out = subprocess.run(TOWER_TMUX + ['list-clients', '-F', '#{client_tty} #{pane_tty}'], capture_output=True, text=True, timeout=3).stdout
    except Exception:
        return tty
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0] == tty:
            return parts[1]
    return tty

def iterm_session_runs_claude(session_id):
    tty = tower_tmux_pane_tty(get_iterm_session_tty(session_id))
    if not tty:
        return False
    try:
        ps_output = subprocess.check_output(['ps', '-t', os.path.basename(tty), '-o', 'stat=,comm='], text=True)
    except Exception:
        return False
    return tty_foreground_is_claude(ps_output)

def send_text_to_iterm_session(text, session_id):
    one_line = ' '.join(text.splitlines())
    bracketed = iterm_session_runs_claude(session_id)
    print(f"🧾 iTerm send mode: {('bracketed paste (Claude Code)' if bracketed else 'typed text')}")
    action_lines = '                        ' + iterm_write_text_action(one_line, bracketed)
    _run_iterm_session_applescript(session_id, action_lines)
DELIVERY_VERIFY_SECONDS = float(os.getenv('TOWER_OF_AGENTS_DELIVERY_VERIFY_S', '8'))
DELIVERY_SLOW_FLAG = os.path.join(REPO_ROOT, 'runtime', 'secretary', 'delivery_slow')

def delivery_pace():
    return (0.4, 0.25) if os.path.exists(DELIVERY_SLOW_FLAG) else (0.0, 0.02)
CLAUDE_SESSIONS_DIR = os.path.expanduser('~/.claude/sessions')
CLAUDE_PROJECTS_DIR = os.path.expanduser('~/.claude/projects')

def get_iterm_session_contents(session_id):
    if tmux_pane_of(session_id):
        return tmux_pane_contents(tmux_pane_of(session_id))
    escaped_session = _escape_applescript_string(session_id)
    script = f'\ntell application "iTerm2"\n    repeat with w in windows\n        repeat with t in tabs of w\n            repeat with s in sessions of t\n                if (unique id of s as text) is "{escaped_session}" then\n                    return contents of s\n                end if\n            end repeat\n        end repeat\n    end repeat\nend tell\nreturn ""\n'.strip()
    result = subprocess.run(['osascript', '-e', script], capture_output=True, text=True)
    return result.stdout if result.returncode == 0 else ''

def claude_screen_has_prompt(screen):
    lines = (screen or '').rstrip().splitlines()[-14:]
    return any((l.startswith('❯') and lines[i - 1].strip().startswith('─') for i, l in enumerate(lines) if i > 0))
_SGR_RE = re.compile('\\x1b\\[([0-9;:]*)m')
_ESC_RE = re.compile('\\x1b(\\[[0-9;:?]*[A-Za-z]|\\][^\\x07\\x1b]*(\\x07|\\x1b\\\\))')

def _typed_part(line):
    out, faint, grey, pos = ([], False, False, 0)
    for m in _SGR_RE.finditer(line):
        if not (faint or grey):
            out.append(line[pos:m.start()])
        pos = m.end()
        p = [int(x) if x.isdigit() else 0 for x in m.group(1).replace(':', ';').split(';')]
        i = 0
        while i < len(p):
            c = p[i]
            if c == 0:
                faint = grey = False
            elif c == 2:
                faint = True
            elif c == 22:
                faint = False
            elif c == 90:
                grey = True
            elif c == 39 or 30 <= c <= 37 or 91 <= c <= 97:
                grey = False
            elif c == 38 and i + 2 < len(p) and (p[i + 1] == 5):
                grey, i = (238 <= p[i + 2] <= 250 or p[i + 2] == 8, i + 2)
            elif c == 38 and i + 4 < len(p) and (p[i + 1] == 2):
                r, g, b = p[i + 2:i + 5]
                grey, i = (r == g == b and 80 <= r <= 200, i + 4)
            elif c in (48, 58) and i + 1 < len(p):
                i += 2 if p[i + 1] == 5 else 4 if p[i + 1] == 2 else 0
            i += 1
    if not (faint or grey):
        out.append(line[pos:])
    return _ESC_RE.sub('', ''.join(out))

def claude_box_draft(styled_screen):
    lines = (styled_screen or '').rstrip().splitlines()[-30:]
    plain = [_ESC_RE.sub('', l) for l in lines]
    start = next((i for i in range(len(plain) - 1, 0, -1) if plain[i].startswith('❯') and plain[i - 1].strip().startswith('─')), None)
    if start is None:
        return None
    typed = []
    for j in range(start, len(plain)):
        if j > start and plain[j].strip().startswith('─'):
            break
        t = _typed_part(lines[j])
        typed.append((t.replace('❯', '', 1) if j == start else t).strip())
    return '\n'.join((t for t in typed if t))

def tmux_pane_styled_contents(pane):
    try:
        r = subprocess.run(TOWER_TMUX + ['capture-pane', '-p', '-e', '-t', pane], capture_output=True, text=True, timeout=5)
    except Exception:
        return ''
    return r.stdout if r.returncode == 0 else ''

def wait_for_empty_box(pane, log=None, max_wait=600.0, steady=2.0, step=1.0):
    log = log or (lambda m: None)
    deadline, empty_since, said = (time.time() + max_wait, None, False)
    while time.time() < deadline:
        if claude_box_draft(tmux_pane_styled_contents(pane)):
            empty_since = None
            if not said:
                log(f'pane {pane}: the user has unsent text in the box; the message waits')
                said = True
        else:
            empty_since = empty_since or time.time()
            if time.time() - empty_since >= steady:
                return True
        time.sleep(step)
    return False

def claude_input_ready(session_id):
    return claude_screen_has_prompt(get_iterm_session_contents(session_id))

def send_escape_to_iterm_session(session_id):
    if tmux_pane_of(session_id):
        subprocess.run(TOWER_TMUX + ['send-keys', '-t', tmux_pane_of(session_id), 'Escape'], capture_output=True, timeout=5)
        return
    _run_iterm_session_applescript(session_id, '                        write text (ASCII character 27) newline NO')

def claude_transcript_for_iterm(session_id):
    tty = tower_tmux_pane_tty(get_iterm_session_tty(session_id))
    if not tty:
        return None
    try:
        ps_output = subprocess.check_output(['ps', '-t', os.path.basename(tty), '-o', 'pid=,stat=,comm='], text=True)
    except Exception:
        return None
    for line in ps_output.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and '+' in parts[1] and (os.path.basename(parts[2]) == 'claude' or '/claude/versions/' in parts[2]):
            try:
                info = json.load(open(os.path.join(CLAUDE_SESSIONS_DIR, parts[0] + '.json')))
            except Exception:
                continue
            sid = info.get('sessionId')
            if not sid:
                continue
            import glob as _glob
            hits = _glob.glob(os.path.join(CLAUDE_PROJECTS_DIR, '*', sid + '.jsonl'))
            if hits:
                return hits[0]
    return None

def transcript_has_user_turn(path, marker, offset):
    try:
        with open(path, 'rb') as f:
            f.seek(offset)
            new = f.read().decode('utf-8', 'ignore')
    except OSError:
        return False
    key = json.dumps(marker, ensure_ascii=False)[1:-1]
    for line in new.splitlines():
        if key not in line:
            continue
        if re.search('"type":\\s*"user"', line) and 'tool_result' not in line:
            return True
        if re.search('"operation":\\s*"enqueue"', line) or '"queued_command"' in line:
            return True
    return False

def iterm_session_probe(session_id):
    escaped_session = _escape_applescript_string(session_id)
    script = f'\ntell application "iTerm2"\n    repeat with w in windows\n        repeat with t in tabs of w\n            repeat with s in sessions of t\n                if (unique id of s as text) is "{escaped_session}" then\n                    return (tty of s) & (ASCII character 30) & (contents of s)\n                end if\n            end repeat\n        end repeat\n    end repeat\nend tell\nreturn ""\n'.strip()
    result = subprocess.run(['osascript', '-e', script], capture_output=True, text=True)
    out = result.stdout if result.returncode == 0 else ''
    tty, _, screen = out.partition('\x1e')
    return (tty.strip(), screen)

def claude_transcript_for_tty(tty):
    try:
        ps_output = subprocess.check_output(['ps', '-t', os.path.basename(tty), '-o', 'pid=,stat=,comm='], text=True)
    except Exception:
        return None
    for line in ps_output.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and '+' in parts[1] and (os.path.basename(parts[2]) == 'claude' or '/claude/versions/' in parts[2]):
            try:
                sid = json.load(open(os.path.join(CLAUDE_SESSIONS_DIR, parts[0] + '.json'))).get('sessionId')
            except Exception:
                continue
            if sid:
                import glob as _glob
                hits = _glob.glob(os.path.join(CLAUDE_PROJECTS_DIR, '*', sid + '.jsonl'))
                if hits:
                    return hits[0]
    return None

def tty_runs_claude(tty):
    try:
        return tty_foreground_is_claude(subprocess.check_output(['ps', '-t', os.path.basename(tty), '-o', 'stat=,comm='], text=True))
    except Exception:
        return False

def send_text_and_enter_to_iterm_session(one_line, session_id, bracketed):
    _run_iterm_session_applescript(session_id, '                        ' + iterm_write_text_action(one_line, bracketed) + '\n                        write text (ASCII character 13) newline NO')

def deliver_to_claude_session_fast(text, session_id, log, poll):
    marker = ' '.join(text.split())[:40]
    one_line = ' '.join(text.splitlines())
    window_tty, screen = iterm_session_probe(session_id)
    if not window_tty:
        raise RuntimeError(f'iTerm session {session_id} not found')
    tty = tower_tmux_pane_tty(window_tty)
    bracketed = tty_runs_claude(tty)
    transcript = claude_transcript_for_tty(tty)
    for attempt in (1, 2):
        if attempt == 2:
            screen = get_iterm_session_contents(session_id)
        if not claude_screen_has_prompt(screen):
            log(f'window {session_id} shows no input prompt (a dialog?): pressing Escape before typing')
            send_escape_to_iterm_session(session_id)
            time.sleep(0.6)
            if not claude_input_ready(session_id):
                log(f'window {session_id} still shows no input prompt after Escape: nothing typed')
                return False
        offset = os.path.getsize(transcript) if transcript and os.path.exists(transcript) else 0
        send_text_and_enter_to_iterm_session(one_line, session_id, bracketed)
        deadline = time.time() + DELIVERY_VERIFY_SECONDS
        while time.time() < deadline:
            if transcript:
                if transcript_has_user_turn(transcript, marker, offset):
                    if attempt == 2:
                        log(f'delivered to {session_id} at the second attempt')
                    return True
            else:
                s = get_iterm_session_contents(session_id)
                if claude_screen_has_prompt(s) and marker not in '\n'.join(s.splitlines()[-6:]):
                    return True
            time.sleep(poll if transcript else 0.25)
        log(f'message typed into {session_id} was not consumed within {DELIVERY_VERIFY_SECONDS:.0f} s (attempt {attempt})')
    return False

def deliver_to_claude_session(text, session_id, log=None):
    log = log or (lambda m: None)
    if tmux_pane_of(session_id):
        return deliver_to_tmux_pane(text, tmux_pane_of(session_id), log)
    pause, poll = delivery_pace()
    if not pause:
        return deliver_to_claude_session_fast(text, session_id, log, poll)
    marker = ' '.join(text.split())[:40]
    transcript = claude_transcript_for_iterm(session_id)
    for attempt in (1, 2):
        if not claude_input_ready(session_id):
            log(f'window {session_id} shows no input prompt (a dialog?): pressing Escape before typing')
            send_escape_to_iterm_session(session_id)
            time.sleep(0.6)
            if not claude_input_ready(session_id):
                log(f'window {session_id} still shows no input prompt after Escape: nothing typed')
                return False
        offset = os.path.getsize(transcript) if transcript and os.path.exists(transcript) else 0
        send_text_to_iterm_session(text, session_id)
        time.sleep(0.4)
        send_enter_to_iterm_session(session_id)
        deadline = time.time() + DELIVERY_VERIFY_SECONDS
        while time.time() < deadline:
            if transcript:
                if transcript_has_user_turn(transcript, marker, offset):
                    if attempt == 2:
                        log(f'delivered to {session_id} at the second attempt')
                    return True
            else:
                screen = get_iterm_session_contents(session_id)
                if claude_screen_has_prompt(screen) and marker not in '\n'.join(screen.splitlines()[-6:]):
                    return True
            time.sleep(0.25)
        log(f'message typed into {session_id} was not consumed within {DELIVERY_VERIFY_SECONDS:.0f} s (attempt {attempt})')
    return False

def send_enter_to_iterm_session(session_id):
    action_lines = '                        write text (ASCII character 13) newline NO'
    _run_iterm_session_applescript(session_id, action_lines)
