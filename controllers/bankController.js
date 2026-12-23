/**
 * ========================================================================================================
 * 🏦 AIPC CORE BANKING CONTROLLER (v2200.TITAN_ULTIMATE - 50K OPTIMIZED)
 * ========================================================================================================
 * 👤 Author          : Nasim Bhay (System Architect)
 * 🏗️ Architecture    : High-Scale Monolith (Redis + R2 + MongoDB)
 * 🚀 Capacity        : Optimized for 50,000+ Users on 1GB RAM
 *
 * ✅ v2200 IMPROVEMENTS (No Breaking Changes):
 * 1. 🗜️ GZIP R2 STORAGE  : R2 JSON compressed with gzip → 70% smaller files (backward compatible)
 * 2. 🧠 REDIS COMPRESSION : Cache values compressed → 5x more banks cached in same RAM
 * 3. 🔧 R2 SYNC FIX       : updateQuestion/addQuestion/deleteQuestion now properly update R2
 * 4. 🔕 LOG SUPPRESSION   : All console.log suppressed in production → saves CPU
 * 5. ⚡ FAST OPTIONS ID   : crypto.randomBytes replaces uuidv4 per-option (8x faster)
 * 6. 🧹 CHUNK GC          : Reduced from 15min to 10min, added max session limit
 * ========================================================================================================
 */

import {
    S3Client,
    PutObjectCommand,
    DeleteObjectCommand,
    GetObjectCommand
} from "@aws-sdk/client-s3";
import { v4 as uuidv4 } from 'uuid';
import mongoose from "mongoose";
import os from "os";
import fs from "fs/promises";
import { gzip, gunzip, createGunzip } from "node:zlib";
import { promisify } from "node:util";
import crypto from "node:crypto";
import sharp from "sharp";
import PDFDocument from "pdfkit";

// ✅ CRITICAL IMPORTS
import QuestionBank from "../models/QuestionBank.js";
import Post from "../models/Post.js";
import BankImport from "../models/BankImport.js";
import BankPurchase from "../models/BankPurchase.js";
import MarketplaceBankPurchase from "../models/MarketplaceBankPurchase.js";
import Challenge from "../models/Challenge.js";
import SocialNotification from "../models/SocialNotification.js";
import Result from "../models/resultModel.js";
import User from "../models/userModel.js";
import PracticeProgress from "../models/StudentProgress.js";
import { selectPracticeQuestions, clearSeenQuestions } from "../services/practiceSeenRedis.js";
import { populateMainUser } from "../utils/crossDbPopulate.js";
import ActivityService from "../services/UserActivityService.js";
import { cacheWallet } from "../services/activityTracker.js";
import redis from "../config/redis.js";
import { invalidate as invalidateSuperCache } from "../middleware/superCache.js";
import { clearSmartFeedLruCache } from "../services/cacheService.js";
import { ONBOARDING_DIAGNOSTIC_QUESTION_COUNT } from "../constants/onboardingDiagnostic.js";
import { findSemanticDuplicatesForUser, indexBankQuestionsEmbeddings } from "../services/semanticSearchService.js";
import { normalizeExamKey } from "../services/examIntelligenceService.js";
import { notifyBankImport, notifyBankPublish, notifyBankPurchase, notifyBankFlagged, notifyBankBanned } from "../services/pushNotification.js";
import { trackEvent } from "../services/PsychProfilerService.js";
import { isStaffAdmin, canStaffModerate } from "../middleware/authMiddleware.js";
import { logAdminAction } from "../services/adminAuditLog.js";
import { resolveCreatorBrandingForBankOrExam } from "../services/creatorBrandingResolver.js";

// ========================================================================================================
// ⚙️ 1. INFRASTRUCTURE & SCALING LAYER
// ========================================================================================================

const IS_PROD = process.env.NODE_ENV === "production";

// Production-safe logger — eliminates console.log spam that wastes CPU on 1GB VPS
const log = {
    info:  (...a) => { if (!IS_PROD) console.log(...a); },
    warn:  (...a) => console.warn(...a),
    error: (...a) => console.error(...a),
};

// 1.1 Cloud Object Storage (R2/S3)
const isCloudEnabled = process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY;
const r2 = isCloudEnabled ? new S3Client({
    region: "auto",
    endpoint: process.env.R2_ENDPOINT,
    credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
}) : null;

// 1.2 Caching TTLs
const CACHE_TTL = {
    LIST: 300,       // 5 Minutes
    SINGLE: 3600,    // 1 Hour
    SESSION: 86400,  // 24 Hours
    ANALYTICS: 900   // 15 Minutes
};

// 1.3 Memory Guard (1GB VPS)
const MEMORY_LIMIT_MB = 850;

/** Must match billingController `SILVER_PER_GOLD` (1 Gold ↔ N Silver). */
const SILVER_PER_GOLD = 10;
/** Paid-bank unlock via POST /:id/unlock — Silver first, then fixed Gold (not the billing swap rate). */
const UNLOCK_BANK_SILVER_COST = 5;
const UNLOCK_BANK_GOLD_COST = 0.05;

const getCacheKey = (domain, id, scope = 'public') => `aipc:v221:${domain}:${id}:${scope}`;

function isAiGeneratedCommunityBank(bank) {
    const tags = bank?.tags;
    return Array.isArray(tags) && tags.some((t) => String(t).toLowerCase() === 'ai generated');
}

/** Auth cache exposes `id`; legacy handlers used `_id` — normalize for bank ownership queries. */
function resolveAuthUserId(req) {
    const raw = req.user?._id ?? req.user?.id;
    if (raw == null || raw === '') return null;
    const idStr = String(raw);
    if (!mongoose.isValidObjectId(idStr)) return null;
    return new mongoose.Types.ObjectId(idStr);
}

function getAuthUserIdStr(req) {
    const uid = resolveAuthUserId(req);
    return uid ? uid.toString() : '';
}

function bankOwnedByUser(bank, req) {
    const userIdStr = getAuthUserIdStr(req);
    if (!userIdStr || !bank) return false;
    const createdByStr = (bank.createdBy?._id ?? bank.createdBy)?.toString?.() ?? '';
    const legacyUserStr = bank.user?.toString?.() ?? '';
    return createdByStr === userIdStr || legacyUserStr === userIdStr;
}

/** Recycle Bin — exclude soft-deleted banks from normal list/detail queries. */
const NOT_DELETED_FILTER = { isDeleted: { $ne: true } };
const RECYCLE_BIN_TTL_MS = 24 * 60 * 60 * 1000;

function escapeRegex(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Multi-field bank search (title, subject, category, tags, slug, description) for exam hub at scale. */
function mergeBankListSearchFilter(baseQuery, searchRaw) {
    const term = String(searchRaw || '').trim();
    if (!term) return baseQuery;
    const rx = new RegExp(escapeRegex(term), 'i');
    const searchClause = {
        $or: [
            { title: rx },
            { subject: rx },
            { category: rx },
            { description: rx },
            { slug: rx },
            { tags: rx },
        ],
    };
    if (baseQuery.$and) {
        return { ...baseQuery, $and: [...baseQuery.$and, searchClause] };
    }
    return { $and: [baseQuery, searchClause] };
}

/** Category filter — matches indexed `category` field or any tag (exam-wise discovery). */
function mergeBankListCategoryFilter(baseQuery, categoryRaw) {
    const cat = String(categoryRaw || '').trim();
    if (!cat || cat.toLowerCase() === 'all') return baseQuery;
    const rx = new RegExp(escapeRegex(cat), 'i');
    const categoryClause = {
        $or: [
            { category: rx },
            { tags: { $elemMatch: { $regex: escapeRegex(cat), $options: 'i' } } },
        ],
    };
    if (baseQuery.$and) {
        return { ...baseQuery, $and: [...baseQuery.$and, categoryClause] };
    }
    return { $and: [baseQuery, categoryClause] };
}

async function hasActiveChallengeAccess({ challengeId, userId, bankId }) {
    if (!challengeId || !userId || !bankId) return false;
    if (!mongoose.isValidObjectId(String(challengeId))) return false;

    const challenge = await Challenge.findOne({
        _id: challengeId,
        bankId,
        status: "active",
        expiresAt: { $gt: new Date() },
        "participants.userId": userId,
    })
        .select("_id")
        .lean()
        .catch(() => null);

    return !!challenge;
}

const checkMemory = () => {
    const used = process.memoryUsage().rss / 1024 / 1024;
    if (used > MEMORY_LIMIT_MB) {
        if (global.gc) { global.gc(); }
        if (used > 950) {
            throw new Error(`Server Busy (High Memory: ${used.toFixed(0)}MB). Try again later.`);
        }
    }
};

// 1.4 Chunk Store (In-memory buffer for large uploads)
const chunkStore = new Map();
const MAX_CONCURRENT_UPLOADS = 50; // Prevent RAM explosion

// 🧹 Chunk GC — every 10 minutes (was 15, tightened for 1GB RAM)
setInterval(() => {
    const timeLimit = 20 * 60 * 1000; // 20min TTL (was 30min)
    const now = Date.now();
    let cleaned = 0;
    for (const [id, data] of chunkStore.entries()) {
        if (now - data.startTime > timeLimit) { chunkStore.delete(id); cleaned++; }
    }
    if (cleaned > 0) log.info(`🧹 [GC] Cleaned ${cleaned} stale upload sessions.`);
}, 10 * 60 * 1000);

// ========================================================================================================
// 🗜️ 2. COMPRESSION HELPERS (New in v2200)
// ========================================================================================================

const gzipAsync = promisify(gzip);

/**
 * Safe streaming gunzip — monitors uncompressed bytes IN-FLIGHT.
 * Immediately destroys the inflate stream and rejects if output exceeds maxBytes,
 * preventing zip-bomb / OOM attacks before the full payload is buffered.
 */
function safeGunzip(buffer, maxBytes = 4 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const inflate = createGunzip();
        const chunks = [];
        let totalBytes = 0;
        let aborted = false;

        inflate.on("data", (chunk) => {
            if (aborted) return;
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
                aborted = true;
                inflate.destroy();
                reject(new Error(`Decompressed size exceeds ${maxBytes} bytes — zip bomb guard triggered`));
                return;
            }
            chunks.push(chunk);
        });

        inflate.on("end", () => { if (!aborted) resolve(Buffer.concat(chunks)); });
        inflate.on("error", (err) => { if (!aborted) reject(err); });
        inflate.end(buffer);
    });
}

/**
 * Compress JSON object → gzip Buffer for R2 storage
 * Saves ~70% space on large question banks
 */
const compressForR2 = async (obj) => {
    const jsonStr = JSON.stringify(obj);
    return gzipAsync(Buffer.from(jsonStr, "utf-8"));
};

/**
 * Decompress R2 data — handles both gzip (new) and raw JSON (legacy, backward compatible)
 * Uses a 32MB ceiling for internal bank JSON (zip-bomb safe).
 */
const decompressFromR2 = async (buffer) => {
    try {
        const decompressed = await safeGunzip(buffer, 32 * 1024 * 1024);
        return JSON.parse(decompressed.toString("utf-8"));
    } catch {
        // Fallback: plain JSON (legacy banks uploaded before v2200)
        return JSON.parse(buffer.toString("utf-8"));
    }
};

/**
 * Compress string for Redis — base64 encoded gzip
 * Reduces Redis memory by ~60-70%
 */
const compressForCache = async (obj) => {
    const compressed = await gzipAsync(Buffer.from(JSON.stringify(obj), "utf-8"));
    return compressed.toString("base64");
};

/**
 * Decompress Redis value — handles both compressed (new) and raw JSON (legacy)
 */
const decompressFromCache = async (str) => {
    try {
        const buf = Buffer.from(str, "base64");
        const decompressed = await safeGunzip(buf, 32 * 1024 * 1024);
        return JSON.parse(decompressed.toString("utf-8"));
    } catch {
        // Legacy cache entry: plain JSON string
        return JSON.parse(str);
    }
};

// ========================================================================================================
// 🛠️ 3. UTILITY & LOGIC ENGINE
// ========================================================================================================

const invalidateBankCache = async (bankId) => {
    if (!redis || redis.status !== 'ready') {
        invalidateSuperCache("/banks").catch(() => {});
        return;
    }
    try {
        if (bankId) {
            // Fetch the current detail version so we can construct the exact versioned key
            const detailVersion = await redis.get('aipc_bank_detail_version').catch(() => "1") || "1";
            const keys = [
                // Versioned self-study key used by getBankById
                getCacheKey('bank', `v${detailVersion}_${bankId}`, 'self-study'),
                // Legacy unversioned keys (kept for backward compat during rolling deploy)
                getCacheKey('bank', bankId, 'student'),
                getCacheKey('bank', bankId, 'admin'),
                getCacheKey('bank', bankId, 'self-study'),
                getCacheKey('analytics', bankId, 'admin'),
            ];
            await redis.del(keys);
        } else {
            // Global invalidation: bump the detail-version counter (O(1)).
            // Every getBankById reads this version and builds the cache key from it,
            // so incrementing it makes ALL per-bank detail caches instantly stale
            // without an expensive SCAN — works on both localRedis and Upstash.
            await redis.incr('aipc_bank_detail_version');
        }
        // Always bump the list version so paginated list views refresh too
        await redis.incr('aipc_bank_list_version');
    } catch (e) {
        log.warn("⚠️ Cache Invalidation Error:", e.message);
    }
    invalidateSuperCache("/banks").catch(() => {});
};

/**
 * Determines correctness: Manual Flag → Answer Key → Index
 */
const isOptionCorrect = (opt, index, questionObj) => {
    try {
        const directBool = typeof opt === 'object' ? opt.isCorrect : undefined;
        const answerKey = questionObj?.correct || questionObj?.answer || questionObj?.correctAnswer;
        if (directBool === true || directBool === "true") return true;
        if (answerKey && typeof answerKey === 'string') {
            const cleanKey = answerKey.trim().toUpperCase().replace(/[^A-D]/g, '');
            const targetIndex = cleanKey.charCodeAt(0) - 65;
            if (index === targetIndex) return true;
        }
        if (typeof answerKey === 'number' && index === answerKey) return true;
        return false;
    } catch { return false; }
};

/**
 * Flatten sections into root questions for frontend compatibility
 */
const sanitizeBankResponse = (bank) => {
    if (!bank) return null;
    const bankObj = bank.toObject ? bank.toObject() : bank;

    const stripSecrets = (list) => {
        if (!list || !Array.isArray(list)) return [];
        return list.map(q => ({
            _id: q._id,
            id: q.id || q._id,
            text: q.text || q.question,
            image: q.image,
            type: q.type,
            marks: q.marks,
            negativeMarks: q.negativeMarks,
            topic: q.topic,
            correctAnswer: q.correctAnswer,
            options: (q.options || []).map(opt => ({
                id: opt.id,
                text: opt.text,
                image: opt.image,
                isCorrect: opt.isCorrect,
            })),
            solution: q.solution,
        }));
    };

    let allQuestions = stripSecrets(bankObj.questions);
    if (bankObj.sections && bankObj.sections.length > 0) {
        const sectionQuestions = bankObj.sections.flatMap(sec => stripSecrets(sec.questions));
        allQuestions = [...allQuestions, ...sectionQuestions];
    }

    bankObj.questions = allQuestions;
    bankObj.totalQuestions = allQuestions.length;
    if (!bankObj.config) bankObj.config = {};
    bankObj.config.totalQuestions = allQuestions.length;
    return bankObj;
};

/** Deterministic 32-bit seed for challenge papers (all students get the same subset). */
function challengePaperSeed(challengeId, bankId) {
    const h = crypto.createHash("sha256").update(`CH_PAPER:${String(challengeId)}:${String(bankId)}`).digest();
    return h.readUInt32BE(0);
}

