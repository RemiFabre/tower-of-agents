#!/bin/bash
source "$(dirname "$0")/lib.sh"
from="agent"; lang=""; session=""; page=""; prerender="${SECRETARY_PRERENDER:-0}"
[[ -f "$SECRETARY_RUNTIME/prerender_all" ]] && prerender=1
while [[ "${1:-}" == --* ]]; do
  case "$1" in
    --from) from="$2"; shift 2 ;;
    --lang) lang="$2"; shift 2 ;;
    --session) session="$2"; shift 2 ;;
    --voice) prerender=1; shift ;;
    --page) page="$2"; shift 2 ;;
    *) shift ;;
  esac
done
text="${*:-$(cat)}"
[[ -z "$text" ]] && exit 0
lang_note=""
if [[ "$lang" != "en" && "$lang" != "fr" ]]; then
  lang="en"; lang_note=" (default)"
  [[ "$lang" == "fr" ]] || lang="en"
fi
safe_from="$(printf '%s' "$from" | tr -c 'A-Za-z0-9_-' '_' | head -c 40)"
stamp="$(python3 -c 'import time; print(int(time.time()*1000))')"
stem="$INBOX_DIR/${stamp}-${safe_from}"
[[ "$session" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$ ]] || session=""
page_re="^https?://[^[:space:]]+$"; [[ "$page" =~ $page_re && ${#page} -le 500 ]] || page=""
{
  printf 'lang=%s\nfrom=%s\n' "$lang" "$from"
  [[ -n "$session" ]] && printf 'session=%s\n' "$session"
  [[ -n "$page" ]] && printf 'page=%s\n' "$page"
  printf '\n%s\n' "$text"
} >"$stem.txt"
log "inbox_post from=$from lang=$lang$lang_note$([[ "$prerender" == 1 ]] || printf ', text only'): $(printf '%s' "$text" | head -c 80)"
exit 0
