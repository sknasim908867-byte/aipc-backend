/**
 * Merge SAMBANOVA_KEY_1…5 + SAMBANOVA_API_KEY from .env → Redis (no deletes).
 */
import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
dotenv.config({ path: path.join(root, '.env') });

function readEnvValue(name) {
  const text = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const m = text.match(new RegExp(`^${name}=(.*)$`, 'm'));
  return m ? String(m[1]).trim() : (process.env[name] || '').trim();
}

export async function syncSambaNovaKeysFromEnv() {
  const { saveAiKeys, getAiKeysSummary } = await import('../services/aiKeyManager.js');
  const updates = {};
  for (let i = 1; i <= 5; i += 1) {
    const name = `SAMBANOVA_KEY_${i}`;
    const v = readEnvValue(name) || process.env[name]?.trim();
    if (v) updates[name] = v;
  }
  const api = readEnvValue('SAMBANOVA_API_KEY') || process.env.SAMBANOVA_API_KEY?.trim();
  if (api) updates.SAMBANOVA_API_KEY = api;
  const saved = await saveAiKeys(updates);
  console.log(`✅ Redis merged ${saved} SambaNova slot(s) — no keys deleted`);
  console.log(JSON.stringify(getAiKeysSummary().sambanova, null, 2));
}

if (process.argv[1]?.includes('sync-sambanova-keys-from-env')) {
  await syncSambaNovaKeysFromEnv();
}
