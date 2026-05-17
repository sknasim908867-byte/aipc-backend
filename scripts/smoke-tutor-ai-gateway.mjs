/**
 * Smoke tests for AI tutor resilience (ApiKeyRotator + optional live cascade).
 *
 *   node scripts/smoke-tutor-ai-gateway.mjs
 *
 * Live call (uses Mongo + real LLM keys from .env):
 *
 *   RUN_TUTOR_LIVE=1 node scripts/smoke-tutor-ai-gateway.mjs
 */

import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(__dirname, '..', '.env') });

import { tryKeys, ALL_KEYS_EXHAUSTED } from '../services/ApiKeyRotator.js';

async function runTryKeysSmokeTests() {
    let n = 0;
    const ok401 = await tryKeys(['a', 'b'], async (k) => {
        n += 1;
        if (k === 'a') {
            const e = new Error('unauthorized');
            e.response = { status: 401 };
            throw e;
        }
        return 'first-tier-recovered';
    });
    assert.equal(ok401, 'first-tier-recovered');
    assert.equal(n, 2);

    n = 0;
    const okNoStatus = await tryKeys(['x', 'y'], async (k) => {
        n += 1;
        if (k === 'x') throw new Error('Groq returned an empty response.');
        return 'second-key-ok';
    });
    assert.equal(okNoStatus, 'second-key-ok');
    assert.equal(n, 2);

    await assert.rejects(
        () =>
            tryKeys(['only'], async () => {
                const e = new Error('bad request');
                e.response = { status: 400 };
                throw e;
            }),
        (err) => err.response?.status === 400,
    );

    await assert.rejects(
        () =>
            tryKeys(['u', 'v'], async () => {
                const e = new Error('still 401');
                e.response = { status: 401 };
                throw e;
            }),
        (err) => err.code === ALL_KEYS_EXHAUSTED,
    );

    console.log('✅ ApiKeyRotator smoke tests passed.');
}

async function maybeLiveCascade() {
    if (process.env.RUN_TUTOR_LIVE !== '1') {
        console.log('ℹ️  Live cascade skipped (set RUN_TUTOR_LIVE=1 to call Mongo + LLMs).');
        return;
    }
    const uri = process.env.MONGO_URI?.trim();
    if (!uri) {
        console.warn('⚠️  RUN_TUTOR_LIVE=1 but MONGO_URI missing — skipping live cascade.');
        return;
    }

    await mongoose.connect(uri, { serverSelectionTimeoutMS: 15_000 });
    try {
        const { getAIExplanation } = await import('../services/AITutorManager.js');
        const out = await getAIExplanation({
            questionText: 'What is 2 + 2?',
            correctOption: '4',
            userOption: '3',
            userId: null,
        });
        assert.ok(out.explanationText?.length > 10, 'explanation too short');
        assert.ok(out.generatedBy, 'missing generatedBy');
        console.log('✅ Live getAIExplanation OK — provider:', out.generatedBy);
        console.log('   Preview:', String(out.explanationText).slice(0, 120).replace(/\s+/g, ' '), '…');
    } finally {
        await mongoose.disconnect().catch(() => {});
    }
}

await runTryKeysSmokeTests();
await maybeLiveCascade();
