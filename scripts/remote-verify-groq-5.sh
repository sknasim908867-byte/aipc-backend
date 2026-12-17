#!/bin/bash
set -e
cd /home/ubuntu/aipc-backend
K1="${GROQ_KEY_1:?Set GROQ_KEY_1}"
K2="${GROQ_KEY_2:?Set GROQ_KEY_2}"
K3="${GROQ_KEY_3:?Set GROQ_KEY_3}"
K4="${GROQ_KEY_4:?Set GROQ_KEY_4}"
K5="${GROQ_KEY_5:?Set GROQ_KEY_5}"
for pair in "GROQ_KEY_1=$K1" "GROQ_KEY_2=$K2" "GROQ_KEY_3=$K3" "GROQ_KEY_4=$K4" "GROQ_KEY_5=$K5" "GROQ_API_KEY=$K1"; do
  v="${pair%%=*}"; val="${pair#*=}"
  if grep -q "^${v}=" .env; then sed -i "s|^${v}=.*|${v}=${val}|" .env
  else echo "${v}=${val}" >> .env; fi
done
node scripts/verify-all-groq-keys.mjs
node scripts/sync-groq-keys-from-env.mjs
pm2 reload ecosystem.config.cjs --update-env 2>/dev/null || true
