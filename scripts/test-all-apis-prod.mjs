/**
 * Production smoke: HTTP routes + AI key pools + tutor live call.
 * Run on server: node scripts/test-all-apis-prod.mjs
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '..', '.env') });

const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:5000';
const HDR = { 'x-app-version': '5.0.30' };

let pass = 0;
let fail = 0;

function ok(name, detail = '') {
    pass += 1;
    console.log(`  OK   ${name}${detail ? ` — ${detail}` : ''}`);
}

function bad(name, detail = '') {
    fail += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
}

async function httpCheck(name, path, { method = 'GET', expect = /200/, body } = {}) {
    try {
        const t0 = Date.now();
        const res = await fetch(`${BASE}${path}`, {
            method,
            headers: body ? { ...HDR, 'Content-Type': 'application/json' } : HDR,
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(25000),
        });
        const ms = Date.now() - t0;
        const code = res.status;
        if (expect instanceof RegExp ? expect.test(String(code)) : code === expect) {
            ok(name, `HTTP ${code} (${ms}ms)`);
            return res;
        }
        bad(name, `HTTP ${code} expected ${expect} (${ms}ms)`);
    } catch (e) {
        bad(name, e?.message || String(e));
    }
    return null;
}

console.log('=== API + KEY TEST ===');
console.log(`Base: ${BASE}\n`);

await httpCheck('health', '/api/health');
await httpCheck('bootstrap', '/api/v1/system/bootstrap');
await httpCheck('study-journey config', '/api/v1/study-journey/config');
await httpCheck('tutor explain (auth required)', '/api/v1/tutor/explain', {
    method: 'POST',
    expect: /401/,
    body: {},
});
await httpCheck('KBC daily-bank GK', '/api/v1/kbc/daily-bank?mode=gk');
await httpCheck('KBC daily-rank status', '/api/v1/kbc/daily-rank/status?mode=gk', { expect: /401/ });
await httpCheck('wallet (auth required)', '/api/v1/wallet/status', { expect: /401/ });

console.log('\n=== AI KEY POOLS ===');
const {
    collectEnvKeys,
    collectTextGeminiKeys,
    getGeminiImageOnlyKeys,
} = await import('../services/ApiKeyRotator.js');
const { getGeminiImageKey } = await import('../services/pushAiUsageTracker.js');

const groqN = collectEnvKeys('GROQ_KEY').length;
const orN = collectEnvKeys('OPENROUTER_KEY').length;
const snN = collectEnvKeys('SAMBANOVA_KEY').length;
const gemTextN = collectTextGeminiKeys().length;
const gemImgN = getGeminiImageOnlyKeys().length;
const overlap = collectTextGeminiKeys().filter((k) => getGeminiImageOnlyKeys().includes(k));

if (groqN > 0) ok('Groq keys', `${groqN} slot(s)`);
else bad('Groq keys', 'none configured');
if (orN > 0) ok('OpenRouter keys', `${orN} slot(s)`);
else bad('OpenRouter keys', 'none configured');
if (snN > 0) ok('SambaNova keys', `${snN} slot(s)`);
else bad('SambaNova keys', 'none configured');
if (gemTextN > 0) ok('Gemini text pool', `${gemTextN} slot(s)`);
else bad('Gemini text pool', 'none (tutor falls back to Groq/OR/SN)');
if (gemImgN > 0) ok('Gemini image-only key', getGeminiImageKey() ? 'configured' : 'missing');
else bad('Gemini image-only key', 'not set');
if (overlap.length === 0) ok('Paid key isolation', 'no overlap with text pool');
else bad('Paid key isolation', `${overlap.length} key(s) leaked into text pool`);

console.log('\n=== AI CASCADE (Mongo) ===');
try {
    const AiProviderConfig = (await import('../models/AiProviderConfig.js')).default;
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });
    const rows = await AiProviderConfig.find({ isActive: true }).sort({ order: 1 }).lean();
    if (rows.length) {
        ok('AiProviderConfig', rows.map((r) => r.providerName).join(' → '));
    } else {
        bad('AiProviderConfig', 'no active providers');
    }

    console.log('\n=== TUTOR LIVE (Groq fast path) ===');
    const t0 = Date.now();
    const { getAIExplanation } = await import('../services/AITutorManager.js');
    const out = await getAIExplanation({
        questionText: 'Capital of India?',
        correctOption: 'New Delhi',
        userOption: 'Mumbai',
        userId: null,
    });
    const ms = Date.now() - t0;
    if (out?.explanationText?.length > 20 && out?.generatedBy) {
        ok('getAIExplanation', `${out.generatedBy} in ${ms}ms, ${out.explanationText.length} chars`);
    } else {
        bad('getAIExplanation', 'empty or too short');
    }
    await mongoose.disconnect().catch(() => {});
} catch (e) {
    bad('Mongo / tutor live', e?.message || String(e));
}

console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
process.exit(fail > 0 ? 1 : 0);
