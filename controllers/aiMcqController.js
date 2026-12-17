/**
 * POST /api/v1/ai/generate-mcq — PDF text → MCQ bank (wallet + daily free quota).
 * GET  /api/v1/ai/mcq-quote?q=n — server-side silver cost for today.
 */

import crypto from 'node:crypto';
import mongoose from 'mongoose';
import moment from 'moment-timezone';
import User from '../models/User.js';
import { generateMcqsFromText, truncateMcqSourceText, AI_MCQ_MAX_INPUT_CHARS } from '../services/aiGenerationService.js';
import { cacheWallet } from '../services/activityTracker.js';
import { getSupportChatResponse } from '../services/aipcGuideService.js';
import {
    JinnEconomyError,
    computeAiMcqSilverCostForUsage as computeJinnAiMcqSilverCostForUsage,
    computeMaxAffordableAiMcqQuestions,
    isAiMcqFreeForAll,
    reserveAiMcqGeneration,
    refundAiMcqGeneration,
} from '../services/jinnEconomyService.js';
import {
    getExamIntelligence,
    buildSharpMcqContextText,
    normalizeDifficultyDistribution,
    resolveWizardOutputLanguage,
} from '../services/examIntelligenceService.js';
import { runPredictiveMcqPipeline, shouldUsePhasedMcqGeneration, MCQ_BATCHES_PER_PHASE } from '../services/predictiveMcqPipeline.js';
import {
    saveMcqGenerationCheckpoint,
    loadMcqGenerationCheckpoint,
    clearMcqGenerationCheckpoint,
    isRecoverableCheckpoint,
    getMinRecoverableQuestionCount,
    AI_MCQ_MIN_RECOVERABLE,
    checkpointWizardMatches,
} from '../services/aiMcqCheckpointService.js';
import { ONBOARDING_DIAGNOSTIC_QUESTION_COUNT } from '../constants/onboardingDiagnostic.js';
import { AI_MCQ_MIN_QUESTIONS, AI_MCQ_MAX_QUESTIONS, clampAiMcqQuestionCount } from '../constants/aiMcqLimits.js';
import { buildOnboardingFallbackQuestions } from '../services/onboardingDiagnosticFallback.js';
import {
    generateOnboardingDiagnosticPhase1,
    generateOnboardingDiagnosticPhase2,
    generateOnboardingDiagnosticPhase3,
    generateOnboardingDiagnosticQuestions,
    topUpOnboardingDiagnosticQuestions,
    topUpOnboardingDiagnosticToFullCount,
} from '../services/onboardingDiagnosticService.js';
import { buildShuffledMcqOptions } from '../services/mcqOptionShuffle.js';
import { logAiMcqGenerationSafe } from '../services/aiMcqUsageLogger.js';
import {
    AI_JOB_NAMES,
    enqueueAiJob,
    isAiJobQueueEnabled,
} from '../queues/aiJobQueue.js';

function logOnboardingAiDebug(tag, meta = {}) {
    console.log('[onboarding-ai]', tag, JSON.stringify({
        ...meta,
        rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
        at: new Date().toISOString(),
    }));
}

function logMcqGenerationEvent(userId, wizardForPipeline, payload, meta = {}) {
    const qr = payload?.qualityReport || meta.qualityMeta || {};
    logAiMcqGenerationSafe({
        userId,
        targetExam: wizardForPipeline?.targetExam || meta.targetExam || '',
        subject: wizardForPipeline?.subject || '',
        outputLanguage: wizardForPipeline?.outputLanguage || 'English',
        requestedQuestions: payload?.requestedQuestions ?? meta.requestedQuestions ?? 0,
        deliveredQuestions: payload?.questionCount ?? 0,
        silverCharged: payload?.silverCharged ?? meta.serverCost ?? 0,
        goldDeduct: meta.goldDeduct ?? 0,
        freeUsed: payload?.freeSlotsUsedThisRequest ?? meta.freeThis ?? 0,
        partial: Boolean(payload?.partial),
        onboardingDiagnostic: Boolean(meta.isOnboardingDiagnostic),
        generationBatches: qr.totalBatches ?? qr.checkpointBatches ?? qr.batchesCompleted ?? 0,
        pipeline: payload?.pipeline || qr.pipeline || '',
    });
}

function deliverMcqSuccess(res, userId, wizardForPipeline, payload, meta = {}) {
    logMcqGenerationEvent(userId, wizardForPipeline, payload, meta);
    return res.status(200).json(payload);
}

function mapRowsToQuestions(rows) {
    const questions = [];
    for (const row of rows || []) {
        const q = mapRowToQuestion(row);
        if (q) questions.push(q);
    }
    return questions;
}

function buildOnboardingDiagParams(wizardForPipeline, examName) {
    return {
        targetExam: wizardForPipeline?.targetExam || examName || '',
        outputLanguage: wizardForPipeline?.outputLanguage || 'English',
        subject: String(wizardForPipeline?.subject || '').trim() || 'General',
    };
}

function ensureOnboardingFullQuestionSet(questions, isOnboardingDiagnostic, diagParams) {
    if (!isOnboardingDiagnostic) return questions;
    return topUpOnboardingDiagnosticToFullCount(questions, diagParams);
}

