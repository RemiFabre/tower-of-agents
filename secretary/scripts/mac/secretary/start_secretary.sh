#!/bin/bash
source "$(dirname "$0")/lib.sh"
SNAME="$(secretary_name)"
SECRETARY_DIR="$ROOT_DIR/secretary"
rotate=0; [[ "${1:-}" == "--rotate" ]] && rotate=1
existing="$(cat "$SESSION_FILE" 2>/dev/null || true)"
if [[ -n "$existing" && "$rotate" == 0 ]]; then
  if iterm_session_exists "$existing"; then
    echo "secretary already running in iTerm session $existing"
    exit 0
  fi
fi
if [[ ! -f "$SECRETARY_RUNTIME/secretary_in_iterm" ]]; then
  out="$("${SECRETARY_SPAWN:-$HOME/tower-of-agents/tower/bin/spawn-session}" --windowless --secretary --title "secretary" \
        "cd '$SECRETARY_DIR' && claude -n $SNAME${KIT_REMOTE_CONTROL:+ --remote-control $SNAME} --model ${SECRETARY_MODEL:-claude-opus-5-5} --effort xhigh --dangerously-skip-permissions" 2>&1)"
  session_id="$(spawned_target "$out")"
else
session_id="$(osascript <<EOS
tell application "iTerm2"
    set w to (create window with default profile command "/bin/bash -lc 'cd \"$SECRETARY_DIR\" && claude -n $SNAME${KIT_REMOTE_CONTROL:+ --remote-control $SNAME} --model ${SECRETARY_MODEL:-claude-opus-5-5} --effort xhigh --dangerously-skip-permissions; echo claude exited; sleep 60'")
    tell current session of w
        return unique id
    end tell
end tell
EOS
)"
session_id="$(printf '%s' "$session_id" | tr -d '\r\n')"
fi
if [[ -z "$session_id" ]]; then echo "failed to open the secretary window"; exit 1; fi
printf '%s' "$session_id" >"$SESSION_FILE"
if [[ "$rotate" == 1 ]]; then
  log "secretary rotated: new session $session_id replaces ${existing:-none}"
  echo "secretary rotated to iTerm session $session_id"
  if [[ -n "$existing" ]]; then
    printf '%s\t%s\n' "$(date +%s)" "$existing" >>"$RETIRED_SECRETARIES_FILE"
    nohup "$(dirname "$0")/close_retired_secretary.sh" "$existing" "$session_id" >/dev/null 2>&1 &
  fi
  exit 0
fi
log "secretary started, iTerm session $session_id"
echo "secretary started in iTerm session $session_id"