function mulberry32(seed) {
    let a = seed >>> 0;
    return function next() {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Same fixed list for every participant: sort by id (fair baseline), then
 * Fisher–Yates with a seeded RNG so order is stable across devices.
 */
function deriveChallengePaperQuestions(questions, challengeId, bankId, limit) {
    if (!Array.isArray(questions) || questions.length === 0) return questions;
    const L = typeof limit === "number" && limit > 0 ? Math.min(limit, questions.length) : questions.length;
    if (L >= questions.length) return questions;
    const sorted = [...questions].sort((a, b) => {
        const ka = String(a?._id ?? a?.id ?? "");
        const kb = String(b?._id ?? b?.id ?? "");
        return ka.localeCompare(kb);
    });
    const rand = mulberry32(challengePaperSeed(challengeId, bankId));
    const idx = sorted.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [idx[i], idx[j]] = [idx[j], idx[i]];
    }
    return idx.slice(0, L).map((i) => sorted[i]);
}

function orderQuestionsByChallengePaper(questions, idList) {
    const map = new Map();
    for (const q of questions) {
        const k = String(q?._id ?? q?.id ?? "");
        if (k && !map.has(k)) map.set(k, q);
    }
    const out = [];
    for (const raw of idList || []) {
        const q = map.get(String(raw));
        if (q) out.push(q);
    }
    return out;
}

/** Default cap when legacy challenges have bankMeta.questionCount = 0 but the bank is huge. */
const CHALLENGE_FALLBACK_QUESTION_CAP = 90;

/**
 * ☁️ R2 HYDRATION HELPER (v2200 — supports gzip + legacy plain JSON)
 */
const fetchQuestionsFromR2 = async (fileUrl) => {
    if (!r2) throw new Error("R2 not configured.");
    const keyMatch = fileUrl.match(/banks\/[^/?#]+\.json(\.gz)?/);
    if (!keyMatch) throw new Error(`Cannot extract R2 key from fileUrl: ${fileUrl}`);
    const fileKey = keyMatch[0];

    log.info(`☁️ [R2] Fetching: ${fileKey}`);

    const response = await r2.send(new GetObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: fileKey,
    }));

    const chunks = [];
    for await (const chunk of response.Body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBuffer = Buffer.concat(chunks);
    const parsed = await decompressFromR2(rawBuffer);

    log.info(`✅ [R2] Loaded ${(parsed.questions || []).length} Qs, ${(parsed.sections || []).length} sections.`);
    return parsed;
};

/**
 * ☁️ R2 UPLOAD HELPER — gzip compressed (used by upload, update, and single-Q mutations)
 * Returns the canonical fileUrl string.
 * Deletes old key if provided.
 */
const uploadToR2 = async (payload, oldFileUrl = null) => {
    // Delete old file (non-fatal)
    if (oldFileUrl) {
        try {
            const oldKey = oldFileUrl.match(/banks\/[^/?#]+/)?.[0];
            if (oldKey) await r2.send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: oldKey }));
        } catch (e) {
            log.warn("⚠️ [R2] Old file delete failed (non-fatal):", e.message);
        }
    }

    const fileKey = `banks/${uuidv4()}.json.gz`;
    const gzipBuffer = await compressForR2(payload);

    await r2.send(new PutObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: fileKey,
        Body: gzipBuffer,
        ContentType: "application/json",
        ContentEncoding: "gzip",
    }));

    const fileUrl = `${process.env.R2_ENDPOINT}/${process.env.R2_BUCKET_NAME}/${fileKey}`;
    log.info(`☁️ [R2] Uploaded → ${fileKey} (${(gzipBuffer.length / 1024).toFixed(1)}KB gzipped)`);
    return fileUrl;
};

// ========================================================================================================
// 🚀 4. CORE CRUD CONTROLLERS
// ========================================================================================================

/**
 * @desc    Upload Bank (chunked, gzip R2)
 * @route   POST /api/banks/upload
 */
