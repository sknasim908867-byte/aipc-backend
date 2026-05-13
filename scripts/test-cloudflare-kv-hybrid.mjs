/**
 * Diagnostic: Cloudflare KV + Worker proxy used by sync-cron (not Titan HybridCache).
 *
 * Titan cache (config/cacheConfig.js) = L1 RAM + L2 Redis only — no KV read/write.
 *
 * Run from repo root or aipc-backend:
 *   node scripts/test-cloudflare-kv-hybrid.mjs
 *
 * Loads .env from cwd ../.env, ./.env, or ../../../aipc backend/.env
 */
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cand = [
  path.join(process.cwd(), '.env'),
  path.join(__dirname, '..', '.env'),
  path.join(__dirname, '..', '..', 'aipc backend', '.env'),
];
for (const p of cand) {
  if (fs.existsSync(p)) {
    dotenv.config({ path: p, override: false });
    break;
  }
}

function ok(label, detail) {
  console.log(`✅ ${label}${detail ? ` — ${detail}` : ''}`);
}
function fail(label, detail) {
  console.log(`❌ ${label}${detail ? ` — ${detail}` : ''}`);
}

async function fetchTimeout(url, opts = {}, ms = 12000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

async function cfRestNamespace() {
  const account = process.env.CF_ACCOUNT_ID?.trim();
  const ns = process.env.CF_NAMESPACE_ID?.trim();
  const token = process.env.CF_API_TOKEN?.trim();
  if (!account || !ns || !token) {
    fail('Cloudflare REST (namespace)', 'missing CF_ACCOUNT_ID / CF_NAMESPACE_ID / CF_API_TOKEN');
    return false;
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${ns}`;
  const res = await fetchTimeout(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.success === false) {
    const msg = j.errors?.[0]?.message || `${res.status} ${res.statusText}`;
    fail('Cloudflare REST (namespace)', msg);
    return false;
  }
  ok('Cloudflare REST (KV namespace)', j.result?.title || 'reachable');
  return true;
}

async function workerKvProxy() {
  const base = process.env.CLOUDFLARE_KV_URL?.trim()?.replace(/\/+$/, '');
  const token = process.env.CF_API_TOKEN?.trim();
  if (!base) {
    fail('KV Worker proxy', 'CLOUDFLARE_KV_URL not set');
    return false;
  }
  const tryUrl = `${base}/?list=true`;
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let res = await fetchTimeout(tryUrl, { headers }, 15000);
  let text = await res.text();
  if (!res.ok) {
    fail('KV Worker proxy', `GET ?list=true → HTTP ${res.status} ${text.slice(0, 120)}`);
    return false;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    ok('KV Worker proxy', 'GET ?list=true HTTP 200 (non-JSON body)');
    return true;
  }
  const n = Array.isArray(parsed.keys) ? parsed.keys.length : 0;
  ok('KV Worker proxy', `GET ?list=true → HTTP 200 (${n} keys in list)`);
  return true;
}

console.log('');
console.log('── Cloudflare KV / hybrid sanity check ──');
console.log('');

await cfRestNamespace();
await workerKvProxy();

console.log('');
console.log('── Notes ──');
console.log('• HybridCache in server uses config/cacheConfig.js (Redis + RAM), not KV.');
console.log('• sync-cron.js syncs KV ↔ Redis via CLOUDFLARE_KV_URL if that worker is up.');
console.log('');
