#!/usr/bin/env python3
"""The secretary's end-of-turn rotation, decided with the secretary"""
import os, subprocess, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
RT = os.getenv('SECRETARY_RUNTIME', os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(HERE))), 'runtime', 'secretary'))
LIMIT = int(os.getenv('SECRETARY_ROTATE_TOKENS', '300000'))
CEILING = int(os.getenv('SECRETARY_ROTATE_CEILING', '700000'))
ASK_GRACE_S = float(os.getenv('SECRETARY_ROTATE_ASK_GRACE_S', '900'))
MAX_HOLD_MIN = 180
HOLD, ASKED = (os.path.join(RT, 'rotate_hold'), os.path.join(RT, 'rotate_asked'))
DEFERRED = os.path.join(RT, 'rotate_deferred')
SESSION_FILE = os.path.join(RT, 'secretary_iterm_session')
DICTATION_LOCK = os.getenv('DICTATION_LOCK', '/tmp/tower-of-agents/secretary_quick_autopaste.pid')
DICTATION_PENDING = os.path.join(RT, 'dictation_pending')
PENDING_MAX_S = float(os.getenv('SECRETARY_PENDING_MAX_S', '5'))

def log(msg):
    try:
        with open(os.path.join(RT, 'secretary.log'), 'a') as f:
            f.write(time.strftime('%Y-%m-%d %H:%M:%S ') + 'rotation: ' + msg + '\n')
    except OSError:
        pass

def read(path):
    try:
        return open(path).read().strip()
    except OSError:
        return ''

def hold_state(now):
    until, _, why = read(HOLD).partition('\t')
    try:
        return (float(until), why) if float(until) > now else None
    except ValueError:
        return None

def dictation_active(now=None):
    try:
        os.kill(int(read(DICTATION_LOCK)), 0)
        return True
    except PermissionError:
        return True
    except (ValueError, OSError):
        pass
    try:
        return (now or time.time()) - os.path.getmtime(DICTATION_PENDING) < PENDING_MAX_S
    except OSError:
        return False

def deferred():
    when, _, rest = read(DEFERRED).partition('\t')
    target, _, why = rest.partition('\t')
    if not when:
        return None
    if target != read(SESSION_FILE):
        try:
            os.remove(DEFERRED)
        except OSError:
            pass
        log(f'deferred rotation dropped: the secretary changed since ({target} -> {read(SESSION_FILE)})')
        return None
    return why or 'deferred'

def decide(used, now):
    if deferred():
        return 'rotate'
    if used < LIMIT:
        return 'none'
    if used >= CEILING:
        return 'rotate'
    if hold_state(now):
        return 'none'
    try:
        asked = float(read(ASKED))
    except ValueError:
        return 'ask'
    if os.path.exists(HOLD) and os.path.getmtime(HOLD) > asked:
        return 'ask'
    return 'rotate' if now - asked > ASK_GRACE_S else 'none'

def rotate(why):
    if dictation_active():
        open(DEFERRED, 'w').write(f'{time.time():.0f}\t{read(SESSION_FILE)}\t{why}\n')
        log(f'rotation deferred, the user is dictating ({why}): the next end of turn rotates')
        return False
    for p in (HOLD, ASKED, DEFERRED):
        try:
            os.remove(p)
        except OSError:
            pass
    log(f'rotating ({why})')
    if os.getenv('SECRETARY_ROTATION_DRY') == '1':
        return True
    subprocess.run([os.path.join(HERE, 'inbox_post.sh'), '--from', 'secretary', 'I am restarting with a fresh context; I keep the ledger and my notes.'], check=False)
    subprocess.Popen(['nohup', os.path.join(HERE, 'start_secretary.sh'), '--rotate'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    return True

def ask(used):
    open(ASKED, 'w').write(f'{time.time():.0f}\n')
    k = used // 1000
    text = f"""[Rotation check] Your context is {k}k, past the {LIMIT // 1000}k default. You decide. Usually: bring runtime/secretary/handover.md up to date, then run scripts/mac/secretary/rotation.py now. If a rotation now would lose something critical (a routing in progress, facts not yet in the handover), hold instead: scripts/mac/secretary/rotation.py hold <minutes> "<why>" (3 h at most; you are asked again after). With neither, the next end of turn after {ASK_GRACE_S / 60:.0f} min rotates; at {CEILING // 1000}k it rotates anyway."""
    log(f'asked the secretary at {k}k')
    if os.getenv('SECRETARY_ROTATION_DRY') == '1':
        print(text)
        return
    env = dict(os.environ, ASK_SECRETARY_QUIET='1', ASK_SECRETARY_WAIT_FOR_DRAFT='1')
    subprocess.Popen(['nohup', os.path.join(HERE, 'ask_secretary.sh'), text], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

def main(argv):
    cmd = argv[1] if len(argv) > 1 else 'status'
    now = time.time()
    if cmd == 'check':
        used = int(argv[2])
        d = decide(used, now)
        if d == 'ask':
            ask(used)
        elif d == 'rotate':
            why, tag = (deferred(), ', deferred while the user dictated')
            if why:
                why = why if why.endswith(tag) else why + tag
            else:
                why = f'{used // 1000}k' + (', past the ceiling' if used >= CEILING else ', no answer to the rotation check')
            rotate(why)
        return 0
    if cmd == 'hold':
        minutes = min(float(argv[2]), MAX_HOLD_MIN)
        why = ' '.join(argv[3:]).strip()
        if not why:
            print('say why: rotation.py hold <minutes> "<why>"')
            return 2
        open(HOLD, 'w').write(f'{now + minutes * 60:.0f}\t{why}\n')
        try:
            os.remove(DEFERRED)
        except OSError:
            pass
        log(f'held {minutes:g} min by the secretary: {why}')
        print(f"held until {time.strftime('%H:%M', time.localtime(now + minutes * 60))}; at {CEILING // 1000}k it rotates anyway")
        return 0
    if cmd == 'now':
        if rotate("the secretary's decision" + (f": {' '.join(argv[2:])}" if len(argv) > 2 else '')):
            print('rotating: a fresh secretary opens, then this window closes once it is quiet')
        else:
            print('deferred: the user is dictating. Nothing to do: the rotation happens by itself at the end of a later turn of yours, once the user’s dictation is over (route it as usual if it comes to you).')
        return 0
    h = hold_state(now)
    print(f'limit {LIMIT // 1000}k, ceiling {CEILING // 1000}k; ' + (f"held until {time.strftime('%H:%M', time.localtime(h[0]))}: {h[1]}" if h else 'no hold') + (f'; rotation deferred while the user dictated ({deferred()})' if deferred() else '') + (f"; asked at {time.strftime('%H:%M', time.localtime(float(read(ASKED))))}" if read(ASKED) else ''))
    return 0
if __name__ == '__main__':
    sys.exit(main(sys.argv))
