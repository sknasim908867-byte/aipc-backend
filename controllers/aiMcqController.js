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
    reserveAiMcqGeneration,
    refundAiMcqGeneration,
} from '../services/jinnEconomyService.js';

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

function normalizeCorrectIndex(raw, numOptions) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        const i = Math.trunc(raw);
        if (i >= 0 && i < numOptions) return i;
    }
    if (typeof raw === 'string') {
        const c = raw.trim().toUpperCase().charAt(0);
        if (c >= 'A' && c <= 'Z') {
            const i = c.charCodeAt(0) - 65;
            if (i >= 0 && i < numOptions) return i;
        }
    }
    return 0;
}

function mapRowToQuestion(row) {
    const qText = (row.question || row.text || '').trim();
    const rawOpts = Array.isArray(row.options) ? row.options : [];
    const optionTexts = rawOpts.map((o) => {
        if (typeof o === 'string') return o.trim();
        if (o && typeof o.text === 'string') return o.text.trim();
        return String(o ?? '').trim();
    }).filter(Boolean);

    if (optionTexts.length < 2) return null;

    const correctIdx = normalizeCorrectIndex(row.correctAnswer, optionTexts.length);
    const explanation = (row.explanation || row.solution || '').trim();

    return {
        _id: new mongoose.Types.ObjectId(),
        text: qText || 'Question',
        type: 'MCQ',
        difficulty: 'Moderate',
        marks: 4,
        negativeMarks: 1,
        options: optionTexts.map((text, idx) => ({
            id: makeOptId(),
            text,
            isCorrect: idx === correctIdx,
        })),
        solution: { text: explanation },
        topic: 'General',
        tags: [],
    };
}

/**
 * GET /api/v1/ai/mcq-quote?q=25
 */
export const getMcqQuote = async (req, res) => {
    try {
        const q = Math.min(100, Math.max(1, parseInt(String(req.query.q), 10) || 1));
        const ymd = istYmd();
        const u = await User.findById(req.user.id).select('aiMcqDaily').lean();
        const freeUsed = (u?.aiMcqDaily?.ymd === ymd) ? (u.aiMcqDaily.freeUsed || 0) : 0;
        const remaining = Math.max(0, 10 - freeUsed);
        const cost = computeAiMcqSilverCostForUsage(q, freeUsed);
        return res.json({
            success: true,
            requestedQuestions: q,
            calculatedCost: cost,
            freeRemainingToday: remaining,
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
            requestedQuestions: rqRaw,
            calculatedCost: clientCostRaw,
            targetExam,
            pageRange,
        } = req.body || {};

        const requestedQuestions = Math.min(100, Math.max(1, parseInt(String(rqRaw), 10) || 0));
        if (!requestedQuestions) {
            return res.status(400).json({ success: false, message: 'requestedQuestions must be between 1 and 100.' });
        }

        const truncated = truncateMcqSourceText(text);
        if (!truncated.trim()) {
            return res.status(400).json({ success: false, message: 'text is required (extracted PDF content).' });
        }

        const userId = req.user.id;
        const ymd    = istYmd();

        // ── Pre-read: compute expected cost from current quota state ───────────
        const preUser = await User.findById(userId).select('goldBalance silverBalance aiMcqDaily').lean();
        const gold    = Number(preUser?.goldBalance   ?? 0);
        const silver  = Number(preUser?.silverBalance ?? 0);

        const freeUsedSnapshot = (preUser?.aiMcqDaily?.ymd === ymd) ? (preUser.aiMcqDaily.freeUsed || 0) : 0;
        const serverCost       = computeAiMcqSilverCostForUsage(requestedQuestions, freeUsedSnapshot);
        const freeThis         = Math.min(requestedQuestions, Math.max(0, 10 - freeUsedSnapshot));

        // Client-side cost must agree with server to catch stale UI state.
        if (clientCostRaw === undefined || clientCostRaw === null || Number(clientCostRaw) !== serverCost) {
            return res.status(400).json({
                success:      false,
                message:      'calculatedCost must match server economy. Refresh and try again.',
                expectedCost: serverCost,
            });
        }

        let reservation;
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

        // ── AI API call (quota and Silver are already reserved) ────────────────
        let rows;
        try {
            rows = await generateMcqsFromText({
                text: truncated,
                requestedQuestions,
                targetExam: String(targetExam || '').slice(0, 120),
                pageRange:  String(pageRange  || '').slice(0, 80),
            });
        } catch (err) {
            // Compensating transaction: refund Silver and decrement freeUsed
            await refundAiMcqGeneration(userId, reservation?.serverCost ?? serverCost, reservation?.freeThisRequest ?? freeThis).catch(refundErr => {
                // Log but don't fail — admin can reconcile via audit log
                console.error('[AI MCQ] Refund failed after AI error:', refundErr.message);
            });

            const msg  = err?.message || 'AI generation failed.';
            const busy = msg.includes('All AI providers are currently busy');
            return res.status(busy ? 503 : 502).json({ success: false, message: msg });
        }

        if (!Array.isArray(rows) || rows.length === 0) {
            // Compensating transaction
            await refundAiMcqGeneration(userId, reservation?.serverCost ?? serverCost, reservation?.freeThisRequest ?? freeThis).catch(() => {});
            return res.status(502).json({ success: false, message: 'AI returned no questions.' });
        }

        const questions = [];
        for (const row of rows) {
            const q = mapRowToQuestion(row);
            if (q) questions.push(q);
        }

        if (questions.length === 0) {
            await refundAiMcqGeneration(userId, reservation?.serverCost ?? serverCost, reservation?.freeThisRequest ?? freeThis).catch(() => {});
            return res.status(502).json({ success: false, message: 'Could not parse valid MCQs from AI output.' });
        }

        cacheWallet(userId, {
            goldBalance: reservation?.wallet?.gold,
            silverBalance: reservation?.wallet?.silver,
        }).catch(() => {});

        return res.status(200).json({
            success:       true,
            questions,
            questionCount: questions.length,
            silverCharged: reservation?.serverCost ?? serverCost,
            wallet: {
                gold:   reservation?.wallet?.gold ?? gold,
                silver: reservation?.wallet?.silver ?? silver,
            },
            inputTruncated:          String(text || '').length > AI_MCQ_MAX_INPUT_CHARS,
            freeSlotsUsedThisRequest: reservation?.freeThisRequest ?? freeThis,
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
