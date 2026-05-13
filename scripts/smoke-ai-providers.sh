#!/usr/bin/env bash
# Run on server: reads keys from /home/ubuntu/aipc-backend/.env (no secrets printed)
set -euo pipefail
ENV_FILE="${1:-/home/ubuntu/aipc-backend/.env}"
get_kv() {
  local k="$1"
  grep -E "^${k}=" "$ENV_FILE" | head -1 | cut -d= -f2- | tr -d '\r' | sed 's/^"//;s/"$//'
}

echo "=== 1 Groq (llama-3.1-8b-instant) ==="
GK=$(get_kv GROQ_KEY_1)
code=$(curl -sS -m 25 -o /tmp/groq.out -w "%{http_code}" \
  https://api.groq.com/openai/v1/chat/completions \
  -H "Authorization: Bearer $GK" -H "Content-Type: application/json" \
  -d '{"model":"llama-3.1-8b-instant","messages":[{"role":"user","content":"Say ok"}],"max_tokens":12}')
echo "HTTP $code"; head -c 200 /tmp/groq.out; echo

echo "=== 2 Gemini (gemini-2.5-flash) ==="
GEM=$(get_kv GEMINI_KEY_1)
code=$(curl -sS -m 35 -o /tmp/gem.out -w "%{http_code}" \
  "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=$GEM" \
  -H "Content-Type: application/json" \
  -d '{"contents":[{"parts":[{"text":"Say ok"}]}],"generationConfig":{"maxOutputTokens":64}}')
echo "HTTP $code"; head -c 200 /tmp/gem.out; echo

echo "=== 3 OpenRouter (meta-llama/llama-3.1-8b-instruct) ==="
OK=$(get_kv OPENROUTER_KEY_1)
code=$(curl -sS -m 35 -o /tmp/or.out -w "%{http_code}" \
  https://openrouter.ai/api/v1/chat/completions \
  -H "Authorization: Bearer $OK" -H "Content-Type: application/json" \
  -H "HTTP-Referer: https://aipcportal.in" -H "X-Title: AIPC smoke test" \
  -d '{"model":"meta-llama/llama-3.1-8b-instruct","messages":[{"role":"user","content":"Say ok"}],"max_tokens":12}')
echo "HTTP $code"; head -c 250 /tmp/or.out; echo

echo "=== 4 SambaNova (Meta-Llama-3.3-70B-Instruct — current Cloud id) ==="
SN=$(get_kv SAMBANOVA_KEY_1)
code=$(curl -sS -m 45 -o /tmp/sn.out -w "%{http_code}" \
  https://api.sambanova.ai/v1/chat/completions \
  -H "Authorization: Bearer $SN" -H "Content-Type: application/json" \
  -d '{"model":"Meta-Llama-3.3-70B-Instruct","messages":[{"role":"user","content":"Say ok"}],"max_tokens":12,"temperature":0.5}')
echo "HTTP $code"; head -c 200 /tmp/sn.out; echo

echo "=== Done (server call-1 style smoke) ==="