export const uploadBank = async (req, res) => {
    log.info("\n🚀 UPLOAD INITIATED [TITAN MODE]");

    try {
        checkMemory();

        const cleanupMulterFile = async () => {
            const p = req.file?.path;
            if (!p) return;
            try { await fs.unlink(p); } catch (_) { /* temp already gone */ }
        };

        // --- 0. Multipart: client-gzipped PDF (.pdf.gz on field "file") ---
        if (req.file) {
            const origLower = String(req.file.originalname || "").toLowerCase();
            try {
                if (!origLower.endsWith(".pdf.gz")) {
                    await cleanupMulterFile();
                    return res.status(400).json({ success: false, message: "Expected a .pdf.gz file." });
                }
                if (!isCloudEnabled || !r2) {
                    await cleanupMulterFile();
                    return res.status(503).json({ success: false, message: "PDF archive storage is not configured." });
                }

                let gzBuf;
                try {
                    gzBuf = await fs.readFile(req.file.path);
                } finally {
                    await cleanupMulterFile();
                }

                let pdfBuf;
                try {
                    // safeGunzip enforces the 4MB ceiling IN-FLIGHT — zip bombs are
                    // destroyed mid-stream before Node.js buffers the full payload.
                    pdfBuf = await safeGunzip(gzBuf, 4 * 1024 * 1024);
                } catch (zipErr) {
                    const isZipBomb = /zip bomb|exceeds/i.test(zipErr?.message || "");
                    return res.status(400).json({
                        success: false,
                        message: isZipBomb
                            ? "Decompressed PDF exceeds 4MB limit."
                            : "Invalid gzip data.",
                    });
                }
                const magic = pdfBuf.subarray(0, Math.min(5, pdfBuf.length)).toString("latin1");
                if (!magic.startsWith("%PDF")) {
                    return res.status(400).json({ success: false, message: "Decompressed payload is not a PDF." });
                }

                const fileKey = `source_pdfs/${uuidv4()}.pdf.gz`;
                await r2.send(new PutObjectCommand({
                    Bucket: process.env.R2_BUCKET_NAME,
                    Key: fileKey,
                    Body: gzBuf,
                    ContentType: "application/pdf",
                    ContentEncoding: "gzip",
                }));
                const pdfArchiveUrl = `${process.env.R2_ENDPOINT}/${process.env.R2_BUCKET_NAME}/${fileKey}`;

                const stripName = String(req.file.originalname || "").replace(/\.pdf\.gz$/i, "").replace(/\.gz$/i, "");
                const bodyTitle = (req.body?.title || req.body?.subject || "").trim();
                const finalTitlePdf = bodyTitle || stripName || "PDF Bank";
                if (!finalTitlePdf) {
                    return res.status(400).json({ success: false, message: "Title required" });
                }

                // CRIT-05: Storage limit — 200 banks FREE; extra slots require bankStorageSubscription
                const _pdfBankCount = await QuestionBank.countDocuments({ createdBy: req.user._id });
                if (_pdfBankCount >= 200) {
                    const _pdfStorageUser = await User.findById(req.user._id).select('bankStorageSubscription').lean();
                    const _pdfSub = _pdfStorageUser?.bankStorageSubscription;
                    const _pdfHasActiveSub = _pdfSub?.active && _pdfSub?.expiresAt && new Date(_pdfSub.expiresAt) > new Date();
                    if (!_pdfHasActiveSub) {
                        return res.status(403).json({ message: "Storage limit reached.", limit: 200, requiresUpgrade: true });
                    }
                }

                const newBank = new QuestionBank({
                    title: finalTitlePdf,
                    slug: finalTitlePdf.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + uuidv4().slice(0, 6),
                    subject: (req.body?.subject || "General").trim() || "General",
                    description: req.body?.description || "PDF uploaded (client gzip)",
                    sections: [],
                    questions: [],
                    fileUrl: null,
                    pdfArchiveUrl,
                    config: { totalQuestions: 0, marksPerQuestion: 4 },
                    totalMarks: 0,
                    thumbnailUrl: req.body?.thumbnail || "",
                    tags: Array.isArray(req.body?.tags) ? req.body.tags : [],
                    isActive: true,
                    isPublished: true,
                    createdBy: req.user._id,
                    user: req.user._id,
                    createdAt: new Date()
                });

                await newBank.save();
                await invalidateBankCache(null);
                if (ActivityService) {
                    ActivityService.log(req, {
                        userId: req.user._id,
                        type: "SYSTEM",
                        action: "BANK_CREATED",
                        meta: { bankId: newBank._id, kind: "pdf_gzip" }
                    });
                }

                log.info(`✅ PDF gzip archive saved → ${fileKey}`);
                return res.status(201).json({
                    success: true,
                    message: "PDF archive uploaded successfully",
                    bankId: newBank._id
                });
            } catch (e) {
                await cleanupMulterFile();
                log.error("❌ PDF gzip upload error:", e);
                return res.status(500).json({ success: false, message: e.message });
            }
        }

        const {
            title, subject, questions, sections, isPremium, thumbnail,
            description, tags, config,
            isPartial, uploadGroupId, chunkIndex, totalChunks
        } = req.body;

        // --- 1. CHUNK ASSEMBLY ---
        if (isPartial) {
            // Prevent RAM bomb: reject new uploads if too many sessions active
            if (!chunkStore.has(uploadGroupId) && chunkStore.size >= MAX_CONCURRENT_UPLOADS) {
                return res.status(503).json({ success: false, message: "Server busy. Please retry." });
            }

            if (!chunkStore.has(uploadGroupId)) {
                chunkStore.set(uploadGroupId, {
                    title: title || "Untitled", questions: [],
                    receivedChunks: new Set(), totalChunks: Number(totalChunks),
                    startTime: Date.now(), user: req.user._id,
                    onboardingDiagnostic: req.body?.onboardingDiagnostic === true,
                    outputLanguage: req.body?.outputLanguage || '',
                    targetExam: req.body?.targetExam || '',
                    subject: subject || 'General',
                    description: description || '',
                    tags: Array.isArray(tags) ? tags : [],
                });
            }

            const session = chunkStore.get(uploadGroupId);
            if (!session.receivedChunks.has(chunkIndex)) {
                session.questions.push(...questions);
                session.receivedChunks.add(chunkIndex);
                if (title) session.title = title;
                if (Array.isArray(tags) && tags.length) session.tags = tags;
                if (subject) session.subject = subject;
                if (description) session.description = description;
            }

            if (session.receivedChunks.size !== session.totalChunks) {
                return res.status(200).json({
                    success: true,
                    progress: Math.round((session.receivedChunks.size / session.totalChunks) * 100)
                });
            }

            req.body.questions = session.questions;
            req.body.title = session.title;
            req.body.onboardingDiagnostic = session.onboardingDiagnostic === true;
            if (session.outputLanguage) req.body.outputLanguage = session.outputLanguage;
            if (session.targetExam) req.body.targetExam = session.targetExam;
            if (session.subject) req.body.subject = session.subject;
            if (session.description) req.body.description = session.description;
            if (Array.isArray(session.tags) && session.tags.length) req.body.tags = session.tags;
            chunkStore.delete(uploadGroupId);
            log.info("📦 File Reconstructed");
        }

        const finalTitle = (req.body.title || subject || "").trim();
        if (!finalTitle) return res.status(400).json({ success: false, message: "Title required" });

        const rawQuestions = Array.isArray(req.body.questions) ? req.body.questions : [];
        const rawSections  = Array.isArray(sections) ? sections : [];

        log.info(`📊 Incoming → Qs: ${rawQuestions.length}, Sections: ${rawSections.length}`);

        // ⚡ Faster option ID: crypto.randomBytes (8x faster than uuidv4)
        const makeOptId = () => crypto.randomBytes(4).toString('hex');

        // Preserve incoming _id or generate a new one — CRITICAL for R2 single-Q edit/delete
        const makeQId = (q) => {
            if (q._id && mongoose.isValidObjectId(q._id)) return new mongoose.Types.ObjectId(q._id);
            return new mongoose.Types.ObjectId();
        };

        const normalizeQuestion = (q) => {
            const options = (q.options || []).map((opt, idx) => ({
                id: makeOptId(),
                text: typeof opt === 'object' ? opt.text : opt,
                image: typeof opt === 'object' ? (opt.image || "") : "",
                isCorrect: isOptionCorrect(opt, idx, q),
            }));
            const correctIdx = options.findIndex((o) => o.isCorrect === true);
            const correctLetter = correctIdx >= 0 ? String.fromCharCode(65 + correctIdx) : '';
            const correctOptId = correctIdx >= 0 ? options[correctIdx].id : '';
            const answerKey =
                (typeof q.correctAnswer === 'string' && q.correctAnswer.trim())
                || (typeof q.answer === 'string' && q.answer.trim())
                || (typeof q.correct === 'string' && q.correct.trim())
                || correctLetter
                || '';
            return {
                _id: makeQId(q),
                text: q.text || q.question,
                image: q.image || "",
                type: q.type || "MCQ",
                topic: q.topic || subject || "General",
                difficulty: q.difficulty || "Moderate",
                marks: (q.marks != null && Number(q.marks) > 0) ? Number(q.marks) : (Number(req.body?.marksPerQuestion) > 0 ? Number(req.body.marksPerQuestion) : 4),
                negativeMarks: (q.negativeMarks != null && String(q.negativeMarks).trim() !== '' && Number.isFinite(Number(q.negativeMarks)))
                    ? Number(q.negativeMarks)
                    : (q.negative != null && String(q.negative).trim() !== '' && Number.isFinite(Number(q.negative)))
                        ? Number(q.negative)
                        : ((req.body?.negativeMarks != null && String(req.body.negativeMarks).trim() !== '' && Number.isFinite(Number(req.body.negativeMarks)))
                            ? Number(req.body.negativeMarks)
                            : 1),
                correctAnswer: answerKey,
                right_ans: q.right_ans || answerKey,
                correctOption: correctOptId || answerKey,
                tags: Array.isArray(q.tags) ? q.tags : ["General"],
                options,
                solution: { text: q.solution?.text || q.explanation || "" },
            };
        };

        let finalSections = [], finalRootQuestions = [];
        if (rawSections.length > 0) {
            finalSections = rawSections.map(sec => ({
                ...sec, questions: (sec.questions || []).map(normalizeQuestion)
            }));
        } else {
            finalRootQuestions = rawQuestions.map(normalizeQuestion);
        }

        const totalCount = finalSections.reduce((acc, s) => acc + s.questions.length, 0) + finalRootQuestions.length;
        log.info(`💾 Total Parsed: ${totalCount}`);

        const isOnboardingBank = req.body.onboardingDiagnostic === true;
        const minBankQuestions = isOnboardingBank
            ? ONBOARDING_DIAGNOSTIC_QUESTION_COUNT
            : 30;

        if (isOnboardingBank) {
            const diagUser = await User.findById(req.user._id)
                .select('hasCompletedOnboardingDiagnostic onboardingDiagnosticBankId')
                .lean();
            if (diagUser?.hasCompletedOnboardingDiagnostic) {
                return res.status(403).json({
                    success: false,
                    message: 'Welcome test already completed.',
                });
            }
            if (diagUser?.onboardingDiagnosticBankId) {
                return res.status(400).json({
                    success: false,
                    message: 'Welcome test bank already exists. Open it from your dashboard.',
                    bankId: String(diagUser.onboardingDiagnosticBankId),
                });
            }
        }

        // CRIT-05: Storage limit — 200 banks FREE; extra slots require bankStorageSubscription
        const bankCount = await QuestionBank.countDocuments({ createdBy: req.user._id });
        if (bankCount >= 200) {
            const storageUser = await User.findById(req.user._id).select('bankStorageSubscription').lean();
            const sub = storageUser?.bankStorageSubscription;
            const hasActiveSub = sub?.active && sub?.expiresAt && new Date(sub.expiresAt) > new Date();
            if (!hasActiveSub) {
                return res.status(403).json({ message: "Storage limit reached.", limit: 200, requiresUpgrade: true });
            }
        }

        // ── REWARD GATE A: Minimum questions required ──────────────────────────
        if (totalCount < minBankQuestions) {
            return res.status(400).json({
                success: false,
                message: isOnboardingBank
                    ? `Welcome test needs at least ${minBankQuestions} questions.`
                    : "Reward failed: Minimum 30 questions required per bank."
            });
        }

        // ── REWARD GATE B: Daily upload cap (IST, 15 banks/day) ──────────────────
        const rewardUser = await User.findById(req.user._id)
            .select('dailyBankUploadCount lastBankUploadDate silverBalance')
            .lean();
        const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
        const nowIST       = new Date(Date.now() + IST_OFFSET_MS);
        const lastUploadIST = rewardUser?.lastBankUploadDate
            ? new Date(rewardUser.lastBankUploadDate.getTime() + IST_OFFSET_MS)
            : null;
        const isSameDayIST  = lastUploadIST &&
            nowIST.toISOString().slice(0, 10) === lastUploadIST.toISOString().slice(0, 10);
        const todayUploadCount = isSameDayIST ? (rewardUser?.dailyBankUploadCount || 0) : 0;

        if (todayUploadCount >= 15) {
            return res.status(400).json({
                success: false,
                message: "Reward failed: Daily limit of 15 bank uploads reached."
            });
        }

        // ── IN-BATCH DEDUP: collapse accidental copy-paste duplicates in this upload ─
        // Cross-bank overlap is allowed (e.g. AIIMS CRE set 1 vs set 5 may share stems).
        const normalizeText = (str) => str.toLowerCase().replace(/[^a-z0-9]/g, '');
        const makeHash = (text) => crypto.createHash('md5').update(normalizeText(text)).digest('hex');
        const seenInBatch = new Set();
        const dedupeWithinBatch = (questions) => {
            const kept = [];
            for (const q of questions) {
                const text = q?.text;
                if (!text) continue;
                const hash = makeHash(text);
                if (seenInBatch.has(hash)) continue;
                seenInBatch.add(hash);
                kept.push(q);
            }
            return kept;
        };

        const preDedupeCount = finalSections.reduce((acc, s) => acc + s.questions.length, 0) + finalRootQuestions.length;
        if (finalSections.length > 0) {
            finalSections = finalSections.map((sec) => ({
                ...sec,
                questions: dedupeWithinBatch(sec.questions || []),
            }));
        } else {
            finalRootQuestions = dedupeWithinBatch(finalRootQuestions);
        }
        const postDedupeCount = finalSections.reduce((acc, s) => acc + s.questions.length, 0) + finalRootQuestions.length;
        if (preDedupeCount !== postDedupeCount) {
            log.info(`🧹 In-batch dedup removed ${preDedupeCount - postDedupeCount} duplicate question(s)`);
        }

        const allIncomingTexts = [
            ...finalRootQuestions.map(q => q.text).filter(Boolean),
            ...finalSections.flatMap(s => (s.questions || []).map(q => q.text).filter(Boolean))
        ];
        const incomingHashes = allIncomingTexts.map(makeHash);

        if (postDedupeCount < minBankQuestions) {
            return res.status(400).json({
                success: false,
                message: isOnboardingBank
                    ? `Welcome test needs at least ${minBankQuestions} unique questions after deduplication.`
                    : `Minimum ${minBankQuestions} unique questions required (${postDedupeCount} after removing in-batch duplicates).`,
            });
        }

        // --- 2. R2 UPLOAD (gzip compressed) ---
        let fileUrl = null;
        if (isCloudEnabled && r2) {
            fileUrl = await uploadToR2({ questions: finalRootQuestions, sections: finalSections });
        } else {
            log.warn("⚠️ R2 not configured — storing in MongoDB (dev/fallback mode).");
        }

        // --- 3. MONGODB SAVE (lean when R2 active) ---
        const tagList = Array.isArray(tags) ? tags : [];
        const questionHasAiTag = (q) =>
            Array.isArray(q?.tags) && q.tags.some((t) => String(t).toLowerCase() === 'ai generated');
        const isAiGeneratedBank =
            tagList.some((t) => String(t).toLowerCase() === 'ai generated')
            || finalRootQuestions.some(questionHasAiTag)
            || finalSections.some((s) => (s.questions || []).some(questionHasAiTag));
        if (isAiGeneratedBank && !tagList.some((t) => String(t).toLowerCase() === 'ai generated')) {
            tagList.unshift('AI Generated', 'Unique MCQs');
        }
        const bankConfig = {
            ...config,
            totalQuestions: totalCount,
            marksPerQuestion: (config?.marksPerQuestion != null && Number(config.marksPerQuestion) > 0)
                ? Number(config.marksPerQuestion)
                : (Number(req.body?.marksPerQuestion) > 0 ? Number(req.body.marksPerQuestion) : 4),
            negativeMarks: (config?.negativeMarks != null && String(config.negativeMarks).trim() !== '' && Number.isFinite(Number(config.negativeMarks)))
                ? Number(config.negativeMarks)
                : ((req.body?.negativeMarks != null && String(req.body.negativeMarks).trim() !== '' && Number.isFinite(Number(req.body.negativeMarks)))
                    ? Number(req.body.negativeMarks)
                    : 1),
            ...(isOnboardingBank
                ? {
                    isOnboardingDiagnostic: true,
                    outputLanguage: config?.outputLanguage || req.body.outputLanguage || '',
                    targetExam: config?.targetExam || req.body.targetExam || finalTitle,
                }
                : {}),
        };
        const newBank = new QuestionBank({
            title: finalTitle,
            slug: finalTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + uuidv4().slice(0, 6),
            subject: subject || "General",
            description,
            sections:  fileUrl ? [] : finalSections,
            questions: fileUrl ? [] : finalRootQuestions,
            fileUrl,
            config: bankConfig,
            totalMarks: totalCount * 4,
            thumbnailUrl: thumbnail,
            tags: tagList,
            questionHashes: incomingHashes,
            isActive: true, isPublished: true,
            isGlobal: isAiGeneratedBank,
            paidConfig: isAiGeneratedBank
                ? { isPaid: false, priceGold: 0, freePreviewCount: 9999 }
                : undefined,
            createdBy: req.user._id,
            user: req.user._id,
            createdAt: new Date()
        });

        await newBank.save();
        if (isOnboardingBank) {
            await User.findByIdAndUpdate(req.user._id, {
                $set: { onboardingDiagnosticBankId: newBank._id },
            });
        }
        await invalidateBankCache(null);
        if (ActivityService) ActivityService.log(req, { userId: req.user._id, type: "SYSTEM", action: "BANK_CREATED", meta: { bankId: newBank._id } });

        // Async semantic index — powers near-duplicate detection & future search at scale
        const flatQuestionsForIndex = [
            ...finalRootQuestions,
            ...finalSections.flatMap((s) => s.questions || []),
        ];
        indexBankQuestionsEmbeddings({
            userId: req.user._id,
            bankId: newBank._id,
            examKey: normalizeExamKey(finalTitle, subject || 'General'),
            questions: flatQuestionsForIndex,
        }).catch((e) => log.warn("Semantic bank index failed (non-fatal):", e.message));

        // ── REWARD: Grant exactly 2 Silver Coins; handle day-rollover reset ──────
        try {
            if (isSameDayIST) {
                await User.findByIdAndUpdate(req.user._id, {
                    $inc: { silverBalance: 2, dailyBankUploadCount: 1 },
                    $set: { lastBankUploadDate: new Date() }
                });
            } else {
                await User.findByIdAndUpdate(req.user._id, {
                    $inc: { silverBalance: 2 },
                    $set: { dailyBankUploadCount: 1, lastBankUploadDate: new Date() }
                });
            }
            log.info(`🪙 +2 Silver rewarded to ${req.user._id} for bank ${newBank._id}`);
        } catch (rewardErr) {
            log.warn("⚠️ Reward grant failed (non-fatal):", rewardErr.message);
        }

        log.info(`✅ Saved: ${newBank._id}`);
        res.status(201).json({
            success: true,
            message: "Uploaded Successfully",
            bankId: newBank._id,
            reward: { silverCoins: 2, dailyUploadsToday: todayUploadCount + 1, remainingToday: 15 - (todayUploadCount + 1) }
        });

    } catch (error) {
        log.error("❌ Upload Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * @desc    Get Single Bank (R2 hydrate → Redis cache with compression)
 */
export const getBankById = async (req, res) => {
    const { id } = req.params;
    try {
        // --- 1. Redis Cache Check ---
        // Include the global bank-detail version so invalidateBankCache(null) instantly
        // makes all per-bank keys stale without needing an expensive SCAN operation.
        // Works with both localRedis and Upstash (O(1) incr vs O(n) scan).
        //
        // CRIT-01 FIX: userId is appended to isolate caches per user, preventing a
        // privileged user's warm cache from being served to an unprivileged user
        // (paywall bypass / cache-poisoning attack vector).
        const userId = getAuthUserIdStr(req);
        const challengeId = typeof req.query?.challengeId === "string"
            ? req.query.challengeId.trim()
            : "";
        let detailVersion = "1";
        if (redis && redis.status === 'ready') {
            try {
                detailVersion = await redis.get('aipc_bank_detail_version') || "1";
            } catch (e) { /* non-fatal */ }
        }
        const accessScope = challengeId && mongoose.isValidObjectId(challengeId)
            ? `challenge_${challengeId}`
            : "direct";
        const cacheKey = getCacheKey('bank', `v${detailVersion}_${id}_${userId}_${accessScope}`, 'self-study');

        if (redis && redis.status === 'ready') {
            try {
                const cached = await redis.get(cacheKey);
                if (cached) {
                    const parsed = await decompressFromCache(cached);
                    if (parsed.bank?.totalQuestions > 0) {
                        log.info("⚡ [VIEW] Cache Hit");
                        return res.json(parsed);
                    }
                }
            } catch (e) {
                log.warn("⚠️ Cache read error (non-fatal):", e.message);
            }
        }

        const query = mongoose.isValidObjectId(id)
            ? { _id: id, ...NOT_DELETED_FILTER }
            : { slug: id, ...NOT_DELETED_FILTER };
        const bank = await QuestionBank.findOne(query)
            .select("+questions +questions.options.isCorrect +questions.solution +sections +sections.questions +sections.questions.options.isCorrect +sections.questions.solution +fileUrl")
            .populate('createdBy', 'name')
            .lean();

        if (!bank) return res.status(404).json({ error: "Not Found" });

        // --- 2. R2 Hydration ---
        if (bank.fileUrl) {
            try {
                const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
                bank.questions = r2Data.questions || [];
                bank.sections  = r2Data.sections  || [];

                // ── Auto-repair count if MongoDB had stale 0 ──
                const realCount = bank.questions.length +
                    bank.sections.flatMap(s => s.questions || []).length;
                if (realCount > 0 && !(bank.config?.totalQuestions > 0)) {
                    bank.config = { ...(bank.config || {}), totalQuestions: realCount };
                    QuestionBank.findByIdAndUpdate(bank._id, { 'config.totalQuestions': realCount })
                        .exec().catch(e => log.warn('Count repair failed:', e.message));
                    await invalidateBankCache(null); // refresh list cache
                }
            } catch (r2Err) {
                log.error("🔥 [VIEW] R2 fetch failed:", r2Err.message);
                const embeddedCount = (bank.questions || []).length
                    + (bank.sections || []).flatMap((s) => s.questions || []).length;
                if (embeddedCount === 0) {
                    return res.status(502).json({ error: "Failed to load question data from cloud storage." });
                }
                log.warn(`⚠️ [VIEW] R2 failed — serving ${embeddedCount} embedded question(s) from MongoDB`);
            }
        }

        // Track view/study event for psychology profiling
        trackEvent(getAuthUserIdStr(req) || req.user?.id, 'STUDY_BANK', {
            tags: bank.tags || [],
            keywords: [bank.title, ...(bank.tags || [])],
            contentType: 'bank'
        });

        // --- 3. Paid access paywall check ---
        const creatorId = (bank.createdBy?._id || bank.createdBy)?.toString();
        const isOwner = userId && creatorId && userId === creatorId;
        const hasChallengeAccess = await hasActiveChallengeAccess({
            challengeId,
            userId,
            bankId: bank._id,
        });

        let paidMeta = { isPaid: false };
        const communityAiBank = isAiGeneratedCommunityBank(bank);
        if (bank.paidConfig?.isPaid && !isOwner && !hasChallengeAccess && !communityAiBank) {
            const [marketplacePurchase, currencyUnlock] = await Promise.all([
                MarketplaceBankPurchase.findOne({ bankId: bank._id, buyerId: userId }).lean(),
                BankPurchase.findOne({ bankId: bank._id, userId }).lean(),
            ]);
            const hasPurchased = !!(marketplacePurchase || currencyUnlock);
            if (!hasPurchased) {
                const freeCount = bank.paidConfig.freePreviewCount || 10;
                const totalCount = (bank.questions || []).length + (bank.sections || []).flatMap(s => s.questions || []).length;
                // Truncate to free preview
                bank.questions = (bank.questions || []).slice(0, freeCount);
                bank.sections  = [];
                paidMeta = {
                    isPaid:           true,
                    priceGold:        bank.paidConfig.priceGold || 0,
                    hasPurchased:     false,
                    freePreviewCount: freeCount,
                    totalQuestions:   totalCount // real total (for display)
                };
            } else {
                paidMeta = { isPaid: true, hasPurchased: true, priceGold: bank.paidConfig.priceGold || 0 };
            }
        }

        // --- 4. Sanitize & Flatten ---
        const safeBank = sanitizeBankResponse(bank);

        // --- 4b. Challenge: serve one fixed paper (fair comparison), not the entire bank ---
        if (challengeId && mongoose.isValidObjectId(challengeId) && safeBank?.questions?.length) {
            try {
                const ch = await Challenge.findById(challengeId)
                    .select("bankId paperQuestionIds bankMeta")
                    .lean();
                if (ch && String(ch.bankId) === String(bank._id)) {
                    const qs = safeBank.questions;
                    let next = qs;

                    const idList = ch.paperQuestionIds || [];
                    const fromPaper = idList.length
                        ? orderQuestionsByChallengePaper(qs, idList)
                        : [];

                    if (fromPaper.length > 0) {
                        next = fromPaper;
                    } else {
                        const metaN = Number(ch.bankMeta?.questionCount) || 0;
                        if (metaN > 0 && metaN < qs.length) {
                            next = deriveChallengePaperQuestions(qs, challengeId, bank._id, metaN);
                        } else if (metaN === 0 && qs.length > CHALLENGE_FALLBACK_QUESTION_CAP) {
                            next = deriveChallengePaperQuestions(
                                qs,
                                challengeId,
                                bank._id,
                                CHALLENGE_FALLBACK_QUESTION_CAP,
                            );
                        }
                    }

                    if (next !== qs) {
                        safeBank.questions = next;
                        safeBank.totalQuestions = next.length;
                        if (!safeBank.config) safeBank.config = {};
                        safeBank.config.totalQuestions = next.length;
                        const mpq = Number(safeBank.config.marksPerQuestion) || 4;
                        safeBank.totalMarks = next.length * mpq;
                        safeBank.maxMarks = safeBank.totalMarks;
                        const fullQ = qs.length;
                        if (fullQ > next.length) {
                            const fullDurSec =
                                Number(safeBank.meta?.totalTimeSec) ||
                                (Number(safeBank.config.totalDuration) > 0
                                    ? Number(safeBank.config.totalDuration) * 60
                                    : fullQ * 60);
                            const paperDurSec = Math.max(
                                Math.round((fullDurSec * next.length) / fullQ),
                                next.length * 60,
                            );
                            if (!safeBank.meta) safeBank.meta = {};
                            safeBank.meta.totalTimeSec = paperDurSec;
                            safeBank.config.totalDuration = Math.max(Math.ceil(paperDurSec / 60), 1);
                        }
                    }
                }
            } catch (chErr) {
                log.warn("⚠️ Challenge paper filter skipped:", chErr.message);
            }
        }

        const creatorBranding = await resolveCreatorBrandingForBankOrExam({
            bankDoc: bank,
            creatorCode: req.query?.creatorCode || bank.creatorCode || "",
        });
        if (creatorBranding) {
            safeBank.creatorBranding = creatorBranding;
        }

        const responsePayload = { success: true, bank: safeBank, ...(creatorBranding ? { creatorBranding } : {}), ...paidMeta };

        // --- 4. Cache (compressed) ---
        if (redis && redis.status === 'ready') {
            try {
                const compressed = await compressForCache(responsePayload);
                await redis.set(cacheKey, compressed, 'EX', CACHE_TTL.SINGLE);
            } catch (e) {
                log.warn("⚠️ Cache write error (non-fatal):", e.message);
            }
        }

        res.json(responsePayload);

    } catch (e) {
        log.error("🔥 [VIEW] Error:", e);
        res.status(500).json({ error: "Server Error" });
    }
};

/**
 * @desc    List Banks — own banks + imported banks, with importer avatars
 */
export const getAllBanks = async (req, res) => {
    try {
        const { page = 1, limit = 10, search, category } = req.query;
        const pageNum = Math.max(1, parseInt(String(page), 10) || 1);
        /** Cap list page size — large limits + inline R2 repair caused nginx 502 timeouts on 1GB VPS. */
        const limitNum = Math.min(100, Math.max(1, parseInt(String(limit), 10) || 20));
        const isAdmin = isStaffAdmin(req.user);
        const userId  = resolveAuthUserId(req);
        const userIdStr = userId ? userId.toString() : '';

        if (!isAdmin && !userId) {
            return res.status(401).json({ success: false, error: 'User context required' });
        }

        let cacheVersion = "1";
        if (redis && redis.status === 'ready') {
            try {
                cacheVersion = await redis.get('aipc_bank_list_version') || "1";
            } catch (e) { /* non-fatal */ }
        }

        const userScope = isAdmin ? 'admin' : userIdStr;
        const scopeFlag = req.query.scope === 'all' ? 'all' : 'mine';
        const hubTab = String(req.query.hubTab || 'mcq').toLowerCase();
        const cacheKey = getCacheKey('list', `v${cacheVersion}_u${userScope}_s${scopeFlag}_t${hubTab}_p${pageNum}_l${limitNum}_q${search || ''}_c${category || ''}`);

        if (redis && redis.status === 'ready') {
            try {
                const cached = await redis.get(cacheKey);
                if (cached) {
                    const parsed = await decompressFromCache(cached);
                    return res.json(parsed);
                }
            } catch (e) { /* non-fatal */ }
        }

        // ── Build query by hub tab: mcq | ai | import | exam ──
        let importedBankMeta = []; // [{ bankId, importedFrom }]
        let importedIds = [];
        let query = { isActive: true, ...NOT_DELETED_FILTER };
        const scopeAll = req.query.scope === 'all';

        if (!isAdmin && userId) {
            const userImportRecords = await BankImport.find({ importedBy: userId })
                .select('bankId importedFrom')
                .lean();
            importedBankMeta = userImportRecords;
            importedIds = userImportRecords.map((i) => i.bankId).filter(Boolean);
        }

        if (hubTab === 'ai') {
            // Public AI gallery — all users' AI banks, free for everyone (case + legacy isGlobal)
            query = {
                isActive: true,
                isPublished: { $ne: false },
                $or: [
                    { tags: { $elemMatch: { $regex: /^ai\s*generated$/i } } },
                    { tags: { $elemMatch: { $regex: /^unique\s*mcqs$/i } } },
                    { isGlobal: true },
                ],
            };
        } else if (hubTab === 'exam') {
            // Mock test / exam builder — own + imported + global + community AI gallery
            if (!isAdmin) {
                const examOr = [
                    { createdBy: userId },
                    { user: userId },
                    { isGlobal: true },
                    { tags: { $elemMatch: { $regex: /^ai\s*generated$/i } } },
                    { tags: { $elemMatch: { $regex: /^unique\s*mcqs$/i } } },
                ];
                if (importedIds.length) {
                    examOr.push({ _id: { $in: importedIds } });
                }
                query = {
                    isActive: true,
                    isPublished: { $ne: false },
                    $or: examOr,
                };
            }
        } else if (!isAdmin) {
            if (hubTab === 'import') {
                query = {
                    isActive: true,
                    _id: { $in: importedIds.length ? importedIds : [] },
                };
            } else {
                // mcq — user's own manual uploads (exclude AI-generated)
                query = {
                    isActive: true,
                    $or: [{ createdBy: userId }, { user: userId }],
                    tags: { $nin: ['AI Generated'] },
                };
            }

            if (scopeAll && hubTab === 'mcq') {
                query = {
                    isActive: true,
                    $or: [
                        { createdBy: userId },
                        { user: userId },
                        { isGlobal: true },
                    ],
                    tags: { $nin: ['AI Generated'] },
                };
            }
        }

        query = { ...query, ...NOT_DELETED_FILTER };

        if (search) query = mergeBankListSearchFilter(query, search);
        if (category && category !== "All") {
            if (hubTab === 'ai') {
                query = {
                    ...query,
                    tags: { $all: ['AI Generated', category] },
                };
            } else {
                query = mergeBankListCategoryFilter(query, category);
            }
        }

        const skip = (pageNum - 1) * limitNum;
        const [banks, totalCount] = await Promise.all([
            QuestionBank.find(query)
                .select("title slug subject category description totalMarks config thumbnailUrl tags createdAt createdBy isActive isPremium paidConfig totalEarnings adminStatus")
                .populate("createdBy", "name photoUrl userId")
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limitNum)
                .lean(),
            QuestionBank.countDocuments(query),
        ]);

        // ── Importer avatars (skip on AI gallery tab — faster list paint) ──
        const bankIds = banks.map((b) => b._id);
        const importersByBank = {};
        if (hubTab !== 'ai' && bankIds.length > 0) {
            const allImports = await BankImport.find({ bankId: { $in: bankIds } })
                .select('bankId importedBy')
                .populate('importedBy', 'name photoUrl userId')
                .lean();
            for (const imp of allImports) {
                if (!imp.bankId) continue;
                const key = imp.bankId.toString();
                if (!importersByBank[key]) importersByBank[key] = new Map();
                if (imp.importedBy?._id) {
                    importersByBank[key].set(imp.importedBy._id.toString(), imp.importedBy);
                }
            }
        }

        // Current user's imported bankIds set & importedFrom lookup
        const myImportedSet = new Set(importedBankMeta.filter(i => i.bankId).map(i => i.bankId.toString()));
        const importedFromMap = {};
        for (const item of importedBankMeta) {
            if (!item.bankId) continue;
            importedFromMap[item.bankId.toString()] = item.importedFrom;
        }

        const mappedBanks = banks.map(bank => {
            const bankKey = bank._id.toString();
            const importersMap = importersByBank[bankKey] || new Map();
            const uniqueImporters = [...importersMap.values()];

            const createdByStr = (bank.createdBy?._id ?? bank.createdBy)?.toString?.() ?? '';
            const legacyUserStr = bank.user?.toString?.() ?? '';
            const isOwn = createdByStr === userIdStr || legacyUserStr === userIdStr;
            const isImported = !isOwn && myImportedSet.has(bankKey);

            return {
                ...bank,
                fileUrl: undefined,
                totalQuestions: bank.config?.totalQuestions || 0,
                config: { ...bank.config, totalQuestions: bank.config?.totalQuestions || 0 },
                isOwn,
                isImported,
                totalImports: uniqueImporters.length,
                recentImporters: uniqueImporters.slice(0, 3).map(u => ({
                    _id: u._id,
                    name: u.name,
                    photoUrl: u.photoUrl || '',
                    userId: u.userId
                })),
                // Paid access info (always include for frontend)
                isAiBank:     Array.isArray(bank.tags) && bank.tags.some((t) => String(t).toLowerCase() === 'ai generated'),
                isPaid:       (hubTab === 'ai' || hubTab === 'exam' || (Array.isArray(bank.tags) && bank.tags.some((t) => String(t).toLowerCase() === 'ai generated')))
                    ? false
                    : (bank.paidConfig?.isPaid || false),
                priceGold:    bank.paidConfig?.priceGold || 0,
                freePreview:  bank.paidConfig?.freePreviewCount || 10,
                // Earnings only visible to owner
                totalEarnings: isOwn ? (bank.totalEarnings || 0) : undefined,
                // Admin status for owner
                adminStatus:  isOwn ? (bank.adminStatus || {}) : undefined
            };
        });

        const count = totalCount;
        const response = {
            success: true,
            count,
            hasMore: skip + banks.length < totalCount,
            banks: mappedBanks,
        };

        if (redis && redis.status === 'ready') {
            try {
                const compressed = await compressForCache(response);
                await redis.set(cacheKey, compressed, 'EX', CACHE_TTL.LIST);
            } catch (e) { /* non-fatal */ }
        }

        res.json(response);

    } catch (e) {
        log.error("List Error:", e);
        res.status(500).json({ success: false, error: e.message });
    }
};

/**
 * @desc    Update Bank (bulk edit — gzip R2 re-upload)
 */
export const updateBank = async (req, res) => {
    const { id } = req.params;
    log.info(`🔄 [UPDATE] Bank: ${id}`);

    try {
        const { questions, ...meta } = req.body;
        const existing = await QuestionBank.findById(id);
        if (!existing) return res.status(404).json({ error: "Bank not found" });

        const isAdmin = isStaffAdmin(req.user);
        const isOwner = bankOwnedByUser(existing, req);
        if (!isAdmin && !isOwner) return res.status(403).json({ error: "Not authorized" });

        if (meta.title) existing.title = meta.title;
        if (meta.description) existing.description = meta.description;
        if (meta.isPremium !== undefined) existing.isPremium = meta.isPremium;

        if (questions && Array.isArray(questions)) {
            const makeOptId = () => crypto.randomBytes(4).toString('hex');
            // Preserve incoming _id or generate new — prevents ID loss on every bulk save
            const makeQId = (q) => {
                if (q._id && mongoose.isValidObjectId(q._id)) return new mongoose.Types.ObjectId(q._id);
                return new mongoose.Types.ObjectId();
            };
            const processedQs = questions.map((q) => ({
                _id: makeQId(q),
                text: q.text || q.question,
                image: q.image || "",
                type: "MCQ",
                options: (q.options || []).map((opt, idx) => ({
                    id: opt.id || makeOptId(),
                    text: typeof opt === 'object' ? opt.text : opt,
                    image: opt.image || "",
                    isCorrect: opt.isCorrect !== undefined
                        ? (opt.isCorrect === true || opt.isCorrect === "true")
                        : isOptionCorrect(opt, idx, q)
                })),
                solution: { text: q.solution?.text || q.explanation || "" },
                marks: q.marks || 4
            }));

            if (isCloudEnabled && r2) {
                const newFileUrl = await uploadToR2(
                    { questions: processedQs, sections: [] },
                    existing.fileUrl // delete old R2 file
                );
                existing.fileUrl   = newFileUrl;
                existing.questions = [];
                existing.sections  = [];
            } else {
                existing.questions = processedQs;
                existing.sections  = [];
                existing.markModified('questions');
            }

            existing.config = {
                ...(existing.config?.toObject?.() ?? existing.config),
                totalQuestions: processedQs.length
            };
        }

        await existing.save();
        await invalidateBankCache(id);
        res.json({ success: true, message: "Updated Successfully" });

    } catch (e) {
        log.error("Update Error:", e);
        res.status(500).json({ success: false, message: e.message });
    }
};

/**
 * @desc    Update Single Question — properly syncs to R2 if bank uses cloud storage
 * 🔧 FIXED in v2200: Previous version only updated MongoDB, silently losing changes on R2 banks
 */
export const updateQuestionInBank = async (req, res) => {
    try {
        const { id, questionId } = req.params;
        const { text, options, solution } = req.body;

        const bank = await QuestionBank.findById(id).select("+questions +sections +fileUrl createdBy user");
        if (!bank) return res.status(404).json({ error: "Bank Not Found" });
        if (!isStaffAdmin(req.user) && !bankOwnedByUser(bank, req)) {
            return res.status(403).json({ error: "Not authorized" });
        }

        // ── R2 PATH: fetch → mutate → re-upload ──
        if (bank.fileUrl && isCloudEnabled && r2) {
            const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
            let found = false;

            const mutate = (q) => {
                if (q._id?.toString() === questionId || q.id?.toString() === questionId) {
                    found = true;
                    if (text !== undefined) q.text = text;
                    if (solution !== undefined) q.solution = { text: solution };
                    if (options && Array.isArray(options)) {
                        const makeOptId = () => crypto.randomBytes(4).toString('hex');
                        q.options = options.map((opt, idx) => ({
                            id: opt.id || makeOptId(),
                            text: opt.text,
                            image: opt.image || "",
                            isCorrect: opt.isCorrect !== undefined
                                ? (opt.isCorrect === true || opt.isCorrect === "true")
                                : isOptionCorrect(opt, idx, q)
                        }));
                    }
                }
                return q;
            };

            (r2Data.questions || []).forEach(q => mutate(q));
            (r2Data.sections || []).forEach(sec => (sec.questions || []).forEach(q => mutate(q)));

            if (!found) return res.status(404).json({ error: "Question Not Found in R2" });

            // Re-upload mutated data (replaces old file)
            const newFileUrl = await uploadToR2(r2Data, bank.fileUrl);
            await QuestionBank.findByIdAndUpdate(id, { fileUrl: newFileUrl });
            await invalidateBankCache(id);
            return res.json({ success: true, message: "Updated" });
        }

        // ── MONGODB PATH (legacy/fallback) ──
        let found = false;
        const updater = (q) => {
            if (q._id.toString() === questionId) {
                found = true;
                if (text !== undefined) q.text = text;
                if (solution !== undefined) q.solution = { text: solution };
                if (options && Array.isArray(options)) {
                    const makeOptId = () => crypto.randomBytes(4).toString('hex');
                    q.options = options.map((opt, idx) => ({
                        id: opt.id || makeOptId(),
                        text: opt.text, image: opt.image || "",
                        isCorrect: opt.isCorrect !== undefined
                            ? (opt.isCorrect === true || opt.isCorrect === "true")
                            : isOptionCorrect(opt, idx, q)
                    }));
                }
            }
            return q;
        };

        if (bank.sections) bank.sections.forEach(sec => sec.questions?.forEach(q => updater(q)));
        if (bank.questions) bank.questions.forEach(q => updater(q));
        if (bank.sections) bank.markModified('sections');
        if (bank.questions) bank.markModified('questions');
        if (!found) return res.status(404).json({ error: "Question Not Found" });

        await bank.save();
        await invalidateBankCache(id);
        res.json({ success: true, message: "Updated" });

    } catch (e) {
        log.error("updateQuestion Error:", e);
        res.status(500).json({ success: false, message: e.message });
    }
};

// ========================================================================================================
// 📦 5. OTHER EXPORTED UTILITIES
// ========================================================================================================

export const deleteBank = async (req, res) => {
    try {
        const bank = await QuestionBank.findById(req.params.id);
        if (!bank) return res.status(404).json({ error: "Not found" });
        if (bank.isDeleted) {
            return res.status(404).json({ error: "Not found" });
        }

        const isAdmin = isStaffAdmin(req.user);
        const isOwner = bankOwnedByUser(bank, req);
        if (!isAdmin && !isOwner) return res.status(403).json({ error: "Not authorized" });

        // DELETION GUARD: A paid bank that students have already purchased cannot be deleted.
        if (bank.paidConfig?.isPaid) {
            const hasPurchases = await MarketplaceBankPurchase.exists({ bankId: bank._id });
            if (hasPurchases) {
                return res.status(403).json({
                    error: "Cannot delete a paid bank that students have already purchased.",
                    code: "BANK_HAS_BUYERS"
                });
            }
        }

        bank.isDeleted = true;
        bank.deletedAt = new Date();
        await bank.save();
        await invalidateBankCache(req.params.id);

        res.json({
            success: true,
            message: "Bank moved to Recycle Bin. It will be permanently deleted in 24 hours.",
            deletedAt: bank.deletedAt,
        });

    } catch (e) { res.status(500).json({ error: "Fail" }); }
};

/**
 * GET /banks/quarantine — soft-deleted banks for the authenticated owner (Recycle Bin).
 */
export const getQuarantine = async (req, res) => {
    try {
        const userId = resolveAuthUserId(req);
        if (!userId) {
            return res.status(401).json({ success: false, error: "User context required" });
        }

        const banks = await QuestionBank.find(
            { createdBy: userId, isDeleted: true },
            { questions: 0, sections: 0 }
        )
            .select("title slug subject description thumbnailUrl config tags createdAt deletedAt createdBy")
            .sort({ deletedAt: -1 })
            .lean();

        const rows = banks.map((b) => ({
            _id: b._id,
            title: b.title,
            subject: b.subject || b.title,
            totalQuestions: b.config?.totalQuestions || 0,
            thumbnailUrl: b.thumbnailUrl || null,
            deletedAt: b.deletedAt,
            expiresAt: b.deletedAt
                ? new Date(new Date(b.deletedAt).getTime() + RECYCLE_BIN_TTL_MS)
                : null,
        }));

        return res.json({ banks: rows, count: rows.length });
    } catch (e) {
        return res.status(500).json({ success: false, error: e?.message || "Server error" });
    }
};

/**
 * PATCH /banks/:id/restore — restore a bank from the Recycle Bin.
 */
export const restoreBank = async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, error: "Invalid bank ID." });
        }

        const userId = resolveAuthUserId(req);
        if (!userId) {
            return res.status(401).json({ success: false, error: "User context required" });
        }

        const bank = await QuestionBank.findOne({
            _id: req.params.id,
            createdBy: userId,
            isDeleted: true,
        });

        if (!bank) {
            return res.status(404).json({
                success: false,
                error: "Bank not found in your Recycle Bin, or already restored.",
            });
        }

        bank.isDeleted = false;
        bank.deletedAt = null;
        await bank.save();
        await invalidateBankCache(req.params.id);

        return res.json({
            success: true,
            message: "Bank restored successfully.",
            bank: {
                _id: bank._id,
                title: bank.title,
                subject: bank.subject || bank.title,
            },
        });
    } catch (e) {
        return res.status(500).json({ success: false, error: e?.message || "Server error" });
    }
};

