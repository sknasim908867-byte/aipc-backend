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
import { notifyFriendActivity } from '../services/retentionEngine.js';
import { isStaffAdmin } from '../middleware/authMiddleware.js';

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

const resolveCorrectAnswerKey = (q = {}) => {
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
    return null;
};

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
    const studentId = String(req.user._id);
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

    // 2. ── STRICT 80/20 ENGINE ─────────────────────────────────────────────
    //    Filter ONLY unattempted questions. No fallback to attempted pool.
    //    Cap requested limit to what is actually available (prevents negatives).
    if (allQuestions.length > 0) {
        const availableQuestions = await PracticeProgress.filterUnseen(studentId, bankMeta._id, allQuestions);

        // Calculate remaining BEFORE slicing so frontend can validate input
        remaining = availableQuestions.length;

        if (availableQuestions.length === 0) {
            // Bank fully exhausted — inform the client; do NOT silently recycle questions
            return sendResponse(res, 200, {
                questions: [],
                remaining: 0,
                mode:      'exhausted',
                message:   'All questions in this bank have been attempted. Reset your history to continue.',
            }, "Bank exhausted");
        }

        // Strict cap: never serve more than what is remaining
        const safeLimit = Math.min(limit, availableQuestions.length);
        mode = 'fresh';

        questions = availableQuestions
            .sort(() => Math.random() - 0.5)   // randomise
            .slice(0, safeLimit)               // exact requested amount (or max available)
            .map(({ correctOption, explanation, ...q }) => ({
                ...q,
                // Keep isCorrect on options — frontend needs it for local grading
                options: (q.options || []).map(o => ({
                    id:        o.id   || o._id,
                    text:      o.text || "",
                    image:     o.image || "",
                    isCorrect: o.isCorrect === true || o.isCorrect === "true",
                })),
                // Normalized answer key for stable frontend evaluation across schema variants.
                correctAnswer: resolveCorrectAnswerKey(q),
            }));
    }

    // 3. Last-resort fallback — legacy banks stored entirely in the Question collection
    if (questions.length === 0) {
        const legacyCandidates = await Question.find({
            bankId: new mongoose.Types.ObjectId(bankMeta._id),
        })
            .select('_id questionText options type marks negative image section correctOption answer correctAnswer right_ans')
            .lean();
        const legacyAvailableQuestions = await PracticeProgress.filterUnseen(studentId, bankMeta._id, legacyCandidates);
        remaining = legacyAvailableQuestions.length;

        if (legacyAvailableQuestions.length === 0) {
            return sendResponse(res, 200, {
                questions: [],
                remaining: 0,
                mode:      'exhausted',
                message:   'All questions in this bank have been attempted. Reset your history to continue.',
            }, "Bank exhausted");
        }

        const safeLimit = Math.min(limit, legacyAvailableQuestions.length);
        questions = legacyAvailableQuestions
            .sort(() => Math.random() - 0.5)
            .slice(0, safeLimit);
        questions = questions.map((q) => ({
            ...q,
            options: (q.options || []).map((o) => ({
                ...o,
                id: o.id || o._id,
                isCorrect: isTrueLike(o.isCorrect),
            })),
            correctAnswer: resolveCorrectAnswerKey(q),
        }));
    }

    if (questions.length === 0) {
        return sendResponse(res, 200, { questions: [], remaining: 0, message: "Bank is empty" }, "No questions found");
    }

    const questionIds = questions
        .map(q => q?._id)
        .filter(Boolean)
        .map(id => id.toString());
    if (questionIds.length > 0) {
        await PracticeProgress.markAsSeen(studentId, bankMeta._id, questionIds);
        remaining = Math.max(remaining - questionIds.length, 0);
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
    const userId = req.user._id;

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
    const selected = allQuestions
        .sort(() => Math.random() - 0.5)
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
    const studentId = String(req.user._id);
    const query = mongoose.isValidObjectId(bankId) ? { _id: bankId } : { slug: bankId };
    const bank = await QuestionBank.findOne(query).select('_id').lean();
    if (!bank) {
        return res.status(404).json({ success: false, message: 'Bank not found' });
    }

    await PracticeProgress.resetProgress(studentId, bank._id);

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
        createdBy: req.user._id,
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
        if (!ownerId || ownerId.toString() !== req.user._id.toString()) {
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
        if (!ownerId || ownerId.toString() !== req.user._id.toString()) {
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
            const listedPublic = bankDoc.isPublished === true && bankDoc.isActive !== false;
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

    sendResponse(res, 200, {
        exam: data,
        totalQuestions: data.questions?.length || data.config?.totalQuestions || 0,
    }, "Details fetched");
});

/**
 * @desc    List Exams (Feed)
 * @route   GET /api/v1/exams
 */
export const listExams = catchAsync(async (req, res) => {
    const userId = req.user._id;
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
    const userId = req.user._id;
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
        const { bankId, bankIds, examId, answers, integrity, evaluateMarked: evaluateMarkedInput } = req.body;
        const timeTakenSeconds = req.body.timeTakenSeconds ?? req.body.totalTimeTaken ?? 0;
        const studentId = req.user._id;

        // Evaluation policy:
        // true  -> NTA style (answered+review is evaluated)
        // false -> Zero-mark review mode (answered+review gets 0 marks)
        const evaluateMarked = evaluateMarkedInput !== false;

        // ── 1. INPUT VALIDATION ───────────────────────────────────────────────────
        if (!answers || !Array.isArray(answers) || answers.length === 0) {
            console.error("❌ [TITAN] Invalid answers payload");
            console.error('[EXAM-TRACE] VALIDATION FAIL controller: answers missing or empty');
            throwError(400, "Invalid submission data");
        }
        console.log('[EXAM-TRACE] VALIDATION PASS controller: answers array present', {
            count: answers.length,
        });

        const questionIds = answers.map(a => a.questionId).filter(Boolean);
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

        // ── Source A: Question collection ─────────────────────────────────────────
        const dbQuestions = await Question.find({ _id: { $in: questionIds } })
            .select('_id id questionText text correctOption answer correctAnswer right_ans options.id options._id options.isCorrect options.text marks negative section')
            .lean();
        for (const q of dbQuestions) {
            const key = String(q._id || q.id);
            if (!key) continue;
            const resolvedCorrect = resolveCorrectAnswerKey(q);
            const mappedOpts = (q.options || []).map((o, idx) => ({
                id: String(o.id || o._id || `opt${idx + 1}`),
                _id: o?._id != null ? String(o._id) : '',
                sourceId: o?.id != null ? String(o.id) : '',
                text: o?.text || '',
            }));
            const correctOpt = findOptionByKeyOrId(mappedOpts, resolvedCorrect)
                || mappedOpts.find((_, i) => isTrueLike((q.options || [])[i]?.isCorrect));
            qMap.set(key, {
                ...q,
                _id:           q._id || q.id,
                id:            q.id  || q._id,
                questionText:  q.questionText || q.text || '',
                correctOption: resolvedCorrect,
                correctText:   correctOpt?.text || '',
                options:       mappedOpts,
            });
        }
        console.log(`🔍 [TITAN] Source A (Question coll): ${qMap.size}/${questionIds.length} resolved`);

        // ── Source B: Exam embedded questions ─────────────────────────────────────
        if (examDoc && qMap.size < questionIds.length) {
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
                    qMap.set(key, {
                        _id:           q._id,
                        id:            q.id || q._id,
                        questionText:  q.questionText || q.text || '',
                        options:       mappedOpts,
                        right_ans:     q.right_ans ?? null,
                        correctOption: resolvedCorrect,
                        correctText:   correctOpt?.text || '',
                        marks:         q.marks          ?? q.positiveMarks ?? 1,
                        negative:      q.negative       ?? q.negativeMarks ?? 0.25,
                        section:       q.section        || 'General',
                    });
                    addedB++;
                }
            }
            console.log(`🔍 [TITAN] Source B (Exam embed): +${addedB} | Total: ${qMap.size}/${questionIds.length}`);
        }

        // ── Source C: QuestionBank + optional R2 cloud fetch ──────────────────────
        if (normalizedBankIds.length > 0 && qMap.size < questionIds.length) {
            for (const currentBankId of normalizedBankIds) {
                if (qMap.size >= questionIds.length) break;
                try {
                    const bankDoc = await QuestionBank.findById(currentBankId)
                        .select('+fileUrl +questions +sections')
                        .lean();
                    if (!bankDoc) continue;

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
                            qMap.set(key, {
                                _id:           q._id,
                                id:            q.id || q._id,
                                questionText:  q.text || q.questionText || '',
                                options:       mappedOpts,
                                right_ans:     q.right_ans ?? null,
                                correctOption: resolvedCorrect,
                                correctText:   correctOpt?.text || '',
                                marks:         q.marks         ?? q.positiveMarks ?? 1,
                                negative:      q.negative      ?? q.negativeMarks ?? 0.25,
                                section:       q.section       || 'General',
                            });
                            addedC++;
                        }
                    }
                    console.log(`🔍 [TITAN] Source C (Bank/R2:${currentBankId}): +${addedC} | Total: ${qMap.size}/${questionIds.length}`);
                } catch (e) {
                    console.warn(`⚠️ [TITAN] Bank lookup failed for ${currentBankId} (non-fatal): ${e.message}`);
                }
            }
        }

        console.log(`🗺️ [TITAN] Truth map FINAL: ${qMap.size}/${questionIds.length} questions resolved`);

        const defaultPos = examDoc?.config?.correctMark ?? 1;
        const defaultNeg = examDoc?.config?.negativeMark ?? 0.25;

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
        const detailedResults   = [];
        const sectionStats      = {};

        for (const ans of answers) {
            const dbQ = qMap.get(String(ans.questionId));
            if (!dbQ) {
                console.warn(`⚠️ [TITAN] QID ${ans.questionId} not found in any source — excluded from scoring`);
                continue;
            }

            // Resolve correct answer — check all known field names
            const correctOption = resolveCorrectAnswerKey(dbQ);

            const posMark = Number(dbQ.marks ?? dbQ.positiveMarks ?? defaultPos);
            const negMark = Number(dbQ.negative ?? dbQ.negativeMarks ?? defaultNeg);
            const secName = dbQ.section || 'General';

            maxPossibleMarks += Number.isFinite(posMark) ? posMark : 0;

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
                    isCorrect = selectedResolvedOpt && correctResolvedOpt
                        ? selectedResolvedOpt === correctResolvedOpt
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
                        marksObtained = -negMark;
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
                marksObtained,
                scoreAwarded:     marksObtained,
                status:           qStatus.toUpperCase(),
                timeTaken:        ans.timeTaken || 0,
                section:          secName,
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
        const stdPosMark =
            totalQs > 0 && totalMarks > 0
                ? totalMarks / totalQs
                : Number(firstResolved?.marks ?? firstResolved?.positiveMarks ?? defaultPos);
        const stdNegMark =
            wrongCount > 0
                ? sumNegativeApplied / wrongCount
                : Number(firstResolved?.negative ?? firstResolved?.negativeMarks ?? defaultNeg);

        const percentage = totalMarks > 0
            ? parseFloat(((score / totalMarks) * 100).toFixed(2))
            : 0;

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

        const newResult = new Result({
            studentId: String(studentId),
            examId:  safeExamId,
            bankId:  safeBankId,
            examTitle: req.body.title || "Practice Exam",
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
            timeTakenSeconds: timeTakenSeconds || 0,
            answers:    detailedResults,
            integrity:  integrity || {},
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

        // ── 5a. Weekly global leaderboard (Redis sorted set) — 7d TTL per key
        // ZADD: same member (studentId) on retake updates score only — no duplicate members.
        // On 1GB RAM VPS also set Redis maxmemory + maxmemory-policy allkeys-lru in redis.conf
        // (managed Redis e.g. Upstash exposes this in dashboard) so evictions occur before OOM.
        const LEADERBOARD_WEEK_TTL_SEC = 7 * 24 * 60 * 60;
        if (redis && redis.status === 'ready') {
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
        // If the user scored ≥ 70%, notify up to 5 followers so they feel the
        // competitive pressure — "Your friend just scored X%!"
        if (percentage >= 70) {
            (async () => {
                try {
                    const examLabel = examId ? "Mock Exam" : (bankId ? "Mock Test" : "Practice Test");
                    const scorer = await User.findById(studentId).select("name followers").lean();
                    if (scorer?.followers?.length > 0) {
                        const recipientIds = scorer.followers.slice(0, 5);
                        await Promise.all(recipientIds.map(rid =>
                            notifyFriendActivity(rid, {
                                friendName: scorer.name?.split(" ")[0] || "Your friend",
                                examName:   examLabel,
                                percentage,
                            })
                        ));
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

        const okBody = {
            success:  true,
            message:  "Exam submitted successfully",
            resultId: savedResult._id,
            score:    score.toFixed(2),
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
        const requesterId = String(req.user._id);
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
        const marksPerQ = result.meta?.markingScheme?.positive || 4;
        const totalMarks = result.meta?.totalMarks
            || result.bankId?.totalMarks
            || (totalQuestions * marksPerQ);

        // r2Url is the signed Cloudflare R2 URL for heavy results.
        // The server NEVER fetches or decompresses this object — the mobile app
        // fetches it directly (React Native decompresses Content-Encoding: gzip
        // automatically at the OS network layer, so Node.js RAM is never touched).
        const r2Url = result.isHeavyDataOnCloud ? (signedReportUrl || null) : null;

        const resultData = {
                ...result,
                examTitle,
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
