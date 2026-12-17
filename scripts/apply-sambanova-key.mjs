/**
 * Apply SambaNova API key to .env slot + Redis + smoke test.
 * Usage:
 *   node scripts/apply-sambanova-key.mjs 4 e917da98-329c-43ef-9e5e-5f2f80a588cf
 *   SAMBANOVA_SLOT=4 SAMBANOVA_KEY=... node scripts/apply-sambanova-key.mjs
 */
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sambaNovaDefaultModel } from '../config/aiConfig.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
dotenv.config({ path: path.join(root, '.env') });

const slot = parseInt(String(process.argv[2] || process.env.SAMBANOVA_SLOT || '4'), 10);
const newKey = (process.argv[3] || process.env.SAMBANOVA_KEY || '').trim();
const varName = `SAMBANOVA_KEY_${slot}`;

if (!Number.isFinite(slot) || slot < 1 || slot > 8) {
  console.error('Slot must be 1–8');
  process.exit(1);
}
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(newKey)) {
  console.error(`Usage: node scripts/apply-sambanova-key.mjs <slot 1-8> <uuid-key>`);
  process.exit(1);
}

function setEnvVar(text, name, value) {
  const line = `${name}=${value}`;
  const re = new RegExp(`^${name}=.*$`, 'm');
  if (re.test(text)) return text.replace(re, line);
  return `${text.trimEnd()}\n${line}\n`;
}

async function testSambaNova(key) {
  const model = process.env.SAMBANOVA_MCQ_MODEL || sambaNovaDefaultModel;
  const res = await fetch('https://api.sambanova.ai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      max_tokens: 5,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json().catch(() => ({}));
  const reply = body?.choices?.[0]?.message?.content?.trim();
  if (!res.ok) throw new Error(body?.error?.message || `HTTP ${res.status}`);
  return { reply: reply || 'OK', model };
}

// 1) Patch .env
const envPath = path.join(root, '.env');
let envText = fs.readFileSync(envPath, 'utf8').replace(/\r\n/g, '\n');
envText = setEnvVar(envText, varName, newKey);
fs.writeFileSync(envPath, envText.endsWith('\n') ? envText : `${envText}\n`, 'utf8');
process.env[varName] = newKey;
console.log(`✅ Updated .env — ${varName}`);

// 2) Direct ping
console.log('\n=== SambaNova direct ping ===');
const ping = await testSambaNova(newKey);
console.log(`✅ SambaNova OK (${ping.model}) — reply: ${ping.reply}`);

// 3) Redis
console.log('\n=== Redis apply ===');
const { saveAiKeys, getAiKeysSummary } = await import('../services/aiKeyManager.js');
const saved = await saveAiKeys({ [varName]: newKey });
console.log(`✅ Redis: ${saved} slot(s) updated`);
console.log('Summary:', JSON.stringify(getAiKeysSummary().sambanova, null, 2));

console.log('\n✅ PASS — SambaNova key applied');
process.exit(0);