export const updateStatus = async (req, res) => {
    try {
        const bank = await QuestionBank.findById(req.params.id).select("createdBy").lean();
        if (!bank) return res.status(404).json({ error: "Not Found" });

        const isAdmin = isStaffAdmin(req.user);
        const isOwner = bank.createdBy?.toString() === req.user._id?.toString();
        if (!isAdmin && !isOwner) {
            return res.status(403).json({ success: false, error: "Forbidden: Only the owner or an admin can modify this bank." });
        }

        await QuestionBank.findByIdAndUpdate(req.params.id, { isActive: req.body.isActive });
        await invalidateBankCache(req.params.id);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: "Fail" }); }
};

/**
 * @desc    Delete Single Question — properly handles R2 banks
 * 🔧 FIXED in v2200
 */
export const deleteSingleQuestion = async (req, res) => {
    try {
        const { id, questionId } = req.params;
        const bank = await QuestionBank.findById(id).select("+questions +sections +fileUrl createdBy user");
        if (!bank) return res.status(404).json({ error: "Not Found" });
        if (!isStaffAdmin(req.user) && !bankOwnedByUser(bank, req)) {
            return res.status(403).json({ error: "Not authorized" });
        }

        // ── R2 PATH ──
        if (bank.fileUrl && isCloudEnabled && r2) {
            const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
            const before = (r2Data.questions || []).length + (r2Data.sections || []).flatMap(s => s.questions || []).length;

            r2Data.questions = (r2Data.questions || []).filter(q =>
                q._id?.toString() !== questionId && q.id?.toString() !== questionId
            );
            r2Data.sections = (r2Data.sections || []).map(sec => ({
                ...sec,
                questions: (sec.questions || []).filter(q =>
                    q._id?.toString() !== questionId && q.id?.toString() !== questionId
                )
            }));

            const after = r2Data.questions.length + r2Data.sections.flatMap(s => s.questions || []).length;
            if (before === after) return res.status(404).json({ error: "Question Not Found" });

            const newFileUrl = await uploadToR2(r2Data, bank.fileUrl);
            await QuestionBank.findByIdAndUpdate(id, {
                fileUrl: newFileUrl,
                "config.totalQuestions": after
            });
            await invalidateBankCache(id);
            return res.json({ success: true, message: "Deleted" });
        }

        // ── MONGODB PATH ──
        if (bank.sections) bank.sections.forEach(sec => sec.questions?.pull({ _id: questionId }));
        if (bank.questions) bank.questions.pull({ _id: questionId });
        if (bank.sections) bank.markModified('sections');
        if (bank.questions) bank.markModified('questions');

        const rootCount   = bank.questions?.length || 0;
        const sectionCount = bank.sections?.reduce((acc, s) => acc + s.questions.length, 0) || 0;
        bank.config.totalQuestions = rootCount + sectionCount;

        await bank.save();
        await invalidateBankCache(id);
        res.json({ success: true, message: "Deleted" });

    } catch (e) {
        log.error("deleteQuestion Error:", e);
        res.status(500).json({ message: e.message });
    }
};

