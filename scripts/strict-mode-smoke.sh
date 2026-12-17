#!/bin/bash
set -euo pipefail
cd ~/aipc-backend
source ~/.nvm/nvm.sh 2>/dev/null || true
export PATH="$HOME/.nvm/versions/node/v20.19.5/bin:$PATH"

echo "=== MODULE LOAD ==="
node --input-type=module -e "
import('./services/uploadService.js').then(m => console.log('uploadService OK maxBytes=', m.UPLOAD_HARD_MAX_BYTES));
import('./middleware/rateLimiter.js').then(() => console.log('rateLimiter OK'));
import('file-type').then(ft => console.log('file-type OK'));
"

echo "=== HEALTH ==="
curl -sf http://127.0.0.1:5000/health?quick=1 && echo
curl -sf https://api.aipcportal.in/health?quick=1 && echo

echo "=== AUTH GUARD (expect 401) ==="
curl -s -o /dev/null -w "POST /social/posts no-auth: %{http_code}\n" \
  -X POST http://127.0.0.1:5000/api/v1/social/posts \
  -H "Content-Type: application/json" -d '{"text":"deploy smoke"}'
curl -s -o /dev/null -w "POST /feed/upload no-auth: %{http_code}\n" \
  -X POST http://127.0.0.1:5000/api/v1/feed/upload

echo "=== MAGIC BYTE (fake exe as jpeg) ==="
FAKE=/tmp/fake_upload_test.bin
printf 'MZ' > "$FAKE"
curl -s -o /tmp/smoke_resp.json -w "fake upload no-auth: %{http_code}\n" \
  -X POST http://127.0.0.1:5000/api/v1/feed/upload \
  -F "media=@${FAKE};type=image/jpeg" \
  -F "type=image"
rm -f "$FAKE"

echo "=== PM2 STATUS ==="
pm2 describe aipc-backend 2>/dev/null | grep -E 'status|restarts|uptime' | head -5
echo "=== RECENT ERRORS ==="
tail -5 logs/pm2-err.log 2>/dev/null || echo "(none)"
echo "=== DONE ==="