function applyOnboardingPayloadGuards(payload, isOnboardingDiagnostic, diagParams) {
    if (!isOnboardingDiagnostic || !payload?.questions) return payload;
    const questions = ensureOnboardingFullQuestionSet(payload.questions, true, diagParams);
    const target = ONBOARDING_DIAGNOSTIC_QUESTION_COUNT;
    return {
        ...payload,
        questions,
        questionCount: questions.length,
        partial: questions.length < target,
        requestedQuestions: target,
        qualityReport: payload.qualityReport
            ? {
                ...payload.qualityReport,
                served: questions.length,
                target,
                onboardingFallbackTopUp: questions.length >= target,
            }
            : payload.qualityReport,
    };
}

function buildMcqSuccessPayload({
    questions,
    reservation,
    serverCost,
    freeThis,
    gold,
    silver,
    sourceText,
    qualityMeta,
    partial = false,
    requestedQuestions = null,
}) {
    return {
        success: true,
        questions,
        questionCount: questions.length,
        requestedQuestions: requestedQuestions ?? questions.length,
        partial,
        silverCharged: reservation?.serverCost ?? serverCost,
        wallet: {
            gold: reservation?.wallet?.gold ?? gold,
            silver: reservation?.wallet?.silver ?? silver,
        },
        inputTruncated: String(sourceText || '').length > AI_MCQ_MAX_INPUT_CHARS,
        freeSlotsUsedThisRequest: reservation?.freeThisRequest ?? freeThis,
        qualityReport: qualityMeta,
        pipeline: qualityMeta ? 'predictive-rag-multi-agent' : 'legacy-text',
    };
}

async function tryDeliverCheckpointPartial(
    userId,
    requestedQuestions,
    reservation,
    serverCost,
    freeThis,
    gold,
    silver,
    sourceText,
    { touchedThisRequest = false, isOnboardingDiagnostic = false, diagParams = null } = {},
) {
    if (!touchedThisRequest) return null;

    const checkpoint = await loadMcqGenerationCheckpoint(userId);
    if (!isRecoverableCheckpoint(checkpoint)) return null;

    let questions = mapRowsToQuestions(checkpoint.rows.slice(0, requestedQuestions));
    const minRecover = getMinRecoverableQuestionCount(requestedQuestions);
    if (questions.length < minRecover) return null;

    if (isOnboardingDiagnostic) {
        questions = ensureOnboardingFullQuestionSet(questions, true, diagParams);
    }

    await clearMcqGenerationCheckpoint(userId).catch(() => {});

    const target = isOnboardingDiagnostic
        ? ONBOARDING_DIAGNOSTIC_QUESTION_COUNT
        : requestedQuestions;

    return buildMcqSuccessPayload({
        questions,
        reservation,
        serverCost,
        freeThis,
        gold,
        silver,
        sourceText,
        qualityMeta: {
            partialRecovery: true,
            checkpointBatches: checkpoint.batchIndex + 1,
            checkpointTotalBatches: checkpoint.totalBatches,
            bufferGenerated: checkpoint.rows.length,
            served: questions.length,
            target,
            pipeline: isOnboardingDiagnostic
                ? 'onboarding-checkpoint-recovery-with-fallback'
                : 'predictive-checkpoint-recovery',
            onboardingFallbackTopUp: isOnboardingDiagnostic && questions.length >= target,
        },
        partial: questions.length < target,
        requestedQuestions: target,
    });
}

/**
 * GET /api/v1/ai/mcq-checkpoint — recover saved batch progress after 502 / timeout.
 */
