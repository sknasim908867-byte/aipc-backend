/**
 * ========================================================================================================
 * 🧑‍🏫 AI TUTOR CONTROLLER — CACHE-FIRST EXPLANATION ENGINE
 * ========================================================================================================
 * Author     : Nasim Bhay
 * Endpoint   : POST /api/v1/tutor/explain
 * Strategy   : MongoDB cache check → AI Cascade (if miss) → Save & Return
 * Cost Model : Cache hits = free. Daily free quota (see tutorExplainRateLimit) = no coin charge.
 *   After quota: 2 Silver (configurable), or 0.2 Gold if Silver is insufficient (deducted only on successful generation).
 * ========================================================================================================
 */

import Explanation from '../models/Explanation.js';
import Result from '../models/resultModel.js';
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
    releaseFreeTutorSlot,
    getFreeTutorRemaining,
} from '../services/tutorExplainRateLimit.js';
import { getRedisClient, REDIS_CONFIG } from '../config/redis.js';
import {
    JinnEconomyError,
    reserveTutorExplainPaidCharge,
    TUTOR_EXPLAIN_GOLD_FALLBACK,
} from '../services/jinnEconomyService.js';
import {
    computeTutorContentFingerprint,
    delSemanticTutorCached,
    getSemanticTutorCached,
    setSemanticTutorCached,
} from '../services/tutorSemanticCache.js';
import { getTutorEconomyConfig } from '../services/systemTutorConfig.js';
import {
    getTodayPersonaLabel,
    normalizeTutorReplyLanguage,
    detectTutorReplyLanguageFromText,
} from '../utils/tutorPersona.js';
import { resolveStudentFirstName, personalizeTutorExplanation } from '../utils/tutorStudentName.js';
import { isTutorGibberish } from '../utils/tutorMcqContext.js';
import { getLanguageSilverMultiplier } from '../utils/tokenUtils.js';
import { resolveTutorMcqFields } from '../utils/tutorMcqContext.js';

/** L2 cache key for tutor explanations (must match report-explanation DEL). */
const tutorExplainRedisKey = (questionId) =>
    `${REDIS_CONFIG.KEY_PREFIX}cache:tutor:explain:${questionId}`;

/** One-shot skip cache after user reports a bad explanation (1h TTL). */
const tutorReportBustRedisKey = (questionId) =>
    `${REDIS_CONFIG.KEY_PREFIX}cache:tutor:report-bust:${questionId}`;

async function consumeTutorReportBust(questionId) {
    try {
        const redis = getRedisClient('high_frequency');
        if (!redis || redis.status !== 'ready') return false;
        const key = tutorReportBustRedisKey(questionId);
        const v = await redis.get(key);
        if (!v) return false;
        await redis.del(key);
        return true;
    } catch {
        return false;
    }
}

async function setTutorReportBust(questionId) {
    try {
        const redis = getRedisClient('high_frequency');
        if (!redis || redis.status !== 'ready') return;
        await redis.setex(tutorReportBustRedisKey(questionId), 3600, '1');
    } catch (e) {
        console.warn('[AITutor] report-bust SET skipped:', e.message);
    }
}

function resolveReportContentFingerprint(reqBody, doc, redisParsed, l1Payload) {
    const explicit = String(reqBody?.contentFingerprint || '').trim();
    if (explicit) return explicit;

    const fromStore =
        doc?.contentFingerprint ||
        redisParsed?.contentFingerprint ||
        l1Payload?.contentFingerprint;
    if (fromStore) return fromStore;

    const mcqResolved = resolveTutorMcqFields({
        options: reqBody?.options,
        correctOption: reqBody?.correctOption,
        userOption: reqBody?.userOption,
        correctOptionId: reqBody?.correctOptionId,
        selectedOptionId: reqBody?.selectedOptionId,
    });
    const qText = String(reqBody?.questionText ?? '').trim();
    const cOpt = mcqResolved.correctOption.trim();
    const uOpt = (reqBody?.userOption || mcqResolved.userOption || '').trim();
    const lang = normalizeTutorReplyLanguage(reqBody?.replyLanguage);
    const opts = mcqResolved.options;

    if (!qText && !cOpt && !uOpt && !opts.length) return null;

    return computeTutorContentFingerprint(qText, cOpt, uOpt, lang, opts);
}

