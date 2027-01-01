#!/bin/bash
source "$(dirname "$0")/lib.sh"
WARN_COMPRESSED_PCT="${SECRETARY_MEM_WARN_COMPRESSED_PCT:-50}"
SUSTAIN_S="${SECRETARY_MEM_SUSTAIN_S:-900}"
GAP_S="${SECRETARY_MEM_GAP_S:-300}"
LEVEL2_SINCE="$SECRETARY_RUNTIME/memory_level2_since"
REPEAT_S="${SECRETARY_MEM_REPEAT_S:-600}"
POCKET_MAX_MB="${SECRETARY_POCKET_MAX_MB:-4000}"
STAMP="$SECRETARY_RUNTIME/memory_warned"
SYSCTL="${SECRETARY_SYSCTL:-/usr/sbin/sysctl}"; VM_STAT="${SECRETARY_VM_STAT:-/usr/bin/vm_stat}"
reading() {
  if [[ -n "${SECRETARY_MEM_READING:-}" ]]; then printf '%s' "$SECRETARY_MEM_READING"; return; fi
  local level pages ram pagesize
  level="$("$SYSCTL" -n kern.memorystatus_vm_pressure_level 2>/dev/null)"
  pages="$("$VM_STAT" 2>/dev/null | sed -nE 's/^Pages occupied by compressor: +([0-9]+)\..*/\1/p')"
  ram="$("$SYSCTL" -n hw.memsize 2>/dev/null)"
  pagesize="$("$SYSCTL" -n hw.pagesize 2>/dev/null)"
  if [[ ! ( "$level" =~ ^[0-9]+$ && "$pages" =~ ^[0-9]+$ && "$ram" =~ ^[1-9][0-9]*$ && "$pagesize" =~ ^[1-9][0-9]*$ ) ]]; then
    printf 'unknown level=%s pages=%s ram=%s pagesize=%s' "${level:-none}" "${pages:-none}" "${ram:-none}" "${pagesize:-none}"; return
  fi
  printf '%s %s' "$level" "$(( pages * pagesize * 100 / ram ))"
}
biggest() {
  if [[ -n "${SECRETARY_MEM_TOP:-}" ]]; then printf '%s' "$SECRETARY_MEM_TOP"; return; fi
  top -l 1 -o mem -n 3 -stats command,mem 2>/dev/null | tail -n 3 | awk '
    { mem=$NF; $NF=""; name=$0; sub(/ +$/,"",name)
      if (mem ~ /G/) { sub(/G.*/,"",mem); unit="gigabytes" } else { sub(/M.*/,"",mem); unit="megabytes" }
      printf "%s%s %s %s", (n++ ? ", " : ""), name, mem, unit }'
}
read -r level pct <<<"$(reading)"
if [[ "$level" != unknown ]] && [[ ! ( "$level" =~ ^[0-9]+$ && "$pct" =~ ^[0-9]+$ ) || "$pct" -gt 100 ]]; then
  pct="level=$level compressed=$pct"; level=unknown
fi
if [[ "$level" == unknown ]]; then
  if [[ "${1:-}" == "--status" ]]; then echo "memory reading unavailable ($pct)"; exit 0; fi
  log "memory guard: reading unavailable this time ($pct), nothing decided"; exit 0
fi

MEMLOG="$SECRETARY_RUNTIME/memory.log"; MEMLOG_EVERY_S="${SECRETARY_MEMLOG_EVERY_S:-300}"
[[ "$level" -ge 2 ]] && MEMLOG_EVERY_S="${SECRETARY_MEMLOG_PRESSED_EVERY_S:-60}"
if [[ -z "${SECRETARY_MEM_READING:-}" && "${1:-}" != "--status" ]] &&
   [[ $(( $(date +%s) - $(stat -f %m "$MEMLOG" 2>/dev/null || echo 0) )) -ge "$MEMLOG_EVERY_S" ]]; then
  {
    free="$("$SYSCTL" -n kern.memorystatus_level 2>/dev/null)"
    swap="$("$SYSCTL" -n vm.swapusage 2>/dev/null | sed -nE 's/.*used = ([0-9]+)(\.[0-9]+)?M.*/\1/p')"
    printf '%s level=%s compressed=%s%% free=%s%% swap=%sM' "$(date '+%Y-%m-%d %H:%M:%S')" "$level" "$pct" "${free:-?}" "${swap:-?}"
    top -l 1 -o mem -n 5 -stats pid,mem 2>/dev/null | tail -n 5 | while read -r tpid tmem; do
      printf ' | %s %s %s' "$tpid" "$tmem" "$(ps -o command= -p "$tpid" 2>/dev/null | cut -c1-240)"
    done
    printf '\n'
  } >>"$MEMLOG"
  if [[ "$(wc -l <"$MEMLOG")" -gt 2000 ]]; then tail -n 1500 "$MEMLOG" >"$MEMLOG.tmp" && mv "$MEMLOG.tmp" "$MEMLOG"; fi
fi
if [[ "${1:-}" == "--status" ]]; then
  now_problem=""
  if [[ "$level" -ge 4 ]]; then now_problem="critically short of memory"
  elif [[ "$level" -ge 2 || "$pct" -ge "$WARN_COMPRESSED_PCT" ]]; then now_problem="running short of memory"; fi
  echo "memory pressure level $level (1 normal, 2 warning, 4 critical), compressed $pct% of RAM${now_problem:+: $now_problem}"; exit 0
fi
now="$(date +%s)"
if [[ "$level" -ge 2 ]]; then
  last=$(stat -f %m "$LEVEL2_SINCE" 2>/dev/null || echo 0); since="$(cat "$LEVEL2_SINCE" 2>/dev/null)"
  [[ "$since" =~ ^[0-9]+$ ]] && (( now - last <= GAP_S )) || since="$now"
  echo "$since" >"$LEVEL2_SINCE"
else
  rm -f "$LEVEL2_SINCE"; since="$now"
fi
problem=""
if [[ "$level" -ge 4 ]]; then problem="the Mac is critically short of memory"
elif [[ "$pct" -ge "$WARN_COMPRESSED_PCT" ]]; then problem="the Mac is running short of memory"
elif [[ "$level" -ge 2 ]] && (( now - since >= SUSTAIN_S )); then
  problem="the Mac has been short of memory for $(( (now - since) / 60 )) minutes"
fi


if [[ -z "$problem" ]]; then
  [[ "$(cut -f2- "$HEALTH_DIR/memory" 2>/dev/null)" == "ok" ]] || { health_set memory ok; rm -f "$STAMP"; }
  exit 0
fi
who="$(biggest)"
text="$problem (pressure level $level, $pct percent compressed); the biggest: ${who:-unknown}"
health_set memory "$text"
if [[ -f "$STAMP" && $(( $(date +%s) - $(stat -f %m "$STAMP" 2>/dev/null || echo 0) )) -lt "$REPEAT_S" ]]; then exit 0; fi
: >"$STAMP"
log "memory guard: $text"
