/**
 * Verify all 5 expected Groq keys are in .env + test each against Groq API.
 */
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
dotenv.config({ path: path.join(root, '.env') });

const EXPECTED = [
  { slot: 'GROQ_KEY_1', suffix: 'Y44h / oktP primary' },
  { slot: 'GROQ_KEY_2', suffix: '1Fmg / Y44h' },
  { slot: 'GROQ_KEY_3', suffix: 'TRG6 / 1Fmg' },
  { slot: 'GROQ_KEY_4', suffix: 'UAU8 / TRG6' },
  { slot: 'GROQ_KEY_5', suffix: 'oktP / UAU8' },
];

function mask(k) {
  const s = String(k || '').trim();
  if (!s) return '(empty)';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

async function testKey(key) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
      messages: [{ role: 'user', content: 'Reply OK' }],
      max_tokens: 3,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(25000),
  });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, detail: body?.error?.message || body?.choices?.[0]?.message?.content || 'OK' };
}

console.log('=== Groq keys in .env ===\n');
const seen = new Set();
let allPresent = true;
let allWorking = true;

for (let i = 1; i <= 5; i += 1) {
  const name = `GROQ_KEY_${i}`;
  const key = (process.env[name] || '').trim();
  const present = Boolean(key);
  if (!present) allPresent = false;
  let api = { ok: false, status: '—', detail: 'missing' };
  if (present) {
    api = await testKey(key);
    if (!api.ok) allWorking = false;
    seen.add(key);
  }
  const flag = !present ? '❌ MISSING' : (api.ok ? '✅ WORKING' : '❌ API FAIL');
  console.log(`${flag}  ${name.padEnd(12)} ${mask(key).padEnd(14)} HTTP ${api.status}  ${String(api.detail).slice(0, 60)}`);
}

const unique = seen.size;
console.log(`\nUnique keys in slots: ${unique}/5`);
console.log(allPresent && allWorking && unique === 5 ? '\n✅ ALL 5 GROQ KEYS PRESENT AND WORKING' : '\n⚠️  See gaps above');
process.exit(allPresent && allWorking && unique === 5 ? 0 : 1);
