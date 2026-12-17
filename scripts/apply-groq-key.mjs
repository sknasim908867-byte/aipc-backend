/**
 * Apply a NEW Groq key — ADD ONLY, never overwrite existing keys.
 *
 * Usage:
 *   node scripts/apply-groq-key.mjs gsk_NEW...
 *   node scripts/apply-groq-key.mjs --slot=5 gsk_NEW...   # explicit slot only
 *
 * Default: first empty slot among GROQ_KEY_1 … GROQ_KEY_5.
 * Existing keys in other slots are never changed or removed.
 */
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
dotenv.config({ path: path.join(root, '.env') });

const args = process.argv.slice(2);
let slotArg = null;
const positional = [];
for (const a of args) {
  if (/^--slot=\d+$/.test(a)) slotArg = parseInt(a.split('=')[1], 10);
  else positional.push(a);
}

const newKey = (positional[0] || process.env.GROQ_KEY || '').trim();
if (!newKey.startsWith('gsk_')) {
  console.error('Usage: node scripts/apply-groq-key.mjs [--slot=1-5] gsk_...');
  process.exit(1);
}

function getEnvVar(text, name) {
  const m = text.match(new RegExp(`^${name}=(.*)$`, 'm'));
  return m ? String(m[1]).trim() : '';
}

function setEnvVar(text, name, value) {
  const line = `${name}=${value}`;
  const re = new RegExp(`^${name}=.*$`, 'm');
  if (re.test(text)) return text.replace(re, line);
  return `${text.trimEnd()}\n${line}\n`;
}

function findFirstEmptyGroqSlot(envText) {
  for (let i = 1; i <= 5; i += 1) {
    const v = getEnvVar(envText, `GROQ_KEY_${i}`);
    if (!v) return i;
  }
  return null;
}

function keyAlreadyPresent(envText, key) {
  for (let i = 1; i <= 5; i += 1) {
    if (getEnvVar(envText, `GROQ_KEY_${i}`) === key) return i;
  }
  return getEnvVar(envText, 'GROQ_API_KEY') === key ? 'GROQ_API_KEY' : null;
}

async function testGroq(key) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: process.env.GROQ_MODEL || 'llama-3.1-8b-instant',
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      max_tokens: 5,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(25000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || `HTTP ${res.status}`);
  return body?.choices?.[0]?.message?.content?.trim() || 'OK';
}

const envPath = path.join(root, '.env');
let envText = fs.readFileSync(envPath, 'utf8').replace(/\r\n/g, '\n');

const existing = keyAlreadyPresent(envText, newKey);
if (existing) {
  console.log(`ℹ️  Key already in ${existing} — no changes (nothing deleted).`);
} else {
  const targetSlot = slotArg || findFirstEmptyGroqSlot(envText);
  if (!targetSlot) {
    console.error('❌ All GROQ_KEY_1…5 slots are full. Use --slot=N to replace one slot explicitly, or remove none — add a 6th key manually.');
    process.exit(1);
  }
  const varName = `GROQ_KEY_${targetSlot}`;
  const previous = getEnvVar(envText, varName);
  if (previous && previous !== newKey && !slotArg) {
    console.error(`❌ ${varName} already has a key. Use --slot=N to overwrite that slot only, or pick an empty slot.`);
    process.exit(1);
  }
  envText = setEnvVar(envText, varName, newKey);
  if (!getEnvVar(envText, 'GROQ_API_KEY')) {
    envText = setEnvVar(envText, 'GROQ_API_KEY', newKey);
  }
  fs.writeFileSync(envPath, envText.endsWith('\n') ? envText : `${envText}\n`, 'utf8');
  process.env[varName] = newKey;
  console.log(`✅ Added key to ${varName} (other slots unchanged)`);
}

console.log('\n=== Groq direct ping ===');
const ping = await testGroq(newKey);
console.log(`✅ Groq OK — reply: ${ping}`);

console.log('\n=== Redis merge (all slots from .env, no deletes) ===');
const { syncGroqKeysFromEnv } = await import('./sync-groq-keys-from-env.mjs');
await syncGroqKeysFromEnv();

console.log('\n✅ PASS — key added/verified; no other keys removed');
