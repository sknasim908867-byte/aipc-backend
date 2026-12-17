#!/bin/bash
# AIPC — CPU / RAM / SSD speed verification (both servers)
set -u

PASS=0; FAIL=0; WARN=0
ok()   { echo "  ✅ $1"; PASS=$((PASS+1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }
warn() { echo "  ⚠️  $1"; WARN=$((WARN+1)); }

echo "============================================================"
echo "  AIPC SPEED TEST — $(hostname) — $(date -u '+%Y-%m-%d %H:%M UTC')"
echo "============================================================"

# ── CPU ────────────────────────────────────────────────────────
echo
echo "━━━ CPU ━━━"
CORES=$(nproc)
MHZ=$(grep -m1 'cpu MHz' /proc/cpuinfo | awk '{print $4}')
MODEL=$(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2 | xargs)
echo "  Cores: $CORES | Clock: ${MHZ} MHz | $MODEL"

# Scheduler sysctl
SAE=$(sysctl -n kernel.sched_autogroup_enabled 2>/dev/null || echo "?")
[ "$SAE" = "0" ] && ok "sched_autogroup_enabled=0 (server mode)" || warn "sched_autogroup_enabled=$SAE"

# Process priorities
NODE_NI=$(ps -eo ni,args 2>/dev/null | grep -E 'aipc-(backend|live-server)/server.js' | grep -v grep | awk '{print $1}' | head -1)
NGX_NI=$(ps -eo ni,comm 2>/dev/null | grep nginx | awk '{print $1}' | head -1)
[ "${NODE_NI:-99}" -le -5 ] && ok "Node priority nice=${NODE_NI}" || warn "Node nice=${NODE_NI:-?} (want <= -5)"
[ "${NGX_NI:-99}" -le -0 ] && ok "nginx priority nice=${NGX_NI}" || warn "nginx nice=${NGX_NI:-?}"

# CPU compute benchmark (openssl sha256, 3s)
if command -v openssl >/dev/null 2>&1; then
  T0=$(date +%s%N)
  openssl speed -seconds 3 sha256 2>/dev/null | tail -1 | awk '{print "  openssl sha256: "$2" ops/s ("$1")"}'
  T1=$(date +%s%N)
  ok "CPU compute benchmark done"
else
  # fallback: bash arithmetic loop
  T0=$(date +%s%N)
  for i in $(seq 1 500000); do : $((i*i)); done
  T1=$(date +%s%N)
  MS=$(( (T1-T0)/1000000 ))
  echo "  bash loop 500k: ${MS}ms"
  [ "$MS" -lt 5000 ] && ok "CPU loop ${MS}ms" || warn "CPU loop slow: ${MS}ms"
fi

# systemd CPU priority timer
systemctl is-active aipc-cpu-priority.timer >/dev/null 2>&1 && ok "CPU priority timer active" || warn "CPU priority timer not running"

# ── RAM ────────────────────────────────────────────────────────
echo
echo "━━━ RAM ━━━"
free -h | awk '/^Mem:/{printf "  Total: %s | Used: %s | Free: %s | Available: %s\n",$2,$3,$4,$7}'
AVAIL=$(free -m | awk '/^Mem:/{print $7}')
SWAP=$(free -m | awk '/^Swap:/{print $3}')
[ "${AVAIL:-0}" -gt 80 ] && ok "Available RAM ${AVAIL}MB" || warn "Low RAM available: ${AVAIL}MB"
[ "${SWAP:-0}" -lt 200 ] && ok "Swap used ${SWAP}MB (low = good)" || warn "Swap used ${SWAP}MB (high = RAM pressure)"

# PM2 memory
echo "  PM2 processes:"
pm2 jlist 2>/dev/null | python3 -c "
import sys,json
try:
  d=json.load(sys.stdin)
  for x in d:
    if 'name' in x and x['name'] in ('aipc-backend','aipc-live-server'):
      m=x.get('monit',{}).get('memory',0)//1024//1024
      print(f\"    {x['name']}: {m}MB\")
except: pass
" 2>/dev/null || pm2 list 2>/dev/null | grep -E 'aipc-backend|aipc-live'

# API latency (proxy for RAM+CPU efficiency)
for entry in "backend:5000:/health" "live:5001:/health/ping"; do
  name="${entry%%:*}"
  rest="${entry#*:}"
  p="${rest%%:*}"
  path="${rest#*:}"
  if curl -sf --max-time 3 "http://127.0.0.1:${p}${path}" >/dev/null 2>&1; then
    T=$(curl -sf -o /dev/null -w "%{time_total}" --max-time 5 "http://127.0.0.1:${p}${path}" 2>/dev/null || echo 9)
    MS=$(awk "BEGIN{printf \"%.1f\", $T*1000}")
    awk "BEGIN{exit ($T < 0.1)?0:1}" && ok "$name API ${MS}ms" || warn "$name API ${MS}ms"
  fi
done

# ── SSD / DISK ─────────────────────────────────────────────────
echo
echo "━━━ SSD / DISK ━━━"

pick_bench_dir() {
  for d in /mnt/aipc-extra /opt/aipc-cache /mnt/aipc-data /tmp; do
    [ -d "$d" ] && [ -w "$d" ] && echo "$d" && return
  done
  echo "/tmp"
}

BENCH=$(pick_bench_dir)
echo "  Benchmark dir: $BENCH"
mount | grep -E "$BENCH|/mnt/aipc|/opt/aipc" | head -3 | while read -r line; do
  echo "  mount: $line"
done

# noatime check
if mount | grep -q noatime; then ok "noatime mounts active"; else warn "noatime not detected"; fi

# fstrim
systemctl is-active fstrim.timer >/dev/null 2>&1 && ok "fstrim.timer active (SSD TRIM)" || warn "fstrim.timer inactive"

TEST="$BENCH/.aipc-speedtest-$$"
# Write 256MB
echo "  Sequential write 256MB..."
WR=$(sudo dd if=/dev/zero of="$TEST" bs=1M count=256 oflag=direct 2>&1 | tail -1)
WR_MB=$(echo "$WR" | grep -oE '[0-9.]+ MB/s' | head -1 || echo "?")
echo "    $WR"
# Read 256MB
echo "  Sequential read 256MB..."
RD=$(sudo dd if="$TEST" of=/dev/null bs=1M iflag=direct 2>&1 | tail -1)
RD_MB=$(echo "$RD" | grep -oE '[0-9.]+ MB/s' | head -1 || echo "?")
echo "    $RD"
sudo rm -f "$TEST"

# Parse MB/s for pass/fail (cloud block vol typically 20-80 MB/s)
WR_NUM=$(echo "$WR" | grep -oE '[0-9.]+' | tail -1)
[ -n "$WR_NUM" ] && awk "BEGIN{exit ($WR_NUM >= 15)?0:1}" && ok "SSD write ${WR_MB:-$WR_NUM MB/s}" || warn "SSD write slow: $WR"
RD_NUM=$(echo "$RD" | grep -oE '[0-9.]+' | tail -1)
[ -n "$RD_NUM" ] && awk "BEGIN{exit ($RD_NUM >= 15)?0:1}" && ok "SSD read ${RD_MB:-$RD_NUM MB/s}" || warn "SSD read slow: $RD"

# Nginx cache HIT test
echo
echo "━━━ NGINX DISK CACHE ━━━"
if [ -d /etc/nginx/sites-enabled ] && grep -rq api.aipcportal /etc/nginx/sites-enabled/ 2>/dev/null; then
  URL="https://127.0.0.1/api/v1/system/bootstrap"
  HOST="api.aipcportal.in"
elif [ -d /etc/nginx/sites-enabled ] && grep -rq live.aipcportal /etc/nginx/sites-enabled/ 2>/dev/null; then
  URL="https://127.0.0.1/api/v1/settings/app-live"
  HOST="live.aipcportal.in"
else
  URL=""; HOST=""
fi
if [ -n "$URL" ]; then
  C1=$(curl -skI -H "Host: $HOST" "$URL" --insecure 2>/dev/null | grep -i x-cache-status | tr -d '\r\n')
  C2=$(curl -skI -H "Host: $HOST" "$URL" --insecure 2>/dev/null | grep -i x-cache-status | tr -d '\r\n')
  echo "  Cache: $C1 → $C2"
  echo "$C2" | grep -qi HIT && ok "Nginx disk cache HIT (SSD serving API)" || warn "Cache not HIT: $C2"
fi

# Redis on SSD (Server 1)
if command -v redis-cli >/dev/null 2>&1 && redis-cli ping 2>/dev/null | grep -q PONG; then
  RDIR=$(redis-cli CONFIG GET dir 2>/dev/null | tail -1)
  echo "$RDIR" | grep -qE 'aipc-extra|aipc-cache' && ok "Redis on fast disk: $RDIR" || echo "  Redis dir: $RDIR"
fi

echo
echo "============================================================"
echo "  SUMMARY: ${PASS} passed | ${WARN} warnings | ${FAIL} failed"
echo "============================================================"
echo "  Tuning active = sched_autogroup + nice priority + noatime"
echo "  + nginx disk cache + (Server1) Redis on SSD"
echo "============================================================"
exit $FAIL
