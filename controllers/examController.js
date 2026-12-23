/**
 * ======================================================================================
 * 🧠 TITAN UNIFIED CONTROLLER (Exam + Practice + Result Engine)
 * ======================================================================================
 * 🚀 Version     : 6.0.0 (Final Production Grade)
 * 🛡️ Security    : Server-Side Validation, Input Sanitization
 * 💾 Performance : .lean() queries, Aggregation Pipelines, Memory safe loops
 * 🔧 Fixes       : Syntax Errors, ID Return Logic, Result Fetching
 * ======================================================================================
 */

import mongoose from 'mongoose';
import moment from 'moment-timezone';
import redis from '../config/redis.js';
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import zlib from 'zlib';
import { promisify } from 'util';
import Exam from '../models/Exam.js';
import QuestionBank from '../models/QuestionBank.js';
import Question from '../models/Question.js';
import Result from '../models/resultModel.js';
import User from '../models/userModel.js';
import PracticeProgress from '../models/StudentProgress.js';
import MarketplaceBankPurchase from '../models/MarketplaceBankPurchase.js';
import BankImport from '../models/BankImport.js';
import { isStaffAdmin } from '../middleware/authMiddleware.js';
import { computeExamPsychology } from '../utils/examPsychology.js';
import { updateAnalyticsProfile } from './resultController.js';
import { syncStudyJourneyFromExamSubmit } from '../services/studyJourney/studyJourneyHook.js';
import { invalidateResultsDashboard } from '../services/dashboardResponseCache.js';
import { selectPracticeQuestions, clearSeenQuestions } from '../services/practiceSeenRedis.js';
import { shuffleArray } from '../utils/shuffleArray.js';
import { maybeUploadResultReportToR2 } from '../services/resultReportR2.js';
import {
    normalizeCreatorBranding,
    resolveCreatorBrandingForBankOrExam,
} from '../services/creatorBrandingResolver.js';
import crypto from 'crypto';

/** Resolve authenticated user id — cached auth users expose `.id`; lean docs use `._id`. */
function resolveAuthUserId(req) {
    const raw = req.user?._id ?? req.user?.id;
    if (raw == null || raw === '') return null;
    return typeof raw === 'string' ? raw : String(raw);
}
import { processReferralOnExamSubmit, sanitizeDeviceId } from '../services/referralRewardService.js';

const gunzip = promisify(zlib.gunzip);

const isCloudEnabled = !!(process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY);
const R2_BUCKET = process.env.R2_BUCKET_NAME;

// ── R2 / Cloudflare Object Storage client (mirrors bankController pattern) ──
const r2 = (process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY)
    ? new S3Client({
        region: "auto",
        endpoint: process.env.R2_ENDPOINT,
        credentials: {
            accessKeyId: process.env.R2_ACCESS_KEY_ID,
            secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
        },
    })
    : null;

// ======================================================================================
// 🛡️ UTILITY FUNCTIONS (Memory Safe Helpers)
// ======================================================================================

// 1. Async Handler to prevent crashes
const catchAsync = (fn) => (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
};

// 2. Standard Response Sender
const sendResponse = (res, statusCode, data, message) => {
    res.status(statusCode).json({
        success: true,
        message,
        ...data
    });
};

// 3. Error Thrower
const throwError = (statusCode, message) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    throw error;
};

/** PM2-friendly summary of submit body (avoids multi-MB JSON logs). */
function examTracePayloadSummary(body) {
    if (!body || typeof body !== 'object') return { raw: String(body) };
    const answers = body.answers;
    return {
        keys: Object.keys(body),
        answersLen: Array.isArray(answers) ? answers.length : null,
        bankId: body.bankId ?? null,
        bankIdsCount: Array.isArray(body.bankIds) ? body.bankIds.length : null,
        examId: body.examId ?? null,
        sessionId: body.sessionId ?? null,
        title: body.title ?? null,
        mode: body.mode ?? null,
        hasIntegrity: !!body.integrity,
        timeTakenSeconds: body.timeTakenSeconds ?? body.totalTimeTaken ?? null,
    };
}

function examTraceExit(res, status, payloadSummary) {
    console.log('[EXAM-TRACE] EXIT', { status, payload: payloadSummary });
}

const isTrueLike = (val) =>
    val === true || val === "true" || val === 1 || val === "1";

const OPT_LETTER_KEYS = ['A', 'B', 'C', 'D', 'E'];

/**
 * Find an option by letter key ('A'/'B'/'C'/'D') OR by MongoDB/string ID.
 * Returns the option object or null.
 */
const findOptionByKeyOrId = (options = [], keyOrId) => {
    if (keyOrId == null) return null;
    const val = String(keyOrId).trim();
    if (!val) return null;

    const letterIdx = OPT_LETTER_KEYS.indexOf(val.toUpperCase());
    if (letterIdx >= 0) return options[letterIdx] ?? null;

    const byId = options.find((o) => {
        const candidates = [
            o?.id,
            o?._id,
            o?.sourceId,
            o?.mongoOptionId,
            o?.optionId,
            o?.value,
        ];
        return candidates.some(
            (candidate) => candidate != null && String(candidate).trim() === val
        );
    });
    if (byId) return byId;

    // 'opt1' / 'opt2' format
    if (/^opt\d+$/i.test(val)) {
        const idx = parseInt(val.replace(/\D/g, ''), 10) - 1;
        return options[idx] ?? null;
    }

    // numeric index '0' / '1' / '2'
    if (!isNaN(parseInt(val, 10))) {
        const idx = parseInt(val, 10);
        return options[idx] ?? null;
    }
    return null;
};

/** Prefer option.isCorrect over stale correctAnswer text (fixes wrong server marks). */
const resolveCorrectAnswerKey = (q = {}) => {
    const options = Array.isArray(q.options) ? q.options : [];
    const correctIdx = options.findIndex((opt) => isTrueLike(opt?.isCorrect));
    if (correctIdx >= 0) {
        const opt = options[correctIdx] || {};
        const optId = opt.id ?? opt._id ?? null;
        if (optId !== null && optId !== undefined && String(optId).trim() !== "") {
            return String(optId).trim();
        }
        return `opt${correctIdx + 1}`;
    }

    const direct =
        q.correctAnswer ??
        q.right_ans ??
        q.correctOption ??
        q.answer ??
        q.correct ??
        null;
    if (direct !== null && direct !== undefined && String(direct).trim() !== "") {
        return String(direct).trim();
    }
    return null;
};

const optionIdentityKey = (opt) => {
    if (!opt || typeof opt !== "object") return "";
    return String(opt.id || opt._id || opt.sourceId || "").trim();
};

/** Index a question under _id / id / sourceId so mobile submit payloads always resolve. */
const registerQuestionInMap = (qMap, rawQ, entry) => {
    const keys = new Set();
    for (const raw of [rawQ?._id, rawQ?.id, rawQ?.sourceId, entry?._id, entry?.id]) {
        if (raw == null || String(raw).trim() === '') continue;
        keys.add(String(raw).trim());
    }
    for (const key of keys) {
        if (!qMap.has(key)) qMap.set(key, entry);
    }
};

/** Multi-section submits: compare resolved *submitted* IDs, not qMap.size (banks hold many extra Qs). */
const uniqueSubmittedQuestionIds = (ids) => [
    ...new Set((ids || []).map((id) => String(id).trim()).filter(Boolean)),
];

const countResolvedSubmittedIds = (qMap, submittedIds) =>
    uniqueSubmittedQuestionIds(submittedIds).filter((id) => qMap.has(id)).length;

const allSubmittedIdsResolved = (qMap, submittedIds) => {
    const needed = uniqueSubmittedQuestionIds(submittedIds);
    return needed.length > 0 && countResolvedSubmittedIds(qMap, needed) === needed.length;
};

const extractSolutionText = (q = {}) => {
    const s = q.solution;
    if (s != null && s !== '') {
        if (typeof s === 'object' && s.text) return String(s.text).trim();
        return String(s).trim();
    }
    return String(q.explanation || q.explanationText || '').trim();
};

const buildNormalizedQuestionEntry = (q, resolvedCorrect, mappedOpts, correctOpt, markDefaults = { positive: 4, negative: 1 }) => ({
    _id:           q._id || q.id,
    id:            q.id || q._id,
    questionText:  q.questionText || q.text || '',
    options:       mappedOpts,
    right_ans:     q.right_ans ?? null,
    correctAnswer: q.correctAnswer ?? q.answer ?? q.correct ?? null,
    correctOption: resolvedCorrect,
    correctText:   correctOpt?.text || '',
    solution:      extractSolutionText(q),
    marks:         q.marks ?? q.positiveMarks ?? markDefaults.positive,
    negative:      q.negative ?? q.negativeMarks ?? markDefaults.negative,
    section:       q.section || q.sectionName || 'General',
});

/**
 * 🧹 Helper: Flatten Questions from Bank
 * Handles both flat 'questions' array and nested 'sections'
 */
