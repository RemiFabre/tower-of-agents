#!/bin/bash
ROOT_DIR="$HOME/tower-of-agents/secretary"
SECRETARY_RUNTIME="${SECRETARY_RUNTIME:-$ROOT_DIR/runtime/secretary}"
INBOX_DIR="$SECRETARY_RUNTIME/inbox"
SPOKEN_DIR="$SECRETARY_RUNTIME/spoken"
TTS_PID_FILE="$SECRETARY_RUNTIME/tts.pid"
TTS_STATE_FILE="$SECRETARY_RUNTIME/tts.state"
TTS_WAV="$SECRETARY_RUNTIME/tts_current.wav"
VOICE_MODE_FLAG="$SECRETARY_RUNTIME/voice_mode.on"
SESSION_FILE="$SECRETARY_RUNTIME/secretary_iterm_session"
SECRETARY_CLAUDE_SESSION_FILE="$SECRETARY_RUNTIME/secretary_claude_session"
SECRETARY_CLAUDE_PID_FILE="$SECRETARY_RUNTIME/secretary_claude_pid"
LOG_FILE="$SECRETARY_RUNTIME/secretary.log"
CLIP_CACHE_DIR="$SECRETARY_RUNTIME/clip_cache"
SPEECH_RENDER="$ROOT_DIR/scripts/mac/secretary/speech_render.py"
export PATH="/opt/homebrew/bin:$HOME/.local/bin:$PATH"
mkdir -p "$INBOX_DIR" "$SPOKEN_DIR" "$CLIP_CACHE_DIR"

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG_FILE"; }


TTS_CLOCK_FILE="$SECRETARY_RUNTIME/tts.clock"
TTS_TAIL_S="${SECRETARY_TTS_TAIL_S:-0.3}"
TTS_ENDED_FILE="$SECRETARY_RUNTIME/tts.ended"
TTS_OWNER_FILE="$SECRETARY_RUNTIME/tts.owner"
TTS_PAUSE_FILE="$SECRETARY_RUNTIME/tts.paused"
TTS_RESUME_FILE="$SECRETARY_RUNTIME/tts.resume"

TTS_TEXT_FILE="$SECRETARY_RUNTIME/tts.text"
tts_stop() { return 0; }

DEFERRED_DIR="$SECRETARY_RUNTIME/deferred"
deferred_recover() { return 0; }

iterm_session_action() {
  local session_id="$1"; shift
  local lines="$*"
  osascript -e "
tell application \"iTerm2\"
    repeat with w in windows
        repeat with t in tabs of w
            repeat with s in sessions of t
                if (unique id of s as text) is \"$session_id\" then
                    tell s
                        $lines
                    end tell
                    return \"ok\"
                end if
            end repeat
        end repeat
    end repeat
end tell
return \"not_found\"" 2>/dev/null
}
TOWER_TMUX_CMD=("${TOWER_TMUX_BIN:-/opt/homebrew/bin/tmux}" -L "${TOWER_TMUX_SOCKET:-tower-of-agents}")
TTMUX="${SECRETARY_TTMUX:-$HOME/tower-of-agents/tower/bin/ttmux}"
target_pane() { [[ "${1:-}" == tmux:* ]] && printf '%s' "${1#tmux:}"; }
tmux_pane_alive() { [[ -n "$1" && "$("${TOWER_TMUX_CMD[@]}" display-message -p -t "$1" '#{pane_id}' 2>/dev/null)" == "$1" ]]; }
tmux_pane_screen() { "${TOWER_TMUX_CMD[@]}" capture-pane -p -t "$1" 2>/dev/null; }
tower_pane_of_tty() { "${TOWER_TMUX_CMD[@]}" list-panes -a -F '#{pane_tty} #{pane_id}' 2>/dev/null | awk -v t="$1" '$1 == t { print $2; exit }'; }
target_close() {
  local pane s; pane="$(target_pane "$1")"
  if [[ -n "$pane" ]]; then
    s="$("${TOWER_TMUX_CMD[@]}" display-message -p -t "$pane" '#{session_name}' 2>/dev/null)"
    [[ -n "$s" ]] && "$TTMUX" kill-session -t "=$s" >/dev/null 2>&1
  else
    iterm_session_action "$1" "close" >/dev/null 2>&1
  fi
}
target_screen() {
  local pane; pane="$(target_pane "$1")"
  if [[ -n "$pane" ]]; then tmux_pane_screen "$pane"; return; fi
  osascript -e "tell application \"iTerm2\"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (unique id of s as text) is \"$1\" then return contents of s
        end repeat
      end repeat
    end repeat
  end tell" 2>/dev/null
}
target_busy() { target_screen "$1" | grep -v '^[[:space:]]*$' | tail -n 6 | grep -q 'esc to interrupt'; }
spawned_target() {
  local tm pane id
  tm="$(printf '%s' "$1" | sed -n 's/.*tmux=\([^ ]*\).*/\1/p' | head -n 1)"
  if [[ -n "$tm" && "$tm" != none ]]; then
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      pane="$("${TOWER_TMUX_CMD[@]}" list-panes -t "=$tm" -F '#{pane_id}' 2>/dev/null | head -n 1)"
      [[ -n "$pane" ]] && { printf 'tmux:%s' "$pane"; return 0; }
      /bin/sleep 0.2
    done
  fi
  id="$(printf '%s' "$1" | sed -n 's/.*iterm=\([^ ]*\).*/\1/p' | head -n 1)"
  [[ -n "$id" && "$id" != none ]] && printf '%s' "$id"
}
target_screen() { local pane; pane="$(target_pane "$1")"; if [[ -n "$pane" ]]; then tmux_pane_screen "$pane"; else iterm_session_action_contents "$1"; fi; }
iterm_session_action_contents() {
  osascript -e "tell application \"iTerm2\"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (unique id of s as text) is \"$1\" then return contents of s
        end repeat
      end repeat
    end repeat
  end tell" 2>/dev/null
}
iterm_session_exists() {
  local pane; pane="$(target_pane "$1")"
  if [[ -n "$pane" ]]; then tmux_pane_alive "$pane"; return; fi
  [[ "$(iterm_session_action "$1" "get name")" == "ok" ]]
}

