#!/bin/bash
# Forget the registered secretary (the session itself is closed from the Tower or its terminal).
source "$(dirname "$0")/lib.sh"
rm -f "$SESSION_FILE" "$SECRETARY_CLAUDE_SESSION_FILE" "$SECRETARY_CLAUDE_PID_FILE"
log "secretary stopped"
echo "secretary unregistered"