const flattenQuestions = (bank) => {
    if (!bank) return [];
    let questions = [];

    // 1. Root Questions
    if (Array.isArray(bank.questions) && bank.questions.length > 0) {
        questions = [...bank.questions];
    }

    // 2. Section Questions
    if (Array.isArray(bank.sections) && bank.sections.length > 0) {
        const sectionQs = bank.sections.flatMap(sec => sec.questions || []);
        questions = [...questions, ...sectionQs];
    }

    return questions;
};

/**
 * ☁️ Helper: Fetch & decompress question JSON from Cloudflare R2
 *
 * Fix v2 — two bugs patched:
 *   1. Regex now captures `.gz` extension  (old: /\.json/ → new: /\.json(\.gz)?/)
 *   2. Gzip decompression added            (files are stored as .json.gz)
 *   3. Extension fallback: tries .json.gz first, then bare .json (legacy banks)
 */
const fetchQuestionsFromR2 = async (fileUrl) => {
    if (!r2) throw new Error("R2 client not initialised. Check R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY env vars.");

    // Extract key — capture full path including optional .gz
    const keyMatch = fileUrl.match(/banks\/[^/?#]+\.json(\.gz)?/);
    if (!keyMatch) throw new Error(`Cannot extract R2 key from fileUrl: ${fileUrl}`);
    const fileKey = keyMatch[0]; // e.g. banks/uuid.json.gz  OR  banks/uuid.json

    // Build the list of keys to try in priority order:
    // If the stored fileUrl already ends .json.gz → try that first, then bare .json
    // If it ends .json (legacy) → try that first, then .json.gz
    const isGzipped  = fileKey.endsWith('.json.gz');
    const altKey     = isGzipped ? fileKey.replace(/\.gz$/, '') : `${fileKey}.gz`;
    const keysToTry  = [fileKey, altKey];

    let rawBuffer = null;
    let usedKey   = null;

    for (const key of keysToTry) {
        try {
            console.log(`☁️ [R2] Trying key: ${key}`);
            const response = await r2.send(new GetObjectCommand({
                Bucket: process.env.R2_BUCKET_NAME,
                Key: key,
            }));
            const chunks = [];
            for await (const chunk of response.Body) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            rawBuffer = Buffer.concat(chunks);
            usedKey   = key;
            break;
        } catch (err) {
            if (err.name === 'NoSuchKey' || err.message?.includes('does not exist') || err.$metadata?.httpStatusCode === 404) {
                console.warn(`⚠️ [R2] Key not found: ${key} — trying fallback…`);
                continue;
            }
            throw err; // real network / auth error — re-throw
        }
    }

    if (!rawBuffer) {
        throw new Error(`R2 key not found. Tried: ${keysToTry.join(', ')}`);
    }

    // Decompress if gzipped
    let jsonBuffer = rawBuffer;
    if (usedKey.endsWith('.gz')) {
        try {
            jsonBuffer = await gunzip(rawBuffer);
        } catch {
            // If gunzip fails the data might actually be plain JSON — fall through
            jsonBuffer = rawBuffer;
        }
    }

    const parsed = JSON.parse(jsonBuffer.toString('utf-8'));
    console.log(`✅ [R2] Loaded from ${usedKey} — ${(parsed.questions || []).length} root Qs, ${(parsed.sections || []).length} sections.`);
    return parsed;
};


// ======================================================================================
// 🎮 SECTION 1: PRACTICE & MOCK ENGINE
// ======================================================================================

/**
 * @desc    Get List of Question Banks
 * @route   GET /api/v1/exams/banks/list
 */
export const getBankList = catchAsync(async (req, res) => {
    const userId = req.user?._id;
    const isAdmin = isStaffAdmin(req.user);

    // Admin: all active banks. Users: own + imported + platform (isGlobal) only — never other tenants’ banks.
    let query = { isActive: true };
    if (!isAdmin) {
        const imports = await BankImport.find({ importedBy: userId }).select('bankId').lean();
        const importedIds = imports.map((i) => i.bankId).filter(Boolean);
        query = {
            isActive: true,
            $or: [
                { createdBy: userId },
                { _id: { $in: importedIds } },
                { isGlobal: true },
            ],
        };
    }

    const banks = await QuestionBank.find(query)
        .limit(100)
        .select('_id title subject config totalMarks difficulty createdBy')
        .lean();

    const formatted = banks.map(b => ({
        _id:            b._id,
        title:          b.title,
        subject:        b.subject,
        totalQuestions: b.config?.totalQuestions || 0,
        difficulty:     b.difficulty || 'Medium',
    }));

    sendResponse(res, 200, { banks: formatted, count: formatted.length }, "Bank list fetched");
});

/**
 * @desc    Generate Smart Practice Exam
 * @route   POST /api/v1/exams/practice/:id
 */
export const getPracticeQuestions = catchAsync(async (req, res) => {
    const bankId = req.params.id;
        const studentId = resolveAuthUserId(req) || '';
    const limit = parseInt(req.body.count) || 20;

    // ── SMART FINDER: supports both ObjectId and slug ─────────────────────────
    const query = mongoose.isValidObjectId(bankId) ? { _id: bankId } : { slug: bankId };
    const bankMeta = await QuestionBank.findOne(query)
        .select('+fileUrl +questions +sections +questions.options.isCorrect +sections.questions.options.isCorrect')
        .lean();

    if (!bankMeta) return res.status(404).json({ success: false, message: 'Bank not found' });

    // ── R2 HYDRATION BRIDGE ───────────────────────────────────────────────────
    let allQuestions = [];

    if (bankMeta.fileUrl) {
        console.log(`☁️ [PRACTICE] R2 hydration for bank ${bankId}: ${bankMeta.fileUrl}`);
        try {
            const r2Data = await fetchQuestionsFromR2(bankMeta.fileUrl);
            allQuestions = [
                ...(r2Data.sections?.flatMap(s => s.questions || []) || []),
                ...(r2Data.questions || []),
            ];
            console.log(`✅ [PRACTICE] R2 hydration successful — ${allQuestions.length} questions loaded.`);
        } catch (r2Err) {
            console.error(`🔥 [PRACTICE] R2 hydration failed for bank ${bankId}: ${r2Err.message}`);
            // Non-fatal — fall through to embedded MongoDB data below
        }
    }

    if (allQuestions.length === 0) {
        // Legacy banks whose questions are embedded in the document
        allQuestions = [
            ...(bankMeta.sections?.flatMap(s => s.questions) || []),
            ...(bankMeta.questions || []),
        ];
    }
    // ── END R2 HYDRATION BRIDGE ───────────────────────────────────────────────

    let questions = [];
    let mode      = 'fresh';
    let remaining = 0;

    const mapPracticeQuestion = ({ correctOption, explanation, ...q }) => ({
        ...q,
        options: (q.options || []).map(o => ({
            id:        o.id   || o._id,
            text:      o.text || "",
            image:     o.image || "",
            isCorrect: o.isCorrect === true || o.isCorrect === "true",
        })),
        correctAnswer: resolveCorrectAnswerKey(q),
    });

    // 2. ── Redis + Mongo non-repeat engine (Fisher-Yates shuffle) ───────────
    if (allQuestions.length > 0) {
        const pick = await selectPracticeQuestions(studentId, bankMeta._id, allQuestions, limit);
        remaining = pick.remaining;
        mode = pick.mode;

        if (pick.mode === 'exhausted' || !pick.selected.length) {
            return sendResponse(res, 200, {
                questions: [],
                remaining: 0,
                mode:      'exhausted',
                message:   'All questions in this bank have been attempted. Reset your history to continue.',
            }, "Bank exhausted");
        }

        questions = pick.selected.map(mapPracticeQuestion);
    }

    // 3. Last-resort fallback — legacy banks stored entirely in the Question collection
    if (questions.length === 0) {
        const legacyCandidates = await Question.find({
            bankId: new mongoose.Types.ObjectId(bankMeta._id),
        })
            .select('_id questionText options type marks negative image section correctOption answer correctAnswer right_ans')
            .lean();

        const pick = await selectPracticeQuestions(studentId, bankMeta._id, legacyCandidates, limit);
        remaining = pick.remaining;
        mode = pick.mode;

        if (pick.mode === 'exhausted' || !pick.selected.length) {
            return sendResponse(res, 200, {
                questions: [],
                remaining: 0,
                mode:      'exhausted',
                message:   'All questions in this bank have been attempted. Reset your history to continue.',
            }, "Bank exhausted");
        }

        questions = pick.selected.map((q) => ({
            ...mapPracticeQuestion(q),
            options: (q.options || []).map((o) => ({
                ...o,
                id: o.id || o._id,
                isCorrect: isTrueLike(o.isCorrect),
            })),
        }));
    }

    if (questions.length === 0) {
        return sendResponse(res, 200, { questions: [], remaining: 0, message: "Bank is empty" }, "No questions found");
    }

    sendResponse(res, 200, {
        questions, 
        remaining,
        mode,
        title: "Practice Set",
        total: questions.length,
    }, "Questions generated");
});

/**
 * @desc    Generate Self Mock (True Random)
 * @route   POST /api/v1/exams/self-mock/:id
 *
 * FLAW-01: Verifies paid-bank purchase before serving questions.
 * The bank owner always has access; other users must have a MarketplaceBankPurchase record.
 */
export const createSelfMock = catchAsync(async (req, res) => {
    const { id: bankId } = req.params;
    const limit = Math.min(parseInt(req.body.count) || 50, 100);
    const userId = resolveAuthUserId(req);

    // FLAW-01: Verify paid-bank access before querying questions
    const bank = await QuestionBank.findById(bankId)
        .select('+fileUrl +questions +sections +questions.options.isCorrect +sections.questions.options.isCorrect paidConfig createdBy title config')
        .lean();
    if (!bank) throwError(404, "Bank not found");

    const isOwner = String(bank.createdBy?._id || bank.createdBy) === String(userId);
    if (!isOwner && bank.paidConfig?.isPaid) {
        const hasPurchased = await MarketplaceBankPurchase.findOne({ bankId, buyerId: userId }).lean();
        if (!hasPurchased) {
            return res.status(402).json({
                success: false,
                message: 'This is a paid bank. Purchase it first to take a self mock.',
            });
        }
    }

    // ── R2 Hydration: load questions from cloud if bank uses R2 storage ──────
    let allQuestions = [];
    if (bank.fileUrl && r2) {
        try {
            const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
            allQuestions = [
                ...(r2Data.sections?.flatMap(s => s.questions || []) || []),
                ...(r2Data.questions || []),
            ];
            console.log(`☁️ [SELF-MOCK] R2 hydrated ${allQuestions.length} questions for bank ${bankId}`);
        } catch (r2Err) {
            console.warn(`⚠️ [SELF-MOCK] R2 hydration failed — falling back to embedded: ${r2Err.message}`);
        }
    }

    // Fall back to embedded or Question collection
    if (allQuestions.length === 0) {
        allQuestions = flattenQuestions(bank);
    }

    if (allQuestions.length === 0) {
        // Last resort: legacy Question collection
        allQuestions = await Question.aggregate([
            { $match: { bankId: new mongoose.Types.ObjectId(bankId) } },
            { $sample: { size: limit } },
            { $project: { correctOption: 0, explanation: 0 } },
        ]);
    }

    if (!allQuestions.length) throwError(404, "No questions available in this bank");

    const safeLimit = Math.min(limit, allQuestions.length);
    const selected = shuffleArray(allQuestions)
        .slice(0, safeLimit)
        .map(({ correctOption, explanation, ...q }) => ({
            ...q,
            options: (q.options || []).map(o => ({
                id:   o.id   || o._id,
                text: o.text || '',
                image: o.image || '',
            })),
        }));

    sendResponse(res, 200, { 
        examTitle: bank.title || "Self Mock Test",
        duration: safeLimit * 60, // 1 min per question
        questions: selected,
        total: selected.length,
    }, "Self mock generated");
});

/**
 * @desc    Reset Practice History
 * @route   POST /api/v1/exams/practice/reset/:id
 */
export const resetPracticeSession = catchAsync(async (req, res) => {
    const { id: bankId } = req.params;
        const studentId = resolveAuthUserId(req) || '';
    const query = mongoose.isValidObjectId(bankId) ? { _id: bankId } : { slug: bankId };
    const bank = await QuestionBank.findOne(query).select('_id').lean();
    if (!bank) {
        return res.status(404).json({ success: false, message: 'Bank not found' });
    }

    await clearSeenQuestions(studentId, bank._id);

    sendResponse(res, 200, {}, "History reset successfully");
});


// ======================================================================================
// 📝 SECTION 2: EXAM MANAGEMENT (Admin/Student)
// ======================================================================================

/**
 * @desc    Create New Exam
 * @route   POST /api/v1/exams/create
 */
export const createExam = catchAsync(async (req, res) => {
    const newExam = await Exam.create({
        ...req.body,
        createdBy: resolveAuthUserId(req),
        status: 'scheduled' // Default status
    });
    sendResponse(res, 201, { exam: newExam }, "Exam created successfully");
});

/**
 * @desc    Update Exam
 * @route   PATCH /api/v1/exams/update/:id
 */
export const updateExam = catchAsync(async (req, res) => {
    const exam = await Exam.findById(req.params.id);
    if (!exam) throwError(404, "Exam not found");

    if (!isStaffAdmin(req.user)) {
        const ownerId = exam.createdBy || exam.creatorId;
        const authUid = resolveAuthUserId(req) || '';
        if (!ownerId || ownerId.toString() !== authUid) {
            throwError(403, "Not authorized");
        }
    }

    const updatedExam = await Exam.findByIdAndUpdate(req.params.id, req.body, { new: true });
    sendResponse(res, 200, { exam: updatedExam }, "Exam updated");
});

/**
 * @desc    Delete Exam
 * @route   DELETE /api/v1/exams/delete/:id
 */
export const deleteExam = catchAsync(async (req, res) => {
    const exam = await Exam.findById(req.params.id);
    if (!exam) throwError(404, "Exam not found");
    if (!isStaffAdmin(req.user)) {
        const ownerId = exam.createdBy || exam.creatorId;
        const authUid = resolveAuthUserId(req) || '';
        if (!ownerId || ownerId.toString() !== authUid) {
            throwError(403, "Not authorized");
        }
    }
    await Exam.findByIdAndDelete(req.params.id);
    sendResponse(res, 200, {}, "Exam deleted");
});

/**
 * @desc    Get Exam Details (Instruction Page)
 * @route   GET /api/v1/exams/:id
 *
 * CRIT-01: Records the server-authoritative exam start timestamp in Redis so that
 * the submit guard (verifyTimeWindow) can enforce a strict server-side time window.
 * Key: exam:session:{userId}:{id}  TTL: exam duration + 10-minute buffer
 */
export const getExamDetails = catchAsync(async (req, res) => {
    const examDoc = await Exam.findById(req.params.id).populate('questions');
    let data;

    if (examDoc) {
        if (!isStaffAdmin(req.user) && !examDoc.canAccess(req.user)) {
            throwError(403, "Not authorized to view this exam");
        }
        data = examDoc.toObject({ virtuals: true });
    } else {
        const bankDoc = await QuestionBank.findById(req.params.id);
        if (!bankDoc) throwError(404, "Exam/Bank not found");

        const userId = req.user?._id;
        if (!isStaffAdmin(req.user) && userId) {
            const isOwner = String(bankDoc.createdBy) === String(userId);
            const isPlatform = bankDoc.isGlobal === true;
            const tags = bankDoc.tags || [];
            const isCommunityAi = Array.isArray(tags) && tags.some((t) => String(t).toLowerCase() === 'ai generated');
            const listedPublic =
                (bankDoc.isPublished === true && bankDoc.isActive !== false)
                || isCommunityAi
                || isPlatform;
            let hasImport = false;
            if (!isOwner && !isPlatform && !listedPublic) {
                hasImport = await BankImport.exists({ bankId: bankDoc._id, importedBy: userId });
            }
            if (!isOwner && !isPlatform && !listedPublic && !hasImport) {
                throwError(403, "Not authorized to view this question bank");
            }
        } else if (!isStaffAdmin(req.user)) {
            throwError(403, "Not authorized");
        }

        data = bankDoc.toObject({ virtuals: true });
    }

    // CRIT-01: Stamp server-side exam start time in Redis — client clock is NOT trusted
    const userId = req.user?._id;
    if (userId && redis && redis.status === 'ready') {
        const durationMins = data.config?.totalDuration || data.duration || 60;
        const ttlSecs = (durationMins * 60) + 600; // duration + 10-min safety buffer
        const sessionKey = `exam:session:${userId}:${req.params.id}`;
        await redis.setex(sessionKey, ttlSecs, Date.now().toString()).catch(() => {});
    }

    let resolvedCreatorBranding = null;
    try {
        resolvedCreatorBranding = await resolveCreatorBrandingForBankOrExam({
            examDoc: examDoc ? data : null,
            bankDoc: examDoc ? null : data,
            creatorCode: req.query?.creatorCode || data?.creatorCode || '',
        });
        if (resolvedCreatorBranding) {
            data.creatorBranding = resolvedCreatorBranding;
        }
    } catch (_) {}

    sendResponse(res, 200, {
        exam: data,
        ...(resolvedCreatorBranding ? { creatorBranding: resolvedCreatorBranding } : {}),
        totalQuestions: data.questions?.length || data.config?.totalQuestions || 0,
    }, "Details fetched");
});

/**
 * @desc    List Exams (Feed)
 * @route   GET /api/v1/exams
 */
export const listExams = catchAsync(async (req, res) => {
    const userId = resolveAuthUserId(req);
    const base = { status: 'scheduled' };
    const query = isStaffAdmin(req.user)
        ? base
        : {
            ...base,
            $or: [
                { createdBy: userId },
                { isGlobal: true },
            ],
        };

    const exams = await Exam.find(query)
        // Keep list responses lightweight to reduce TTFB (avoid sending sections/questions blobs).
        .select('title slug thumbnailUrl bannerUrl category subCategory tags difficulty languages duration startTime endTime status totalMarks totalQuestions passMarks access authorName createdBy isGlobal')
        .sort({ startTime: 1 })
        .limit(20)
        .populate('createdBy', 'name')
        .lean();
    sendResponse(res, 200, { exams }, "Exams listed");
});

/**
 * @desc    Get upcoming scheduled exams (startTime >= now)
 * @route   GET /api/v1/exams/upcoming
 */
export const getUpcomingExams = catchAsync(async (req, res) => {
    const now = new Date();
    const limit = Math.min(20, Math.max(1, parseInt(req.query.limit) || 10));
    const userId = resolveAuthUserId(req);
    const timeFilter = { status: 'scheduled', startTime: { $gte: now } };
    const query = isStaffAdmin(req.user)
        ? timeFilter
        : {
            ...timeFilter,
            $or: [
                { createdBy: userId },
                { isGlobal: true },
            ],
        };

    const exams = await Exam.find(query)
        .select('title slug thumbnailUrl bannerUrl category subCategory tags difficulty languages duration startTime endTime status totalMarks totalQuestions passMarks access authorName createdBy isGlobal')
        .sort({ startTime: 1 })
        .limit(limit)
        .lean();
    sendResponse(res, 200, { exams }, "Upcoming exams fetched");
});


// ======================================================================================
// 🚀 SECTION 3: SUBMISSION ENGINE (The Heart)
// ======================================================================================


const parseFiniteNumber = (...candidates) => {
    for (const val of candidates) {
        if (val == null) continue;
        if (typeof val === 'string' && val.trim() === '') continue;
        const n = Number(val);
        if (Number.isFinite(n)) return n;
    }
    return undefined;
};

/**
 * Server-side exam grading (shared by submitExam and saveLocalResult).
 * Never trusts client score / isCorrect — only selectedOptionId + DB truth map.
 */
export async function gradeExamSubmission(body) {
    const {
        bankId,
        bankIds,
        examId,
        answers,
        evaluateMarked: evaluateMarkedInput,
        studentId: studentIdInput,
    } = body;
    const timeTakenSeconds = body.timeTakenSeconds ?? body.totalTimeTaken ?? 0;

    if (!studentIdInput) {
        throwError(401, 'Not authorized');
    }
    if (!answers || !Array.isArray(answers) || answers.length === 0) {
        throwError(400, 'Invalid submission data');
    }
    const studentId = String(studentIdInput);
    const evaluateMarked = evaluateMarkedInput !== false;

        const questionIds = answers.map(a => a.questionId).filter(Boolean);
        const submittedIdCount = uniqueSubmittedQuestionIds(questionIds).length;
        const normalizedBankIds = Array.from(
            new Set(
                [bankId, ...(Array.isArray(bankIds) ? bankIds : [])]
                    .filter(Boolean)
                    .map(String)
            )
        );
        console.log(`📦 [TITAN] ${answers.length} answers | Student: ${studentId} | Exam: ${examId || 'N/A'} | Banks: ${normalizedBankIds.join(', ') || 'N/A'}`);

        let examDoc = null;
        if (examId) {
            try {
                examDoc = await Exam.findById(examId).select('questions config').lean();
            } catch (e) {
                console.warn(`⚠️ [TITAN] Exam prefetch failed (non-fatal): ${e.message}`);
            }
        }

        // ── 2. MULTI-SOURCE TRUTH MAP BUILD ──────────────────────────────────────
        //    Resolves correct answers even when questions live outside the Question
        //    collection (e.g. embedded in Exam doc or streamed from R2/QuestionBank).
        const qMap = new Map(); // key: questionId string → value: normalized question obj
        let bankMarkDefaults = { positive: 4, negative: 1 };

        // ── Source A: Question collection ─────────────────────────────────────────
        const dbQuestions = await Question.find({ _id: { $in: questionIds } })
            .select('_id id questionText text correctOption answer correctAnswer right_ans +options.id +options._id +options.isCorrect options.text marks negative negativeMarks section +solution')
            .lean();
        for (const q of dbQuestions) {
            const resolvedCorrect = resolveCorrectAnswerKey(q);
            const mappedOpts = (q.options || []).map((o, idx) => ({
                id: String(o.id || o._id || `opt${idx + 1}`),
                _id: o?._id != null ? String(o._id) : '',
                sourceId: o?.id != null ? String(o.id) : '',
                text: o?.text || '',
            }));
            const correctOpt = findOptionByKeyOrId(mappedOpts, resolvedCorrect)
                || mappedOpts.find((_, i) => isTrueLike((q.options || [])[i]?.isCorrect));
            registerQuestionInMap(qMap, q, buildNormalizedQuestionEntry(
                q, resolvedCorrect, mappedOpts, correctOpt, bankMarkDefaults,
            ));
        }
        console.log(`🔍 [TITAN] Source A (Question coll): ${countResolvedSubmittedIds(qMap, questionIds)}/${submittedIdCount} resolved`);

        // ── Source B: Exam embedded questions ─────────────────────────────────────
        if (examDoc && !allSubmittedIdsResolved(qMap, questionIds)) {
            const embedded = Array.isArray(examDoc?.questions) ? examDoc.questions : [];
            let addedB = 0;
            for (const q of embedded) {
                const key = String(q._id || q.id || "");
                if (key && !qMap.has(key)) {
                    const resolvedCorrect = resolveCorrectAnswerKey(q);
                    const mappedOpts = (q.options || []).map((o, idx) => ({
                        id: String(o.id || o._id || `opt${idx + 1}`),
                        _id: o?._id != null ? String(o._id) : '',
                        sourceId: o?.id != null ? String(o.id) : '',
                        text: o?.text || '',
                    }));
                    const correctOpt = findOptionByKeyOrId(mappedOpts, resolvedCorrect)
                        || mappedOpts.find((_, i) => isTrueLike((q.options || [])[i]?.isCorrect));
                    registerQuestionInMap(qMap, q, buildNormalizedQuestionEntry(
                        q, resolvedCorrect, mappedOpts, correctOpt, bankMarkDefaults,
                    ));
                    addedB++;
                }
            }
            console.log(`🔍 [TITAN] Source B (Exam embed): +${addedB} | Total: ${countResolvedSubmittedIds(qMap, questionIds)}/${submittedIdCount}`);
        }

        // ── Source C: QuestionBank + optional R2 cloud fetch ──────────────────────
        if (normalizedBankIds.length > 0 && !allSubmittedIdsResolved(qMap, questionIds)) {
            for (const currentBankId of normalizedBankIds) {
                if (allSubmittedIdsResolved(qMap, questionIds)) break;
                try {
                    const bankDoc = await QuestionBank.findById(currentBankId)
                        .select('+fileUrl +questions +questions.options.isCorrect +questions.solution +sections +sections.questions +sections.questions.options.isCorrect +sections.questions.solution +config')
                        .lean();
                    if (!bankDoc) continue;

                    const thisBankDefaults = {
                        positive: parseFiniteNumber(bankDoc.config?.marksPerQuestion) ?? 4,
                        negative: parseFiniteNumber(
                            bankDoc.config?.negativeMarks,
                            bankDoc.config?.negativeMark,
                        ) ?? 1,
                    };
                    bankMarkDefaults = thisBankDefaults;

                    let bankQs = [];
                    if (bankDoc.fileUrl && r2) {
                        try {
                            const r2Data = await fetchQuestionsFromR2(bankDoc.fileUrl);
                            bankQs = [
                                ...(r2Data.sections?.flatMap(s => s.questions || []) || []),
                                ...(r2Data.questions || []),
                            ];
                            console.log(`☁️ [TITAN] Source C R2 (${currentBankId}): ${bankQs.length} questions fetched`);
                        } catch (r2e) {
                            console.warn(`⚠️ [TITAN] R2 fetch failed for bank ${currentBankId}, fallback to DB embed: ${r2e.message}`);
                        }
                    }

                    if (bankQs.length === 0) {
                        bankQs = [
                            ...(bankDoc.sections?.flatMap(s => s.questions || []) || []),
                            ...(bankDoc.questions || []),
                        ];
                    }

                    let addedC = 0;
                    for (const q of bankQs) {
                        const key = String(q._id || q.id || "");
                        if (!key || qMap.has(key)) continue;
                        const resolvedCorrect = resolveCorrectAnswerKey(q);
                        const mappedOpts = (q.options || []).map((o, idx) => ({
                            id: String(o.id || o._id || `opt${idx + 1}`),
                            _id: o?._id != null ? String(o._id) : '',
                            sourceId: o?.id != null ? String(o.id) : '',
                            text: o?.text || '',
                        }));
                        const correctOpt = findOptionByKeyOrId(mappedOpts, resolvedCorrect)
                            || mappedOpts.find((_, i) => isTrueLike((q.options || [])[i]?.isCorrect));
                        registerQuestionInMap(qMap, q, buildNormalizedQuestionEntry(
                            q, resolvedCorrect, mappedOpts, correctOpt, thisBankDefaults,
                        ));
                        addedC++;
                    }
                    console.log(`🔍 [TITAN] Source C (Bank/R2:${currentBankId}): +${addedC} | Total: ${countResolvedSubmittedIds(qMap, questionIds)}/${submittedIdCount}`);
                } catch (e) {
                    console.warn(`⚠️ [TITAN] Bank lookup failed for ${currentBankId} (non-fatal): ${e.message}`);
                }
            }
        }

        console.log(`🗺️ [TITAN] Truth map FINAL: ${countResolvedSubmittedIds(qMap, questionIds)}/${submittedIdCount} submitted questions resolved`);

        // Mock-test builder / app may send custom +marks / −negative (overrides bank defaults).
        const bodyPos = parseFiniteNumber(
            body.marksPerQuestion,
            body.markingScheme?.positive,
            body.positiveMarks,
        );
        const bodyNeg = parseFiniteNumber(
            body.negativeMarks,
            body.markingScheme?.negative,
            body.negativeMark,
        );
        const hasExplicitBodyPos = bodyPos !== undefined && bodyPos > 0;
        const hasExplicitBodyNeg = bodyNeg !== undefined && bodyNeg >= 0;
        if (hasExplicitBodyPos) {
            bankMarkDefaults.positive = bodyPos;
        }
        if (hasExplicitBodyNeg) {
            bankMarkDefaults.negative = bodyNeg;
        }

        const defaultPos = hasExplicitBodyPos
            ? bodyPos
            : (parseFiniteNumber(examDoc?.config?.correctMark, bankMarkDefaults.positive) ?? 4);
        const defaultNeg = hasExplicitBodyNeg
            ? bodyNeg
            : (parseFiniteNumber(examDoc?.config?.negativeMark, bankMarkDefaults.negative) ?? 1);

        // ── 3. NTA STANDARD EVALUATION LOOP ──────────────────────────────────────
        let score             = 0;
        let correctCount      = 0;
        let wrongCount        = 0;
        let unattemptedCount  = 0;
        let markedReviewCorrect = 0;
        let markedReviewWrong   = 0;
        let markedReviewSkipped = 0;
        let maxPossibleMarks    = 0;
        let sumPositiveAwarded  = 0;
        let sumNegativeApplied  = 0;
        let sumNegativeScheme   = 0;
        const detailedResults   = [];
        const sectionStats      = {};

        for (const ans of answers) {
            const dbQ = qMap.get(String(ans.questionId));
            if (!dbQ) {
                console.warn(`⚠️ [TITAN] QID ${ans.questionId} not found in any source — excluded from scoring`);
                continue;
            }

            // Use pre-resolved key from truth map (grading must not re-derive without isCorrect flags).
            const correctOption = dbQ.correctOption ?? resolveCorrectAnswerKey(dbQ);

            const ansPos = parseFiniteNumber(ans.marksPerQuestion, ans.marks, ans.positiveMarks);
            const posMark = (ansPos !== undefined && ansPos > 0)
                ? ansPos
                : (hasExplicitBodyPos
                    ? defaultPos
                    : (parseFiniteNumber(dbQ.marks, dbQ.positiveMarks, defaultPos) ?? 4));
            const ansNeg = parseFiniteNumber(ans.negativeMarks, ans.negative, ans.negativeMark);
            const negMark = (ansNeg !== undefined && ansNeg >= 0)
                ? ansNeg
                : (hasExplicitBodyNeg
                    ? defaultNeg
                    : (parseFiniteNumber(dbQ.negative, dbQ.negativeMarks, defaultNeg) ?? 1));
            const secName = dbQ.section || 'General';

            maxPossibleMarks += Number.isFinite(posMark) ? posMark : 0;
            sumNegativeScheme += Number.isFinite(negMark) ? negMark : 0;

            const isMarkedForReview = !!(ans.isMarkedForReview ?? ans.isMarked);

            if (!sectionStats[secName]) sectionStats[secName] = { correct: 0, wrong: 0, total: 0 };
            sectionStats[secName].total++;

            let isCorrect     = false;
            let marksObtained = 0;
            let qStatus       = 'skipped';

            const rawUser  = ans.selectedOptionId ?? ans.selectedOption ?? null;
            const hasAnswer = rawUser != null
                && String(rawUser).trim() !== ''
                && String(rawUser).trim().toLowerCase() !== 'none';

            if (hasAnswer) {
                if (correctOption == null) {
                    // DB answer is missing — warn and do NOT penalise
                    const resolvedQid = dbQ._id || dbQ.id || ans.questionId;
                    console.warn(`⚠️ [TITAN] QID ${resolvedQid} | User: ${rawUser} | DB: [MISSING] — no penalty applied`);
                    qStatus = 'skipped';
                    unattemptedCount++;
                } else {
                    // TYPE-SAFE comparison: stringify + trim both sides
                    const uAns = String(rawUser).trim();
                    const cAns = String(correctOption).trim();
                    const selectedResolvedOpt = findOptionByKeyOrId(dbQ.options || [], uAns);
                    const correctResolvedOpt =
                        findOptionByKeyOrId(dbQ.options || [], cAns)
                        || (dbQ.options || []).find((_, i) => isTrueLike((dbQ.options || [])[i]?.isCorrect));
                    const selKey = optionIdentityKey(selectedResolvedOpt);
                    const corKey = optionIdentityKey(correctResolvedOpt);
                    isCorrect = selKey && corKey
                        ? selKey === corKey
                        : (uAns === cAns);

                    if (isMarkedForReview && !evaluateMarked) {
                        // Zero-mark review mode: keep review analytics but no scoring impact.
                        marksObtained = 0;
                        if (isCorrect) {
                            markedReviewCorrect++;
                            qStatus = 'answered_review_zero_correct';
                        } else {
                            markedReviewWrong++;
                            qStatus = 'answered_review_zero_wrong';
                        }
                    } else if (isCorrect) {
                        // ── CORRECT ───────────────────────────────────────────────
                        correctCount++;
                        score        += posMark;
                        marksObtained = posMark;
                        sumPositiveAwarded += posMark;
                        sectionStats[secName].correct++;
                        qStatus = isMarkedForReview ? 'answered_review_correct' : 'correct';
                        if (isMarkedForReview) markedReviewCorrect++;
                    } else {
                        // ── WRONG ─────────────────────────────────────────────────
                        wrongCount++;
                        score        -= negMark;
                        marksObtained = negMark > 0 ? -negMark : 0;
                        sumNegativeApplied += Number.isFinite(negMark) ? negMark : 0;
                        sectionStats[secName].wrong++;
                        qStatus = isMarkedForReview ? 'answered_review_wrong' : 'wrong';
                        if (isMarkedForReview) markedReviewWrong++;
                    }

                    console.log(
                        `QID: ${dbQ._id || dbQ.id || ans.questionId} | User: ${uAns} | DB: ${cAns}` +
                        ` | Status: ${qStatus}` +
                        ` | Points: ${marksObtained > 0 ? '+' : ''}${marksObtained}`
                    );
                }
            } else {
                // No selection made
                if (isMarkedForReview) {
                    markedReviewSkipped++;
                    qStatus = 'review_skipped';
                } else {
                    unattemptedCount++;
                }
                console.log(`QID: ${dbQ._id || dbQ.id || ans.questionId} | User: none | DB: ${correctOption ?? 'N/A'} | Status: ${qStatus} | Points: 0`);
            }

            // Resolve selected option text for display in result review
            const selectedOpt = findOptionByKeyOrId(dbQ.options || [], rawUser);
            const correctOpt  = findOptionByKeyOrId(dbQ.options || [], correctOption)
                || (dbQ.options || []).find((_, i) => isTrueLike((dbQ.options || [])[i]?.isCorrect));

            detailedResults.push({
                questionId:       dbQ._id || dbQ.id || ans.questionId,
                question:         dbQ.questionText || '',
                questionText:     dbQ.questionText || '',
                selectedOptionId: rawUser || null,
                selectedText:     selectedOpt?.text || ans.selectedText || '—',
                correctOptionId:  correctOption,
                correctText:      correctOpt?.text || dbQ.correctText || '',
                options:          dbQ.options || [],
                isCorrect,
                isMarkedForReview,
                marks:            posMark,
                negative:         negMark,
                marksObtained,
                scoreAwarded:     marksObtained,
                status:           qStatus.toUpperCase(),
                timeTaken:        ans.timeTaken || 0,
                section:          secName,
                solution:         dbQ.solution || '',
            });
        }

        const markedReviewTotal = markedReviewCorrect + markedReviewWrong + markedReviewSkipped;

        // ── 4. RESULT SUMMARY ─────────────────────────────────────────────────────
        const totalAnswered = correctCount + wrongCount;
        const accuracy = totalAnswered > 0
            ? parseFloat(((correctCount / totalAnswered) * 100).toFixed(2))
            : 0;
        const totalQs = answers.length;

        const totalMarks = maxPossibleMarks;
        const firstResolved = qMap.size > 0 ? qMap.values().next().value : null;
        const roundScheme = (n) => parseFloat(Number(n).toFixed(4));
        const stdPosMark =
            totalQs > 0 && totalMarks > 0
                ? roundScheme(totalMarks / totalQs)
                : (parseFiniteNumber(firstResolved?.marks, firstResolved?.positiveMarks, defaultPos) ?? 4);
        const stdNegMark =
            wrongCount > 0
                ? roundScheme(sumNegativeApplied / wrongCount)
                : totalQs > 0
                    ? roundScheme(sumNegativeScheme / totalQs)
                    : (hasExplicitBodyNeg
                        ? defaultNeg
                        : (parseFiniteNumber(firstResolved?.negative, firstResolved?.negativeMarks, defaultNeg) ?? 1));

        const percentage = totalMarks > 0
            ? parseFloat(((score / totalMarks) * 100).toFixed(2))
            : 0;

        console.log(`\n📊 [TITAN RESULT SUMMARY] ${'─'.repeat(40)}`);
        console.log(`   Evaluation   : ${evaluateMarked ? 'NTA-Standard' : 'Zero-Mark-Review'} | evaluateMarked = ${evaluateMarked}`);
        console.log(`   Total Points : ${score.toFixed(2)} / ${totalMarks}`);
        console.log(`   Correct      : ${correctCount}   Wrong: ${wrongCount}   Skipped: ${unattemptedCount}`);
        console.log(`   Accuracy     : ${accuracy}%   Percentage: ${percentage}%`);
        console.log(`   Marked Rev   : ${markedReviewTotal}  (C:${markedReviewCorrect} W:${markedReviewWrong} S:${markedReviewSkipped})`);

    return {
        studentId,
        bankId,
        bankIds,
        examId,
        normalizedBankIds,
        questionIds,
        detailedResults,
        score,
        correctCount,
        wrongCount,
        unattemptedCount,
        markedReviewCorrect,
        markedReviewWrong,
        markedReviewSkipped,
        markedReviewTotal,
        sumPositiveAwarded,
        sumNegativeApplied,
        totalMarks,
        totalQs,
        accuracy,
        percentage,
        sectionStats,
        evaluateMarked,
        stdPosMark,
        stdNegMark,
        timeTakenSeconds,
        qMapResolved: qMap.size,
    };
}

/**
 * @desc    Submit Exam & Calculate Result  (NTA-Standard v7)
 * @route   POST /api/v1/exams/submit
 *
 * EVALUATION RULES (NTA Standard — hardcoded, zero-marking removed):
 *   ANSWERED                     → evaluate  (+pos correct | −neg wrong)
 *   ANSWERED & MARKED FOR REVIEW → evaluate  (+pos correct | −neg wrong)
 *   MARKED FOR REVIEW (no ans)   → 0 marks
 *   NOT ANSWERED / NOT VISITED   → 0 marks
 *
 * TRUTH MAP BUILD ORDER (multi-source, prevents "DB: empty" bug):
 *   A. Question collection (standalone questions)
 *   B. Exam embedded questions  (if examId provided)
 *   C. QuestionBank + R2 cloud  (if bankId provided)
 *
 * CORRECT-ANSWER FIELDS tried in order: correctAnswer → right_ans → correctOption → answer
 * MISSING ANSWER FALLBACK: warn + skip (never penalise the student)
 * COMPARISON: String(user).trim() === String(db).trim()  (type-safe)
 */
export const submitExam = catchAsync(async (req, res) => {
    console.log(`[EXAM-SUBMIT] Incoming request from User: ${req.user?.id} | Session: ${req.body.sessionId}`);
    console.log("\n🟡 [TITAN DEBUG] HIT: /api/v1/exams/submit");
    console.log("🚨 [BACKEND-DEBUG] Incoming Submit Payload:", JSON.stringify(req.body).substring(0, 500) + "... [TRUNCATED]");
    const perfStart = Date.now();

    console.log('[EXAM-TRACE] ENTRY POST /api/v1/exams/submit', {
        payloadStructure: examTracePayloadSummary(req.body),
        firstAnswerKeys:
            Array.isArray(req.body?.answers) && req.body.answers[0]
                ? Object.keys(req.body.answers[0])
                : null,
        user: req.user
            ? {
                  _id: req.user._id,
                  id: req.user.id,
                  studentId: req.user.studentId,
                  role: req.user.role,
              }
            : null,
        origin: req.get('origin') || null,
        referer: req.get('referer') || null,
        host: req.get('host') || null,
        ip: req.ip || req.socket?.remoteAddress || null,
    });

    try {
        const { integrity } = req.body;
        const timeTakenSeconds = req.body.timeTakenSeconds ?? req.body.totalTimeTaken ?? 0;
        const studentId = resolveAuthUserId(req);
        if (!studentId) {
            throwError(401, 'Not authorized');
        }

        const graded = await gradeExamSubmission({ ...req.body, studentId });
        const {
            bankId,
            normalizedBankIds,
            examId,
            questionIds,
            detailedResults,
            score,
            correctCount,
            wrongCount,
            unattemptedCount,
            markedReviewCorrect,
            markedReviewWrong,
            markedReviewSkipped,
            markedReviewTotal,
            sumPositiveAwarded,
            sumNegativeApplied,
            totalMarks,
            totalQs,
            accuracy,
            percentage,
            sectionStats,
            evaluateMarked,
            stdPosMark,
            stdNegMark,
        } = graded;

        console.log(`\n📊 [TITAN RESULT SUMMARY] ${'─'.repeat(40)}`);
        console.log(`   Evaluation   : ${evaluateMarked ? 'NTA-Standard' : 'Zero-Mark-Review'} | evaluateMarked = ${evaluateMarked}`);
        console.log(`   Total Points : ${score.toFixed(2)} / ${totalMarks}`);
        console.log(`   Correct      : ${correctCount}   Wrong: ${wrongCount}   Skipped: ${unattemptedCount}`);
        console.log(`   Accuracy     : ${accuracy}%   Percentage: ${percentage}%`);
        console.log(`   Marked Rev   : ${markedReviewTotal}  (C:${markedReviewCorrect} W:${markedReviewWrong} S:${markedReviewSkipped})`);
        console.log(`${'─'.repeat(55)}`);

        // ── 5. SAVE RESULT ────────────────────────────────────────────────────────
        const safeBankId = (() => {
            const raw = bankId || normalizedBankIds[0] || null;
            return raw && mongoose.Types.ObjectId.isValid(raw) ? raw : null;
        })();
        const safeExamId = examId && mongoose.Types.ObjectId.isValid(examId) ? examId : null;

        const psych = computeExamPsychology(detailedResults, timeTakenSeconds || 0, accuracy);

        const sessionId = req.body.sessionId || `sess_${crypto.randomUUID()}`;
        const r2UploadUrl = await maybeUploadResultReportToR2({
            studentId: String(studentId),
            sessionId,
            detailedReport: detailedResults,
            meta: {
                title: req.body.title || 'Practice Exam',
                totalQuestions: totalQs,
                totalMarks,
            },
            analysis: { sectionPerformance: sectionStats },
        });

        const [sourceBankDoc, sourceExamDoc] = await Promise.all([
            safeBankId ? QuestionBank.findById(safeBankId).select('createdBy user creatorId creatorCode creatorBranding').lean() : Promise.resolve(null),
            safeExamId ? Exam.findById(safeExamId).select('createdBy authorName creatorId creatorCode creatorBranding').lean() : Promise.resolve(null),
        ]);
        const resolvedCreatorBranding = await resolveCreatorBrandingForBankOrExam({
            bankDoc: sourceBankDoc,
            examDoc: sourceExamDoc,
            creatorCode: req.body?.creatorCode || '',
            explicitBranding: req.body?.creatorBranding || null,
        });

        const rawIntegritySignals = (integrity && typeof integrity === 'object' && integrity.signals) || {};
        const reqViolations = Math.max(0, Number(rawIntegritySignals.violations ?? integrity?.violations ?? 0) || 0);
        const reqAutoSubmitted = Boolean(rawIntegritySignals.autoSubmitted ?? integrity?.autoSubmitted);
        const finalIntegrityStatus = reqAutoSubmitted
            ? 'AUTO_SUBMITTED'
            : reqViolations >= 3
              ? 'SUSPICIOUS'
              : psych.integrityStatus;

        const newResult = new Result({
            studentId: String(studentId),
            examId:  safeExamId,
            bankId:  safeBankId,
            examTitle: req.body.title || "Practice Exam",
            ...(resolvedCreatorBranding ? { creatorBranding: resolvedCreatorBranding } : {}),
            score: {
                total:      parseFloat(score.toFixed(2)),
                positive:   parseFloat(sumPositiveAwarded.toFixed(2)),
                negative:   parseFloat(sumNegativeApplied.toFixed(2)),
                percentage,
                accuracy,
                rank:       0,
                percentile: 0,
            },
            stats: {
                correct:          correctCount,
                wrong:            wrongCount,
                skipped:          unattemptedCount + markedReviewSkipped,
                markedForReview:  markedReviewTotal,
                topicPerformance: sectionStats,
            },
            markForReview: {
                correct: markedReviewCorrect,
                wrong:   markedReviewWrong,
                skipped: markedReviewSkipped,
                total:   markedReviewTotal,
            },
            meta: {
                examTitle: req.body.title || "Practice Exam",
                totalMarks,
                totalQuestions: totalQs,
                markingScheme: {
                    positive: stdPosMark,
                    negative: stdNegMark,
                },
                evaluateMarked,
            },
            intelligence: {
                psychology: psych.psychology,
                cognitive: psych.cognitive,
            },
        integrity: {
            ...(integrity || {}),
            status: finalIntegrityStatus,
            signals: {
                ...rawIntegritySignals,
                burstCount: psych.burstCount,
            },
        },
            timeTakenSeconds: timeTakenSeconds || 0,
            fullReportUrl:      r2UploadUrl,
            isHeavyDataOnCloud: !!r2UploadUrl,
            answers:            r2UploadUrl ? [] : detailedResults,
            submittedAt: new Date(),
        });

        console.log('[EXAM-TRACE] DB_SAVE before Result.save()', {
            studentId: String(studentId),
            safeExamId,
            safeBankId,
            answerRows: Array.isArray(detailedResults) ? detailedResults.length : 0,
        });
        let savedResult;
        try {
            savedResult = await newResult.save();
            console.log('[EXAM-TRACE] DB_SAVE success after Result.save()', { _id: String(savedResult._id) });
        } catch (saveErr) {
            console.error('[EXAM-TRACE] DB_SAVE FAIL raw Mongoose error:', saveErr);
            throw saveErr;
        }
        console.log(`[EXAM-SUBMIT] Result Saved Successfully! ID: ${savedResult._id} | Status: ${savedResult.status}`);
        console.log("[EXAM-TRACE] REWARD: submitExam does not credit silverBalance on server; gamification coins may use POST /api/v1/features/leaderboard/submit (walletBalance).");
        console.log("🚨 [BACKEND-DEBUG] Saved Result to DB (examController)! ID:", savedResult._id, "| Has detailed questions array?", !!(savedResult.answers?.length) || !!(savedResult.detailedResults?.length));

        invalidateResultsDashboard(String(studentId)).catch(() => {});

        updateAnalyticsProfile(
            studentId,
            { title: req.body.title || "Practice Exam" },
            detailedResults,
            savedResult,
        ).catch(() => {});

        const isOnboardingDiagnostic = Boolean(req.body.isOnboardingDiagnostic);

        // ── 5a. Weekly global leaderboard (Redis sorted set) — 7d TTL per key
        // Welcome diagnostic scores stay in the onboarding cohort only — not global weekly rank.
        const LEADERBOARD_WEEK_TTL_SEC = 7 * 24 * 60 * 60;
        if (!isOnboardingDiagnostic && redis && redis.status === 'ready') {
            try {
                const weekKey = `leaderboard_week_${moment().format('W_YYYY')}`;
                const zScore = Number(savedResult.score?.total ?? score ?? 0);
                await redis.zadd(weekKey, zScore, String(studentId));
                await redis.expire(weekKey, LEADERBOARD_WEEK_TTL_SEC);
            } catch (redisErr) {
                console.warn('⚠️ [TITAN] Redis weekly leaderboard sync skipped:', redisErr?.message || redisErr);
            }
        }

        // ── 5b. FRIEND ACTIVITY NOTIFICATION (fire-and-forget) ───────────────────
        // Notify followers when a friend completes an exam (score ≥ 50%).
        if (percentage >= 50) {
            (async () => {
                try {
                    const examLabel = examId ? "Mock Exam" : (bankId ? "Mock Test" : "Practice Test");
                    const scorer = await User.findById(studentId).select("name followers").lean();
                    if (scorer?.followers?.length > 0) {
                        const recipientIds = scorer.followers.slice(0, 25).map((id) => String(id));
                        const { pushEngagementToUserIds } = await import("../services/engagementPushService.js");
                        const { resolveUserPhotoUrl } = await import("../utils/resolveUserPhotoUrl.js");
                        await pushEngagementToUserIds(
                            recipientIds,
                            {
                                title: `🏆 ${scorer.name?.split(" ")[0] || "Your friend"} scored ${percentage}%!`,
                                body: `They finished ${examLabel}. Can you beat them? Tap to practice 🎯`,
                                link: "/(tabs)/result-history",
                                route: "/(tabs)/result-history",
                                type: "friend_activity",
                                senderId: String(studentId),
                                data: { percentage: String(percentage), examName: examLabel },
                            },
                            { actorId: String(studentId) },
                        );
                    }
                } catch (_) {}
            })();
        }

        // ── 6. UPDATE PRACTICE PROGRESS ───────────────────────────────────────────
        // Track all bankIds (single-bank: bankId, multi-bank: bankIds array) so that
        // the SmartExamLoader multi-section flow correctly marks questions as attempted.
        try {
            const progressBankIdCandidates = Array.from(new Set(
                [bankId, ...normalizedBankIds].filter(Boolean).map(String)
            ));
            const progressBankIds = progressBankIdCandidates.filter(id => mongoose.Types.ObjectId.isValid(id));
            if (progressBankIdCandidates.length > 0 && progressBankIds.length === 0) {
                console.error(
                    '⚠️ [TITAN] Progress bankId filter dropped ALL ids (none are valid ObjectIds). candidates:',
                    progressBankIdCandidates
                );
            }
            if (progressBankIds.length > 0 && questionIds.length > 0) {
                await Promise.all(progressBankIds.map(bid =>
                    PracticeProgress.markAsSeen(studentId, bid, questionIds)
                ));
                console.log(`📈 [TITAN] Progress updated for ${progressBankIds.length} bank(s): ${progressBankIds.join(', ')}`);
            }
        } catch (progressErr) {
            console.error("⚠️ [TITAN] Progress update failed after result save:", progressErr);
            const out = {
                success:  true,
                resultId: savedResult._id,
            };
            examTraceExit(res, 200, out);
            return res.status(200).json(out);
        }

        console.log(`✅ [TITAN] Result Saved! ID: ${savedResult._id}`);
        console.log(`⏱️ [TITAN] Execution: ${Date.now() - perfStart}ms`);

        syncStudyJourneyFromExamSubmit(studentId, {
            correct: correctCount,
            wrong: wrongCount,
            minutes: Math.round((Number(timeTakenSeconds) || 0) / 60),
        });

        processReferralOnExamSubmit(
            studentId,
            sanitizeDeviceId(req.headers['x-device-id'])
        ).catch((e) => console.warn('[REFERRAL] exam submit hook failed:', e?.message));

        // ── Onboarding diagnostic: cohort rank + mark complete ─────────────────
        if (isOnboardingDiagnostic) {
            try {
                const submitUser = await User.findById(studentId)
                    .select('targetExams targetExam preferredLanguage')
                    .lean();
                const targetExamLabel =
                    String(req.body.targetExam || '').trim() ||
                    (Array.isArray(submitUser?.targetExams) && submitUser.targetExams[0]) ||
                    submitUser?.targetExam ||
                    '';

                savedResult.meta = {
                    ...(savedResult.meta || {}),
                    isOnboardingDiagnostic: true,
                    targetExam: targetExamLabel,
                    outputLanguage: submitUser?.preferredLanguage || '',
                };

                const cohortFilter = {
                    'meta.isOnboardingDiagnostic': true,
                    ...(targetExamLabel ? { 'meta.targetExam': targetExamLabel } : {}),
                };

                const cohortTotal = await Result.countDocuments(cohortFilter);
                const beaten = await Result.countDocuments({
                    ...cohortFilter,
                    'score.total': { $lt: savedResult.score?.total ?? score },
                });
                const rank = beaten + 1;
                const percentile =
                    cohortTotal > 0
                        ? parseFloat((((cohortTotal - rank) / cohortTotal) * 100).toFixed(1))
                        : 0;

                savedResult.score.rank = rank;
                savedResult.score.percentile = percentile;
                await savedResult.save();

                await User.findByIdAndUpdate(studentId, {
                    $set: {
                        hasCompletedOnboardingDiagnostic: true,
                        onboardingDiagnosticResultId: savedResult._id,
                    },
                });
            } catch (diagErr) {
                console.warn('[TITAN] Onboarding diagnostic rank update failed:', diagErr?.message);
            }
        }

        const okBody = {
            success:  true,
            message:  "Exam submitted successfully",
            resultId: savedResult._id,
            score:    score.toFixed(2),
            rank:     savedResult.score?.rank ?? 0,
            percentile: savedResult.score?.percentile ?? 0,
            isOnboardingDiagnostic,
        };
        examTraceExit(res, 200, okBody);
        return res.status(200).json(okBody);

    } catch (error) {
        console.error(`[RESULT-ERROR] Failure in ${req.path}: `, error);
        console.error("💥 [TITAN] Submit Error:", error);
        const status =
            error?.statusCode != null && Number.isFinite(Number(error.statusCode))
                ? Number(error.statusCode)
                : 500;
        const errBody = { success: false, message: error.message || "Submit failed" };
        examTraceExit(res, status, errBody);
        return res.status(status).json(errBody);
    }
});


// ======================================================================================
// 📊 SECTION 4: ANALYTICS & RESULT FETCHING
// ======================================================================================

/**
 * @desc    Get Specific Result by ID
 * @route   GET /api/v1/exams/result/:id
 *
 * 🔥 FIXED:
 *   1. ID Parsing  — never blindly casts to ObjectId; supports custom string IDs (res_*, SESS_*, etc.)
 *   2. R2 Hydration — if the bank stored questions in Cloudflare R2, fetch them so the
 *                     Solutions tab can show question text / correct answers.
 *   3. Safety Guard — full try/catch with structured crash logging.
 */
/**
 * GET /api/v1/exams/result/:id
 *
 * RAM-Safe for 1 GB VPS:
 *  • NEVER loads the full answers/report JSON into Node.js memory.
 *  • If the result lives in R2: returns a 1-hour signed URL so the browser
 *    fetches the detail report directly from Cloudflare (bypasses server RAM).
 *  • If the result is DB-embedded (small exam): returns the answers array inline.
 */
export const getResultById = async (req, res) => {
    try {
        console.log(`[RESULT-FETCH] Request for Result ID: ${req.params.id} from User: ${req.user?.id}`);
        const { id } = req.params;
        console.log("🚨 [BACKEND-DEBUG] Fetch Request Received for ID (examController):", id);
        console.log(`\n🟡 [RESULT] Fetching: "${id}"`);
        console.log('[EXAM-TRACE] GET /api/v1/exams/result/:id', {
            requestedId: id,
            userId: req.user?._id ? String(req.user._id) : null,
        });

        // ── 1. Safe ID resolution (never let mongoose cast custom IDs) ─────────────
        let result = null;
        if (mongoose.isValidObjectId(id)) {
            result = await Result.findById(id)
                .select('-answers')
                .populate('bankId', 'title subject totalMarks')
                .lean();
        }
        if (!result) {
            result = await Result.findOne({ sessionId: id })
                .select('-answers')
                .populate('bankId', 'title subject totalMarks')
                .lean();
        }
        if (!result) {
            console.log('[EXAM-TRACE] GET result: DB miss (404)', { requestedId: id });
            return res.status(404).json({ success: false, message: "Result not found" });
        }
        console.log('[EXAM-TRACE] GET result: DB hit', {
            requestedId: id,
            result_id: String(result._id),
        });

        // ── 2. Access control ──────────────────────────────────────────────────────
        const ownerId     = String(result.studentId?._id || result.studentId);
        const requesterId = resolveAuthUserId(req) || '';
        if (ownerId !== requesterId && !isStaffAdmin(req.user)) {
            console.log('[EXAM-TRACE] GET result: forbidden', { requestedId: id, ownerId, requesterId });
            return res.status(403).json({ success: false, message: "Not authorized" });
        }

        // ── 3. Inline small DB-embedded answers (no R2) ───────────────────────────
        let inlineDetailedResults = [];
        if (!result.isHeavyDataOnCloud) {
            const raw = await Result.findById(result._id).select('answers').lean();
            inlineDetailedResults = (raw?.answers || []).map(ans => ({
                ...ans,
                question:     ans.question    || ans.questionText || "",
                questionText: ans.questionText || ans.question    || "",
                selectedText: ans.selectedText || ans.userAns     || "",
                correctText:  ans.correctText  || ans.realAns     || "—",
                timeTaken:    ans.timeTaken    || ans.timeSpent    || 0,
                options:      Array.isArray(ans.options) ? ans.options : [],
            }));
        }

        // ── 4. Generate 1-hour signed R2 URL (client fetches directly) ────────────
        let signedReportUrl = result.fullReportUrl || null;
        if (result.isHeavyDataOnCloud && result.fullReportUrl && isCloudEnabled && r2) {
            try {
                let key = result.fullReportUrl;
                if (key.startsWith('http')) key = new URL(key).pathname.substring(1);
                signedReportUrl = await getSignedUrl(
                    r2,
                    new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }),
                    { expiresIn: 3600 }
                );
                console.log(`✅ [RESULT] Signed URL ready for ${key}`);
            } catch (e) {
                console.warn("⚠️ [RESULT] URL signing failed (non-fatal):", e.message);
            }
        }

        // ── 5. Build response ──────────────────────────────────────────────────────
        const totalQuestions =
            (result.stats?.correct || 0) + (result.stats?.wrong || 0) + (result.stats?.skipped || 0) || 0;
        const examTitle = result.examTitle || result.bankId?.title || "Practice Exam";
        // Use saved meta.totalMarks if available; fallback to bank totalMarks; last resort per-Q calc
        const marksPerQ = result.meta?.markingScheme?.positive ?? 4;
        const totalMarks = result.meta?.totalMarks
            ?? result.bankId?.totalMarks
            ?? (totalQuestions * marksPerQ);

        // r2Url is the signed Cloudflare R2 URL for heavy results.
        // The server NEVER fetches or decompresses this object — the mobile app
        // fetches it directly (React Native decompresses Content-Encoding: gzip
        // automatically at the OS network layer, so Node.js RAM is never touched).
        const r2Url = result.isHeavyDataOnCloud ? (signedReportUrl || null) : null;
        let creatorBranding = normalizeCreatorBranding(result.creatorBranding);
        if (!creatorBranding && (result.bankId || result.examId)) {
            const [bDoc, eDoc] = await Promise.all([
                result.bankId?._id ? QuestionBank.findById(result.bankId._id).select('createdBy user creatorId creatorCode').lean() : Promise.resolve(null),
                result.examId ? Exam.findById(result.examId).select('createdBy creatorId creatorCode').lean() : Promise.resolve(null),
            ]);
            creatorBranding = await resolveCreatorBrandingForBankOrExam({ bankDoc: bDoc, examDoc: eDoc });
        }

        const resultData = {
                ...result,
                examTitle,
                ...(creatorBranding ? { creatorBranding } : {}),
                fullReportUrl:   signedReportUrl,
                r2Url,
                isCloudStored:   !!r2Url,
                // Empty for R2 results — app fetches r2Url directly and attaches answers
                detailedResults: inlineDetailedResults,
                meta: {
                    ...(result.meta || {}),
                    examTitle,
                    totalMarks,
                    totalQuestions,
                },
        };
        console.log("🚨 [BACKEND-DEBUG] Sending Result to Client (examController). Result Data Keys:", Object.keys(resultData), "| isCloudStored:", resultData.isCloudStored, "| Questions count:", resultData.detailedResults?.length || 0);

        const okPayload = {
            success: true,
            result: resultData,
        };
        console.log('[EXAM-TRACE] EXIT GET /exams/result/:id', {
            status: 200,
            requestedId: id,
            result_id: String(result._id),
            summary: {
                isCloudStored: !!resultData.isCloudStored,
                detailedCount: resultData.detailedResults?.length ?? 0,
            },
        });
        return res.status(200).json(okPayload);

    } catch (error) {
        console.error(`[RESULT-ERROR] Failure in ${req.path}: `, error);
        console.error("🔥 [RESULT] Fetch crash:", error);
        console.error('[EXAM-TRACE] GET /exams/result/:id crash', { err: error?.message });
        return res.status(500).json({
            success: false,
            message: "Failed to fetch result. Please try again.",
            debug: process.env.NODE_ENV !== 'production' ? error.message : undefined,
        });
    }
};

