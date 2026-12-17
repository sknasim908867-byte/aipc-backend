/**
 * Shared daily GK / CA question banks — same MCQs for all users per IST date.
 * AI-generated once per day; persisted to Mongo; no repeat across recent days.
 */

import crypto from 'crypto';
import KbcDailyQuestionBank from '../models/kbcDailyQuestionBankModel.js';
import { getRedisClient } from '../config/redis.js';
import {
    getIstYmd,
    getGkSyllabus,
    getCaSyllabusForCategory,
} from './kbcDailyCaService.js';
import { generateQuestionsAiWaterfall } from './kbcQuizService.js';

const LADDER_COUNT = 15;
const NO_REPEAT_DAYS = 21;

function normalizeMode(mode) {
    return String(mode || 'ca').toLowerCase() === 'gk' ? 'gk' : 'ca';
}

function normalizeCategory(cat, mode) {
    if (mode === 'gk') return 'gk';
    return String(cat || 'gk').toLowerCase().slice(0, 64) || 'gk';
}

export function sharedBankRedisKey(mode, category, istYmd) {
    const m = normalizeMode(mode);
    const cat = normalizeCategory(category, m);
    if (m === 'gk') return `kbc:daily:shared:gk:${istYmd}`;
    return `kbc:daily:shared:ca:${cat}:${istYmd}`;
}

const BUILD_LOCK_TTL_SEC = 180;

async function loadRecentFingerprints(mode, category) {
    const m = normalizeMode(mode);
    const cat = normalizeCategory(category, m);
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - NO_REPEAT_DAYS);
    const cutoffYmd = getIstYmd(cutoff);

    const rows = await KbcDailyQuestionBank.find({
        mode: m,
        category: cat,
        istYmd: { $gte: cutoffYmd },
    })
        .select('questions.fingerprint questions.question')
        .lean();

    const seen = new Set();
    for (const row of rows) {
        for (const q of row.questions || []) {
            if (q.fingerprint) seen.add(String(q.fingerprint));
            else if (q.question) {
                const h = crypto.createHash('sha256').update(String(q.question).trim().toLowerCase()).digest('hex').slice(0, 24);
                seen.add(`h:${h}`);
            }
        }
    }
    return seen;
}

/** Client-facing rows — omit `answer` so Daily GK/CA stays real practice (verify via API). */
function stripInternalFields(questions, { includeAnswer = false } = {}) {
    return (questions || []).map(({ _fp, fingerprint, ...rest }) => {
        const row = {
            question: rest.question || '',
            options: (rest.options || []).slice(0, 4),
        };
        if (includeAnswer) {
            row.answer = typeof rest.answer === 'number' ? rest.answer : 0;
        }
        return row;
    });
}

const OPTION_LABELS = ['A', 'B', 'C', 'D'];

/** Server-only grading for daily shared banks (answer never shipped in GET /daily-bank). */
export async function verifySharedDailyAnswer({ mode, category, questionIndex, selectedOption }) {
    const m = normalizeMode(mode);
    const cat = normalizeCategory(category, m);
    const idx = Math.max(0, Math.min(14, Number(questionIndex) || 0));
    const sel = String(selectedOption || '').trim().toUpperCase().charAt(0);
    const bank = await getOrBuildSharedDailyBank({ mode: m, category: cat, _includeAnswers: true });
    const q = (bank._rawQuestions || [])[idx];
    if (!q) {
        return { ok: false, message: 'Question not found.' };
    }
    const answerIdx = typeof q.answer === 'number' ? q.answer : 0;
    const correctOption = OPTION_LABELS[answerIdx] || 'A';
    return {
        ok: true,
        isCorrect: sel === correctOption,
        correctOption,
        questionIndex: idx,
    };
}

/**
 * Get today's shared bank (all users). Builds once under Redis lock.
 */