function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function setTutorExplanationRedis(questionId, explanationText, generatedBy, contentFingerprint = null) {
    try {
        const redis = getRedisClient('high_frequency');
        if (!redis || redis.status !== 'ready') return;
        const payload = JSON.stringify({
            explanationText,
            generatedBy,
            ...(contentFingerprint ? { contentFingerprint } : {}),
        });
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

/** In-process L1 — repeat taps on same questionId (~0ms). */
const tutorExplainL1 = new Map();
const TUTOR_L1_MAX = 600;
const TUTOR_L1_TTL_MS = 45 * 60 * 1000;

function tutorL1Get(questionId) {
    const row = tutorExplainL1.get(questionId);
    if (!row) return null;
    if (Date.now() > row.expiresAt) {
        tutorExplainL1.delete(questionId);
        return null;
    }
    return row.payload;
}

function tutorL1Set(questionId, payload) {
    if (tutorExplainL1.size >= TUTOR_L1_MAX) {
        const oldest = tutorExplainL1.keys().next().value;
        if (oldest) tutorExplainL1.delete(oldest);
    }
    tutorExplainL1.set(questionId, { payload, expiresAt: Date.now() + TUTOR_L1_TTL_MS });
}

function tutorL1Delete(questionId) {
    tutorExplainL1.delete(questionId);
}

async function getTutorExplanationRedis(questionId) {
    try {
        const redis = getRedisClient('high_frequency');
        if (!redis || redis.status !== 'ready') return null;
        const raw = await redis.get(tutorExplainRedisKey(questionId));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed?.explanationText) return null;
        return parsed;
    } catch {
        return null;
    }
}

function isReadableCachedExplanation(text) {
    return Boolean(text) && !isTutorGibberish(text) && String(text).trim().length >= 12;
}

async function buildFreeExplainRemaining(eligibleForFreeQuota, userId) {
    return eligibleForFreeQuota ? getFreeTutorRemaining(String(userId)) : 0;
}

async function respondCachedExplanation(
    res,
    req,
    reqStart,
    {
        safeQuestionId,
        contentFingerprint,
        explanationText,
        generatedBy,
        isExamMode,
        cacheLabel,
        studentFirstName,
    },
) {
    const ms = Date.now() - reqStart;
    const fromCache = generatedBy ?? 'Unknown';
    const personalized = personalizeTutorExplanation(explanationText, studentFirstName);
    console.log(`✅ [AITutor] ${cacheLabel} HIT ✦ served in ${ms}ms ✦ generatedBy: ${fromCache}`);
    tutorL1Set(safeQuestionId, { explanationText, generatedBy: fromCache, contentFingerprint });
    await setTutorExplanationRedis(safeQuestionId, explanationText, fromCache, contentFingerprint);
    setSemanticTutorCached(contentFingerprint, explanationText, fromCache).catch(() => {});
    const freeExplainRemaining = await buildFreeExplainRemaining(!isExamMode, req.user.id);
    return res.json({
        success: true,
        explanation: personalized,
        generatedBy: fromCache,
        cached: true,
        freeExplainRemaining,
    });
}

async function invalidateStaleTutorCache(questionId, staleFingerprint = null) {
    tutorL1Delete(questionId);
    await Explanation.deleteOne({ questionId }).catch(() => {});
    await delTutorExplanationRedis(questionId);
    if (staleFingerprint) {
        await delSemanticTutorCached(staleFingerprint);
    }
}

function cacheFingerprintMatches(cachedDoc, expectedFingerprint) {
    if (!cachedDoc?.contentFingerprint) return true;
    return cachedDoc.contentFingerprint === expectedFingerprint;
}

/**
 * POST /api/v1/tutor/explain
 * Body: { questionId, questionText, correctOption, userOption }
 */
export const explainQuestion = async (req, res) => {
    const reqStart = Date.now();
    const {
        questionId, questionText, correctOption, userOption,
        options: rawOptions, correctOptionId, selectedOptionId,
        detailLevel, replyLanguage,
        examMode,   // boolean — true when called from exam result / analytics screen
        onboardingDiagnosticFree,
        resultId: onboardingResultId,
        forceRegenerate,
        studentName,
        targetExam: rawTargetExam,
        subject: rawSubject,
    } = req.body;
    const targetExam = String(
        rawTargetExam || req.user?.targetExams?.[0] || req.user?.profile?.targetExam || ''
    ).replace(/^others:\s*/i, '').trim().slice(0, 120);
    const subject = String(rawSubject || '').trim().slice(0, 80);
    // examMode: no free quota + 2× silver surcharge (exam review is a premium feature)
    const isExamMode = examMode === true || examMode === 'true';
    const skipCache = forceRegenerate === true || forceRegenerate === 'true';
    const studentFirstName = resolveStudentFirstName(req.user, studentName);

    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`📥 [AITutor] POST /api/v1/tutor/explain  [Today: ${getTodayPersonaLabel()}]${isExamMode ? '  [EXAM MODE — no free, 2× charge]' : ''}`);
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

    const qTextTrim = String(questionText ?? '').trim();
    let safeReplyLanguage = normalizeTutorReplyLanguage(replyLanguage);

    const mcqResolved = resolveTutorMcqFields({
        options: rawOptions,
        correctOption,
        userOption,
        correctOptionId,
        selectedOptionId,
    });
    const cOptTrim = mcqResolved.correctOption.trim();
    const uOptTrim = (userOption || mcqResolved.userOption || '').trim();
    const tutorOptions = mcqResolved.options;

    if (!safeReplyLanguage && (qTextTrim || tutorOptions.length)) {
        const detectSrc = [
            qTextTrim,
            cOptTrim,
            uOptTrim,
            ...tutorOptions.map((o) => o.text),
        ].filter(Boolean).join('\n');
        const detected = detectTutorReplyLanguageFromText(detectSrc);
        if (detected) {
            safeReplyLanguage = detected;
            console.log(`🌐 [AITutor] Auto-detected reply language: ${detected}`);
        }
    }

    // Free-chat screen sends synthetic IDs and no MCQ options
    const isFreechat = safeQuestionId.startsWith('freechat-') || (!cOptTrim && !uOptTrim && !!qTextTrim);
    const noAnswer   = !uOptTrim || uOptTrim === 'nothing (student skipped this question)';

      // Language + options are part of the cache key — Bengali students must not receive English cached answers
    const contentFingerprint = computeTutorContentFingerprint(
        qTextTrim,
        cOptTrim,
        uOptTrim,
        safeReplyLanguage,
        tutorOptions,
    );

    const tutorDetailLevel =
        String(detailLevel || '').trim().toLowerCase() === 'deep' ? 'deep' : 'concise';

    try {
        const reportBusted = await consumeTutorReportBust(safeQuestionId);
        const effectiveSkipCache = skipCache || reportBusted;

        if (effectiveSkipCache) {
            const reason = skipCache ? 'forceRegenerate' : 'report-bust';
            console.log(`🔄 [AITutor] ${reason} — bypassing all caches for ${safeQuestionId}`);
            await invalidateStaleTutorCache(safeQuestionId, contentFingerprint);
        }

        // ── Step 1: L1 → Redis → Mongo → semantic (parallel where possible) ──
        const l1 = effectiveSkipCache ? null : tutorL1Get(safeQuestionId);
        if (
            l1
            && cacheFingerprintMatches(l1, contentFingerprint)
            && isReadableCachedExplanation(l1.explanationText)
        ) {
            return respondCachedExplanation(res, req, reqStart, {
                safeQuestionId,
                contentFingerprint,
                explanationText: l1.explanationText,
                generatedBy: l1.generatedBy,
                isExamMode,
                cacheLabel: 'L1',
                studentFirstName,
            });
        }

        console.log(`🔎 [AITutor] Checking caches for: ${safeQuestionId}`);
        const [redisCached, mongoCached, semanticCached] = effectiveSkipCache
            ? [null, null, null]
            : await Promise.all([
                getTutorExplanationRedis(safeQuestionId),
                Explanation.findOne({ questionId: safeQuestionId }).lean(),
                getSemanticTutorCached(contentFingerprint),
            ]);

        if (
            redisCached
            && cacheFingerprintMatches(redisCached, contentFingerprint)
            && isReadableCachedExplanation(redisCached.explanationText)
        ) {
            return respondCachedExplanation(res, req, reqStart, {
                safeQuestionId,
                contentFingerprint,
                explanationText: redisCached.explanationText,
                generatedBy: redisCached.generatedBy,
                isExamMode,
                cacheLabel: 'Redis',
                studentFirstName,
            });
        }

        if (
            mongoCached
            && (!cacheFingerprintMatches(mongoCached, contentFingerprint)
                || !isReadableCachedExplanation(mongoCached.explanationText))
        ) {
            const reason = !isReadableCachedExplanation(mongoCached?.explanationText)
                ? 'unreadable body'
                : 'fingerprint mismatch';
            console.warn(`⚠️  [AITutor] Stale Mongo cache for ${safeQuestionId} — ${reason}, regenerating`);
            await invalidateStaleTutorCache(safeQuestionId, mongoCached.contentFingerprint);
        } else if (mongoCached) {
            return respondCachedExplanation(res, req, reqStart, {
                safeQuestionId,
                contentFingerprint,
                explanationText: mongoCached.explanationText,
                generatedBy: mongoCached.generatedBy,
                isExamMode,
                cacheLabel: 'MongoDB',
                studentFirstName,
            });
        }

        if (
            semanticCached
            && !isReadableCachedExplanation(semanticCached.explanationText)
        ) {
            await delSemanticTutorCached(contentFingerprint);
            console.warn(`⚠️  [AITutor] Semantic cache purged (unreadable) ${contentFingerprint.slice(0, 12)}…`);
        } else if (semanticCached) {
            await Explanation.findOneAndUpdate(
                { questionId: safeQuestionId },
                {
                    $setOnInsert: {
                        questionId: safeQuestionId,
                        explanationText: semanticCached.explanationText,
                        generatedBy: semanticCached.generatedBy,
                        contentFingerprint,
                    },
                },
                { upsert: true, new: false },
            );
            return respondCachedExplanation(res, req, reqStart, {
                safeQuestionId,
                contentFingerprint,
                explanationText: semanticCached.explanationText,
                generatedBy: semanticCached.generatedBy,
                isExamMode,
                cacheLabel: 'Semantic Redis',
                studentFirstName,
            });
        }

        console.log(`💨 [AITutor] Cache MISS — escalating to AI cascade...`);

        const payerId = req.user.id;

        const tutorEco = await getTutorEconomyConfig();
        const silverCostBase = tutorEco.tutorSilverCostPerQuestion;

        // Non-English scripts require 2× more API tokens → 2× silver cost
        const silverMultiplier  = getLanguageSilverMultiplier(safeReplyLanguage);
        // Exam result mode: additional 2× surcharge (premium review, no free tier)
        const examSurcharge       = isExamMode ? 2 : 1;
        const silverCostEffective = silverCostBase * silverMultiplier * examSurcharge;

        const surchargeLabel = [
            silverMultiplier > 1 ? `lang×${silverMultiplier}` : '',
            isExamMode            ? `exam×2`                  : '',
        ].filter(Boolean).join(', ');
        if (surchargeLabel) {
            console.log(`💱 [AITutor] Surcharge: ${surchargeLabel} → ${silverCostEffective} silver`);
        }

        // Non-exam AI Tutor (free-chat + practice MCQs) shares generous daily free quota
        // configured in SystemConfig (default 10/day); exam-mode always charges Silver.
        const freeSlot = !isExamMode
            ? await reserveFreeTutorSlot(String(payerId))
            : { free: false, remaining: 0 };
        let usingFreeSlot = freeSlot.free;

        if (!usingFreeSlot && onboardingResultId) {
            const diagResult = await Result.findOne({
                _id: String(onboardingResultId),
                studentId: String(payerId),
                'meta.isOnboardingDiagnostic': true,
            }).select('_id').lean();
            if (diagResult) {
                usingFreeSlot = true;
                console.log(`🎁 [AITutor] Onboarding diagnostic free explain — result ${onboardingResultId}`);
            }
        }

        if (!usingFreeSlot) {
            const modeLabel = isExamMode ? 'EXAM' : (isFreechat ? 'FREECHAT' : 'PRACTICE');
            console.log(`💰 [AITutor] ${modeLabel} — silver required: ${silverCostEffective} silver`);
        }

        if (!usingFreeSlot) {
            const payerPreview = await User.findById(payerId)
                .select('silverBalance goldBalance')
                .lean();
            const silverPreview = Number(payerPreview?.silverBalance ?? 0);
            const goldPreview = Number(payerPreview?.goldBalance ?? 0);
            const canPay =
                silverPreview >= silverCostEffective ||
                goldPreview + Number.EPSILON >= TUTOR_EXPLAIN_GOLD_FALLBACK;
            if (!canPay) {
                console.warn(`⚠️  [AITutor] 402 — insufficient silver/gold for user ${payerId}`);
                return res.status(402).json({
                    success:               false,
                    errorType:             'INSUFFICIENT_SILVER',
                    freeExplainRemaining:  0,
                    silverRequired:        silverCostEffective,
                    currentSilver:         silverPreview,
                    currentGold:           goldPreview,
                    languageSurcharge:     silverMultiplier > 1 ? silverMultiplier : undefined,
                    message: (() => {
                        const langNote = silverMultiplier > 1 ? ` (${safeReplyLanguage} = ×${silverMultiplier})` : '';
                        const earnGuide = 'Watch a Reward Ad (+10 Silver), claim Daily Check-in, or convert Gold → Silver in Wallet.';
                        if (isExamMode) {
                            return `You need ${silverCostEffective} Silver${langNote} for this exam explanation (you have ${silverPreview} Silver). ${earnGuide}`;
                        }
                        return `You've used today's free AI explanations. Next one costs ${silverCostEffective} Silver${langNote} (you have ${silverPreview} Silver). ${earnGuide} Or wait for tomorrow's free reset!`;
                    })(),
                });
            }
        } else {
            console.log(`🎁 [AITutor] Free slot used — remaining today: ${freeSlot.remaining}`);
        }

        const slot = await reserveTutorAiSlot(String(payerId));
        if (!slot.ok) {
            if (usingFreeSlot) await releaseFreeTutorSlot(String(payerId));
            console.warn(`⚠️  [AITutor] 429 — daily AI tutor limit for user ${payerId}`);
            return res.status(429).json({
                success:             false,
                errorType:           'TUTOR_AI_DAILY_LIMIT',
                limit:               slot.limit,
                freeExplainRemaining: 0,
                message: `You've reached today's maximum (${slot.limit}) AI explanations. No Silver was deducted — cached explanations stay free and your limit resets tomorrow.`,
            });
        }

        // ── Step 2: AI Cascade — Groq → Gemini → OpenRouter → SambaNova (DB order + keys) ──
        let explanationText;
        let generatedBy;
        try {
            ({ explanationText, generatedBy } = await getAIExplanation({
                questionText: qTextTrim,
                correctOption: isFreechat ? '' : cOptTrim,
                userOption: isFreechat ? '' : (uOptTrim || 'nothing (student skipped this question)'),
                options: isFreechat ? [] : tutorOptions,
                userId: payerId,
                detailLevel: tutorDetailLevel,
                replyLanguage: safeReplyLanguage,
                isFreechat,
                studentFirstName,
                targetExam,
                subject,
            }));
        } catch (aiErr) {
            await releaseTutorAiSlot(String(payerId));
            if (usingFreeSlot) await releaseFreeTutorSlot(String(payerId));
            throw aiErr;
        }

        let paidCharge = null;
        if (!usingFreeSlot) {
            try {
                const chargeDesc = silverMultiplier > 1
                    ? `AI tutor explanation (${safeReplyLanguage}, ×${silverMultiplier})`
                    : 'AI tutor explanation';
                paidCharge = await reserveTutorExplainPaidCharge(
                    String(payerId),
                    'tutor_explain',
                    chargeDesc,
                    { silverCostOverride: silverCostEffective }
                );
            } catch (chargeErr) {
                if (chargeErr instanceof JinnEconomyError) {
                    await releaseTutorAiSlot(String(payerId));
                    console.warn(`⚠️  [AITutor] wallet charge failed for user ${payerId}`);
                    return res.status(chargeErr.statusCode || 402).json({
                        success:             false,
                        silverRequired:      silverCostEffective,
                        message:             chargeErr.message || `You need ${silverCostEffective} Silver or ${TUTOR_EXPLAIN_GOLD_FALLBACK} Gold. Watch a Reward Ad (+10 Silver), claim Daily Check-in, or convert Gold → Silver in Wallet.`,
                        errorType:           'INSUFFICIENT_SILVER',
                        freeExplainRemaining: 0,
                    });
                }
                await releaseTutorAiSlot(String(payerId));
                throw chargeErr;
            }
        }

        if (isTutorGibberish(explanationText)) {
            await releaseTutorAiSlot(String(payerId));
            if (usingFreeSlot) await releaseFreeTutorSlot(String(payerId));
            console.error(`❌ [AITutor] Refusing gibberish LLM output for ${safeQuestionId}`);
            return res.status(503).json({
                success: false,
                error: 'AI Tutor returned unreadable text. Please tap Report if shown, then try again.',
            });
        }

        // Quality gate already applied inside getAIExplanation (prompt + gibberish filter).

        // ── Step 3: Persist to MongoDB for future zero-cost lookups ───────
        console.log(`💾 [AITutor] Saving to MongoDB — generatedBy: ${generatedBy}`);
        await Explanation.findOneAndUpdate(
            { questionId: safeQuestionId },
            {
                $set: {
                    explanationText,
                    generatedBy,
                    contentFingerprint,
                },
                $setOnInsert: { questionId: safeQuestionId },
            },
            { upsert: true, new: true },
        );

        await setSemanticTutorCached(contentFingerprint, explanationText, generatedBy);
        await setTutorExplanationRedis(safeQuestionId, explanationText, generatedBy, contentFingerprint);
        tutorL1Set(safeQuestionId, { explanationText, generatedBy, contentFingerprint });

        const totalMs = Date.now() - reqStart;
        const chargeInfo = usingFreeSlot
            ? `free (${freeSlot.remaining} left today)`
            : paidCharge
              ? `${paidCharge.chargeType}→${paidCharge.chargeType === 'gold' ? paidCharge.wallet.gold : paidCharge.wallet.silver}`
              : 'n/a';
        console.log(`🎉 [AITutor] Done ✦ total: ${totalMs}ms ✦ generatedBy: ${generatedBy} ✦ text: ${explanationText.length}c ✦ ${chargeInfo}`);
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

        const responseBody = {
            success:              true,
            explanation:          personalizeTutorExplanation(explanationText, studentFirstName),
            generatedBy,
            cached:               false,
            freeExplainRemaining: !isExamMode ? freeSlot.remaining : 0,
            ...(silverMultiplier > 1 && { languageSurcharge: silverMultiplier }),
            ...(isExamMode          && { examSurcharge: 2 }),
            ...(paidCharge?.chargeType === 'silver'
                ? { silverCharged: silverCostEffective }
                : paidCharge?.chargeType === 'gold'
                    ? { goldCharged: TUTOR_EXPLAIN_GOLD_FALLBACK }
                    : {}),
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
        const friendlyMsg =
            "AI Tutor is busy right now. Don't worry — no Silver or Gold was deducted and your free quota was not used. Please try again in a few seconds.";
        return res.status(503).json({
            success:   false,
            errorType: 'AI_UNAVAILABLE',
            message:   friendlyMsg,
            error:     friendlyMsg,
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

        let redisParsed = null;
        try {
            const redis = getRedisClient('high_frequency');
            if (redis && redis.status === 'ready') {
                const raw = await redis.get(tutorExplainRedisKey(safeQuestionId));
                if (raw) {
                    try {
                        redisParsed = JSON.parse(raw);
                        if (redisParsed && typeof redisParsed.generatedBy === 'string' && !generatedBy) {
                            generatedBy = redisParsed.generatedBy;
                        }
                    } catch {
                        /* ignore */
                    }
                }
            }
        } catch (e) {
            console.warn('[AITutor] report Redis read skipped:', e.message);
        }

        const l1Payload = tutorL1Get(safeQuestionId);
        const semanticFp = resolveReportContentFingerprint(req.body, doc, redisParsed, l1Payload);

        await invalidateStaleTutorCache(safeQuestionId, semanticFp);
        await setTutorReportBust(safeQuestionId);

        const providerLabel = String(generatedBy || '').trim();
        if (providerLabel && !/^unknown$/i.test(providerLabel)) {
            await AiProviderConfig.updateOne(
                { providerName: new RegExp(`^${escapeRegex(providerLabel)}$`, 'i') },
                { $inc: { reportCount: 1 } },
            );
        }

        console.log(
            `🚩 [AITutor] Report ✦ questionId=${safeQuestionId} ✦ provider=${providerLabel || 'n/a'} ✦ semanticFp=${semanticFp ? 'yes' : 'no'}`,
        );

        return res.json({
            success: true,
            message: 'Reported successfully. Cache cleared.',
            forceRegenerate: true,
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
