/**
 * ========================================================================================================
 * 🧑‍🏫 AI TUTOR CONTROLLER — CACHE-FIRST EXPLANATION ENGINE
 * ========================================================================================================
 * Author     : Nasim Bhay
 * Endpoint   : POST /api/v1/tutor/explain
 * Strategy   : MongoDB cache check → AI Cascade (if miss) → Save & Return
 * Cost Model : Cache hits = free. Daily free quota (see tutorExplainRateLimit) = no coin charge.
 *   After quota: 1 Silver, or 0.2 Gold if Silver is insufficient (deducted only on successful generation).
 * ========================================================================================================
 */

import Explanation from '../models/Explanation.js';
import User from '../models/User.js';
import SupportTicket from '../models/SupportTicket.js';
import { sendWhatsAppAdminAlert } from '../services/whatsappAlert.js';
import {
    initialSupportTicketPayload,
    SUPPORT_CUSTOMER_VISIBLE_EMAIL,
    SUPPORT_TICKET_SLA_DAYS,
} from '../utils/supportTicketConstants.js';
import AiProviderConfig from '../models/AiProviderConfig.js';
import { getAIExplanation } from '../services/AITutorManager.js';
import {
    reserveTutorAiSlot,
    releaseTutorAiSlot,
    reserveFreeTutorSlot,
    getFreeTutorRemaining,
} from '../services/tutorExplainRateLimit.js';
import { getRedisClient, REDIS_CONFIG } from '../config/redis.js';
import {
    JinnEconomyError,
    reserveTutorExplainPaidCharge,
    TUTOR_EXPLAIN_GOLD_FALLBACK,
    TUTOR_EXPLAIN_SILVER_COST,
} from '../services/jinnEconomyService.js';

/** L2 cache key for tutor explanations (must match report-explanation DEL). */
const tutorExplainRedisKey = (questionId) =>
    `${REDIS_CONFIG.KEY_PREFIX}cache:tutor:explain:${questionId}`;

function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function setTutorExplanationRedis(questionId, explanationText, generatedBy) {
    try {
        const redis = getRedisClient('high_frequency');
        if (!redis || redis.status !== 'ready') return;
        const payload = JSON.stringify({ explanationText, generatedBy });
        await redis.setex(tutorExplainRedisKey(questionId), REDIS_CONFIG.TTL.LONG, payload);
    } catch (e) {
        console.warn('[AITutor] Redis SET explain skipped:', e.message);
    }
}

async function delTutorExplanationRedis(questionId) {
    try {
        const redis = getRedisClient('high_frequency');
        if (!redis || redis.status !== 'ready') return;
        await redis.del(tutorExplainRedisKey(questionId));
    } catch (e) {
        console.warn('[AITutor] Redis DEL explain skipped:', e.message);
    }
}

/**
 * POST /api/v1/tutor/explain
 * Body: { questionId, questionText, correctOption, userOption }
 */
