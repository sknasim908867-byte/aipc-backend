#!/bin/bash
# Sync all Groq keys from .env → Redis. Never deletes existing keys.
set -e
cd /home/ubuntu/aipc-backend
echo "=== .env Groq slots ==="
grep '^GROQ_KEY_' .env || true
grep '^GROQ_API_KEY=' .env || true
node scripts/sync-groq-keys-from-env.mjs
echo "=== Health check ==="
node scripts/check-groq-keys.mjs 2>&1 | head -9
pm2 reload ecosystem.config.cjs --update-env 2>/dev/null || true
