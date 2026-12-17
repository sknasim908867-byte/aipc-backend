/**
 * Verify all 5 SambaNova keys in .env + test api.sambanova.ai
 */
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sambaNovaDefaultModel } from '../config/aiConfig.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

function mask(k) {
  const s = String(k || '').trim();
  if (!s) return '(empty)';
  return `${s.slice(0, 8)}…${s.slice(-4)}`;
}

async function testKey(key) {
  const model = process.env.SAMBANOVA_MCQ_MODEL || sambaNovaDefaultModel;
  const res = await fetch('https://api.sambanova.ai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply OK' }],
      max_tokens: 5,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(35000),
  });
  const body = await res.json().catch(() => ({}));
  return {
    ok: res.ok,
    status: res.status,
    detail: body?.error?.message || body?.choices?.[0]?.message?.content || 'OK',
    model,
  };
}

console.log('=== SambaNova keys (cloud.sambanova.ai) ===\n');
const seen = new Set();
let allOk = true;

for (let i = 1; i <= 5; i += 1) {
  const name = `SAMBANOVA_KEY_${i}`;
  const key = (process.env[name] || '').trim();
  if (!key) {
    allOk = false;
    console.log(`❌ MISSING  ${name}`);
    continue;
  }
  const api = await testKey(key);
  if (!api.ok) allOk = false;
  seen.add(key);
  const flag = api.ok ? '✅ WORKING' : '❌ API FAIL';
  console.log(`${flag}  ${name.padEnd(16)} ${mask(key).padEnd(16)} HTTP ${api.status}  ${String(api.detail).slice(0, 50)}`);
}

console.log(`\nUnique keys: ${seen.size}/5`);
console.log(allOk && seen.size === 5 ? '\n✅ ALL 5 SAMBANOVA KEYS PRESENT AND WORKING' : '\n⚠️  See gaps above');
process.exit(allOk && seen.size === 5 ? 0 : 1);
