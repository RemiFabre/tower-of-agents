#!/bin/bash
exec "${TOWER_OF_AGENTS_PYTHON:-python3}" "$(dirname "$0")/deliver_typed.py" "$@"
