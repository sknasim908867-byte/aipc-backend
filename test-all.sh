#!/bin/bash
set -u
PASS=0; FAIL=0
ok()   { echo "  ✅ $1"; PASS=$((PASS+1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL+1)); }

echo "============================================"
echo "  AIPC SERVER 1 — FULL TEST SUITE"
echo "============================================"

# 1 — Backend health
echo
echo "[1] Backend health"
H=$(curl -sf http://127.0.0.1:5000/health 2>/dev/null | head -c 300 || echo FAIL)
if echo "$H" | grep -q '"ok":true'; then ok "Backend up"; else fail "Backend down: $H"; fi

# 2 — UV_THREADPOOL active
echo
echo "[2] UV_THREADPOOL_SIZE = 32"
UV=$(pm2 env 20 2>/dev/null | grep UV_THREADPOOL || true)
if echo "$UV" | grep -q "32"; then ok "UV_THREADPOOL_SIZE=32"; else
  # fallback: check the env of the running node process
  PID=$(pgrep -f "aipc-backend/server.js" | head -1)
  if [ -n "$PID" ]; then
    UV2=$(cat /proc/$PID/environ 2>/dev/null | tr '\0' '\n' | grep UV_THREADPOOL || echo "")
    if echo "$UV2" | grep -q "32"; then ok "UV_THREADPOOL_SIZE=32 (proc env)"; else fail "UV_THREADPOOL_SIZE not 32 (got: $UV2)"; fi
  else fail "Cannot find aipc-backend PID"; fi
fi

# 3 — nginx bootstrap cache
echo
echo "[3] Nginx SSD cache — bootstrap"
C1=$(curl -skI -H "Host: api.aipcportal.in" https://127.0.0.1/api/v1/system/bootstrap 2>/dev/null | grep -i x-cache-status | tr -d '\r\n')
sleep 1
C2=$(curl -skI -H "Host: api.aipcportal.in" https://127.0.0.1/api/v1/system/bootstrap 2>/dev/null | grep -i x-cache-status | tr -d '\r\n')
echo "    1st hit: $C1"
echo "    2nd hit: $C2"
if echo "$C2" | grep -qi HIT; then ok "Bootstrap cache HIT"; else fail "Bootstrap not caching ($C2)"; fi

# 4 — nginx feed cache
echo
echo "[4] Nginx SSD cache — feed"
F1=$(curl -skI -H "Host: api.aipcportal.in" https://127.0.0.1/api/v1/feed 2>/dev/null | grep -i x-cache-status | tr -d '\r\n')
sleep 1
F2=$(curl -skI -H "Host: api.aipcportal.in" https://127.0.0.1/api/v1/feed 2>/dev/null | grep -i x-cache-status | tr -d '\r\n')
echo "    1st hit: $F1"
echo "    2nd hit: $F2"
if echo "$F2" | grep -qi HIT; then ok "Feed cache HIT"; else fail "Feed not caching ($F2)"; fi

# 5 — Redis on SSD
echo
echo "[5] Redis data on SSD (/mnt/aipc-extra/redis)"
RDIR=$(redis-cli CONFIG GET dir 2>/dev/null | tail -1)
echo "    Redis dir: $RDIR"
if echo "$RDIR" | grep -q "aipc-extra/redis"; then ok "Redis on SSD"; else fail "Redis still on root ($RDIR)"; fi

# 6 — SSD mounts noatime
echo
echo "[6] SSD mounts (noatime)"
for mp in /mnt/aipc-data /mnt/aipc-backup /mnt/aipc-extra; do
  MO=$(mount | grep " $mp " | grep noatime || echo "")
  if [ -n "$MO" ]; then ok "$mp → noatime"; else fail "$mp missing noatime"; fi
done

# 7 — CPU priorities
echo
echo "[7] CPU process priorities"
NODE_NI=$(ps -eo ni,args | grep "aipc-backend/server.js" | grep -v grep | awk '{print $1}' | head -1)
NGX_NI=$(ps -eo ni,comm | grep "^.*nginx" | awk '{print $1}' | head -1)
[ "${NODE_NI:-0}" -le -8 ] && ok "Node nice=${NODE_NI} (<= -8)" || fail "Node nice=${NODE_NI} (want <= -8)"
[ "${NGX_NI:-0}" -le -4 ] && ok "nginx nice=${NGX_NI} (<= -4)" || fail "nginx nice=${NGX_NI} (want <= -4)"

# 8 — SSD cache path for nginx
echo
echo "[8] Nginx cache on SSD"
if [ -d /mnt/aipc-extra/nginx-cache ]; then
  CSIZE=$(du -sh /mnt/aipc-extra/nginx-cache 2>/dev/null | awk '{print $1}')
  ok "nginx cache dir on SSD (size: $CSIZE)"
else
  fail "nginx cache dir /mnt/aipc-extra/nginx-cache missing"
fi

# 9 — Quick response time
echo
echo "[9] API response time (health)"
TIME=$(curl -sf -o /dev/null -w "%{time_total}" http://127.0.0.1:5000/health 2>/dev/null || echo 9)
echo "    ${TIME}s"
if awk "BEGIN{exit ($TIME < 0.5) ? 0 : 1}"; then ok "Health < 500ms (${TIME}s)"; else fail "Health slow: ${TIME}s"; fi

echo
echo "============================================"
echo "  RESULTS: ${PASS} passed, ${FAIL} failed"
echo "============================================"
exit $FAIL
