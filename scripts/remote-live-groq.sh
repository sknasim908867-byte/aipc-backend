#!/bin/bash
set -e
GROQ_KEY="${GROQ_KEY_1:?Set GROQ_KEY_1}"
cd /home/ubuntu/aipc-live-server
for v in GROQ_KEY_1 GROQ_API_KEY GROQ_KEY_4; do
  if grep -q "^${v}=" .env; then
    sed -i "s|^${v}=.*|${v}=${GROQ_KEY}|" .env
  else
    echo "${v}=${GROQ_KEY}" >> .env
  fi
done
echo "=== Live .env GROQ_KEY_1 ==="
grep '^GROQ_KEY_1=' .env
node scripts/check-groq-live.mjs 2>/dev/null || node -e "
import dotenv from 'dotenv';
dotenv.config({ path: '/home/ubuntu/aipc-live-server/.env' });
const k = process.env.GROQ_KEY_1;
const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + k, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'llama-3.1-8b-instant', messages: [{ role: 'user', content: 'OK' }], max_tokens: 3 }),
});
const b = await r.json();
console.log('Groq live test', r.status, b.choices?.[0]?.message?.content || b.error?.message);
"
pm2 reload ecosystem.config.cjs --update-env 2>/dev/null || pm2 reload all --update-env
sleep 3
pm2 list | head -15
