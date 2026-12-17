#!/bin/bash
set -e
cd /home/ubuntu/aipc-backend
K1="${GROQ_KEY_1:?Set GROQ_KEY_1}"
K2="${GROQ_KEY_2:?Set GROQ_KEY_2}"
K3="${GROQ_KEY_3:?Set GROQ_KEY_3}"
K4="${GROQ_KEY_4:?Set GROQ_KEY_4}"
for pair in "GROQ_KEY_1=$K1" "GROQ_KEY_2=$K2" "GROQ_KEY_3=$K3" "GROQ_KEY_4=$K4" "GROQ_API_KEY=$K1"; do
  v="${pair%%=*}"
  val="${pair#*=}"
  if grep -q "^${v}=" .env; then sed -i "s|^${v}=.*|${v}=${val}|" .env; else echo "${v}=${val}" >> .env; fi
done
node scripts/apply-groq-key.mjs "$K1" 2>&1 | tail -3 || true
sed -i "s|^GROQ_KEY_4=.*|GROQ_KEY_4=${K4}|" .env
echo "=== Groq key check ==="
node scripts/check-groq-keys.mjs 2>&1 | head -8
echo "=== Phase-1 smoke (50Q first batch) ==="
node scripts/test-mcq-phase1.mjs 2>&1 | tail -8
pm2 reload ecosystem.config.cjs --update-env
curl -sf http://127.0.0.1:5000/health | head -c 120
echo
