#!/bin/bash
set -e
SN_KEY="${SAMBANOVA_KEY_4:?Set SAMBANOVA_KEY_4}"
VAR='SAMBANOVA_KEY_4'
cd /home/ubuntu/aipc-live-server
if grep -q "^${VAR}=" .env; then
  sed -i "s|^${VAR}=.*|${VAR}=${SN_KEY}|" .env
else
  echo "${VAR}=${SN_KEY}" >> .env
fi
grep "^${VAR}=" .env
node -e "
import dotenv from 'dotenv';
dotenv.config({ path: '/home/ubuntu/aipc-live-server/.env' });
const k = process.env.SAMBANOVA_KEY_4;
const r = await fetch('https://api.sambanova.ai/v1/chat/completions', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + k, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'Meta-Llama-3.3-70B-Instruct', messages: [{ role: 'user', content: 'OK' }], max_tokens: 5 }),
});
const b = await r.json().catch(async () => ({ raw: await r.text() }));
console.log('SambaNova slot 4', r.status, b.choices?.[0]?.message?.content || b.error?.message || b.raw);
"
pm2 reload ecosystem.config.cjs --update-env 2>/dev/null || pm2 reload all --update-env
