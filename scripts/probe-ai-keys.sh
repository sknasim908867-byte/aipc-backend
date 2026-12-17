#!/bin/bash
# Probe numbered AI keys — status only, no secrets printed.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] && set -a && source .env && set +a

probe_groq() {
  local name="$1" key="$2"
  [ -z "$key" ] && echo "$name: empty" && return
  local code body
  body=$(curl -sS -m 18 -w '\n%{http_code}' -X POST https://api.groq.com/openai/v1/chat/completions \
    -H "Authorization: Bearer $key" -H "Content-Type: application/json" \
    -d '{"model":"llama-3.1-8b-instant","messages":[{"role":"user","content":"OK"}],"max_tokens":3}')
  code=$(echo "$body" | tail -n1)
  body=$(echo "$body" | sed '$d' | head -c 120)
  echo "$name: HTTP $code — $(echo "$body" | tr -d '\n')"
}

probe_openrouter() {
  local name="$1" key="$2"
  [ -z "$key" ] && echo "$name: empty" && return
  local code body
  body=$(curl -sS -m 18 -w '\n%{http_code}' -X POST https://openrouter.ai/api/v1/chat/completions \
    -H "Authorization: Bearer $key" -H "Content-Type: application/json" \
    -d '{"model":"meta-llama/llama-3.1-8b-instruct","messages":[{"role":"user","content":"OK"}],"max_tokens":3}')
  code=$(echo "$body" | tail -n1)
  body=$(echo "$body" | sed '$d' | head -c 120)
  echo "$name: HTTP $code — $(echo "$body" | tr -d '\n')"
}

echo "=== Groq ==="
for n in 1 2 3 4; do
  v="GROQ_KEY_${n}"
  probe_groq "$v" "${!v:-}"
done
probe_groq "GROQ_API_KEY" "${GROQ_API_KEY:-}"

echo "=== OpenRouter ==="
for n in 1 2 3 4; do
  v="OPENROUTER_KEY_${n}"
  probe_openrouter "$v" "${!v:-}"
done
probe_openrouter "OPENROUTER_API_KEY" "${OPENROUTER_API_KEY:-}"

echo "=== SambaNova ==="
SN_MODEL="${SAMBANOVA_DEFAULT_MODEL:-Meta-Llama-3.3-70B-Instruct}"
for n in 1 2 3 4 5 6; do
  v="SAMBANOVA_KEY_${n}"
  k="${!v:-}"
  [ -z "$k" ] && echo "$v: empty" && continue
  body=$(curl -sS -m 18 -w '\n%{http_code}' -X POST https://api.sambanova.ai/v1/chat/completions \
    -H "Authorization: Bearer $k" -H "Content-Type: application/json" \
    -d "{\"model\":\"${SN_MODEL}\",\"messages\":[{\"role\":\"user\",\"content\":\"OK\"}],\"max_tokens\":3}")
  code=$(echo "$body" | tail -n1)
  echo "$v: HTTP $code"
done

echo "=== Gemini (key 1 only — quota check) ==="
for n in 1 2 3; do
  v="GEMINI_KEY_${n}"
  k="${!v:-}"
  [ -z "$k" ] && echo "$v: empty" && continue
  code=$(curl -sS -m 15 -o /tmp/gem.json -w '%{http_code}' \
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${k}" \
    -H 'Content-Type: application/json' \
    -d '{"contents":[{"parts":[{"text":"Say OK"}]}]}')
  msg=$(head -c 100 /tmp/gem.json | tr -d '\n')
  echo "$v: HTTP $code — $msg"
done
