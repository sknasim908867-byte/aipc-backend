#!/bin/bash
# 100-request API speed benchmark (backend server)
set -u

N="${1:-100}"
HOST_API="${HOST_API:-api.aipcportal.in}"

bench_simple() {
  local label="$1"
  local url="$2"
  shift 2
  echo ""
  echo "=== $label (${N}x) ==="
  local times
  times=$(for i in $(seq 1 "$N"); do
    curl -sf -o /dev/null -w '%{time_total}\n' "$@" "$url" 2>/dev/null || echo "9"
  done)
  echo "$times" | awk -v n="$N" '
    { a[NR]=$1; s+=$1; if(NR==1||$1<min) min=$1; if(NR==1||$1>max) max=$1 }
    END {
      asort(a);
      p50=a[int(n*0.5)]?a[int(n*0.5)]:a[n];
      p95=a[int(n*0.95)]?a[int(n*0.95)]:a[n];
      printf "  min: %.3f ms\n  max: %.3f ms\n  avg: %.3f ms\n  p50: %.3f ms\n  p95: %.3f ms\n",
        min*1000, max*1000, (s/n)*1000, p50*1000, p95*1000
    }'
}

echo "=============================================="
echo "  AIPC API BENCH — ${N} requests"
echo "  $(hostname) — $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "=============================================="

bench_simple "Node direct /health" "http://127.0.0.1:5000/health"
bench_simple "Nginx HTTPS /health" "https://127.0.0.1/health" -sk -H "Host: ${HOST_API}"

curl -sk -H "Host: ${HOST_API}" "https://127.0.0.1/api/v1/system/bootstrap" -o /dev/null 2>/dev/null || true
curl -sk -H "Host: ${HOST_API}" "https://127.0.0.1/api/v1/system/bootstrap" -o /dev/null 2>/dev/null || true
bench_simple "Nginx cached bootstrap" "https://127.0.0.1/api/v1/system/bootstrap" -sk -H "Host: ${HOST_API}"

curl -sk -H "Host: ${HOST_API}" "https://127.0.0.1/api/v1/feed" -o /dev/null 2>/dev/null || true
curl -sk -H "Host: ${HOST_API}" "https://127.0.0.1/api/v1/feed" -o /dev/null 2>/dev/null || true
bench_simple "Nginx cached feed" "https://127.0.0.1/api/v1/feed" -sk -H "Host: ${HOST_API}"

echo ""
echo "=== Cache status (2nd hit) ==="
curl -skI -H "Host: ${HOST_API}" "https://127.0.0.1/api/v1/system/bootstrap" 2>/dev/null | grep -i x-cache-status | head -1
curl -skI -H "Host: ${HOST_API}" "https://127.0.0.1/api/v1/feed" 2>/dev/null | grep -i x-cache-status | head -1

echo ""
echo "=============================================="
echo "  BENCH DONE"
echo "=============================================="
