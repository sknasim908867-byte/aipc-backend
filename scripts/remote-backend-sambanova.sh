#!/bin/bash
set -e
SN_KEY="${SAMBANOVA_KEY_4:?Set SAMBANOVA_KEY_4}"
SN_SLOT=4
VAR="SAMBANOVA_KEY_${SN_SLOT}"
cd /home/ubuntu/aipc-backend
if grep -q "^${VAR}=" .env; then
  sed -i "s|^${VAR}=.*|${VAR}=${SN_KEY}|" .env
else
  echo "${VAR}=${SN_KEY}" >> .env
fi
node scripts/apply-sambanova-key.mjs "$SN_SLOT" "$SN_KEY"
pm2 reload ecosystem.config.cjs --update-env
sleep 4
node scripts/check-ai-keys.mjs --skip-groq 2>&1 | grep -A6 'SambaNova'