display_name_for() { local d; d="$(voices_query display "${1:-}" "${2:-en}")"; printf '%s' "${d:-${1:-}}"; }
is_secretary_name() {
  case "$(printf '%s' "${1:-}" | tr 'A-Z' 'a-z')" in secretary|"the secretary") return 0 ;; esac
  [[ "$(voices_query display "${1:-}")" == "secretary" ]]
}

RENDERING_MAX_S="${SECRETARY_RENDERING_MAX_S:-180}"
NOT_READY_TEXT="Not ready yet."
NO_MESSAGES_TEXT="No new messages."
DING_OWED="$SECRETARY_RUNTIME/ding_owed"
message_rendering() {
  local m="${1%.txt}.rendering"
  [[ -f "$m" ]] && [[ $(( $(date +%s) - $(stat -f %m "$m" 2>/dev/null || echo 0) )) -lt "$RENDERING_MAX_S" ]]
}
inbox_rendering_count() { local f n=0; for f in "$INBOX_DIR"/*.txt; do [[ -f "$f" ]] && message_rendering "$f" && n=$((n + 1)); done; printf '%s' "$n"; }
INBOX_LOCK="$SECRETARY_RUNTIME/inbox.lock"
inbox_lock() {
  local i
  for i in $(seq 1 40); do
    mkdir "$INBOX_LOCK" 2>/dev/null && return 0
    if [[ $(( $(date +%s) - $(stat -f %m "$INBOX_LOCK" 2>/dev/null || echo 0) )) -gt 10 ]]; then
      rmdir "$INBOX_LOCK" 2>/dev/null; continue
    fi
    sleep 0.05
  done
  log "inbox lock: still held after 2 s, going on without it"; return 1
}
inbox_unlock() { rmdir "$INBOX_LOCK" 2>/dev/null || true; }


DICTATION_LOCK="${DICTATION_LOCK:-/tmp/tower-of-agents/secretary_quick_autopaste.pid}"
DICTATION_STOP_FILE="/tmp/tower-of-agents/secretary_quick_autopaste.stop"
DICTATION_PRESS_FILE="/tmp/tower-of-agents/secretary_quick_autopaste.press"
DICTATION_PHASE_FILE="/tmp/tower-of-agents/secretary_quick_autopaste.phase"
DICTATION_PENDING="$SECRETARY_RUNTIME/dictation_pending"
DICTATION_PENDING_MAX_S="${SECRETARY_PENDING_MAX_S:-5}"
dictation_active() { return 1; }



HEALTH_DIR="$SECRETARY_RUNTIME/health"
health_set() {
  mkdir -p "$HEALTH_DIR"
  printf '%s\t%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$2" >"$HEALTH_DIR/$1.tmp" && mv "$HEALTH_DIR/$1.tmp" "$HEALTH_DIR/$1"
}
health_problem() { local v; v="$(cut -f2- "$HEALTH_DIR/$1" 2>/dev/null)"; [[ -n "$v" && "$v" != "ok" ]] && printf '%s' "$v"; }

PS_BIN="${SECRETARY_PS:-ps}"

OUTPUT_MIN_AUDIBLE="${SECRETARY_OUTPUT_MIN_AUDIBLE:-3}"
VOLUME_CTL="${SECRETARY_VOLUME_CTL:-osascript}"
PYTHON_AUDIO="${SECRETARY_PYTHON_AUDIO:-python3}"

RETIRED_SECRETARIES_FILE="$SECRETARY_RUNTIME/retired_secretaries"
secretary_retired() {
  [[ -n "$1" && -f "$RETIRED_SECRETARIES_FILE" ]] || return 1
  awk -F'\t' -v t="$1" -v now="$(date +%s)" '$2 == t && now - $1 < 3600 {f=1} END {exit !f}' "$RETIRED_SECRETARIES_FILE"
}
iterm_unique_id_from_env() {
  if [[ -n "${TMUX_PANE:-}" && "${TMUX:-}" == *"/${TOWER_TMUX_SOCKET:-tower-of-agents},"* ]]; then printf 'tmux:%s' "$TMUX_PANE"; return; fi
  local v="${ITERM_SESSION_ID:-}"; [[ -n "$v" ]] && printf '%s' "${v##*:}"
}
iterm_unique_id_of_pid() {
  local v t pane
  t="$(ps -o tty= -p "$1" 2>/dev/null | tr -d ' ')"
  if [[ -n "$t" && "$t" != "??" ]]; then pane="$(tower_pane_of_tty "/dev/$t")"; [[ -n "$pane" ]] && { printf 'tmux:%s' "$pane"; return; }; fi
 v="$(ps eww -o command= -p "$1" 2>/dev/null | tr ' ' '\n' | sed -n 's/^ITERM_SESSION_ID=//p' | head -n 1)"
  [[ -n "$v" ]] && printf '%s' "${v##*:}"
}
secretary_target_resolve() {
  local s pid found
  s="$(cat "$SESSION_FILE" 2>/dev/null || true)"
  if [[ -n "$s" ]] && iterm_session_exists "$s"; then printf '%s' "$s"; return 0; fi
  pid="$(cat "$SECRETARY_CLAUDE_PID_FILE" 2>/dev/null || true)"
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    found="$(iterm_unique_id_of_pid "$pid")"
    if [[ -n "$found" ]] && iterm_session_exists "$found"; then
      printf '%s' "$found" >"$SESSION_FILE"
      log "secretary window healed: ${s:-none} -> $found (claude pid $pid)"
      printf '%s' "$found"; return 0
    fi
  fi
  return 1
}


audio_busy() { return 1; }

SPEECH_LOCK="$SECRETARY_RUNTIME/speech.lock"
speech_lock_owner() { return 0; }

ARCHIVE_MAX_MB="${SECRETARY_ARCHIVE_MAX_MB:-300}"
TTS_CURRENT_FILE="$SECRETARY_RUNTIME/tts.current"
archive_note() { local f; f="$(cat "$TTS_CURRENT_FILE" 2>/dev/null || true)"; [[ -n "$f" && -f "$f" ]] && printf 'status=%s %s\n' "$1" "$(date '+%Y-%m-%d %H:%M:%S')" >>"$f"; }
archive_prune() {
  local used; used="$(du -sm "$SPOKEN_DIR" 2>/dev/null | cut -f1)"
  while [[ "${used:-0}" -gt "$ARCHIVE_MAX_MB" ]]; do
    local oldest; oldest="$(ls "$SPOKEN_DIR"/*.txt 2>/dev/null | sort | head -n 1)"; [[ -n "$oldest" ]] || break
    rm -f "$oldest"; used="$(du -sm "$SPOKEN_DIR" 2>/dev/null | cut -f1)"
  done
}
DING_COOLDOWN_S="${SECRETARY_DING_COOLDOWN_S:-20}"
DING_STAMP="$SECRETARY_RUNTIME/last_ding"

secretary_name() { printf 'secretary-%s' "$(/usr/bin/openssl rand -hex 2)"; }