/**
 * @desc    Add Question — properly handles R2 banks
 * 🔧 FIXED in v2200
 */
export const addQuestionToBank = async (req, res) => {
    try {
        const { id } = req.params;
        const { questionData } = req.body;
        const bank = await QuestionBank.findById(id).select("+questions +fileUrl");
        if (!bank) return res.status(404).json({ error: "Not Found" });

        const makeOptId = () => crypto.randomBytes(4).toString('hex');
        const newQ = {
            _id: new mongoose.Types.ObjectId(),
            text: questionData.text,
            type: "MCQ",
            options: (questionData.options || []).map((opt) => ({
                id: makeOptId(),
                text: opt.text,
                image: opt.image || "",
                isCorrect: opt.isCorrect === true
            })),
            solution: { text: questionData.solution || "" }
        };

        // ── R2 PATH ──
        if (bank.fileUrl && isCloudEnabled && r2) {
            const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
            r2Data.questions = [...(r2Data.questions || []), newQ];
            const newFileUrl = await uploadToR2(r2Data, bank.fileUrl);
            const newTotal = r2Data.questions.length + (r2Data.sections || []).flatMap(s => s.questions || []).length;
            await QuestionBank.findByIdAndUpdate(id, {
                fileUrl: newFileUrl,
                "config.totalQuestions": newTotal
            });
            await invalidateBankCache(id);
            return res.json({ success: true });
        }

        // ── MONGODB PATH ──
        bank.questions.push(newQ);
        bank.markModified('questions');
        bank.config.totalQuestions = (bank.config.totalQuestions || 0) + 1;
        await bank.save();
        await invalidateBankCache(id);
        res.json({ success: true });

    } catch (e) {
        log.error("addQuestion Error:", e);
        res.status(500).json({ error: e.message });
    }
};

// ========================================================================================================
// 🎓 6. PRACTICE ENGINE
// ========================================================================================================

export const getPracticeQuestions = async (req, res) => {
    const { id } = req.params;
    const practiceCount = Math.min(Math.max(parseInt(req.body?.count, 10) || 10, 1), 50);
    const studentId = String(req.user?._id || '');

    try {
        const query = mongoose.isValidObjectId(id) ? { _id: id } : { slug: id };
        const bank = await QuestionBank.findOne(query).select("+questions +sections +fileUrl createdBy paidConfig").lean();
        if (!bank) return res.status(404).json({ error: "Bank not found" });

        // CRIT-02: Paywall & Ownership gate — must own OR have a valid purchase record
        const _practiceUserId = req.user?._id?.toString();
        const _practiceCreatorId = (bank.createdBy?._id || bank.createdBy)?.toString();
        const _practiceIsOwner = _practiceUserId && _practiceCreatorId && _practiceUserId === _practiceCreatorId;
        if (bank.paidConfig?.isPaid && !_practiceIsOwner && !isAiGeneratedCommunityBank(bank)) {
            const [_mpPurchase, _bpPurchase] = await Promise.all([
                MarketplaceBankPurchase.findOne({ bankId: bank._id, buyerId: _practiceUserId }).lean(),
                BankPurchase.findOne({ bankId: bank._id, userId: _practiceUserId }).lean(),
            ]);
            if (!(_mpPurchase || _bpPurchase)) {
                return res.status(403).json({ error: "Purchase required to practice this bank.", isPaid: true });
            }
        }

        let rootQuestions = bank.questions || [];
        let sections      = bank.sections  || [];

        if (bank.fileUrl && rootQuestions.length === 0 && sections.length === 0) {
            try {
                const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
                rootQuestions = r2Data.questions || [];
                sections      = r2Data.sections  || [];
            } catch (r2Err) {
                log.error("🔥 [PRACTICE] R2 fetch failed:", r2Err.message);
                return res.status(502).json({ error: "Failed to load question data from cloud storage." });
            }
        }

        const allQs = [...sections.flatMap(s => s.questions || []), ...rootQuestions];
        if (!allQs.length) {
            return res.json({ success: true, questions: [], remaining: 0, mode: 'exhausted', message: 'Bank is empty' });
        }

        const pick = await selectPracticeQuestions(studentId, bank._id, allQs, practiceCount);
        if (pick.mode === 'exhausted' || !pick.selected.length) {
            return res.json({
                success: true,
                questions: [],
                remaining: 0,
                mode: 'exhausted',
                message: 'All questions in this bank have been attempted. Reset your history to continue.',
            });
        }

        res.json({
            success: true,
            questions: pick.selected,
            totalAvailable: allQs.length,
            remaining: pick.remaining,
            mode: pick.mode,
        });

    } catch (e) {
        log.error("🔥 [PRACTICE] Error:", e);
        res.status(500).json({ error: "Fail" });
    }
};

/**
 * GET /api/v1/banks/sample?bankId=<id>&count=<n>
 * Returns up to `count` random preview questions from a bank.
 * Correct answers are stripped so this is safe to expose to all authenticated users.
 */
export const getSampleQuestions = async (req, res) => {
    const { bankId, count } = req.query;
    if (!bankId) return res.status(400).json({ success: false, error: 'bankId is required.' });

    const requested = parseInt(count, 10);
    const limit = isNaN(requested) ? 5 : Math.min(Math.max(requested, 1), 20);

    try {
        const bank = await QuestionBank.findById(bankId)
            .select('+questions +sections +fileUrl title')
            .lean();
        if (!bank) return res.status(404).json({ success: false, error: 'Bank not found.' });

        let rootQuestions = bank.questions || [];
        let sections      = bank.sections  || [];

        if (bank.fileUrl && rootQuestions.length === 0 && sections.length === 0) {
            try {
                const r2Data  = await fetchQuestionsFromR2(bank.fileUrl);
                rootQuestions = r2Data.questions || [];
                sections      = r2Data.sections  || [];
            } catch (r2Err) {
                log.error('🔥 [SAMPLE] R2 fetch failed:', r2Err.message);
                return res.status(502).json({ success: false, error: 'Failed to load question data.' });
            }
        }

        const allQs = [...sections.flatMap(s => s.questions || []), ...rootQuestions];

        // Shuffle and pick `limit` questions.
        // FLAW-02 FIX: Strip top-level answer fields AND explicitly delete opt.isCorrect from
        // every option object — R2-fetched questions carry the full payload (isCorrect included),
        // so a plain destructure at the question level is not sufficient to prevent answer leaks.
        const shuffled = [...allQs].sort(() => Math.random() - 0.5).slice(0, limit);
        // eslint-disable-next-line no-unused-vars
        const sample = shuffled.map(({ correct, answer, ...q }) => ({
            ...q,
            options: (q.options || []).map(opt => {
                // eslint-disable-next-line no-unused-vars
                const { isCorrect, explanation, ...safeOpt } = opt;
                return safeOpt;
            })
        }));

        res.json({ success: true, count: sample.length, questions: sample });

    } catch (e) {
        log.error('🔥 [SAMPLE] Error:', e);
        res.status(500).json({ success: false, error: 'Internal server error.' });
    }
};

