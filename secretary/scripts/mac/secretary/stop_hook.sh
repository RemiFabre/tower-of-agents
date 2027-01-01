#!/bin/bash
source "$(dirname "$0")/lib.sh"
input="$(cat)"
( nohup "$(dirname "$0")/memory_guard.sh" >/dev/null 2>&1 & ) 2>/dev/null
python3 - "$input" "$(dirname "$0")" <<'PY'
import json, os, subprocess, sys
sys.path.insert(0, sys.argv[2])
import ledger_lib as L
try:
    d = json.loads(sys.argv[1])
except Exception as e:
    print("stop_hook: bad json:", e, file=sys.stderr); sys.exit(0)
scripts = sys.argv[2]
cwd = d.get("cwd") or ""
if d.get("agent_id"):
    sys.exit(0)
if L.ping_take(d.get("session_id", "unknown"), d.get("last_assistant_message") or ""):
    sys.exit(0)
if L.is_secretary(cwd, d.get("session_id", "")):
    if L.secretary_retired():
        sys.exit(0)
    L.register_secretary_window(scripts, d.get("session_id", ""))
    used = 0
    try:
        with open(d.get("transcript_path", "")) as f:
            for line in f:
                if '"type":"assistant"' not in line:
                    continue
                try:
                    u = json.loads(line)["message"].get("usage", {})
                except Exception:
                    continue
                used = u.get("input_tokens", 0) + u.get("cache_read_input_tokens", 0) + u.get("cache_creation_input_tokens", 0)
    except Exception:
        used = 0
    if used:
        subprocess.run([sys.executable, scripts + "/rotation.py", "check", str(used)], check=False)
    sys.exit(0)
msg = (d.get("last_assistant_message") or "").strip()
if not msg:
    sys.exit(0)
name = L.project_name(cwd)
text = L.spoken_text(msg)
reason = L.classify(msg)
session_id = d.get("session_id", "unknown")
L.write(session_id, project=name, cwd=cwd, summary=text, needs_attention=(reason == "waiting on the user"),
        reason=reason, state="finished a turn")
policy = L.policy_for(name)
if policy == "never":
    sys.exit(0)
if policy == "always":
    subprocess.run([scripts + "/inbox_post.sh", "--from", name, text], check=False)
    sys.exit(0)
if reason:
    delivered = L.forward_to_secretary(scripts, name, session_id, reason, text)
    if not delivered and reason == "waiting on the user":
        subprocess.run([scripts + "/inbox_post.sh", "--from", name, text], check=False)
PY
exit 0
