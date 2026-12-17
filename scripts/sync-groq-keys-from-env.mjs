/**
 * Merge ALL GROQ_KEY_1…5 + GROQ_API_KEY from .env → Redis.
 * Never deletes keys — only hset for slots that have a value in .env.
 */
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
dotenv.config({ path: path.join(root, '.env') });

function readEnvValue(name) {
  const envPath = path.join(root, '.env');
  const text = fs.readFileSync(envPath, 'utf8');
  const m = text.match(new RegExp(`^${name}=(.*)$`, 'm'));
  return m ? String(m[1]).trim() : (process.env[name] || '').trim();
}

export async function syncGroqKeysFromEnv() {
  const { saveAiKeys, getAiKeysSummary } = await import('../services/aiKeyManager.js');
  const updates = {};
  for (let i = 1; i <= 5; i += 1) {
    const name = `GROQ_KEY_${i}`;
    const v = readEnvValue(name) || process.env[name]?.trim();
    if (v) updates[name] = v;
  }
  const api = readEnvValue('GROQ_API_KEY') || process.env.GROQ_API_KEY?.trim();
  if (api) updates.GROQ_API_KEY = api;

  if (!Object.keys(updates).length) {
    console.warn('No Groq keys found in .env');
    return getAiKeysSummary().groq;
  }

  const saved = await saveAiKeys(updates);
  console.log(`✅ Redis merged ${saved} Groq slot(s) — no keys deleted`);
  console.log(JSON.stringify(getAiKeysSummary().groq, null, 2));
  return getAiKeysSummary().groq;
}

if (process.argv[1]?.includes('sync-groq-keys-from-env')) {
  await syncGroqKeysFromEnv();
}
