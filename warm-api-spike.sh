#!/bin/bash
# One-shot warm + bench before a spike (~20k users open app at once).
# Warms L0 nginx SSD → L1 Node Map → L2 Redis for public cold-start endpoints.
# Run on Server 1: bash warm-api-spike.sh [concurrent_requests]
set -u

CONC="${1:-2000}"
HOST_API="${HOST_API:-api.aipcportal.in}"
BASE="https://127.0.0.1"
CURL_H=(-sk -H "Host: ${HOST_API}")

PUBLIC_PATHS=(
  "/api/v1/system/bootstrap"
  "/api/v1/ads/settings"
  "/api/v1/feed"
  "/api/v1/tutorials"
  "/api/v1/kbc/daily-bank"
  "/health?quick=1"
)

echo "=============================================="
echo "  AIPC API SPIKE WARM — $(hostname)"
echo "  $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "  concurrent bench: ${CONC}"
echo "=============================================="

echo ""
echo "=== [1/5] Warm nginx SSD cache (L0) ==="
for path in "${PUBLIC_PATHS[@]}"; do
  clean="${path%%\?*}"
  curl "${CURL_H[@]}" "${BASE}${path}" -o /dev/null 2>/dev/null || true
  curl "${CURL_H[@]}" "${BASE}${path}" -o /dev/null 2>/dev/null || true
  status=$(curl -skI -H "Host: ${HOST_API}" "${BASE}${clean}" 2>/dev/null | grep -i x-cache-status | tr -d '\r' || echo "n/a")
  echo "  ${clean} → ${status}"
done

echo ""
echo "=== [2/5] Warm Node L1 + Redis L2 (hybrid) ==="
if [ -d /home/ubuntu/aipc-backend ]; then
  cd /home/ubuntu/aipc-backend
  if [ -f scripts/warm-hybrid-public-cache.mjs ]; then
    node scripts/warm-hybrid-public-cache.mjs 2>/dev/null || echo "  warm-hybrid-public-cache.mjs failed"
  fi
else
  echo "  aipc-backend not found — skip"
fi

echo ""
echo "=== [3/5] Latency sample (10x bootstrap nginx HIT) ==="
TMP_LAT=$(mktemp)
for i in $(seq 1 10); do
  curl -sf -o /dev/null -w '%{time_total}\n' \
    "${CURL_H[@]}" "${BASE}/api/v1/system/bootstrap" 2>/dev/null >>"$TMP_LAT" || true
done
if [ -s "$TMP_LAT" ]; then
  awk '{ s+=$1; if(NR==1||$1<m) m=$1 } END { printf "  bootstrap nginx: min=%.1fms avg=%.1fms (target ~1-5ms HIT)\n", m*1000, (s/NR)*1000 }' "$TMP_LAT"
fi
rm -f "$TMP_LAT"

echo ""
echo "=== [4/5] Concurrent cached bootstrap (${CONC} reqs, 100 parallel) ==="
TMP=$(mktemp)
seq 1 "$CONC" | xargs -P 100 -I{} curl -sf -o /dev/null -w '%{time_total}\n' \
  "${CURL_H[@]}" "${BASE}/api/v1/system/bootstrap" 2>/dev/null >>"$TMP" || true
if [ -s "$TMP" ]; then
  awk '
    { a[NR]=$1; s+=$1; if(NR==1||$1<min) min=$1; if(NR==1||$1>max) max=$1 }
    END {
      n=NR; if(n<1){print "  no successful responses"; exit}
      asort(a);
      p50=a[int(n*0.5)]?a[int(n*0.5)]:a[n];
      p95=a[int(n*0.95)]?a[int(n*0.95)]:a[n];
      p99=a[int(n*0.99)]?a[int(n*0.99)]:a[n];
      printf "  ok: %d\n  min: %.1f ms\n  p50: %.1f ms\n  p95: %.1f ms\n  p99: %.1f ms\n  max: %.1f ms\n",
        n, min*1000, p50*1000, p95*1000, p99*1000, max*1000
    }' "$TMP"
else
  echo "  bench failed — check nginx/node"
fi
rm -f "$TMP"

echo ""
echo "=== [5/5] Cache status after spike sim ==="
curl -skI -H "Host: ${HOST_API}" "${BASE}/api/v1/system/bootstrap" 2>/dev/null | grep -iE 'x-cache-status|x-cache|http/' | head -4
curl -skI -H "Host: ${HOST_API}" "${BASE}/api/v1/ads/settings" 2>/dev/null | grep -iE 'x-cache-status|x-cache|http/' | head -3
free -h | awk '/^Mem:/{print "  RAM available:", $7}'

echo ""
echo "=============================================="
echo "  SPIKE WARM DONE — L0 nginx + L1 Node + L2 Redis"
echo "  Before 20k push: bash warm-api-spike.sh 2000"
echo "=============================================="
