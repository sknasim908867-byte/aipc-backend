#!/bin/bash
set -euo pipefail
cd ~/aipc-backend

echo "=== HEALTH ==="
curl -sf http://127.0.0.1:5000/health?quick=1 && echo
curl -sf https://api.aipcportal.in/health?quick=1 && echo

echo "=== AUTH GUARD (expect 401) ==="
curl -s -o /dev/null -w "POST /social/posts no-auth: %{http_code}\n" \
  -X POST http://127.0.0.1:5000/api/v1/social/posts \
  -H "Content-Type: application/json" \
  -d '{"text":"deploy smoke"}'
curl -s -o /dev/null -w "POST /feed/upload no-auth: %{http_code}\n" \
  -X POST http://127.0.0.1:5000/api/v1/feed/upload

echo "=== STRICT MODE FILES ==="
ls -la services/uploadService.js middleware/rateLimiter.js constants/feedUploadLimits.js

echo "=== FILE-TYPE ==="
node -e "import('file-type').then(()=>{console.log('file-type ok');process.exit(0)})"

echo "=== PM2 ==="
pm2 describe aipc-backend 2>/dev/null | grep -E 'status|restarts|uptime' | head -5

echo "=== DONE ==="
