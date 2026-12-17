#!/bin/bash
set -e
cd /home/ubuntu/aipc-backend
K1="${SAMBANOVA_KEY_1:?Set SAMBANOVA_KEY_1}"
K2="${SAMBANOVA_KEY_2:?Set SAMBANOVA_KEY_2}"
K3="${SAMBANOVA_KEY_3:?Set SAMBANOVA_KEY_3}"
K4="${SAMBANOVA_KEY_4:?Set SAMBANOVA_KEY_4}"
K5="${SAMBANOVA_KEY_5:?Set SAMBANOVA_KEY_5}"
for pair in "SAMBANOVA_KEY_1=$K1" "SAMBANOVA_KEY_2=$K2" "SAMBANOVA_KEY_3=$K3" "SAMBANOVA_KEY_4=$K4" "SAMBANOVA_KEY_5=$K5" "SAMBANOVA_API_KEY=$K1"; do
  v="${pair%%=*}"; val="${pair#*=}"
  if grep -q "^${v}=" .env; then sed -i "s|^${v}=.*|${v}=${val}|" .env
  else echo "${v}=${val}" >> .env; fi
done
node scripts/verify-all-sambanova-keys.mjs
node scripts/sync-sambanova-keys-from-env.mjs
pm2 reload ecosystem.config.cjs --update-env 2>/dev/null || true