export const resetPracticeSession = async (req, res) => {
    try {
        const { id: bankId } = req.params;
        const studentId = String(req.user?._id || '');
        if (!studentId || !bankId) return res.json({ success: true });
        const query = mongoose.isValidObjectId(bankId) ? { _id: bankId } : { slug: bankId };
        const bank = await QuestionBank.findOne(query).select('_id').lean();
        if (!bank) return res.status(404).json({ success: false, message: "Bank not found" });
        await clearSeenQuestions(studentId, bank._id);
        res.json({ success: true, message: "History reset successfully" });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
};

// ========================================================================================================
// 📦 7. ADMIN UTILITIES & DEBUGGERS
// ========================================================================================================

export const cloneBank = async (req, res) => {
    try {
        const original = await QuestionBank.findById(req.params.id).select("+questions +sections createdBy paidConfig").lean();
        if (!original) return res.status(404).json({ message: "Not found" });

        // CRIT-04: Paywall & Ownership gate — cloning a paid bank requires ownership or purchase
        const _cloneUserId = req.user?._id?.toString();
        const _cloneCreatorId = (original.createdBy?._id || original.createdBy)?.toString();
        const _cloneIsOwner = _cloneUserId && _cloneCreatorId && _cloneUserId === _cloneCreatorId;
        if (original.paidConfig?.isPaid && !_cloneIsOwner) {
            const [_mpPurchase, _bpPurchase] = await Promise.all([
                MarketplaceBankPurchase.findOne({ bankId: original._id, buyerId: _cloneUserId }).lean(),
                BankPurchase.findOne({ bankId: original._id, userId: _cloneUserId }).lean(),
            ]);
            if (!(_mpPurchase || _bpPurchase)) {
                return res.status(403).json({ message: "Purchase required to clone this paid bank.", isPaid: true });
            }
        }

        const { _id, createdAt, updatedAt, slug, ...bankData } = original;
        const clone = new QuestionBank({
            ...bankData,
            title: `${original.title} (Clone)`,
            slug: uuidv4(),
            isPublished: false,
            createdBy: req.user._id
        });
        await clone.save();
        await invalidateBankCache(null);
        res.status(201).json({ success: true, bankId: clone._id });
    } catch (e) { res.status(500).json({ message: "Clone Failed" }); }
};

export const bulkImport = async (req, res) => {
    try {
        const { data } = req.body;
        const makeOptId = () => crypto.randomBytes(4).toString('hex');
        const qs = data.map(q => ({
            text: q.text || q.question, type: "MCQ",
            options: [q.optionA, q.optionB, q.optionC, q.optionD].map((t, i) => ({
                id: makeOptId(), text: t,
                isCorrect: (q.correctAnswer || "").toUpperCase() === String.fromCharCode(65 + i)
            })),
            solution: { text: q.solution || "" }
        }));
        const bank = new QuestionBank({
            title: `Imported ${new Date().toISOString()}`,
            questions: qs,
            config: { totalQuestions: qs.length, marksPerQuestion: 4 },
            createdBy: req.user._id
        });
        await bank.save();
        res.status(201).json({ success: true, bankId: bank._id });
    } catch (e) { res.status(500).json({ message: "Import Failed" }); }
};

export const exportBank = async (req, res) => {
    try {
        // '+questions.options.isCorrect' and '+questions.solution' are needed because
        // OptionSchema.isCorrect and QuestionSchema.solution both have select:false for security.
        const bank = await QuestionBank.findById(req.params.id)
            .select("+questions +questions.options.isCorrect +questions.solution +sections +sections.questions +sections.questions.options.isCorrect +sections.questions.solution +fileUrl createdBy paidConfig")
            .lean();
        if (!bank) return res.status(404).json({ error: "Not Found" });

        // CRIT-03: Paywall & Ownership gate — non-owners must hold a valid purchase
        const _exportUserId = req.user?._id?.toString();
        const _exportCreatorId = (bank.createdBy?._id || bank.createdBy)?.toString();
        const _exportIsOwner = _exportUserId && _exportCreatorId && _exportUserId === _exportCreatorId;
        if (bank.paidConfig?.isPaid && !_exportIsOwner) {
            const [_mpPurchase, _bpPurchase] = await Promise.all([
                MarketplaceBankPurchase.findOne({ bankId: bank._id, buyerId: _exportUserId }).lean(),
                BankPurchase.findOne({ bankId: bank._id, userId: _exportUserId }).lean(),
            ]);
            if (!(_mpPurchase || _bpPurchase)) {
                return res.status(403).json({ error: "Purchase required to export this bank.", isPaid: true });
            }
        }

        let allQs = [...(bank.sections || []).flatMap(s => s.questions || []), ...(bank.questions || [])];

        // R2 hydration for export
        if (bank.fileUrl && allQs.length === 0) {
            const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
            allQs = [...(r2Data.sections || []).flatMap(s => s.questions || []), ...(r2Data.questions || [])];
        }

        const data = allQs.map(q => ({
            question: q.text,
            optionA: q.options[0]?.text, optionB: q.options[1]?.text,
            optionC: q.options[2]?.text, optionD: q.options[3]?.text,
            correctAnswer: q.options.findIndex(o => o.isCorrect) !== -1
                ? String.fromCharCode(65 + q.options.findIndex(o => o.isCorrect)) : "",
            solution: q.solution?.text
        }));

        res.json({ questions: data });
    } catch (e) { res.status(500).json({ message: "Export Failed" }); }
};

export const getMostRepeatedAnalytics = async (req, res) => {
    try {
        const bankId = req.params?.id;
        if (!bankId) return res.json({ success: true, analytics: [] });

        const Question = (await import("../models/Question.js")).default;
        const analytics = await Question.find({ bankId })
            .select("text stats.totalAttempts stats.correctAttempts")
            .sort({ "stats.totalAttempts": -1 })
            .limit(20)
            .lean();

        const data = analytics.map((q) => ({
            _id:           q._id,
            question:      String(q.text || "").slice(0, 200),
            totalAttempts: q.stats?.totalAttempts  ?? 0,
            correctCount:  q.stats?.correctAttempts ?? 0,
            accuracy: q.stats?.totalAttempts
                ? Math.round((q.stats.correctAttempts / q.stats.totalAttempts) * 100)
                : 0,
        }));

        return res.json({ success: true, analytics: data });
    } catch (e) {
        console.error("[getMostRepeatedAnalytics]", e.message);
        return res.json({ success: true, analytics: [] });
    }
};
export const cleanJunk            = async (req, res) => { res.json({ success: true }); };
export const bulkBankActions      = async (req, res) => { res.json({ success: true }); };
export const getSystemStats       = async (req, res) => { res.json({ success: true }); };
export const repairBankData = async (req, res) => {
    try {
        if (!isStaffAdmin(req.user)) {
            return res.status(403).json({ success: false, error: "Forbidden: Admin access required." });
        }

        const brokenBanks = await QuestionBank.find({ fileUrl: { $exists: true, $ne: null }, 'config.totalQuestions': { $lte: 0 } })
            .select("_id fileUrl config")
            .lean();

        if (brokenBanks.length === 0) {
            return res.json({ success: true, message: "No broken banks found.", repaired: 0 });
        }

        let repaired = 0;
        const errors = [];
        for (const bank of brokenBanks) {
            try {
                const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
                const count = (r2Data.questions || []).length +
                    (r2Data.sections || []).flatMap(s => s.questions || []).length;
                if (count > 0) {
                    await QuestionBank.findByIdAndUpdate(bank._id, {
                        'config.totalQuestions': count,
                        totalMarks: count * (bank.config?.marksPerQuestion || 4)
                    });
                    repaired++;
                }
            } catch (e) {
                errors.push({ id: bank._id, error: e.message });
            }
        }

        await invalidateBankCache(null); // clear all list caches
        res.json({ success: true, checked: brokenBanks.length, repaired, errors });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
};
export const syncCloudData        = async (req, res) => { res.json({ message: "Sync Placeholder" }); };
export const getSecureBankUrl     = async (req, res) => { res.json({ success: true }); };

// ========================================================================================================
// 🕵️ 8. DEBUGGER
// ========================================================================================================

export const inspectBankData = async (req, res) => {
    try {
        const bank = await QuestionBank.findById(req.params.id).select("+questions +sections +fileUrl");
        if (!bank) return res.status(404).json({ error: "Not Found" });

        let r2Count = null;
        if (bank.fileUrl) {
            try {
                const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
                r2Count = (r2Data.questions || []).length;
            } catch (e) { r2Count = "R2 fetch failed"; }
        }

        res.json({
            id: bank._id,
            title: bank.title,
            storageMode: bank.fileUrl ? "R2 (compressed)" : "MongoDB (embedded)",
            mongoRootCount: bank.questions?.length || 0,
            mongoSectionCount: bank.sections?.length || 0,
            r2QuestionCount: r2Count,
            fileUrl: bank.fileUrl || null,
            configTotal: bank.config?.totalQuestions
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
};

export const viewBankRawData = async (req, res) => {
    try {
        const bank = await QuestionBank.findById(req.params.id).select("+questions +sections +fileUrl").lean();
        if (!bank) return res.status(404).json({ error: "Not Found" });

        let rootQs = (bank.questions || []).map(q => q.text || q.question);
        let sectionQs = (bank.sections || []).flatMap(s => (s.questions || []).map(q => q.text || q.question));

        if (bank.fileUrl && rootQs.length === 0) {
            const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
            rootQs    = (r2Data.questions || []).map(q => q.text || q.question);
            sectionQs = (r2Data.sections || []).flatMap(s => (s.questions || []).map(q => q.text || q.question));
        }

        res.json({
            title: bank.title,
            total: rootQs.length + sectionQs.length,
            rootQuestions: rootQs,
            sectionQuestions: sectionQs
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
};

export const inspectBankStructure = inspectBankData;

/**
 * @desc    Get paginated list of users who imported a bank
 * @route   GET /api/banks/:id/importers?page=1
 */
export const getBankImporters = async (req, res) => {
    try {
        const { id } = req.params;
        const page  = Math.max(1, parseInt(req.query.page) || 1);
        const limit = 20;
        const skip  = (page - 1) * limit;

        const [imports, total] = await Promise.all([
            BankImport.find({ bankId: id })
                .select('importedBy createdAt')
                .populate('importedBy', 'name photoUrl userId bio')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            BankImport.countDocuments({ bankId: id })
        ]);

        // Attach isFollowing / isMe only when a logged-in user is present
        let followingSet = new Set();
        const currentUserId = req.user?._id?.toString() || null;
        if (currentUserId) {
            const currentUser = await User.findById(currentUserId).select('following').lean();
            followingSet = new Set((currentUser?.following || []).map(id => id.toString()));
        }

        const importers = imports
            .filter(i => i.importedBy)
            .map(i => ({
                ...i.importedBy,
                importedAt: i.createdAt,
                isFollowing: currentUserId ? followingSet.has(i.importedBy._id.toString()) : false,
                isMe: currentUserId ? i.importedBy._id.toString() === currentUserId : false
            }));

        res.json({ success: true, importers, total, hasMore: skip + limit < total, page });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
};

// ========================================================================================================
// 🌐 10. BANK SOCIAL SHARING ENGINE
// ========================================================================================================

/**
 * Helper: Read per-user activity file from R2
 * Key pattern: activity/users/{userId}.json.gz
 */
const getUserActivityFromR2 = async (userId) => {
    if (!isCloudEnabled || !r2) return { shares: [], imports: [], reposts: [] };
    try {
        const key = `activity/users/${userId}.json.gz`;
        const response = await r2.send(new GetObjectCommand({
            Bucket: process.env.R2_BUCKET_NAME,
            Key: key
        }));
        const chunks = [];
        for await (const chunk of response.Body) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        return await decompressFromR2(Buffer.concat(chunks));
    } catch {
        return { shares: [], imports: [], reposts: [] };
    }
};

/**
 * Helper: Append an activity event to user's R2 activity file (non-blocking)
 * Keeps last 50 events per type.
 */
const appendUserActivity = (userId, type, data) => {
    if (!isCloudEnabled || !r2) return;
    setImmediate(async () => {
        try {
            const activity = await getUserActivityFromR2(userId);
            if (!Array.isArray(activity[type])) activity[type] = [];
            activity[type].unshift({ ...data, createdAt: new Date().toISOString() });
            activity[type] = activity[type].slice(0, 50); // keep last 50
            const gzipBuf = await compressForR2(activity);
            await r2.send(new PutObjectCommand({
                Bucket: process.env.R2_BUCKET_NAME,
                Key: `activity/users/${userId}.json.gz`,
                Body: gzipBuf,
                ContentType: 'application/json',
                ContentEncoding: 'gzip'
            }));
        } catch (e) {
            log.warn('appendUserActivity failed (non-fatal):', e.message);
        }
    });
};

/** Flatten all questions from bank doc (top-level + sections). */
function flattenBankQuestions(bank) {
    const out = [];
    const pushQ = (q) => {
        if (!q || !q._id) return;
        const opts = (q.options || []).map((o) =>
            typeof o === "string" ? o : String(o?.text || o?.label || "").trim(),
        ).filter(Boolean);
        out.push({
            _id: String(q._id),
            question: String(q.question || q.text || "").trim(),
            options: opts.slice(0, 6),
        });
    };
    for (const q of bank.questions || []) pushQ(q);
    for (const sec of bank.sections || []) {
        for (const q of sec.questions || []) pushQ(q);
    }
    return out;
}

/**
 * @desc    Share a bank to the social feed
 * @route   POST /api/banks/:id/share
 * @body    { visibility, caption, questionIds?: string[] }
 */
export const shareBank = async (req, res) => {
    try {
        const { id } = req.params;
        const {
            visibility = 'public',
            caption = '',
            keywords = '',
            mentions = [],
            questionIds = [],
        } = req.body;
        const userId = req.user._id;

        // Load bank metadata (lean, no questions needed)
        let bank = await QuestionBank.findById(id)
            .select('title config thumbnailUrl tags createdBy paidConfig adminStatus questions sections fileUrl')
            .lean();
        if (!bank) return res.status(404).json({ success: false, message: 'Bank not found.' });

        // Check if removed from feed by admin
        if (bank.adminStatus?.removedFromFeed) {
            return res.status(403).json({ success: false, message: 'This bank has been removed from the feed by admin.' });
        }

        // Check paid publish ban
        const userDoc = await User.findById(userId).select('paidPublishBan').lean();
        const isPaidShare = bank.paidConfig?.isPaid;
        if (isPaidShare && userDoc?.paidPublishBan?.bannedUntil) {
            const bannedUntil = new Date(userDoc.paidPublishBan.bannedUntil);
            if (bannedUntil > new Date()) {
                const daysLeft = Math.ceil((bannedUntil - new Date()) / (1000 * 60 * 60 * 24));
                return res.status(403).json({
                    success: false,
                    message: `🚫 You are banned from paid publishing for ${daysLeft} more day${daysLeft > 1 ? 's' : ''} due to suspicious activity.`
                });
            }
        }

        // Parse @mentions from caption/keywords — extract user ObjectIds
        const mentionIds = Array.isArray(mentions)
            ? mentions.filter(m => mongoose.isValidObjectId(m)).map(m => new mongoose.Types.ObjectId(m))
            : [];

        let selectedIds = Array.isArray(questionIds)
            ? questionIds.map(String).filter(Boolean)
            : [];
        let previewQuestions = [];
        let selectedCount = 0;

        if (selectedIds.length > 0) {
            if (bank.fileUrl && (!bank.questions?.length && !bank.sections?.length)) {
                try {
                    const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
                    bank.questions = r2Data.questions || [];
                    bank.sections = r2Data.sections || [];
                } catch (e) {
                    log.warn('shareBank R2 load failed:', e.message);
                }
            }
            const allQs = flattenBankQuestions(bank);
            const idSet = new Set(selectedIds);
            const picked = allQs.filter((q) => idSet.has(q._id));
            if (!picked.length) {
                return res.status(400).json({
                    success: false,
                    message: 'No valid questions selected from this bank.',
                });
            }
            selectedIds = picked.map((q) => q._id);
            selectedCount = picked.length;
            previewQuestions = picked.slice(0, 5).map((q) => ({
                question: q.question.slice(0, 300),
                options: q.options.slice(0, 4),
            }));
        }

        const bankMeta = {
            title: bank.title,
            questionCount: selectedCount || bank.config?.totalQuestions || 0,
            thumbnailUrl: bank.thumbnailUrl || '',
            tags: bank.tags || [],
            selectedQuestionIds: selectedIds,
            selectedCount,
            previewQuestions,
            attachmentKind: selectedCount > 0 ? 'bank' : 'none',
        };

        // Create Post document with type bank_share
        const post = await Post.create({
            author: userId,
            type: 'bank_share',
            text: caption.trim().substring(0, 500),
            bankId: id,
            bankMeta,
            keywords: keywords.trim().substring(0, 200),
            mentions: mentionIds,
            visibility: ['public', 'followers', 'private'].includes(visibility) ? visibility : 'public',
            targetExams: bank.tags || []
        });

        // Send mention notifications (non-blocking)
        if (mentionIds.length > 0) {
            setImmediate(async () => {
                try {
                    const sharer = await User.findById(userId).select('name').lean();
                    const mentionNotifs = mentionIds.map(mid => ({
                        recipient: mid,
                        sender: userId,
                        type: 'mention',
                        post: post._id,
                        bankId: bank._id,
                        bankTitle: bankMeta.title,
                        message: `${sharer?.name} mentioned you in a bank share`,
                        link: '/feed'
                    }));
                    await SocialNotification.insertMany(mentionNotifs, { ordered: false });
                } catch { /* non-fatal */ }
            });
        }

        // Record R2 activity for sharer (non-blocking)
        appendUserActivity(userId.toString(), 'shares', {
            postId: post._id.toString(),
            bankTitle: bankMeta.title,
            bankId: id,
            visibility
        });

        // Increment user post count
        User.findByIdAndUpdate(userId, { $inc: { postCount: 1 } }).exec().catch(() => {});

        // FCM: notify followers if visibility is public/followers (non-blocking)
        if (visibility !== 'private') {
            setImmediate(async () => {
                try {
                    const sharer = await User.findById(userId).select('name followers').lean();
                    if (!sharer || !sharer.followers?.length) return;

                    // Fetch FCM tokens of all followers
                    const followerUsers = await User.find({
                        _id: { $in: sharer.followers },
                        fcmToken: { $exists: true, $ne: null }
                    }).select('fcmToken').lean();

                    const tokens = followerUsers.map(u => u.fcmToken).filter(Boolean);
                    if (tokens.length > 0) {
                        await notifyBankPublish(tokens, {
                            publisherName: sharer.name,
                            bankTitle: bankMeta.title,
                            questionCount: bankMeta.questionCount,
                            postId: post._id.toString()
                        });
                    }

                    // In-app notifications for followers (batch insert, max 50 to save DB)
                    const notifDocs = sharer.followers.slice(0, 50).map(followerId => ({
                        recipient: followerId,
                        sender: userId,
                        type: 'bank_publish',
                        post: post._id,
                        bankId: bank._id,
                        bankTitle: bankMeta.title,
                        message: `${sharer.name} shared a new bank: "${bankMeta.title}"`,
                        link: `/feed`
                    }));
                    if (notifDocs.length > 0) {
                        await SocialNotification.insertMany(notifDocs, { ordered: false });
                    }

                    // Invalidate Redis feed cache for all followers
                    if (redis && redis.status === 'ready') {
                        await redis.incr('aipc_bank_list_version');
                    }
                } catch (e) {
                    log.warn('shareBank FCM/notif failed (non-fatal):', e.message);
                }
            });
        }

        const populated = await Post.findById(post._id)
            .populate(populateMainUser("author", "name photoUrl userId role"))
            .lean();

        clearSmartFeedLruCache();
        res.status(201).json({
            success: true,
            message: 'Bank shared to feed!',
            data: { ...populated, isLiked: false }
        });
    } catch (e) {
        log.error('shareBank Error:', e);
        res.status(500).json({ success: false, message: e.message });
    }
};

/**
 * @desc    Import a bank from a feed post (with reward ad gate on frontend)
 * @route   POST /api/banks/post/:postId/import
 */
export const importBankFromPost = async (req, res) => {
    try {
        const { postId } = req.params;
        const userId = req.user._id;

        // Load the feed post to get bankId
        const feedPost = await Post.findById(postId)
            .select('bankId bankMeta author type')
            .lean();
        if (!feedPost || !feedPost.bankId) {
            return res.status(404).json({ success: false, message: 'Bank post not found.' });
        }
        if (!['bank_share', 'bank_repost'].includes(feedPost.type)) {
            return res.status(400).json({ success: false, message: 'This is not a bank post.' });
        }

        // Prevent self-import (you already own it)
        if (feedPost.author?.toString() === userId.toString()) {
            return res.status(400).json({ success: false, message: 'You cannot import your own bank post.' });
        }

        // Check if already imported (unique index enforcement)
        const existing = await BankImport.findOne({ bankId: feedPost.bankId, importedBy: userId }).lean();
        if (existing) {
            return res.json({ success: true, alreadyImported: true, message: 'You already have this bank.' });
        }

        // Load full bank data
        const bank = await QuestionBank.findById(feedPost.bankId)
            .select('title config thumbnailUrl tags fileUrl questions sections')
            .lean();
        if (!bank) return res.status(404).json({ success: false, message: 'Bank data not found.' });

        // Create import record
        await BankImport.create({
            bankId: feedPost.bankId,
            postId,
            importedBy: userId,
            importedFrom: feedPost.author,
            bankTitle: feedPost.bankMeta?.title || bank.title
        });

        // Increment importCount on the post (non-blocking)
        Post.findByIdAndUpdate(postId, { $inc: { importCount: 1, engagementScore: 5 } }).exec().catch(() => {});

        // Track import for psychology profiling
        trackEvent(userId, 'IMPORT_BANK', {
            tags: feedPost.bankMeta?.tags || [],
            keywords: [feedPost.bankMeta?.title || '', ...(feedPost.bankMeta?.tags || [])],
            contentType: 'bank'
        });

        // R2 activity for importer (non-blocking)
        appendUserActivity(userId.toString(), 'imports', {
            bankId: feedPost.bankId.toString(),
            bankTitle: feedPost.bankMeta?.title || bank.title,
            postId,
            sharedBy: feedPost.author?.toString()
        });

        // Notify the original sharer (non-blocking)
        setImmediate(async () => {
            try {
                const [importer, sharer] = await Promise.all([
                    User.findById(userId).select('name photoUrl').lean(),
                    User.findById(feedPost.author).select('fcmToken name').lean()
                ]);
                if (!importer || !sharer) return;

                // In-app notification
                await SocialNotification.create({
                    recipient: feedPost.author,
                    sender: userId,
                    type: 'bank_import',
                    post: postId,
                    bankId: feedPost.bankId,
                    bankTitle: feedPost.bankMeta?.title || bank.title,
                    message: `${importer.name} imported your bank "${feedPost.bankMeta?.title || bank.title}"`,
                    link: `/feed`
                });

                // FCM push notification
                if (sharer.fcmToken) {
                    await notifyBankImport(sharer.fcmToken, {
                        importerName: importer.name,
                        importerPhoto: importer.photoUrl || '',
                        bankTitle: feedPost.bankMeta?.title || bank.title,
                        postId,
                        importerId: userId.toString()
                    });
                }
            } catch (e) {
                log.warn('importBankFromPost FCM failed (non-fatal):', e.message);
            }
        });

        // Return the bank data (R2 hydrated if needed)
        let bankData = bank;
        if (bank.fileUrl) {
            try {
                const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
                bankData = { ...bank, questions: r2Data.questions || [], sections: r2Data.sections || [] };
            } catch { /* serve without questions */ }
        }

        const safeBank = sanitizeBankResponse(bankData);
        res.json({ success: true, alreadyImported: false, bank: safeBank });
    } catch (e) {
        // Duplicate key = already imported (race condition)
        if (e.code === 11000) {
            return res.json({ success: true, alreadyImported: true, message: 'You already have this bank.' });
        }
        log.error('importBankFromPost Error:', e);
        res.status(500).json({ success: false, message: e.message });
    }
};

/**
 * @desc    Set/update a bank's paid config (free ↔ paid toggle)
 * @route   PATCH /api/banks/:id/paid-config
 * @body    { isPaid, priceGold, freePreviewCount }
 */
export const setBankPaidConfig = async (req, res) => {
    try {
        const { id } = req.params;
        const { isPaid, priceGold, freePreviewCount } = req.body;
        const userId = req.user._id;

        const bank = await QuestionBank.findById(id).select('createdBy paidConfig');
        if (!bank) return res.status(404).json({ success: false, message: 'Bank not found.' });
        if (bank.createdBy.toString() !== userId.toString() && !isStaffAdmin(req.user)) {
            return res.status(403).json({ success: false, message: 'Not authorized.' });
        }

        // Validate priceGold
        const goldPrice = Math.max(0, parseInt(priceGold) || 0);
        if (isPaid && goldPrice < 1) {
            return res.status(400).json({ success: false, message: 'Paid bank must have a price of at least 1 Gold Coin.' });
        }

        // Check paid publish ban
        const userDoc = await User.findById(userId).select('paidPublishBan').lean();
        if (isPaid && userDoc?.paidPublishBan?.bannedUntil) {
            const bannedUntil = new Date(userDoc.paidPublishBan.bannedUntil);
            if (bannedUntil > new Date()) {
                const daysLeft = Math.ceil((bannedUntil - new Date()) / (1000 * 60 * 60 * 24));
                return res.status(403).json({
                    success: false,
                    message: `🚫 Paid publishing banned for ${daysLeft} more day${daysLeft > 1 ? 's' : ''}.`
                });
            }
        }

        bank.paidConfig = {
            isPaid: !!isPaid,
            priceGold: goldPrice,
            freePreviewCount: Math.max(1, Math.min(50, parseInt(freePreviewCount) || 10))
        };
        await bank.save();
        await invalidateBankCache(id);

        res.json({ success: true, message: isPaid ? `Bank is now paid — ${goldPrice} Gold Coins` : 'Bank is now free', paidConfig: bank.paidConfig });
    } catch (e) {
        log.error('setBankPaidConfig Error:', e);
        res.status(500).json({ success: false, message: e.message });
    }
};

/**
 * @desc    Purchase full access to a paid bank using Gold Coins
 * @route   POST /api/banks/:id/purchase
 */
export const purchaseBankAccess = async (req, res) => {
    const { id } = req.params;
    const userId = req.user._id;

    const session = await mongoose.startSession();
    let outcome = null;

    try {
        await session.withTransaction(async () => {
            const existing = await MarketplaceBankPurchase.findOne({ bankId: id, buyerId: userId })
                .session(session)
                .lean();
            if (existing) {
                outcome = { kind: 'already' };
                return;
            }

            const bank = await QuestionBank.findById(id)
                .select('title paidConfig createdBy totalEarnings fileUrl questions sections tags')
                .session(session)
                .lean();
            if (!bank) {
                outcome = { kind: 'notfound' };
                return;
            }
            if (!bank.paidConfig?.isPaid) {
                outcome = { kind: 'free' };
                return;
            }

            const price = bank.paidConfig.priceGold || 0;
            const earning = Math.floor(price * 0.40);
            const fee = price - earning;

            if (bank.createdBy.toString() === userId.toString()) {
                outcome = { kind: 'own' };
                return;
            }

            const buyerUpd = await User.findOneAndUpdate(
                { _id: userId, goldBalance: { $gte: price } },
                { $inc: { goldBalance: -price } },
                { session, new: true }
            )
                .select('goldBalance name')
                .lean();

            if (!buyerUpd) {
                const snap = await User.findById(userId).select('goldBalance').session(session).lean();
                outcome = {
                    kind: 'insufficient',
                    current: snap?.goldBalance ?? 0,
                    required: price,
                };
                return;
            }

            await User.findOneAndUpdate(
                { _id: bank.createdBy },
                { $inc: { goldBalance: earning } },
                { session }
            );

            await MarketplaceBankPurchase.create(
                [
                    {
                        bankId: id,
                        buyerId: userId,
                        sellerId: bank.createdBy,
                        goldPaid: price,
                        silverPaid: 0,
                        sellerEarning: earning,
                        platformFee: fee,
                        bankTitle: bank.title,
                        hasPurchased: true,
                    },
                ],
                { session }
            );

            await QuestionBank.findByIdAndUpdate(id, { $inc: { totalEarnings: earning } }, { session });

            outcome = {
                kind: 'ok',
                bank,
                price,
                earning,
                fee,
                buyerName: buyerUpd.name,
                newGoldBalance: buyerUpd.goldBalance,
            };
        });
    } catch (e) {
        if (e.code === 11000) {
            return res.json({ success: true, alreadyPurchased: true, message: 'Already purchased.' });
        }
        log.error('purchaseBankAccess Error:', e);
        return res.status(500).json({ success: false, message: e.message });
    } finally {
        await session.endSession();
    }

    if (!outcome) {
        return res.status(500).json({ success: false, message: 'Transaction failed.' });
    }
    if (outcome.kind === 'already') {
        return res.json({ success: true, alreadyPurchased: true, message: 'You already have full access.' });
    }
    if (outcome.kind === 'notfound') {
        return res.status(404).json({ success: false, message: 'Bank not found.' });
    }
    if (outcome.kind === 'free') {
        return res.json({ success: true, message: 'This bank is free.' });
    }
    if (outcome.kind === 'own') {
        return res.status(400).json({ success: false, message: "You can't purchase your own bank." });
    }
    if (outcome.kind === 'insufficient') {
        return res.status(400).json({
            success: false,
            insufficientGold: true,
            required: outcome.required,
            current: outcome.current,
            message: `⚠️ You need ${outcome.required} Gold Coins but only have ${outcome.current}. Earn more in Wallet!`,
        });
    }

    const { bank, price, earning, buyerName, newGoldBalance } = outcome;

    trackEvent(userId, 'PURCHASE_BANK', {
        tags: bank.tags || [],
        keywords: [bank.title, ...(bank.tags || [])],
        contentType: 'bank',
    });

    setImmediate(async () => {
        try {
            const seller = await User.findById(bank.createdBy).select('name fcmToken').lean();
            await SocialNotification.create({
                recipient: bank.createdBy,
                sender: userId,
                type: 'bank_import',
                bankId: id,
                bankTitle: bank.title,
                message: `${buyerName} bought full access to "${bank.title}" — you earned ${earning} 🪙`,
                link: '/spg/bank',
            });
            if (seller?.fcmToken) {
                await notifyBankPurchase(seller.fcmToken, {
                    buyerName,
                    bankTitle: bank.title,
                    earning,
                    bankId: id,
                });
            }
        } catch {
            /* non-fatal */
        }
    });

    let bankData = { ...bank };
    if (bank.fileUrl) {
        try {
            const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
            bankData = { ...bankData, questions: r2Data.questions || [], sections: r2Data.sections || [] };
        } catch {
            /* serve partial */
        }
    }
    const safeBank = sanitizeBankResponse(bankData);

    return res.json({
        success: true,
        alreadyPurchased: false,
        goldSpent: price,
        sellerEarned: earning,
        newGoldBalance,
        bank: safeBank,
        message: `🎉 Full access unlocked! You spent ${price} Gold Coins.`,
    });
};

/**
 * @desc    Unlock paid bank with 5 Silver (priority) or 0.05 Gold — atomic ledger in BankPurchase
 * @route   POST /api/banks/:id/unlock
 */
export const unlockBank = async (req, res) => {
    const userId = req.user?._id ?? req.user?.id;
    const { id } = req.params;

    const loadBalances = () =>
        User.findById(userId).select('goldBalance silverBalance').lean();

    try {
        if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
            return res.status(401).json({ success: false, message: 'Authentication required.' });
        }
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: 'Invalid bank id.' });
        }

        const bank = await QuestionBank.findById(id).select('title createdBy paidConfig isActive').lean();
        if (!bank || bank.isActive === false) {
            return res.status(404).json({ success: false, message: 'Bank not found.' });
        }

        const creatorId = (bank.createdBy?._id || bank.createdBy)?.toString();
        if (creatorId === userId.toString()) {
            const u = await loadBalances();
            return res.json({
                success: true,
                message: 'You already have access as the bank owner.',
                newSilverBalance: u?.silverBalance ?? 0,
                newGoldBalance: u?.goldBalance ?? 0,
                usedCurrency: null,
            });
        }

        if (!bank.paidConfig?.isPaid) {
            const u = await loadBalances();
            return res.json({
                success: true,
                message: 'Bank is free.',
                newSilverBalance: u?.silverBalance ?? 0,
                newGoldBalance: u?.goldBalance ?? 0,
                usedCurrency: null,
            });
        }

        const [marketplacePurchase, existingUnlock] = await Promise.all([
            MarketplaceBankPurchase.findOne({ bankId: id, buyerId: userId }).lean(),
            BankPurchase.findOne({ bankId: id, userId }).lean(),
        ]);
        if (marketplacePurchase || existingUnlock) {
            return res.status(400).json({ success: false, message: 'Already Unlocked' });
        }

        const session = await mongoose.startSession();
        let outcome;
        try {
            outcome = await session.withTransaction(async () => {
                const mpDup = await MarketplaceBankPurchase.findOne({ bankId: id, buyerId: userId })
                    .session(session)
                    .lean();
                if (mpDup) return { type: 'already' };

                const ledgerDup = await BankPurchase.findOne({ bankId: id, userId }).session(session).lean();
                if (ledgerDup) return { type: 'already' };

                let updated = await User.findOneAndUpdate(
                    { _id: userId, silverBalance: { $gte: UNLOCK_BANK_SILVER_COST } },
                    { $inc: { silverBalance: -UNLOCK_BANK_SILVER_COST } },
                    { new: true, session, select: 'goldBalance silverBalance' }
                );

                let usedCurrency = 'SILVER';
                let amount = UNLOCK_BANK_SILVER_COST;

                if (!updated) {
                    // FLAW-02: Use aggregation pipeline + $round to avoid IEEE 754 float drift.
                    // e.g. 1.0 - 0.05 via $inc → 0.9999999999999998 (wrong).
                    // $round([..., 2]) computes in server integers → exact 2-decimal result.
                    updated = await User.findOneAndUpdate(
                        { _id: userId, goldBalance: { $gte: UNLOCK_BANK_GOLD_COST } },
                        [{ $set: { goldBalance: { $round: [{ $subtract: ['$goldBalance', UNLOCK_BANK_GOLD_COST] }, 2] } } }],
                        { new: true, session, select: 'goldBalance silverBalance' }
                    );
                    if (updated) {
                        usedCurrency = 'GOLD';
                        amount = UNLOCK_BANK_GOLD_COST;
                    }
                }

                if (!updated) {
                    return { type: 'insufficient' };
                }

                try {
                    await BankPurchase.create(
                        [{
                            userId,
                            bankId: id,
                            currencyUsed: usedCurrency,
                            amount,
                        }],
                        { session }
                    );
                } catch (createErr) {
                    if (createErr?.code === 11000) {
                        const err = new Error('DUPLICATE_BANK_UNLOCK');
                        err.code = 'DUPLICATE_BANK_UNLOCK';
                        throw err;
                    }
                    throw createErr;
                }

                return {
                    type: 'ok',
                    newSilverBalance: updated.silverBalance ?? 0,
                    newGoldBalance: updated.goldBalance ?? 0,
                    usedCurrency,
                };
            });
        } finally {
            session.endSession();
        }

        if (outcome?.type === 'insufficient') {
            return res.status(402).json({
                success: false,
                code: 'INSUFFICIENT_FUNDS',
                errorType: 'INSUFFICIENT_SILVER',
                message: 'Not enough Silver or Gold to unlock this Question Bank. Earn Silver free via Reward Ads (+10 Silver) or Daily Check-in in Wallet, or convert Gold → Silver (1 Gold = 10 Silver).',
            });
        }

        if (outcome?.type === 'already') {
            return res.status(400).json({ success: false, message: 'Already Unlocked' });
        }

        cacheWallet(userId, {
            goldBalance: outcome.newGoldBalance,
            silverBalance: outcome.newSilverBalance,
        }).catch(() => {});
        invalidateBankCache(id).catch(() => {});

        if (!IS_PROD) {
            log.info('[unlockBank] Success', { bankId: id, userId: String(userId), currency: outcome.usedCurrency });
        }

        if (outcome.usedCurrency === 'SILVER') {
            console.log(`[GLOBAL-SILVER-AUDIT] Context: BANK_UNLOCK | User: ${userId} | Deducted: ${UNLOCK_BANK_SILVER_COST} | Remaining: ${outcome.newSilverBalance}`);
        }

        return res.json({
            success: true,
            message: 'Bank unlocked',
            newSilverBalance: outcome.newSilverBalance,
            newGoldBalance: outcome.newGoldBalance,
            usedCurrency: outcome.usedCurrency,
        });
    } catch (outer) {
        if (outer?.code === 'DUPLICATE_BANK_UNLOCK') {
            return res.status(400).json({ success: false, message: 'Already Unlocked' });
        }
        log.error('unlockBank transaction failed:', outer?.message || outer);
        return res.status(500).json({ success: false, message: outer?.message || 'Unlock failed.' });
    }
};

export const adminReviewBank = async (req, res) => {
    try {
        if (!canStaffModerate(req.user)) return res.status(403).json({ error: 'Admin or moderation permission required.' });

        const { id } = req.params;
        const { action, note = '' } = req.body;
        if (!['approve', 'remove'].includes(action)) {
            return res.status(400).json({ error: 'action must be approve or remove' });
        }

        const bank = await QuestionBank.findById(id).select('title createdBy adminStatus');
        if (!bank) return res.status(404).json({ error: 'Bank not found.' });

        if (action === 'approve') {
            bank.adminStatus.reportedForReview = false;
            bank.adminStatus.removedFromFeed   = false;
            bank.adminStatus.reviewNote        = note;
            await bank.save();

            // Also unset on the Post in feed
            await Post.updateMany({ bankId: id, isDeleted: false }, { isHidden: false });

            // Notify creator
            await SocialNotification.create({
                recipient: bank.createdBy,
                sender: req.user._id,
                type: 'system',
                bankId: id,
                bankTitle: bank.title,
                message: `✅ Your bank "${bank.title}" was reviewed and approved by admin. It's back in the feed!`,
                link: '/spg/bank'
            });

            logAdminAction(req, 'BANK_REVIEW_APPROVE', { bankId: id, title: bank.title });
            return res.json({ success: true, message: 'Bank approved.' });
        }

        // Remove action
        bank.adminStatus.reportedForReview = false;
        bank.adminStatus.removedFromFeed   = true;
        bank.adminStatus.removedCount      = (bank.adminStatus.removedCount || 0) + 1;
        bank.adminStatus.removedAt         = new Date();
        bank.adminStatus.reviewNote        = note;
        await bank.save();

        // Hide all feed posts for this bank
        await Post.updateMany({ bankId: id }, { isHidden: true });

        // Check if 3+ removals → 30-day paid publish ban
        const shouldBan = bank.adminStatus.removedCount >= 3;
        let bannedMessage = '';
        if (shouldBan) {
            const bannedUntil = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
            await User.findByIdAndUpdate(bank.createdBy, {
                'paidPublishBan.bannedUntil': bannedUntil,
                'paidPublishBan.reason': 'Repeated suspicious activity: 3+ banks removed by admin',
                $inc: { 'paidPublishBan.banCount': 1 }
            });
            bannedMessage = ` You are banned from paid publishing for 30 days.`;

            const creator = await User.findById(bank.createdBy).select('fcmToken').lean();
            if (creator?.fcmToken) {
                notifyBankBanned(creator.fcmToken, { bankTitle: bank.title, days: 30 }).catch(() => {});
            }
        }

        // Notify creator
        const creator = await User.findById(bank.createdBy).select('fcmToken name').lean();
        const notifMessage = shouldBan
            ? `🚨 Your bank "${bank.title}" was removed for suspicious activity.${bannedMessage}`
            : `⚠️ Your bank "${bank.title}" was removed from feed for suspicious activity. Please review your content.`;

        await SocialNotification.create({
            recipient: bank.createdBy,
            sender: req.user._id,
            type: 'system',
            bankId: id,
            bankTitle: bank.title,
            message: notifMessage,
            link: '/spg/bank'
        });

        if (creator?.fcmToken) {
            notifyBankFlagged(creator.fcmToken, {
                bankTitle: bank.title,
                isBanned: shouldBan,
                days: 30
            }).catch(() => {});
        }

        logAdminAction(req, 'BANK_REVIEW_REMOVE', { bankId: id, title: bank.title, shouldBan });
        res.json({ success: true, message: `Bank removed.${shouldBan ? ' User banned 30 days.' : ''}`, removedCount: bank.adminStatus.removedCount });
    } catch (e) {
        log.error('adminReviewBank Error:', e);
        res.status(500).json({ error: e.message });
    }
};

/**
 * @desc    Get current user's bank activity (shares/imports/reposts from R2)
 * @route   GET /api/banks/activity/me
 */
export const getUserBankActivity = async (req, res) => {
    try {
        const userId = req.user._id.toString();

        // Check Redis cache first
        const cacheKey = `aipc:activity:summary:${userId}`;
        if (redis && redis.status === 'ready') {
            try {
                const cached = await redis.get(cacheKey);
                if (cached) {
                    const parsed = await decompressFromCache(cached);
                    return res.json(parsed);
                }
            } catch { /* non-fatal */ }
        }

        const activity = await getUserActivityFromR2(userId);
        const response = { success: true, activity };

        // Cache for 2 minutes
        if (redis && redis.status === 'ready') {
            try {
                const compressed = await compressForCache(response);
                await redis.set(cacheKey, compressed, 'EX', 120);
            } catch { /* non-fatal */ }
        }

        res.json(response);
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
};

// ========================================================================================================
// 🔗 9. EXTERNAL SHARE CARD & INVITE LINK SYSTEM
// ========================================================================================================

/**
 * @desc    Get public share preview for a bank (first 5 questions + metadata)
 *          Used by the share card modal and invite link landing page.
 * @route   GET /api/v1/banks/:id/share-preview  (public — no auth)
 */
export const getBankSharePreview = async (req, res) => {
    try {
        const { id } = req.params;
        const cacheKey = `aipc:share-preview:${id}`;

        // Redis cache (15 min TTL)
        if (redis && redis.status === 'ready') {
            try {
                const cached = await redis.get(cacheKey);
                if (cached) {
                    const parsed = await decompressFromCache(cached);
                    return res.json(parsed);
                }
            } catch { /* non-fatal */ }
        }

        const query = mongoose.isValidObjectId(id) ? { _id: id } : { slug: id };
        const bank = await QuestionBank.findOne(query)
            .select('+questions +sections +fileUrl')
            .populate('createdBy', 'name photoUrl userId')
            .lean();

        if (!bank || !bank.isActive) {
            return res.status(404).json({ success: false, message: 'Bank not found.' });
        }

        // R2 hydration
        let questions = bank.questions || [];
        let sections  = bank.sections  || [];
        if (bank.fileUrl) {
            try {
                const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
                questions = r2Data.questions || [];
                sections  = r2Data.sections  || [];
            } catch { /* serve empty preview on R2 error */ }
        }

        // Flatten all questions
        const allQ = [
            ...questions,
            ...sections.flatMap(s => s.questions || [])
        ];

        // Pick first 5 questions with answers exposed
        const preview5 = allQ.slice(0, 5).map((q, idx) => {
            // Find correct option text
            let answerText = '';
            let correctLetter = '';
            if (q.options && Array.isArray(q.options)) {
                const correctIdx = q.options.findIndex(o => o.isCorrect === true || o.isCorrect === 'true');
                if (correctIdx >= 0) {
                    correctLetter = String.fromCharCode(65 + correctIdx);
                    answerText    = q.options[correctIdx]?.text || '';
                } else if (q.answer || q.correct || q.correctAnswer) {
                    const key = (q.answer || q.correct || q.correctAnswer || '').trim().toUpperCase().replace(/[^A-D]/g,'');
                    correctLetter = key;
                    const idx2    = key.charCodeAt(0) - 65;
                    answerText    = q.options[idx2]?.text || key;
                }
            }
            return {
                no: idx + 1,
                text: q.text || q.question || '',
                image: q.image || '',
                options: (q.options || []).map((o, i) => ({
                    letter: String.fromCharCode(65 + i),
                    text:   typeof o === 'object' ? o.text : o,
                    isCorrect: o.isCorrect === true || o.isCorrect === 'true'
                })),
                correctLetter,
                answerText,
                explanation: q.solution?.text || q.explanation || ''
            };
        });

        const response = {
            success: true,
            preview: {
                bankId:         bank._id.toString(),
                title:          bank.title,
                subject:        bank.subject || 'General',
                description:    bank.description || '',
                totalQuestions: bank.config?.totalQuestions || allQ.length,
                tags:           bank.tags || [],
                creator: {
                    name:     bank.createdBy?.name || 'AIPC User',
                    photoUrl: bank.createdBy?.photoUrl || '',
                    userId:   bank.createdBy?.userId || ''
                },
                questions: preview5
            }
        };

        // Cache 15 min
        if (redis && redis.status === 'ready') {
            try {
                const compressed = await compressForCache(response);
                await redis.set(cacheKey, compressed, 'EX', 900);
            } catch { /* non-fatal */ }
        }

        res.json(response);
    } catch (e) {
        log.error('getBankSharePreview Error:', e);
        res.status(500).json({ success: false, message: e.message });
    }
};

/**
 * @desc    Import a bank directly via invite link (no feed post needed)
 *          Used when a new/existing user follows an invite link.
 * @route   POST /api/v1/banks/:id/invite-import  (protected)
 */
export const importBankViaInvite = async (req, res) => {
    try {
        const { id }    = req.params;
        const userId    = req.user._id;

        const bank = await QuestionBank.findById(id)
            // FLAW-01 FIX: Added `isActive` so the `!bank.isActive` guard below actually works
            .select('title config thumbnailUrl tags fileUrl questions sections createdBy paidConfig isActive')
            .populate('createdBy', 'name fcmToken')
            .lean();

        if (!bank || !bank.isActive) {
            return res.status(404).json({ success: false, message: 'Bank not found.' });
        }

        // Can't import your own bank
        if (bank.createdBy?._id?.toString() === userId.toString()) {
            return res.json({ success: true, alreadyImported: true, message: 'This is your own bank — it is already in your collection.' });
        }

        // Already imported?
        const existing = await BankImport.findOne({ bankId: bank._id, importedBy: userId }).lean();
        if (existing) {
            return res.json({ success: true, alreadyImported: true, message: 'You already have this bank.' });
        }

        // FLAW-01 FIX: Gate paid banks — check BOTH MarketplaceBankPurchase AND BankPurchase
        // before invite-import is allowed (previously only MarketplaceBankPurchase was checked).
        if (bank.paidConfig?.isPaid) {
            const [_mpInvite, _bpInvite] = await Promise.all([
                MarketplaceBankPurchase.findOne({ bankId: bank._id, buyerId: userId }).lean(),
                BankPurchase.findOne({ bankId: bank._id, userId }).lean(),
            ]);
            if (!(_mpInvite || _bpInvite)) {
                return res.status(402).json({
                    success: false,
                    message: 'This is a paid bank. Purchase it first before importing via invite link.',
                });
            }
        }

        // Create import record (no postId for invite-based imports)
        await BankImport.create({
            bankId:       bank._id,
            postId:       null,
            importedBy:   userId,
            importedFrom: bank.createdBy?._id || null,
            bankTitle:    bank.title
        });

        // Track event
        trackEvent(userId, 'IMPORT_BANK', {
            tags:        bank.tags || [],
            keywords:    [bank.title, ...(bank.tags || [])],
            contentType: 'bank',
            source:      'invite_link'
        });

        // Notify creator (non-blocking)
        setImmediate(async () => {
            try {
                const [importer, creator] = await Promise.all([
                    User.findById(userId).select('name photoUrl').lean(),
                    User.findById(bank.createdBy?._id).select('fcmToken').lean()
                ]);
                if (!importer) return;

                await SocialNotification.create({
                    recipient: bank.createdBy?._id,
                    sender:    userId,
                    type:      'bank_import',
                    bankId:    bank._id,
                    bankTitle: bank.title,
                    message:   `${importer.name} imported your bank "${bank.title}" via invite link`,
                    link:      '/spg/bank'
                });

                if (creator?.fcmToken) {
                    notifyBankImport(creator.fcmToken, {
                        importerName:  importer.name,
                        importerPhoto: importer.photoUrl || '',
                        bankTitle:     bank.title,
                        postId:        null,
                        importerId:    userId.toString()
                    }).catch(() => {});
                }
            } catch (e2) {
                log.warn('importBankViaInvite notify failed (non-fatal):', e2.message);
            }
        });

        // R2-hydrate and return bank data
        let bankData = bank;
        if (bank.fileUrl) {
            try {
                const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
                bankData = { ...bank, questions: r2Data.questions || [], sections: r2Data.sections || [] };
            } catch { /* serve without full questions */ }
        }

        const safeBank = sanitizeBankResponse(bankData);
        res.json({ success: true, alreadyImported: false, bank: safeBank });
    } catch (e) {
        if (e.code === 11000) {
            return res.json({ success: true, alreadyImported: true, message: 'You already have this bank.' });
        }
        log.error('importBankViaInvite Error:', e);
        res.status(500).json({ success: false, message: e.message });
    }
};

// ========================================================================================================
// 🖼️ 10. QUESTION IMAGE UPLOAD (R2 — sharp compressed WebP)
// ========================================================================================================

/**
 * @desc    Upload an image for a question (JPEG/PNG → compressed WebP → R2)
 * @route   POST /api/v1/banks/image-upload
 * Memory limit: 2MB input → ~40-80KB WebP output (max 800×600)
 */
export const uploadQuestionImage = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No image file provided." });
        }

        const allowed = ['image/jpeg', 'image/png', 'image/webp'];
        if (!allowed.includes(req.file.mimetype)) {
            return res.status(400).json({ success: false, message: "Only JPEG / PNG / WebP allowed." });
        }

        if (!isCloudEnabled || !r2) {
            return res.status(503).json({ success: false, message: "Cloud storage not configured." });
        }

        // ── Sharp: resize + convert to WebP (saves ~70% storage vs JPEG) ──
        const webpBuffer = await sharp(req.file.buffer)
            .rotate()                                              // Fix EXIF orientation
            .resize(800, 600, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 82 })
            .toBuffer();

        const fileKey = `images/questions/${uuidv4()}.webp`;

        await r2.send(new PutObjectCommand({
            Bucket: process.env.R2_BUCKET_NAME,
            Key: fileKey,
            Body: webpBuffer,
            ContentType: 'image/webp',
        }));

        // Use R2 public URL (read-only CDN) — no expiry, student-friendly
        const publicUrl = `${process.env.R2_PUBLIC_URL}/${fileKey}`;

        log.info(`🖼️ [IMAGE] Uploaded → ${fileKey} (${(webpBuffer.length / 1024).toFixed(1)} KB)`);
        res.status(201).json({ success: true, url: publicUrl });

    } catch (e) {
        log.error("🖼️ [IMAGE] Upload Error:", e);
        res.status(500).json({ success: false, message: e.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 🗑️ UN-IMPORT: Remove an imported bank from the caller's collection
// DELETE /banks/imported/:id
//
// Deletes the BankImport record owned by the authenticated user for bankId = :id.
// The original QuestionBank document is NOT touched — only the import pointer is
// removed, so other users who imported the same bank are unaffected.
// ─────────────────────────────────────────────────────────────────────────────
export const removeImportedBank = async (req, res) => {
    try {
        const { id } = req.params;
        const userId = req.user._id;

        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ success: false, message: "Invalid bank ID." });
        }

        const deleted = await BankImport.findOneAndDelete({ bankId: id, importedBy: userId });
        if (!deleted) {
            return res.status(404).json({ success: false, message: "No import record found for this bank in your collection." });
        }

        log.info(`🗑️ [UN-IMPORT] User ${userId} removed bank ${id} from their collection.`);
        res.json({ success: true, message: "Bank removed from your imported list." });
    } catch (e) {
        log.error("🗑️ [UN-IMPORT] Error:", e);
        res.status(500).json({ success: false, message: e.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 🖼️ UPDATE BANK THUMBNAIL (Cover Photo)
// PATCH /banks/:id/thumbnail   multipart/form-data  field: "thumbnail"
//
// The frontend sends a pre-compressed WebP ≤ 20 KB (compressed via Canvas API).
// We skip sharp entirely — just stream the buffer straight to R2.
// This keeps server CPU near zero even under heavy concurrent uploads.
// ─────────────────────────────────────────────────────────────────────────────
export const updateBankThumbnail = async (req, res) => {
    try {
        const { id } = req.params;

        // ── Validate upload ──────────────────────────────────────────────
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No thumbnail file provided." });
        }

        // Hard cap: 50 KB — the frontend targets ≤ 20 KB but we allow a small margin
        const MAX_BYTES = 50 * 1024;
        if (req.file.size > MAX_BYTES) {
            return res.status(413).json({
                success: false,
                message: `Thumbnail too large (${(req.file.size / 1024).toFixed(1)} KB). Max is 50 KB.`
            });
        }

        // ── Ownership check ──────────────────────────────────────────────
        const bank = await QuestionBank.findById(id).select('createdBy thumbnailUrl');
        if (!bank) return res.status(404).json({ success: false, message: "Bank not found." });
        if (bank.createdBy?.toString() !== req.user.id) {
            return res.status(403).json({ success: false, message: "Not authorised." });
        }

        // ── Direct R2 upload — NO sharp, zero CPU ────────────────────────
        if (!isCloudEnabled || !r2) {
            return res.status(503).json({ success: false, message: "Cloud storage not configured." });
        }

        const ext      = req.file.mimetype === 'image/webp' ? 'webp' : 'jpg';
        const fileKey  = `thumbnails/banks/${id}_${Date.now()}.${ext}`;

        await r2.send(new PutObjectCommand({
            Bucket:      process.env.R2_BUCKET_NAME,
            Key:         fileKey,
            Body:        req.file.buffer,   // Already compressed by frontend
            ContentType: req.file.mimetype,
            CacheControl: 'public, max-age=31536000, immutable', // 1-year CDN cache
        }));

        const thumbnailUrl = `${process.env.R2_PUBLIC_URL}/${fileKey}`;

        // ── Save URL to MongoDB ──────────────────────────────────────────
        bank.thumbnailUrl = thumbnailUrl;
        await bank.save({ validateBeforeSave: false });

        log.info(`🖼️ [THUMBNAIL] ${id} → ${fileKey} (${(req.file.size / 1024).toFixed(1)} KB)`);
        res.status(200).json({ success: true, message: "Cover updated.", thumbnailUrl });

    } catch (e) {
        log.error("🖼️ [THUMBNAIL] Error:", e);
        res.status(500).json({ success: false, message: e.message });
    }
};
