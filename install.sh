#!/bin/bash
# Install Tower of Agents for the current macOS user. Safe to run again. Undo: ./uninstall.sh
set -uo pipefail
KIT="$(cd "$(dirname "$0")" && pwd)"
ok() { printf '  ok   %s\n' "$*"; }
need() { printf '  NEED %s\n' "$*"; missing=1; }
missing=0
echo "Tower of Agents: install from $KIT"
[[ "$KIT" == "$HOME/tower-of-agents" ]] || { echo "The kit must live in ~/tower-of-agents (it is in $KIT). Move or clone it there, then run again."; exit 1; }

echo "1. Tools"
CLAUDE_BIN="$(command -v claude || true)"
[[ -n "$CLAUDE_BIN" ]] && ok "claude ($CLAUDE_BIN)" || need "Claude Code: https://docs.claude.com/claude-code (native installer)"
if [[ -n "$CLAUDE_BIN" && ! -x "$HOME/.local/bin/claude" ]]; then
  mkdir -p "$HOME/.local/bin" && ln -sf "$CLAUDE_BIN" "$HOME/.local/bin/claude" && ok "linked ~/.local/bin/claude (the kit looks for it there)"
fi
command -v node >/dev/null && node -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' && ok "node $(node -v)" || need "Node 18 or later: brew install node"
command -v python3 >/dev/null && ok "python3 $(python3 -c 'import sys; print(sys.version.split()[0])')" || need "python3: xcode-select --install, or brew install python"
TMUX_BIN="$(command -v tmux || true)"
[[ -n "$TMUX_BIN" ]] && ok "tmux ($TMUX_BIN)" || need "tmux: brew install tmux"
if [[ -n "$TMUX_BIN" && "$TMUX_BIN" != /opt/homebrew/bin/tmux ]]; then echo "       tmux is not at /opt/homebrew/bin/tmux: export TOWER_TMUX_BIN=$TMUX_BIN in your shell profile"; fi
[[ "$missing" == 0 ]] || { echo "Install what is missing, then run ./install.sh again."; exit 1; }

echo "2. State folders"
mkdir -p "$KIT/state/pages-site" "$KIT/tower/state/usage" "$KIT/tower/logs" "$KIT/secretary/runtime/secretary"
[[ -f "$KIT/tower/state/keepwarm.off" ]] || touch "$KIT/tower/state/keepwarm.off"
[[ -f "$KIT/tower/state/tmux-new-sessions" ]] || echo windowless > "$KIT/tower/state/tmux-new-sessions"
if [[ ! -f "$KIT/tower/state/accounts.json" ]]; then
  python3 - "$KIT/tower/state/accounts.json" <<'PY'
import json, os, sys
try:
    a = json.load(open(os.path.expanduser('~/.claude.json'))).get('oauthAccount') or {}
except (OSError, ValueError):
    a = {}
key = '%s:%s' % (a['accountUuid'], a.get('organizationUuid') or '') if a.get('accountUuid') else None
json.dump({'accounts': [{'id': 'main', 'label': 'Main', 'login_key': key}]}, open(sys.argv[1], 'w'), indent=2)
PY
  ok "accounts: one, 'main' (your current login). Add others with: kit account add <id>"
fi
ok "state folders"

echo "3. Claude Code settings (a backup first)"
S="$HOME/.claude/settings.json"; mkdir -p "$HOME/.claude"; [[ -f "$S" ]] || echo '{}' > "$S"
cp "$S" "$S.before-tower-of-agents.$(date +%Y%m%d-%H%M%S)"
python3 - "$S" "$KIT" <<'PY'
import json, sys
path, kit = sys.argv[1], sys.argv[2]
s = json.load(open(path))
sec = kit + '/secretary/scripts/mac/secretary'
want = {
    'Stop': [{'hooks': [{'type': 'command', 'command': sec + '/stop_hook.sh', 'timeout': 20, 'async': True}]}],
    'UserPromptSubmit': [{'hooks': [{'type': 'command', 'command': sec + '/user_prompt_hook.sh', 'timeout': 10, 'async': True}]}],
    'Notification': [{'matcher': 'permission_prompt|agent_needs_input', 'hooks': [{'type': 'command', 'command': sec + '/notification_hook.sh', 'timeout': 20, 'async': True}]}],
    'SessionStart': [{'matcher': 'compact', 'hooks': [{'type': 'command', 'command': kit + '/tools/claude-compact-hook', 'timeout': 10}]}],
    'PostCompact': [{'hooks': [{'type': 'command', 'command': kit + '/tools/claude-compact-hook', 'timeout': 10}]}],
}
hooks = s.setdefault('hooks', {})
for event, entries in want.items():
    have = hooks.setdefault(event, [])
    cmds = {h.get('command') for e in have for h in e.get('hooks', [])}
    for e in entries:
        if e['hooks'][0]['command'] not in cmds:
            have.append(e)
line = kit + '/tower/bin/statusline-usage'
cur = (s.get('statusLine') or {}).get('command')
if not cur:
    s['statusLine'] = {'type': 'command', 'command': line}
elif cur != line:
    print('       you already have a status line (%s): kept. Limits are then read every few minutes instead of after every turn.' % cur)
json.dump(s, open(path, 'w'), indent=2)
PY
ok "hooks and status line in $S"

echo "4. Skills and the shared habits"
mkdir -p "$HOME/.claude/skills"
for d in "$KIT"/skills/kit-*; do ln -sfn "$d" "$HOME/.claude/skills/$(basename "$d")"; done
ok "skills: $(ls -d "$KIT"/skills/kit-* | xargs -n1 basename | tr '\n' ' ')"
G="$HOME/.claude/CLAUDE.md"; touch "$G"
if ! grep -q '<!-- tower-of-agents begin -->' "$G"; then
  { echo; echo '<!-- tower-of-agents begin -->'; cat "$KIT/CLAUDE.global.md"; echo '<!-- tower-of-agents end -->'; } >> "$G"
  ok "the kit's habits added to ~/.claude/CLAUDE.md (between tower-of-agents markers)"
fi

echo "5. Start"
ln -sfn "$KIT/bin/kit" "$HOME/.local/bin/kit" && ok "kit command in ~/.local/bin (put ~/.local/bin on your PATH if needed)"
"$KIT/bin/kit" start
echo
echo "Done. Next: open http://localhost:7788 (the Tower), then start the secretary: kit secretary"
