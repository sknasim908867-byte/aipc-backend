/**
 * End-to-end Creator AI Quota & Atomic Limit Enforcement Test.
 * Uses real MongoDB (cleans up its temp creator doc in finally).
 * Run: node scripts/test-creator-ai-limits.mjs
 */
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import Creator from '../models/Creator.js';
import { DEFAULT_CREATOR_LIMITS } from '../models/CreatorPlatformConfig.js';
import {
    buildCreatorQuotaSnapshot,
    reserveAiQuestionQuotaAtomic,
    settleAiQuestionQuota,
} from '../services/creatorPlatformService.js';

dotenv.config();

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI;
if (!MONGO_URI) {
    console.error('Missing MONGO_URI in .env');
    process.exit(1);
}

async function run() {
    await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 12000 });
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 9999)}`;
    let creator = null;

    try {
        // 1. Default limits sanity
        assert.equal(DEFAULT_CREATOR_LIMITS.dailyAiQuestionLimit, 40);
        assert.equal(DEFAULT_CREATOR_LIMITS.monthlyAiQuestionLimit, 400);
        assert.equal(DEFAULT_CREATOR_LIMITS.maxAiQuestionsPerRequest, 15);
        assert.equal(DEFAULT_CREATOR_LIMITS.dailyAiRequestLimit, 8);
        console.log('[PASS] 1. DEFAULT_CREATOR_LIMITS enforces daily/monthly/per-request/call caps');

        creator = await Creator.create({
            name: 'Limit Test Educator',
            email: `ai-limit-test-${suffix}@example.com`,
            password: 'TestPassword123!',
            channelName: 'AI Limit Test Coaching',
            creatorCode: `LIM${suffix.slice(-5)}`.toUpperCase(),
            orgType: 'coaching',
            approvalStatus: 'approved',
            limits: {
                dailyAiQuestionLimit: 20,
                monthlyAiQuestionLimit: 30,
                maxAiQuestionsPerRequest: 10,
                dailyAiRequestLimit: 3,
                canUseAiGenerator: true,
            },
        });

        const cfg = { defaultLimits: DEFAULT_CREATOR_LIMITS };

        // 2. Per-request cap blocks 11 when max is 10
        const overReq = await reserveAiQuestionQuotaAtomic(creator, cfg, 11, { cooldownMs: 0 });
        assert.equal(overReq.ok, false);
        assert.equal(overReq.status, 400);
        assert.equal(overReq.errorCode, 'AI_PER_REQUEST_LIMIT');
        console.log('[PASS] 2. Per-request cap blocks requests above maxAiQuestionsPerRequest');

        // 3. Atomic concurrency test: 5 parallel calls requesting 10 each against daily limit 20 -> EXACTLY 2 succeed!
        const concurrentResults = await Promise.all(
            Array.from({ length: 5 }, () =>
                reserveAiQuestionQuotaAtomic(creator, cfg, 10, { cooldownMs: 0 })
            )
        );
        const succeeded = concurrentResults.filter((r) => r.ok);
        const blocked = concurrentResults.filter((r) => !r.ok);
        assert.equal(succeeded.length, 2, `Expected exactly 2 concurrent reservations, got ${succeeded.length}`);
        assert.equal(blocked.length, 3, `Expected 3 concurrent requests blocked, got ${blocked.length}`);
        let fresh = await Creator.findById(creator._id).lean();
        let snap = buildCreatorQuotaSnapshot(fresh, cfg);
        assert.equal(snap.usage.aiQuestionsToday, 20);
        assert.equal(snap.usage.aiRequestsToday, 2);
        console.log('[PASS] 3. Atomic MongoDB reservation stops parallel tab bypass (2/5 succeeded, 20/20 used)');

        // 4. Partial generation refund (second call returned 6 of 10 -> refunds 4 Qs)
        await settleAiQuestionQuota(succeeded[1].reservation, 6, { refundRequest: false });
        fresh = await Creator.findById(creator._id).lean();
        snap = buildCreatorQuotaSnapshot(fresh, cfg);
        assert.equal(snap.usage.aiQuestionsToday, 16);
        assert.equal(snap.usage.aiQuestionsMonth, 16);
        assert.equal(snap.usage.aiRequestsToday, 2);
        assert.equal(snap.remaining.aiQuestionsToday, 4);
        console.log('[PASS] 4. Partial generation refunds unused question slots (16/20 used, 4 remaining)');

        // 5. Cooldown guard (8s)
        const tooSoon = await reserveAiQuestionQuotaAtomic(fresh, cfg, 2, { cooldownMs: 8000 });
        assert.equal(tooSoon.ok, false);
        assert.equal(tooSoon.status, 429);
        assert.equal(tooSoon.errorCode, 'AI_COOLDOWN');
        console.log('[PASS] 5. Cooldown blocks rapid spam calls within 8 seconds');

        // 6. Full refund on AI provider failure
        const third = await reserveAiQuestionQuotaAtomic(fresh, cfg, 4, { cooldownMs: 0 });
        assert.equal(third.ok, true);
        await settleAiQuestionQuota(third.reservation, 0, { refundRequest: true });
        fresh = await Creator.findById(creator._id).lean();
        snap = buildCreatorQuotaSnapshot(fresh, cfg);
        assert.equal(snap.usage.aiQuestionsToday, 16);
        assert.equal(snap.usage.aiRequestsToday, 2);
        console.log('[PASS] 6. Provider failure rolls back reserved questions and request count');

        // 7. Third real call exhausts dailyAiRequestLimit (3/3) -> 4th call blocked even with remaining Qs
        const thirdReal = await reserveAiQuestionQuotaAtomic(fresh, cfg, 1, { cooldownMs: 0 });
        assert.equal(thirdReal.ok, true);
        fresh = await Creator.findById(creator._id).lean();
        const fourth = await reserveAiQuestionQuotaAtomic(fresh, cfg, 1, { cooldownMs: 0 });
        assert.equal(fourth.ok, false);
        assert.equal(fourth.errorCode, 'AI_DAILY_REQUEST_LIMIT');
        console.log('[PASS] 7. Daily AI request call limit blocks further calls at 3/3');

        // 8. Disabled toggle blocks immediately (403)
        await Creator.updateOne({ _id: creator._id }, { $set: { 'limits.canUseAiGenerator': false } });
        fresh = await Creator.findById(creator._id).lean();
        const disabled = await reserveAiQuestionQuotaAtomic(fresh, cfg, 1, { cooldownMs: 0 });
        assert.equal(disabled.ok, false);
        assert.equal(disabled.status, 403);
        assert.equal(disabled.errorCode, 'AI_DISABLED');
        console.log('[PASS] 8. canUseAiGenerator=false blocks studio immediately with 403 AI_DISABLED');

        console.log('\nCREATOR AI LIMITS SUITE: ALL 8 CHECKS PASS');
    } finally {
        if (creator?._id) {
            await Creator.deleteOne({ _id: creator._id }).catch(() => {});
        }
        await mongoose.disconnect().catch(() => {});
        process.exit(process.exitCode || 0);
    }
}

run().catch((err) => {
    console.error('CREATOR AI LIMITS FAIL:', err);
    process.exitCode = 1;
    mongoose.disconnect().finally(() => process.exit(1));
});