export async function getOrBuildSharedDailyBank({ mode, category = 'gk', _includeAnswers = false } = {}) {
    const m = normalizeMode(mode);
    const cat = normalizeCategory(category, m);
    const istYmd = getIstYmd();
    const redis = getRedisClient('critical');
    const rkey = sharedBankRedisKey(m, cat, istYmd);
    const lockKey = `${rkey}:lock`;

    if (redis) {
        try {
            const cached = await redis.get(rkey);
            if (cached) {
                const parsed = JSON.parse(cached);
                if (Array.isArray(parsed?.questions) && parsed.questions.length >= 10) {
                    return {
                        questions: stripInternalFields(parsed.questions, { includeAnswer: _includeAnswers }),
                        _rawQuestions: _includeAnswers ? parsed.questions : undefined,
                        istYmd,
                        bankTitle: parsed.bankTitle || '',
                        source: 'shared_cache',
                        mode: m,
                        category: cat,
                    };
                }
            }
        } catch (e) {
            console.warn('[kbcDailySharedBank] redis get', e?.message);
        }
    }

    const mongoRow = await KbcDailyQuestionBank.findOne({ istYmd, mode: m, category: cat }).lean();
    if (mongoRow?.questions?.length >= 10) {
        const payload = {
            questions: mongoRow.questions,
            bankTitle: mongoRow.bankTitle || '',
            istYmd,
            mode: m,
        };
        if (redis) {
            try {
                await redis.set(rkey, JSON.stringify(payload), 'EX', 48 * 3600);
            } catch (_) { /* ignore */ }
        }
        return {
            questions: stripInternalFields(mongoRow.questions, { includeAnswer: _includeAnswers }),
            _rawQuestions: _includeAnswers ? mongoRow.questions : undefined,
            istYmd,
            bankTitle: mongoRow.bankTitle || '',
            source: 'shared_mongo',
            mode: m,
            category: cat,
        };
    }

    let lockOk = false;
    if (redis) {
        try {
            lockOk = (await redis.set(lockKey, '1', 'EX', BUILD_LOCK_TTL_SEC, 'NX')) === 'OK';
        } catch (_) { /* ignore */ }
    } else {
        lockOk = true;
    }

    if (!lockOk && redis) {
        for (let i = 0; i < 24; i += 1) {
            await new Promise((r) => setTimeout(r, 2500));
            try {
                const cached = await redis.get(rkey);
                if (cached) {
                    const parsed = JSON.parse(cached);
                    if (parsed?.questions?.length >= 10) {
                        return {
                            questions: stripInternalFields(parsed.questions, { includeAnswer: _includeAnswers }),
                            _rawQuestions: _includeAnswers ? parsed.questions : undefined,
                            istYmd,
                            bankTitle: parsed.bankTitle || '',
                            source: 'shared_wait',
                            mode: m,
                            category: cat,
                        };
                    }
                }
            } catch (_) { /* retry */ }
        }
    }

    const seen = await loadRecentFingerprints(m, cat);
    const syllabus = m === 'gk' ? getGkSyllabus() : getCaSyllabusForCategory(cat);
    const bankTitle = m === 'gk' ? `Daily GK — ${istYmd}` : `Daily CA (${cat.toUpperCase()}) — ${istYmd}`;

    let picked = await generateQuestionsAiWaterfall({
        count: LADDER_COUNT,
        syllabusText: `${syllabus}\nIST date anchor: ${istYmd}. Fresh set — do not repeat stems from prior days.`,
        bankTitle,
        seen,
        mode: m,
    });
    picked = picked.slice(0, LADDER_COUNT);

    const storedQuestions = picked.map((q) => ({
        question: q.question || '',
        options: (q.options || []).slice(0, 4),
        answer: typeof q.answer === 'number' ? q.answer : 0,
        fingerprint: q._fp || '',
    }));

    const payload = { questions: storedQuestions, bankTitle, istYmd, mode: m, category: cat };

    try {
        await KbcDailyQuestionBank.findOneAndUpdate(
            { istYmd, mode: m, category: cat },
            {
                $set: {
                    questions: storedQuestions,
                    bankTitle,
                    generatedAt: new Date(),
                    finalized: false,
                },
            },
            { upsert: true, new: true }
        );
    } catch (e) {
        console.warn('[kbcDailySharedBank] mongo upsert', e?.message);
    }

    if (redis) {
        try {
            await redis.set(rkey, JSON.stringify(payload), 'EX', 48 * 3600);
            await redis.del(lockKey);
        } catch (e) {
            console.warn('[kbcDailySharedBank] redis set', e?.message);
        }
    }

    return {
        questions: stripInternalFields(storedQuestions, { includeAnswer: _includeAnswers }),
        _rawQuestions: _includeAnswers ? storedQuestions : undefined,
        istYmd,
        bankTitle,
        source: 'shared_fresh',
        mode: m,
        category: cat,
    };
}

/** Mark yesterday's banks finalized (archive flag). */
export async function finalizeSharedBanksForYmd(istYmd) {
    const res = await KbcDailyQuestionBank.updateMany(
        { istYmd, finalized: false },
        { $set: { finalized: true } }
    );
    return { marked: res.modifiedCount || 0, istYmd };
}

/** Pre-warm today's Daily GK bank so first player doesn't wait. */
export async function prewarmTodayDailyGkBank() {
    return getOrBuildSharedDailyBank({ mode: 'gk', category: 'gk' });
}

/** Pre-warm exam-specific Daily CA banks — same MCQs for all users today. */
export async function prewarmTodayDailyCaBanks() {
    const categories = ['upsc', 'ssc', 'banking', 'railway', 'neet', 'jee', 'defence', 'others'];
    const results = [];
    for (const category of categories) {
        try {
            const bank = await getOrBuildSharedDailyBank({ mode: 'ca', category });
            results.push({
                category,
                ok: (bank.questions?.length || 0) >= 10,
                qCount: bank.questions?.length || 0,
                source: bank.source,
            });
        } catch (e) {
            console.warn('[kbcDailySharedBank] CA prewarm', category, e?.message);
            results.push({ category, ok: false, error: e?.message });
        }
    }
    return results;
}

/** Optional: fetch archived bank by date (for admin / history). */
export async function getArchivedSharedBank({ mode, category, istYmd }) {
    const m = normalizeMode(mode);
    const cat = normalizeCategory(category, m);
    const row = await KbcDailyQuestionBank.findOne({ istYmd, mode: m, category: cat }).lean();
    if (!row?.questions?.length) return null;
    return {
        istYmd,
        mode: m,
        category: cat,
        bankTitle: row.bankTitle,
        questions: stripInternalFields(row.questions),
        finalized: !!row.finalized,
    };
}