export const explainQuestion = async (req, res) => {
    const reqStart = Date.now();
    const { questionId, questionText, correctOption, userOption } = req.body;

    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('📥 [AITutor] POST /api/v1/tutor/explain');
    console.log(`   User       : ${req.user?._id || req.user?.id || 'unknown'}`);
    console.log(`   questionId : ${questionId}`);
    console.log(`   qText(80c) : ${String(questionText || '').slice(0, 80)}`);
    console.log(`   correct    : ${String(correctOption || '').slice(0, 60)}`);
    console.log(`   selected   : ${String(userOption   || '—').slice(0, 60)}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    // ── Input Validation ──────────────────────────────────────────────────
    if (!questionId || typeof questionId !== 'string' || !questionId.trim()) {
        console.warn('⚠️  [AITutor] Rejected — missing questionId');
        return res.status(400).json({ success: false, error: 'questionId is required.' });
    }
    // questionText soft-required: allow empty (AI will work with limited context)
    if (correctOption !== undefined && typeof correctOption !== 'string') {
        console.warn('⚠️  [AITutor] Rejected — correctOption wrong type');
        return res.status(400).json({ success: false, error: 'correctOption must be a string.' });
    }

    const safeQuestionId = questionId.trim().slice(0, 256);

    try {
        // ── Step 1: MongoDB Cache Lookup (O(1) index hit) ─────────────────
        console.log(`🔎 [AITutor] Checking MongoDB cache for: ${safeQuestionId}`);
        const cached = await Explanation.findOne({ questionId: safeQuestionId }).lean();

        if (cached) {
            const ms = Date.now() - reqStart;
            const fromCache = cached.generatedBy ?? 'Unknown';
            console.log(`✅ [AITutor] Cache HIT ✦ served in ${ms}ms ✦ generatedBy: ${fromCache}`);
            await setTutorExplanationRedis(safeQuestionId, cached.explanationText, fromCache);
            const freeExplainRemaining = await getFreeTutorRemaining(String(req.user.id));
            return res.json({
                success:            true,
                explanation:        cached.explanationText,
                generatedBy:        fromCache,
                cached:             true,
                freeExplainRemaining,
            });
        }

        console.log(`💨 [AITutor] Cache MISS — escalating to AI cascade...`);

        const payerId = req.user.id;

        // Check free daily quota first (10 per day by default, no silver required)
        const freeSlot = await reserveFreeTutorSlot(String(payerId));
        const usingFreeSlot = freeSlot.free;

        if (!usingFreeSlot) {
            const payerPreview = await User.findById(payerId)
                .select('silverBalance goldBalance')
                .lean();
            const silverPreview = Number(payerPreview?.silverBalance ?? 0);
            const goldPreview = Number(payerPreview?.goldBalance ?? 0);
            const canPay =
                silverPreview >= TUTOR_EXPLAIN_SILVER_COST ||
                goldPreview + Number.EPSILON >= TUTOR_EXPLAIN_GOLD_FALLBACK;
            if (!canPay) {
                console.warn(`⚠️  [AITutor] 402 — insufficient silver/gold for user ${payerId}`);
                return res.status(402).json({
                    success:             false,
                    errorType:           'INSUFFICIENT_SILVER',
                    freeExplainRemaining: 0,
                    message:
                        'You need at least 1 Silver or 0.2 Gold for an AI explanation. Watch a reward ad to earn Silver, or try again tomorrow.',
                });
            }
        } else {
            console.log(`🎁 [AITutor] Free slot used — remaining today: ${freeSlot.remaining}`);
        }

        const slot = await reserveTutorAiSlot(String(payerId));
        if (!slot.ok) {
            console.warn(`⚠️  [AITutor] 429 — daily AI tutor limit for user ${payerId}`);
            return res.status(429).json({
                success:             false,
                errorType:           'TUTOR_AI_DAILY_LIMIT',
                limit:               slot.limit,
                freeExplainRemaining: 0,
                message: `You can open up to ${slot.limit} new AI explanations per day (Asia/Kolkata calendar). Cached explanations stay free.`,
            });
        }

        // ── Step 2: AI Cascade — Groq → Gemini → OpenRouter → SambaNova (DB order + keys) ──
        let explanationText;
        let generatedBy;
        try {
            ({ explanationText, generatedBy } = await getAIExplanation({
                questionText: (questionText || '').trim(),
                correctOption: (correctOption || 'the correct option').trim(),
                userOption: (userOption || 'nothing (student skipped this question)').trim(),
                userId: payerId,
            }));
        } catch (aiErr) {
            await releaseTutorAiSlot(String(payerId));
            throw aiErr;
        }

        let paidCharge = null;
        if (!usingFreeSlot) {
            try {
                paidCharge = await reserveTutorExplainPaidCharge(
                    String(payerId),
                    'tutor_explain',
                    'AI tutor explanation'
                );
            } catch (chargeErr) {
                if (chargeErr instanceof JinnEconomyError) {
                    await releaseTutorAiSlot(String(payerId));
                    console.warn(`⚠️  [AITutor] wallet charge failed for user ${payerId}`);
                    return res.status(chargeErr.statusCode || 402).json({
                        success:             false,
                        message:             chargeErr.message || 'Insufficient coins',
                        errorType:           'INSUFFICIENT_SILVER',
                        freeExplainRemaining: 0,
                    });
                }
                await releaseTutorAiSlot(String(payerId));
                throw chargeErr;
            }
        }

        // ── Step 3: Persist to MongoDB for future zero-cost lookups ───────
        console.log(`💾 [AITutor] Saving to MongoDB — generatedBy: ${generatedBy}`);
        await Explanation.findOneAndUpdate(
            { questionId: safeQuestionId },
            {
                $setOnInsert: {
                    questionId:      safeQuestionId,
                    explanationText,
                    generatedBy,
                },
            },
            { upsert: true, new: false }
        );

        await setTutorExplanationRedis(safeQuestionId, explanationText, generatedBy);

        const totalMs = Date.now() - reqStart;
        const chargeInfo = usingFreeSlot
            ? `free (${freeSlot.remaining} left today)`
            : paidCharge
              ? `${paidCharge.chargeType}→${paidCharge.chargeType === 'gold' ? paidCharge.wallet.gold : paidCharge.wallet.silver}`
              : 'n/a';
        console.log(`🎉 [AITutor] Done ✦ total: ${totalMs}ms ✦ generatedBy: ${generatedBy} ✦ text: ${explanationText.length}c ✦ ${chargeInfo}`);
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

        const responseBody = {
            success:             true,
            explanation:         explanationText,
            generatedBy,
            cached:              false,
            freeExplainRemaining: freeSlot.remaining,
        };
        if (paidCharge?.chargeType === 'silver' && paidCharge.wallet) {
            responseBody.newSilverBalance = paidCharge.wallet.silver;
        }
        if (paidCharge?.chargeType === 'gold' && paidCharge.wallet) {
            responseBody.newGoldBalance = paidCharge.wallet.gold;
        }

        return res.status(201).json(responseBody);

    } catch (err) {
        const totalMs = Date.now() - reqStart;
        console.error(`❌ [AITutor] FAILED after ${totalMs}ms —`, err.message);
        if (err.response) {
            console.error('   HTTP Status :', err.response.status);
            console.error('   Response    :', JSON.stringify(err.response.data || {}).slice(0, 400));
        }
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
        return res.status(503).json({
            success: false,
            error:   err.message || 'AI Tutor is temporarily unavailable. Please try again.',
        });
    }
};

/**
 * POST /api/v1/tutor/report-explanation
 * Body: { questionId }
 * Clears Mongo + Redis cache; increments AiProviderConfig.reportCount for the provider that generated the text.
 */
export const reportExplanation = async (req, res) => {
    const { questionId } = req.body;

    if (!questionId || typeof questionId !== 'string' || !questionId.trim()) {
        return res.status(400).json({ success: false, error: 'questionId is required.' });
    }

    const safeQuestionId = questionId.trim().slice(0, 256);

    try {
        const doc = await Explanation.findOne({ questionId: safeQuestionId }).lean();
        let generatedBy = doc?.generatedBy ?? null;

        let redisHad = false;
        try {
            const redis = getRedisClient('high_frequency');
            if (redis && redis.status === 'ready') {
                const raw = await redis.get(tutorExplainRedisKey(safeQuestionId));
                if (raw) {
                    redisHad = true;
                    if (!generatedBy) {
                        try {
                            const parsed = JSON.parse(raw);
                            if (parsed && typeof parsed.generatedBy === 'string') {
                                generatedBy = parsed.generatedBy;
                            }
                        } catch {
                            /* ignore */
                        }
                    }
                }
            }
        } catch (e) {
            console.warn('[AITutor] report Redis read skipped:', e.message);
        }

        if (!doc && !redisHad) {
            return res.status(404).json({
                success: false,
                error:   'No cached explanation for this question.',
            });
        }

        const providerLabel = String(generatedBy || '').trim();
        if (providerLabel && !/^unknown$/i.test(providerLabel)) {
            await AiProviderConfig.updateOne(
                { providerName: new RegExp(`^${escapeRegex(providerLabel)}$`, 'i') },
                { $inc: { reportCount: 1 } }
            );
        }

        if (doc) {
            await Explanation.deleteOne({ questionId: safeQuestionId });
        }
        await delTutorExplanationRedis(safeQuestionId);

        console.log(`🚩 [AITutor] Report ✦ questionId=${safeQuestionId} ✦ provider=${providerLabel || 'n/a'} ✦ mongo=${Boolean(doc)} ✦ redis=${redisHad}`);

        return res.json({
            success: true,
            message: 'Reported successfully. Cache cleared.',
        });
    } catch (err) {
        console.error('[AITutor] report-explanation failed:', err.message);
        return res.status(500).json({
            success: false,
            error:   err.message || 'Could not process report.',
        });
    }
};

/**
 * POST /api/v1/tutor/raise-support-ticket
 * When AI Tutor cannot help (or user reports failure), create a support ticket for staff.
 * Body: { userMessage: string, questionContext?: string }
 */
export const raiseSupportTicket = async (req, res) => {
    const { userMessage, questionContext } = req.body || {};
    const uid = req.user?._id || req.user?.id;
    if (!uid) {
        return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const msg = String(userMessage || '').trim();
    if (msg.length < 8) {
        return res.status(400).json({
            success: false,
            error: 'Please describe the issue in at least 8 characters.',
        });
    }
    if (msg.length > 4000) {
        return res.status(400).json({ success: false, error: 'Message is too long.' });
    }

    const ctx = String(questionContext || '').trim().slice(0, 2000);
    const combined = ctx ? `[AI Tutor]\nContext: ${ctx}\n\nUser: ${msg}` : `[AI Tutor]\n${msg}`;

    try {
        const since = new Date(Date.now() - 15 * 60 * 1000);
        const recent = await SupportTicket.countDocuments({
            userId: uid,
            source: 'ai_tutor',
            createdAt: { $gte: since },
        });
        if (recent >= 5) {
            return res.status(429).json({
                success: false,
                error: 'Too many tickets in a short time. Please wait and try again.',
            });
        }

        await SupportTicket.create(
            initialSupportTicketPayload({
                userId: uid,
                userMessage: combined.slice(0, 8000),
                source: 'ai_tutor',
            })
        );

        const u = await User.findById(uid).select('name phone').lean();
        sendWhatsAppAdminAlert(
            { name: u?.name, phone: u?.phone },
            `[AI TUTOR TICKET]\n${combined.slice(0, 1200)}`
        ).catch(() => {});

        return res.status(201).json({
            success: true,
            message:
                `Support ticket created. Our team will review your issue — we aim to resolve within ${SUPPORT_TICKET_SLA_DAYS} days. You can email ${SUPPORT_CUSTOMER_VISIBLE_EMAIL} anytime.`,
        });
    } catch (err) {
        console.error('[AITutor] raise-support-ticket failed:', err?.message || err);
        return res.status(500).json({
            success: false,
            error: err.message || 'Could not create support ticket.',
        });
    }
};
