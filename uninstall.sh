#!/bin/bash
# Undo install.sh: stop the servers, take the kit's hooks, status line, skills and habits out. Your data stays.
set -uo pipefail
KIT="$(cd "$(dirname "$0")" && pwd)"
"$KIT/bin/kit" stop 2>/dev/null
S="$HOME/.claude/settings.json"
if [[ -f "$S" ]]; then
  cp "$S" "$S.before-tower-of-agents-uninstall.$(date +%Y%m%d-%H%M%S)"
  python3 - "$S" "$KIT" <<'PY'
import json, sys
path, kit = sys.argv[1], sys.argv[2]
s = json.load(open(path))
for event, entries in list((s.get('hooks') or {}).items()):
    keep = [e for e in entries if not any(kit in (h.get('command') or '') for h in e.get('hooks', []))]
    if keep: s['hooks'][event] = keep
    else: del s['hooks'][event]
if kit in ((s.get('statusLine') or {}).get('command') or ''):
    del s['statusLine']
json.dump(s, open(path, 'w'), indent=2)
PY
fi
for d in "$HOME"/.claude/skills/kit-*; do [[ -L "$d" ]] && rm "$d"; done
G="$HOME/.claude/CLAUDE.md"
[[ -f "$G" ]] && python3 - "$G" <<'PY'
import re, sys
p = sys.argv[1]; t = open(p).read()
open(p, 'w').write(re.sub(r'\n?<!-- tower-of-agents begin -->.*?<!-- tower-of-agents end -->\n?', '\n', t, flags=re.S))
PY
rm -f "$HOME/.local/bin/kit"
echo "Uninstalled. Your pages and notes are still in $KIT/state and $KIT/secretary/runtime; delete the folder to remove everything."