/**
 * @desc    Get Student Trend (Performance Graph)
 * @route   GET /api/v1/exams/trend/:userId
 */
export const getStudentTrend = catchAsync(async (req, res) => {
    const { userId } = req.params;

    const history = await Result.find({ studentId: userId })
        .sort({ submittedAt: 1 }) // Chronological order
        .limit(10) // Last 10 exams
        .select('score.accuracy submittedAt')
        .lean();

    const chartData = history.map(h => ({
        date: new Date(h.submittedAt).toLocaleDateString(),
        accuracy: h.score.accuracy
    }));

    sendResponse(res, 200, { history: chartData }, "Trend data fetched");
});

/**
 * @desc    Get Leaderboard
 * @route   GET /api/v1/exams/leaderboard/:examId
 */
export const getLeaderboard = catchAsync(async (req, res) => {
    const { examId: id } = req.params;

    const sortSpec = { "score.total": -1, timeTakenSeconds: 1 };
    const selectFields =
        "score.total score.rank score.percentile timeTakenSeconds studentId examId bankId";

    const match = { $or: [{ examId: id }, { bankId: id }] };

    const leaderboard = await Result.find(match)
        .sort(sortSpec)
        .limit(10)
        .populate("studentId", "name photoUrl")
        .select(selectFields)
        .lean();

    sendResponse(res, 200, { leaderboard }, "Leaderboard fetched");
});
