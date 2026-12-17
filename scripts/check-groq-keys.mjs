/**
 * Quick Groq key health check — masks keys in output.
 * Usage: node scripts/check-groq-keys.mjs
 */
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const model = process.env.GROQ_MODEL || 'llama-3.1-8b-instant';
const url = 'https://api.groq.com/openai/v1/chat/completions';

const slots = [
  ['GROQ_KEY_1', process.env.GROQ_KEY_1],
  ['GROQ_KEY_2', process.env.GROQ_KEY_2],
  ['GROQ_KEY_3', process.env.GROQ_KEY_3],
  ['GROQ_KEY_4', process.env.GROQ_KEY_4],
  ['GROQ_KEY_5', process.env.GROQ_KEY_5],
  ['GROQ_API_KEY', process.env.GROQ_API_KEY],
];

function mask(key) {
  const s = String(key || '').trim();
  if (!s) return '(empty)';
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

async function testKey(name, key) {
  if (!key || !String(key).trim()) {
    return { name, mask: '(not set)', ok: false, status: '—', detail: 'missing' };
  }
  const k = String(key).trim();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${k}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        max_tokens: 5,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(25000),
    });
    const body = await res.json().catch(async () => ({ raw: await res.text() }));
    const detail =
      body?.choices?.[0]?.message?.content?.trim() ||
      body?.error?.message ||
      body?.raw ||
      'unknown';
    return {
      name,
      mask: mask(k),
      ok: res.ok,
      status: res.status,
      detail: String(detail).replace(/\s+/g, ' ').slice(0, 140),
    };
  } catch (err) {
    return { name, mask: mask(k), ok: false, status: 'ERR', detail: err.message };
  }
}

console.log(`Groq model: ${model}\n`);
for (const [name, key] of slots) {
  const r = await testKey(name, key);
  const flag = r.ok ? '✅ WORKING' : '❌ FAILED';
  console.log(`${flag}  ${r.name.padEnd(14)} ${r.mask.padEnd(14)} HTTP ${r.status}  ${r.detail}`);
}
