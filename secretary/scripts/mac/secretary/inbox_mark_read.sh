#!/bin/bash
source "$(dirname "$0")/lib.sh"
by="hand"
[[ "${1:-}" == "--by" ]] && { by="${2:-}"; shift 2 2>/dev/null || set --; }
usage() { echo "usage: inbox_mark_read.sh [--by <who>] <stem> [<stem>...]  ($1)" >&2; exit 2; }
[[ "$by" =~ ^[A-Za-z0-9_-]+$ ]] || usage "--by takes a plain word"
[[ $# -gt 0 ]] || usage "no stem"
for stem in "$@"; do [[ "$stem" =~ ^[0-9]+-[A-Za-z0-9_-]+$ ]] || usage "not a message stem: $stem"; done
locked=0; inbox_lock && locked=1
for stem in "$@"; do
  f="$INBOX_DIR/$stem.txt"
  if [[ ! -f "$f" ]]; then echo "gone $stem"; continue; fi
  printf 'status=marked read via %s %s\n' "$by" "$(date '+%Y-%m-%d %H:%M:%S')" >>"$f"
  mv "$f" "$SPOKEN_DIR/"
  rm -f "$INBOX_DIR/$stem.wav"
  log "inbox: marked read via $by, not played: $stem"
  echo "read $stem"
done
[[ "$(inbox_rendering_count)" -gt 0 ]] || rm -f "$DING_OWED"
[[ "$locked" == 1 ]] && inbox_unlock
archive_prune
exit 0
