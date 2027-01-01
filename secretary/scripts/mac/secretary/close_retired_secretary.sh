#!/bin/bash
source "$(dirname "$0")/lib.sh"
old="${1:-}"; new="${2:-}"
[[ -n "$old" ]] || exit 0
QUIET_S="${SECRETARY_RETIRE_QUIET_S:-20}"
MAX_S="${SECRETARY_RETIRE_MAX_WAIT_S:-1800}"
old_busy() {
  if [[ -n "${SECRETARY_ITERM_PROBE:-}" ]]; then "$SECRETARY_ITERM_PROBE" busy "$old"; return; fi
  target_busy "$old"
}
old_close() {
  if [[ -n "${SECRETARY_ITERM_PROBE:-}" ]]; then "$SECRETARY_ITERM_PROBE" close "$old"; return; fi
  target_close "$old"
}

start=$(date +%s); last_busy=$start; why=""
while :; do
  now=$(date +%s)
  if dictation_active; then last_busy=$now; why="a dictation"
  elif old_busy; then
    last_busy=$now; why="its turn"
    if (( now - start > MAX_S )); then log "rotation: old secretary $old still in a turn after $MAX_S s: closed anyway"; break; fi
  fi
  (( now - last_busy >= QUIET_S )) && break
  /bin/sleep 1
done
if [[ "$(cat "$SESSION_FILE" 2>/dev/null)" == "$old" ]]; then
  log "rotation: old secretary $old is registered again, left open"
  exit 0
fi
old_close
log "rotation: old secretary $old closed after $(( $(date +%s) - start )) s${why:+ (waited for $why)}, ${new:-the new one} in charge"