export const getMcqCheckpoint = async (req, res) => {
    try {
        const userId = req.user.id;
        const checkpoint = await loadMcqGenerationCheckpoint(userId);
        if (!isRecoverableCheckpoint(checkpoint)) {
            return res.json({ success: true, hasCheckpoint: false, questions: [], questionCount: 0 });
        }

        const questions = mapRowsToQuestions(checkpoint.rows);
        const minRecover = getMinRecoverableQuestionCount(checkpoint.targetCount);
        return res.json({
            success: true,
            hasCheckpoint: questions.length >= minRecover,
            questions,
            questionCount: questions.length,
            targetCount: checkpoint.targetCount,
            batchIndex: checkpoint.batchIndex,
            totalBatches: checkpoint.totalBatches,
            status: checkpoint.status,
            updatedAt: checkpoint.updatedAt,
            partial: questions.length < (checkpoint.targetCount || questions.length),
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
};

/**
 * DELETE /api/v1/ai/mcq-checkpoint — clear stale generation progress before a fresh run.
 */
export const deleteMcqCheckpoint = async (req, res) => {
    try {
        await clearMcqGenerationCheckpoint(req.user.id);
        return res.json({ success: true, message: 'Checkpoint cleared.' });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
};

/** Calendar date in Asia/Kolkata — daily free quota resets at midnight IST, not UTC. */
function istYmd() {
    return moment().tz('Asia/Kolkata').format('YYYY-MM-DD');
}

/** 10 questions free per IST calendar day; beyond that, 10 silver per 15 chargeable questions. */
export function computeAiMcqSilverCostForUsage(requestedQuestions, freeUsedToday) {
    return computeJinnAiMcqSilverCostForUsage(requestedQuestions, freeUsedToday);
}

const makeOptId = () => crypto.randomBytes(4).toString('hex');

const AI_CHAT_MAX_MESSAGE_CHARS = 1200;
const AI_MCQ_EXPLANATION_MAX_CHARS = 800;

/** Invalid correctAnswer — mapRowToQuestion must discard the row (never default to option A). */
const INVALID_CORRECT_INDEX = -1;

/** Strip markdown chars models use to visually emphasize stems/options. */
function stripMcqDisplayMarkdown(text) {
    return String(text ?? '')
        .replace(/\*\*/g, '')
        .replace(/\*/g, '')
        .replace(/#/g, '')
        .replace(/_/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

/**
 * @returns {number} 0-based index, or INVALID_CORRECT_INDEX (-1) when out of bounds / unparseable.
 */
function normalizeCorrectIndex(raw, numOptions) {
    if (numOptions < 2) return INVALID_CORRECT_INDEX;

    if (typeof raw === 'number' && Number.isFinite(raw)) {
        const i = Math.trunc(raw);
        if (i >= 0 && i < numOptions) return i;
        return INVALID_CORRECT_INDEX;
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return INVALID_CORRECT_INDEX;
        const c = trimmed.toUpperCase().charAt(0);
        if (c >= 'A' && c <= 'Z') {
            const i = c.charCodeAt(0) - 65;
            if (i >= 0 && i < numOptions) return i;
        }
        return INVALID_CORRECT_INDEX;
    }
    return INVALID_CORRECT_INDEX;
}

function resolveRowExplanation(row) {
    if (row.explanation != null && row.explanation !== '') {
        return String(row.explanation);
    }
    const sol = row.solution;
    if (typeof sol === 'string') return sol;
    if (sol && typeof sol.text === 'string') return sol.text;
    return '';
}

function mapRowToQuestion(row) {
    const qText = stripMcqDisplayMarkdown((row.question || row.text || '').trim());
    const rawOpts = Array.isArray(row.options) ? row.options : [];
    const optionTexts = rawOpts.map((o) => {
        if (typeof o === 'string') return stripMcqDisplayMarkdown(o.trim());
        if (o && typeof o.text === 'string') return stripMcqDisplayMarkdown(o.text.trim());
        return stripMcqDisplayMarkdown(String(o ?? '').trim());
    }).filter(Boolean);

    if (optionTexts.length < 2) return null;
    if (qText.length < 4 && optionTexts.join('').length < 8) return null;

    const correctIdx = normalizeCorrectIndex(row.correctAnswer, optionTexts.length);
    if (correctIdx === INVALID_CORRECT_INDEX) return null;

    const explanation = stripMcqDisplayMarkdown(resolveRowExplanation(row)).slice(0, AI_MCQ_EXPLANATION_MAX_CHARS);
    const difficulty = ['Easy', 'Moderate', 'Hard'].includes(row.difficulty) ? row.difficulty : 'Moderate';
    const topic = String(row.topic || row.chapter || 'General').trim() || 'General';
    const qType = String(row.questionType || row.type || 'MCQ').trim();

    return {
        _id: new mongoose.Types.ObjectId(),
        text: qText || 'Question',
        type: qType === 'single' ? 'MCQ' : qType,
        difficulty,
        marks: 4,
        negativeMarks: 1,
        options: buildShuffledMcqOptions(optionTexts, correctIdx, makeOptId),
        solution: { text: explanation },
        topic,
        tags: Array.isArray(row.tags) && row.tags.length ? row.tags : [topic],
    };
}

/**
 * GET /api/v1/ai/mcq-quote?q=25
 */
export const getMcqQuote = async (req, res) => {
    try {
        const onboardingDiagnostic =
            req.query.onboardingDiagnostic === '1' || req.query.onboardingDiagnostic === 'true';

        if (onboardingDiagnostic) {
            const u = await User.findById(req.user.id)
                .select('hasCompletedOnboardingDiagnostic goldBalance silverBalance')
                .lean();
            if (u?.hasCompletedOnboardingDiagnostic) {
                return res.status(403).json({
                    success: false,
                    message: 'Welcome test already completed.',
                });
            }
            const q = ONBOARDING_DIAGNOSTIC_QUESTION_COUNT;
            const silver = u?.silverBalance ?? 0;
            const gold = u?.goldBalance ?? 0;
            return res.json({
                success: true,
                requestedQuestions: q,
                calculatedCost: 0,
                freeRemainingToday: q,
                maxAffordableQuestions: q,
                minQuestions: q,
                totalSilverEquivalent: silver + gold * 10,
                wallet: { silver, gold },
                canAffordRequested: true,
                requiresGoldGate: false,
                freeForAll: false,
                onboardingDiagnostic: true,
                manualUploadPath: '/mock-question-bank/create',
            });
        }

        const q = clampAiMcqQuestionCount(req.query.q);
        const ymd = istYmd();
        const u = await User.findById(req.user.id).select('aiMcqDaily goldBalance silverBalance').lean();
        const freeUsed = (u?.aiMcqDaily?.ymd === ymd) ? (u.aiMcqDaily.freeUsed || 0) : 0;
        const remaining = Math.max(0, 10 - freeUsed);
        const cost = computeAiMcqSilverCostForUsage(q, freeUsed);
        const silver = u?.silverBalance ?? 0;
        const gold = u?.goldBalance ?? 0;
        const affordability = computeMaxAffordableAiMcqQuestions(silver, gold, freeUsed);
        const freeForAll = isAiMcqFreeForAll();
        return res.json({
            success: true,
            requestedQuestions: q,
            calculatedCost: cost,
            freeRemainingToday: freeForAll ? q : remaining,
            maxAffordableQuestions: affordability.maxQuestions,
            minQuestions: affordability.minQuestions,
            totalSilverEquivalent: affordability.totalSilverEquivalent,
            wallet: { silver, gold },
            canAffordRequested: freeForAll || affordability.maxQuestions >= q,
            requiresGoldGate: freeForAll ? false : (cost > 0 && gold < 1),
            freeForAll,
            manualUploadPath: '/mock-question-bank/create',
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
};

/**
 * POST /api/v1/ai/generate-mcq
 * Body: { text, requestedQuestions, calculatedCost, targetExam, pageRange }
 *
 * TOCTOU FIX (CRIT-02):
 * The free quota and Silver deduction are now reserved ATOMICALLY in a single
 * findOneAndUpdate (with aggregation pipeline) BEFORE the AI API is called.
 * This eliminates the read-then-write race window where two concurrent requests
 * could both read freeUsed=0 and both consume 10 free questions (20 total).
 *
 * If the AI call fails after the atomic deduction, a compensating transaction
 * (refund) is issued — the "charge-then-deliver-then-compensate" pattern used
 * by payment systems under distributed-systems constraints.
 */
export const generateMcqFromText = async (req, res) => {
    try {
        const {
            text,
            wizard,
            requestedQuestions: rqRaw,
            calculatedCost: clientCostRaw,
            targetExam,
            pageRange,
            onboardingDiagnostic: onboardingDiagnosticRaw,
            onboardingPhase: onboardingPhaseRaw,
            onboardingTopUp: onboardingTopUpRaw,
            keepQuestions: keepQuestionsRaw,
            generationPhase: generationPhaseRaw,
        } = req.body || {};

        const isOnboardingDiagnostic = onboardingDiagnosticRaw === true;
        const onboardingTopUp = onboardingTopUpRaw === true;
        const onboardingPhase = parseInt(String(onboardingPhaseRaw), 10);
        let generationPhase = parseInt(String(generationPhaseRaw), 10);
        if (!Number.isFinite(generationPhase) || generationPhase < 1) {
            generationPhase = 1;
        }
        const userId = req.user.id;

        let diagUser = null;
        let genUser = null;
        if (isOnboardingDiagnostic) {
            diagUser = await User.findById(userId)
                .select('hasCompletedOnboardingDiagnostic preferredLanguage appLanguage')
                .lean();
            if (diagUser?.hasCompletedOnboardingDiagnostic) {
                return res.status(403).json({
                    success: false,
                    message: 'Welcome test already completed.',
                });
            }
        } else {
            genUser = await User.findById(userId)
                .select('preferredLanguage appLanguage')
                .lean();
        }

        const requestedQuestions = isOnboardingDiagnostic
            ? ONBOARDING_DIAGNOSTIC_QUESTION_COUNT
            : clampAiMcqQuestionCount(rqRaw, 0);

        if (!requestedQuestions) {
            return res.status(400).json({
                success: false,
                message: isOnboardingDiagnostic
                    ? `Onboarding diagnostic requires ${ONBOARDING_DIAGNOSTIC_QUESTION_COUNT} questions.`
                    : `requestedQuestions must be between ${AI_MCQ_MIN_QUESTIONS} and ${AI_MCQ_MAX_QUESTIONS}.`,
            });
        }

        let sourceText = String(text || '').trim();
        const examName = String(wizard?.targetExam || targetExam || '').trim();
        const wizardForPipeline = wizard && typeof wizard === 'object'
            ? {
                ...wizard,
                questionCount: requestedQuestions,
                difficultyDistribution: normalizeDifficultyDistribution(wizard.difficultyDistribution),
                outputLanguage: resolveWizardOutputLanguage(
                    wizard,
                    isOnboardingDiagnostic ? diagUser : genUser,
                ),
            }
            : wizard;

        const onboardingDiagParams = buildOnboardingDiagParams(wizardForPipeline, examName);

        if (wizardForPipeline && typeof wizardForPipeline === 'object' && examName) {
            const intelligence = await getExamIntelligence(
                examName,
                String(wizardForPipeline.subject || '').trim(),
                wizardForPipeline.targetYear,
            );
            sourceText = buildSharpMcqContextText(
                { ...wizardForPipeline, questionCount: requestedQuestions },
                intelligence,
            );
        }

        const truncated = truncateMcqSourceText(sourceText);
        if (!truncated.trim()) {
            return res.status(400).json({ success: false, message: 'text or wizard payload is required.' });
        }

        const ymd    = istYmd();

        let reservation = null;
        let serverCost = 0;
        let freeThis = 0;
        let gold = 0;
        let silver = 0;

        const isContinuationPhase = generationPhase === 2;

        if (!isOnboardingDiagnostic && !isContinuationPhase) {
            // ── Pre-read: compute expected cost from current quota state ───────────
            const preUser = await User.findById(userId).select('goldBalance silverBalance aiMcqDaily').lean();
            gold    = Number(preUser?.goldBalance   ?? 0);
            silver  = Number(preUser?.silverBalance ?? 0);

            const freeUsedSnapshot = (preUser?.aiMcqDaily?.ymd === ymd) ? (preUser.aiMcqDaily.freeUsed || 0) : 0;
            serverCost       = computeAiMcqSilverCostForUsage(requestedQuestions, freeUsedSnapshot);
            freeThis         = Math.min(requestedQuestions, Math.max(0, 10 - freeUsedSnapshot));

            // Client-side cost must agree with server to catch stale UI state.
            if (clientCostRaw === undefined || clientCostRaw === null || Number(clientCostRaw) !== serverCost) {
                return res.status(400).json({
                    success:      false,
                    message:      'calculatedCost must match server economy. Refresh and try again.',
                    expectedCost: serverCost,
                });
            }

            try {
                reservation = await reserveAiMcqGeneration(userId, requestedQuestions, ymd);
            } catch (reserveErr) {
                if (reserveErr instanceof JinnEconomyError) {
                    const payload = { success: false, message: reserveErr.message };
                    if (reserveErr.code === 'AI_MCQ_PAYMENT_REQUIRED' && serverCost > 0) {
                        payload.requiredSilver = serverCost;
                        payload.currentSilver = silver;
                    }
                    return res.status(reserveErr.statusCode || 400).json(payload);
                }
                throw reserveErr;
            }
        } else if (!isContinuationPhase && Number(clientCostRaw) !== 0) {
            return res.status(400).json({
                success: false,
                message: 'Welcome test generation is free. Refresh and try again.',
                expectedCost: 0,
            });
        }

        const isFreshWizardStart =
            generationPhase === 1 &&
            !onboardingTopUp &&
            !isOnboardingDiagnostic;
        if (isFreshWizardStart) {
            await clearMcqGenerationCheckpoint(userId).catch(() => {});
        }

        if (isAiJobQueueEnabled()) {
            try {
                const job = await enqueueAiJob(AI_JOB_NAMES.MCQ, {
                    userId,
                    requestedQuestions,
                    isOnboardingDiagnostic,
                    onboardingTopUp,
                    onboardingPhase,
                    generationPhase,
                    keepQuestionsRaw,
                    wizardForPipeline,
                    examName,
                    sourceText: truncated,
                    targetExam,
                    pageRange,
                    onboardingDiagParams,
                    reservation,
                    serverCost,
                    freeThis,
                    gold,
                    silver,
                    ymd,
                });

                return res.status(202).json({
                    success: true,
                    accepted: true,
                    jobId: String(job.id),
                    status: 'queued',
                    pollUrl: `/api/v1/ai/status/${job.id}`,
                });
            } catch (queueErr) {
                console.warn('[AI MCQ] Queue enqueue failed — falling back to sync:', queueErr?.message || queueErr);
            }
        }

        // ── AI API call (sync fallback when queue unavailable) ───────────────────
        let rows;
        let qualityMeta = null;
        let checkpointWrittenThisRequest = false;
        const clientAbort = new AbortController();
        const mcqAbortSignal = clientAbort.signal;
        const onClientClose = () => {
            if (!res.writableEnded) {
                clientAbort.abort();
            }
        };
        req.on('close', onClientClose);

        const checkpointHooks = {
            onBatchComplete: async (progress) => {
                checkpointWrittenThisRequest = true;
                await saveMcqGenerationCheckpoint(userId, {
                    rows: progress.rows,
                    targetCount: requestedQuestions,
                    batchIndex: progress.batchIndex,
                    totalBatches: progress.totalBatches,
                    wizard: wizardForPipeline,
                    status: 'in_progress',
                }).catch((saveErr) => {
                    console.warn('[AI MCQ] checkpoint save failed:', saveErr?.message || saveErr);
                });
            },
            onBatchError: async (progress) => {
                checkpointWrittenThisRequest = true;
                await saveMcqGenerationCheckpoint(userId, {
                    rows: progress.rows,
                    targetCount: requestedQuestions,
                    batchIndex: progress.batchIndex,
                    totalBatches: progress.totalBatches,
                    wizard: wizardForPipeline,
                    status: 'failed',
                    lastError: progress.error?.message || 'batch failed',
                }).catch(() => {});
            },
        };

        try {
            if (isOnboardingDiagnostic) {
                const diagParams = {
                    targetExam: wizardForPipeline?.targetExam || examName,
                    outputLanguage: wizardForPipeline?.outputLanguage || 'English',
                    subject: String(wizardForPipeline?.subject || '').trim() || 'General',
                };

                logOnboardingAiDebug('request', {
                    userId,
                    onboardingPhase: onboardingPhase || 'full',
                    onboardingTopUp,
                    exam: diagParams.targetExam,
                    lang: diagParams.outputLanguage,
                });

                if (onboardingTopUp) {
                    const keepQuestions = Array.isArray(keepQuestionsRaw) ? keepQuestionsRaw : [];
                    const diagQuestions = await topUpOnboardingDiagnosticQuestions(
                        diagParams,
                        keepQuestions,
                        checkpointHooks,
                    );

                    rows = diagQuestions.map((q) => ({
                        question: q.text,
                        text: q.text,
                        options: (q.options || []).map((o) => o.text),
                        correctAnswer: (q.options || []).findIndex((o) => o.isCorrect),
                        explanation: q.solution?.text || '',
                        difficulty: q.difficulty,
                        topic: q.topic,
                    }));
                    qualityMeta = {
                        pipeline: 'onboarding-diagnostic-top-up',
                        served: diagQuestions.length,
                        target: requestedQuestions,
                        keptCount: keepQuestions.length,
                    };
                } else if (onboardingPhase === 1) {
                    const phase1 = await generateOnboardingDiagnosticPhase1(diagParams, checkpointHooks);
                    await saveMcqGenerationCheckpoint(userId, {
                        rows: phase1.rawRows,
                        targetCount: requestedQuestions,
                        batchIndex: phase1.batchIndex ?? 0,
                        totalBatches: 3,
                        wizard: wizardForPipeline,
                        status: 'in_progress',
                    }).catch(() => {});

                    return res.status(200).json({
                        success: true,
                        complete: false,
                        onboardingPhase: 1,
                        questionCount: phase1.questionCount,
                        requestedQuestions,
                        pipeline: 'onboarding-diagnostic-phase1',
                        message: 'Batch 1 saved. Continue with phase 2.',
                    });
                } else if (onboardingPhase === 2) {
                    const checkpoint = await loadMcqGenerationCheckpoint(userId);
                    const existingRawRows = Array.isArray(checkpoint?.rows) ? checkpoint.rows : [];
                    const phase2 = await generateOnboardingDiagnosticPhase2(
                        diagParams,
                        existingRawRows,
                        checkpointHooks,
                    );
                    await saveMcqGenerationCheckpoint(userId, {
                        rows: phase2.rawRows,
                        targetCount: requestedQuestions,
                        batchIndex: phase2.batchIndex ?? 1,
                        totalBatches: 3,
                        wizard: wizardForPipeline,
                        status: 'in_progress',
                    }).catch(() => {});

                    return res.status(200).json({
                        success: true,
                        complete: false,
                        onboardingPhase: 2,
                        questionCount: phase2.questionCount,
                        requestedQuestions,
                        pipeline: 'onboarding-diagnostic-phase2',
                        message: 'Batch 2 saved. Continue with phase 3.',
                    });
                } else {
                    let existingRawRows = [];
                    let pipelineTag = 'onboarding-diagnostic-single';
                    if (onboardingPhase === 3) {
                        const checkpoint = await loadMcqGenerationCheckpoint(userId);
                        existingRawRows = Array.isArray(checkpoint?.rows) ? checkpoint.rows : [];
                        pipelineTag = 'onboarding-diagnostic-phase3';
                    }

                    const diagQuestions = onboardingPhase === 3
                        ? await generateOnboardingDiagnosticPhase3(
                            diagParams,
                            existingRawRows,
                            checkpointHooks,
                        )
                        : await generateOnboardingDiagnosticQuestions(diagParams, checkpointHooks);

                    rows = diagQuestions.map((q) => ({
                        question: q.text,
                        text: q.text,
                        options: (q.options || []).map((o) => o.text),
                        correctAnswer: (q.options || []).findIndex((o) => o.isCorrect),
                        explanation: q.solution?.text || '',
                        difficulty: q.difficulty,
                        topic: q.topic,
                    }));
                    qualityMeta = {
                        pipeline: pipelineTag,
                        served: diagQuestions.length,
                        target: requestedQuestions,
                        generationBatches: 2,
                    };
                }
            } else if (wizardForPipeline && typeof wizardForPipeline === 'object' && examName) {
                const usePhased = shouldUsePhasedMcqGeneration(requestedQuestions);
                const existingCheckpoint = (generationPhase === 2)
                    ? await loadMcqGenerationCheckpoint(userId)
                    : null;
                let startBatchIndex = generationPhase === 2 && existingCheckpoint
                    ? Math.max(0, Number(existingCheckpoint.batchIndex) + 1)
                    : 0;
                let initialRows = generationPhase === 2 && existingCheckpoint
                    ? (Array.isArray(existingCheckpoint.rows) ? existingCheckpoint.rows : [])
                    : [];

                if (
                    generationPhase === 2
                    && existingCheckpoint
                    && wizardForPipeline
                    && !checkpointWizardMatches(existingCheckpoint.wizard, wizardForPipeline)
                ) {
                    console.warn('[AI MCQ] Phase 2 checkpoint wizard mismatch — clearing stale checkpoint');
                    await clearMcqGenerationCheckpoint(userId).catch(() => {});
                    startBatchIndex = 0;
                    initialRows = [];
                }

                if (generationPhase === 2 && initialRows.length === 0) {
                    console.warn('[AI MCQ] Phase 2 missing checkpoint — restarting batches from 0');
                    startBatchIndex = 0;
                }

                const phase1Only = usePhased && generationPhase === 1;
                const phase2Continue = usePhased && generationPhase === 2;
                const maxBatchesThisRun = phase1Only
                    ? 1
                    : (phase2Continue ? MCQ_BATCHES_PER_PHASE : null);

                const pipeline = await runPredictiveMcqPipeline({
                    wizard: { ...wizardForPipeline, questionCount: requestedQuestions },
                    targetCount: requestedQuestions,
                    userId,
                    hooks: {
                        ...checkpointHooks,
                        fromCheckpoint: phase2Continue && initialRows.length > 0,
                    },
                    pipelineOptions: {
                        startBatchIndex,
                        maxBatchesThisRun,
                        initialRows,
                        skipFinalize: phase1Only,
                        signal: mcqAbortSignal,
                    },
                });

                if (pipeline.incomplete) {
                    await saveMcqGenerationCheckpoint(userId, {
                        rows: pipeline.rawRows,
                        targetCount: requestedQuestions,
                        batchIndex: (pipeline.batchesCompleted ?? 1) - 1,
                        totalBatches: pipeline.totalBatches,
                        wizard: wizardForPipeline,
                        status: 'in_progress',
                    }).catch(() => {});

                    return res.status(200).json({
                        success: true,
                        complete: false,
                        generationPhase: generationPhase === 2 ? 2 : 1,
                        questionCount: pipeline.rawRows?.length || 0,
                        requestedQuestions,
                        batchesCompleted: pipeline.batchesCompleted,
                        totalBatches: pipeline.totalBatches,
                        pipeline: 'predictive-phased',
                        message: generationPhase === 2
                            ? 'More batches saved. Continue generation.'
                            : 'First batch saved. Continue generation.',
                    });
                }

                rows = pipeline.questions;
                qualityMeta = pipeline.qualityReport;
            } else {
                rows = await generateMcqsFromText({
                    text: truncated,
                    requestedQuestions,
                    targetExam: examName || String(targetExam || '').slice(0, 120),
                    pageRange:  String(pageRange  || 'AI-wizard').slice(0, 80),
                    signal: mcqAbortSignal,
                });
            }
        } catch (err) {
            if (mcqAbortSignal.aborted && res.writableEnded) {
                return;
            }
            if (isOnboardingDiagnostic) {
                console.error('[onboarding-ai] failed', JSON.stringify({
                    userId,
                    onboardingPhase: onboardingPhase || 'full',
                    onboardingTopUp,
                    message: err?.message || String(err),
                    rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
                }));
            }
            const partialPayload = await tryDeliverCheckpointPartial(
                userId,
                requestedQuestions,
                reservation,
                serverCost,
                freeThis,
                gold,
                silver,
                sourceText,
                {
                    touchedThisRequest: checkpointWrittenThisRequest,
                    isOnboardingDiagnostic,
                    diagParams: onboardingDiagParams,
                },
            );

            if (partialPayload) {
                if (reservation) {
                    cacheWallet(userId, {
                        goldBalance: reservation?.wallet?.gold,
                        silverBalance: reservation?.wallet?.silver,
                    }).catch(() => {});
                }
                console.warn('[AI MCQ] Delivered checkpoint partial after error:', err?.message || err);
                return deliverMcqSuccess(
                    res,
                    userId,
                    wizardForPipeline,
                    applyOnboardingPayloadGuards(partialPayload, isOnboardingDiagnostic, onboardingDiagParams),
                    {
                    requestedQuestions,
                    serverCost,
                    freeThis,
                    goldDeduct: reservation?.goldDeduct ?? 0,
                    isOnboardingDiagnostic,
                    qualityMeta: partialPayload.qualityReport,
                });
            }

            if (reservation) {
                await refundAiMcqGeneration(
                    userId,
                    reservation?.silverDeduct ?? reservation?.serverCost ?? serverCost,
                    reservation?.freeThisRequest ?? freeThis,
                    reservation?.goldDeduct ?? 0,
                ).catch(refundErr => {
                    console.error('[AI MCQ] Refund failed after AI error:', refundErr.message);
                });
            }

            const msg  = err?.message || 'AI generation failed.';
            const busy = msg.includes('All AI providers are currently busy');

            if (isOnboardingDiagnostic && (onboardingPhase === 3 || !onboardingPhase || onboardingTopUp)) {
                try {
                    const fallbackQs = buildOnboardingFallbackQuestions(onboardingDiagParams);
                    rows = fallbackQs.map((q) => ({
                        question: q.text,
                        text: q.text,
                        options: (q.options || []).map((o) => o.text),
                        correctAnswer: (q.options || []).findIndex((o) => o.isCorrect),
                        explanation: q.solution?.text || '',
                        difficulty: q.difficulty,
                        topic: q.topic,
                    }));
                    qualityMeta = {
                        pipeline: 'onboarding-diagnostic-fallback',
                        served: rows.length,
                        target: requestedQuestions,
                        aiError: msg.slice(0, 200),
                    };
                    console.warn('[onboarding-ai] delivered curated fallback after AI failure');
                } catch (fallbackErr) {
                    console.error('[onboarding-ai] fallback failed:', fallbackErr?.message);
                    return res.status(busy ? 503 : 502).json({ success: false, message: msg });
                }
            } else {
                return res.status(busy ? 503 : 502).json({ success: false, message: msg });
            }
        } finally {
            req.off('close', onClientClose);
        }

        if (!Array.isArray(rows) || rows.length === 0) {
            const partialPayload = await tryDeliverCheckpointPartial(
                userId,
                requestedQuestions,
                reservation,
                serverCost,
                freeThis,
                gold,
                silver,
                sourceText,
                {
                    touchedThisRequest: checkpointWrittenThisRequest,
                    isOnboardingDiagnostic,
                    diagParams: onboardingDiagParams,
                },
            );
            if (partialPayload) {
                if (reservation) {
                    cacheWallet(userId, {
                        goldBalance: reservation?.wallet?.gold,
                        silverBalance: reservation?.wallet?.silver,
                    }).catch(() => {});
                }
                return deliverMcqSuccess(
                    res,
                    userId,
                    wizardForPipeline,
                    applyOnboardingPayloadGuards(partialPayload, isOnboardingDiagnostic, onboardingDiagParams),
                    {
                    requestedQuestions,
                    serverCost,
                    freeThis,
                    goldDeduct: reservation?.goldDeduct ?? 0,
                    isOnboardingDiagnostic,
                    qualityMeta: partialPayload.qualityReport,
                });
            }

            if (reservation) {
                await refundAiMcqGeneration(
                    userId,
                    reservation?.silverDeduct ?? reservation?.serverCost ?? serverCost,
                    reservation?.freeThisRequest ?? freeThis,
                    reservation?.goldDeduct ?? 0,
                ).catch(() => {});
            }
            return res.status(502).json({ success: false, message: 'AI returned no questions.' });
        }

        let questions = mapRowsToQuestions(rows);

        if (isOnboardingDiagnostic) {
            questions = ensureOnboardingFullQuestionSet(questions, true, onboardingDiagParams);
        }

        if (questions.length === 0) {
            const partialPayload = await tryDeliverCheckpointPartial(
                userId,
                requestedQuestions,
                reservation,
                serverCost,
                freeThis,
                gold,
                silver,
                sourceText,
                {
                    touchedThisRequest: checkpointWrittenThisRequest,
                    isOnboardingDiagnostic,
                    diagParams: onboardingDiagParams,
                },
            );
            if (partialPayload) {
                if (reservation) {
                    cacheWallet(userId, {
                        goldBalance: reservation?.wallet?.gold,
                        silverBalance: reservation?.wallet?.silver,
                    }).catch(() => {});
                }
                return deliverMcqSuccess(
                    res,
                    userId,
                    wizardForPipeline,
                    applyOnboardingPayloadGuards(partialPayload, isOnboardingDiagnostic, onboardingDiagParams),
                    {
                    requestedQuestions,
                    serverCost,
                    freeThis,
                    goldDeduct: reservation?.goldDeduct ?? 0,
                    isOnboardingDiagnostic,
                    qualityMeta: partialPayload.qualityReport,
                });
            }

            if (reservation) {
                await refundAiMcqGeneration(
                    userId,
                    reservation?.silverDeduct ?? reservation?.serverCost ?? serverCost,
                    reservation?.freeThisRequest ?? freeThis,
                    reservation?.goldDeduct ?? 0,
                ).catch(() => {});
            }
            return res.status(502).json({ success: false, message: 'Could not parse valid MCQs from AI output.' });
        }

        await clearMcqGenerationCheckpoint(userId).catch(() => {});

        if (reservation) {
            cacheWallet(userId, {
                goldBalance: reservation?.wallet?.gold,
                silverBalance: reservation?.wallet?.silver,
            }).catch(() => {});
        }

        const isPartial = isOnboardingDiagnostic
            ? questions.length < ONBOARDING_DIAGNOSTIC_QUESTION_COUNT
            : questions.length < requestedQuestions;
        const successPayload = buildMcqSuccessPayload({
            questions,
            reservation,
            serverCost,
            freeThis,
            gold,
            silver,
            sourceText,
            qualityMeta: isOnboardingDiagnostic && !isPartial
                ? { ...qualityMeta, onboardingFallbackTopUp: true, served: questions.length, target: ONBOARDING_DIAGNOSTIC_QUESTION_COUNT }
                : qualityMeta,
            partial: isPartial,
            requestedQuestions: isOnboardingDiagnostic
                ? ONBOARDING_DIAGNOSTIC_QUESTION_COUNT
                : requestedQuestions,
        });
        return deliverMcqSuccess(res, userId, wizardForPipeline, successPayload, {
            requestedQuestions,
            serverCost,
            freeThis,
            goldDeduct: reservation?.goldDeduct ?? 0,
            isOnboardingDiagnostic,
            qualityMeta,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
};

/**
 * POST /api/v1/ai/chat
 * Backward-compat endpoint used by legacy app builds (e.g. KBC hint modal).
 * Body: { message, context? }
 */
export const legacyAiChat = async (req, res) => {
    try {
        const rawMessage = String(req.body?.message || '').trim();
        if (!rawMessage) {
            return res.status(400).json({ success: false, message: 'message is required.' });
        }

        const message = rawMessage.slice(0, AI_CHAT_MAX_MESSAGE_CHARS);
        const context = String(req.body?.context || '').trim().toLowerCase();
        const userId = req.user?._id || req.user?.id || null;

        const guideMasterOverride =
            context === 'kbc_hint'
                ? [
                      'You are a concise exam-hint assistant.',
                      'Give only 2 short sentences.',
                      'Never reveal the direct answer, option letter, or option text.',
                      'Provide a conceptual clue that helps reasoning.',
                  ].join(' ')
                : null;

        const userLanguageHint = String(
            req.body?.preferredLanguage ||
                req.headers['x-user-language'] ||
                req.headers['x-user-lang'] ||
                'auto'
        ).slice(0, 32);

        const result = await getSupportChatResponse({
            message,
            userId: userId ? String(userId) : null,
            userLanguageHint,
            guideMasterOverride,
            priorTurns: [],
        });

        return res.status(200).json({
            success: true,
            reply: result?.answer || '',
            fromCache: Boolean(result?.fromCache),
        });
    } catch (err) {
        const msg = err?.message || 'AI chat temporarily unavailable.';
        return res.status(503).json({ success: false, message: msg });
    }
};
