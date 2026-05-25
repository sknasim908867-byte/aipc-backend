#!/bin/bash
# Test nginx cache on both servers — total 95GB capacity (S1:70 + S2:25)
set -euo pipefail

PASS=0
FAIL=0
ok()  { echo "  ✅ $1"; PASS=$((PASS+1)); }
bad() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }

echo "=============================================="
echo "  AIPC NGINX CACHE TEST — $(hostname)"
echo "=============================================="

# ── Config caps ──────────────────────────────────
if mountpoint -q /mnt/aipc-data 2>/dev/null; then
  MODE="server1"
  S1=$(grep -E '^\s+max_size=' /etc/nginx/nginx.conf | grep -v types_hash | awk -F= '{gsub(/g|m/,"",$2); print $2}' | paste -sd+ - | bc 2>/dev/null || echo "?")
  echo "Server 1 mode — cache caps (GB): $(grep max_size /etc/nginx/nginx.conf | grep -v types_hash | tr -d ' ')"
  TOTAL_LABEL="95GB (32+32+31 on 3 SSDs)"
else
  MODE="server2"
  echo "Server 2 mode — cache caps:"
  grep max_size /etc/nginx/conf.d/aipc-live-ssd-cache.conf 2>/dev/null || true
  TOTAL_LABEL="30GB (18GB live + 12GB api)"
fi
echo "Expected pool: $TOTAL_LABEL"
echo ""

# ── nginx syntax ─────────────────────────────────
if sudo nginx -t 2>&1 | grep -q "successful"; then
  ok "nginx -t syntax OK"
else
  bad "nginx -t FAILED"
fi

# ── Cache directory writable ───────────────────────
if [ "$MODE" = "server1" ]; then
  for d in /mnt/aipc-data/nginx-cache /mnt/aipc-backup/nginx-cache-warm /mnt/aipc-extra/nginx-cache; do
    [ -d "$d" ] && ok "cache dir exists: $d" || bad "missing $d"
  done
else
  for d in /opt/aipc-cache/nginx-live /opt/aipc-cache/nginx-api; do
    [ -d "$d" ] && ok "cache dir exists: $d" || bad "missing $d"
  done
fi

# ── Live cache hit test (Server 2) ───────────────
if [ "$MODE" = "server2" ]; then
  URL="https://live.aipcportal.in/yolo/rooms"
  H1=$(curl -sI "$URL" | grep -i x-cache-status | awk '{print $2}' | tr -d '\r')
  H2=$(curl -sI "$URL" | grep -i x-cache-status | awk '{print $2}' | tr -d '\r')
  echo "  live /yolo/rooms: 1st=$H1 2nd=$H2"
  if [ "$H2" = "HIT" ] || [ "$H2" = "REVALIDATED" ]; then
    ok "live cache HIT on 2nd request"
  else
    bad "live cache expected HIT, got $H2"
  fi

  URL2="https://live.aipcportal.in/health/ping"
  curl -s "$URL2" >/dev/null
  H3=$(curl -sI "$URL2" | grep -i x-cache-status | awk '{print $2}' | tr -d '\r')
  echo "  live /health/ping 2nd: $H3"
  if [ "$H3" = "HIT" ] || [ "$H3" = "REVALIDATED" ] || [ "$H3" = "EXPIRED" ] || [ "$H3" = "MISS" ]; then
    ok "live health ping reachable ($H3)"
  else
    bad "live health ping cache $H3"
  fi
fi

# ── API cache hit test (Server 1) ────────────────
if [ "$MODE" = "server1" ]; then
  URL="https://api.aipcportal.in/api/v1/system/bootstrap"
  curl -s "$URL" >/dev/null
  H1=$(curl -sI "$URL" | grep -i x-cache-status | awk '{print $2}' | tr -d '\r')
  H2=$(curl -sI "$URL" | grep -i x-cache-status | awk '{print $2}' | tr -d '\r')
  echo "  api bootstrap: 1st=$H1 2nd=$H2"
  if [ "$H2" = "HIT" ] || [ "$H2" = "REVALIDATED" ]; then
    ok "api bootstrap cache HIT"
  else
    bad "api bootstrap cache expected HIT, got $H2"
  fi

  URL2="https://api.aipcportal.in/health"
  curl -s "$URL2" >/dev/null
  H3=$(curl -sI "$URL2" | grep -i x-cache-status | awk '{print $2}' | tr -d '\r')
  echo "  api /health 2nd: $H3"
  if [ -n "$H3" ]; then
    ok "api health cache header present ($H3)"
  else
    bad "api health no x-cache-status"
  fi
fi

echo ""
echo "Disk cache usage:"
sudo du -sh /mnt/aipc-data/nginx-cache /mnt/aipc-backup/nginx-cache-warm /mnt/aipc-extra/nginx-cache 2>/dev/null || true
sudo du -sh /opt/aipc-cache/nginx-live /opt/aipc-cache/nginx-api 2>/dev/null || true

echo ""
echo "=============================================="
echo "  RESULT: $PASS passed, $FAIL failed"
echo "=============================================="
[ "$FAIL" -eq 0 ]
