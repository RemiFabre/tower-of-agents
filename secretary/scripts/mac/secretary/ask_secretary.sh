#!/bin/bash
source "$(dirname "$0")/lib.sh"
if ! session="$(secretary_target_resolve)"; then
  if [[ "${ASK_SECRETARY_QUIET:-0}" == "1" ]]; then echo "secretary not running"; exit 3; fi
  echo "The secretary session is not running." >&2; exit 3
fi
text="${*:-$(cat)}"
cd "$ROOT_DIR" && python3 - "$session" "$text" <<'PY'
import fcntl, os, sys, time
sys.path.insert(0, "scripts/mac/secretary")
import deliver_lib as vt
session, text = sys.argv[1], sys.argv[2]
pane = vt.tmux_pane_of(session)
runtime = os.getenv("SECRETARY_RUNTIME") or os.path.join("runtime", "secretary")
careful = (os.getenv("ASK_SECRETARY_WAIT_FOR_DRAFT") == "1" and pane
           and not os.path.exists(os.path.join(runtime, "reports_ignore_draft")))
lock = None
if careful:
    lock = open(os.path.join(runtime, "report_wait.lock"), "a")
    if os.getenv("ASK_SECRETARY_WAITER") == "1":
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not vt.wait_for_empty_box(pane, vt.secretary_log, float(os.getenv("ASK_SECRETARY_MAX_WAIT", "600"))):
            vt.secretary_log("ask_secretary: report NOT typed: the user's text stayed in the box for 10 min (it is in the ledger)")
            sys.exit(5)
    else:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            sys.exit(10)
        if vt.claude_box_draft(vt.tmux_pane_styled_contents(pane)):
            sys.exit(10)
ok = vt.deliver_to_claude_session(text, session, vt.secretary_log)
sys.exit(0 if ok else 4)
PY
rc=$?
if [[ "$rc" == 10 ]]; then
  ASK_SECRETARY_WAITER=1 nohup "$0" "$text" >/dev/null 2>&1 &
  log "ask_secretary: waits (the user is typing in the secretary's box, or reports queue): $(printf '%s' "$text" | head -c 80)"
  exit 0
fi
if [[ "$rc" == 5 ]]; then exit 5; fi
if [[ "$rc" != 0 ]]; then
  log "ask_secretary: NOT delivered (the secretary's window does not take input): $(printf '%s' "$text" | head -c 80)"
  health_set secretary_input "the secretary's window is not taking typed messages (a dialog open in it?)"
  exit "$rc"
fi
[[ "$(cut -f2- "$HEALTH_DIR/secretary_input" 2>/dev/null)" == "ok" ]] || health_set secretary_input ok
log "ask_secretary: $(printf '%s' "$text" | head -c 80)"
