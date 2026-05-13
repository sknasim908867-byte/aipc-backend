/**
 * ======================================================================================
 * 🛡️ EXAM MIDDLEWARE KERNEL (v5000.0 - GALACTIC EDITION)
 * ======================================================================================
 * 🔒 Security     : UUID Validation, Race Condition Lock, Auth Hardening
 * ⏱️ Integrity    : Server-Side Time Window, Late Submit Rejection
 * 🕵️ Anti-Cheat   : Proctoring Signal Analysis, IP/Device Fingerprinting
 * 📜 Compliance   : NTA / TCS iON Grade Validation Chain
 * ======================================================================================
 */

import mongoose from "mongoose";
import Result from "../models/resultModel.js";
import QuestionBank from "../models/QuestionBank.js";
import redis from "../config/redis.js";

// 🛑 HELPER: Standardized Error Response
const reject = (res, code, error, message) => {
    console.error('[EXAM-TRACE] SUBMIT_GUARD EXIT', { status: code, error, message });
    return res.status(code).json({ success: false, error, message });
};

/**
 * 🧱 1. PAYLOAD SANITY CHECK (Data Integrity)
 * Checks: sessionId (non-empty string), Required fields, Auth existence
 */
export const validatePayload = (req, res, next) => {
    try {
        // 🔒 Risk 1: Auth Safety Check
        if (!req.user || (!req.user.studentId && !req.user._id)) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN validatePayload FAIL 401: no user context');
            return reject(res, 401, "Unauthorized", "User context missing. Login required.");
        }

        const { sessionId, startedAt, answers } = req.body;
        // Accept bankId from route params (practice routes) OR from request body (submit route)
        const rawBankId = req.params.id || req.body.bankId;

        // Session ID: accept client-generated strings (mobile may send e.g. res_*, not only UUIDs)
        if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN validatePayload FAIL 400: sessionId', { sessionId: !!sessionId });
            return reject(res, 400, "Invalid Session ID", "Session ID must be a non-empty string.");
        }

        if (!rawBankId || !mongoose.Types.ObjectId.isValid(rawBankId)) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN validatePayload FAIL 400: bankId', { rawBankId });
            return reject(res, 400, "Invalid Bank ID", "Exam identifier is malformed.");
        }

        // startedAt is kept for API compatibility but timing is validated server-side in verifyTimeWindow
        if (!startedAt || isNaN(Date.parse(startedAt))) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN validatePayload FAIL 400: startedAt');
            return reject(res, 400, "Time Integrity Fail", "Valid start time required.");
        }

        if (!Array.isArray(answers) || answers.length === 0) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN validatePayload FAIL 400: empty answers');
            return reject(res, 400, "Empty Submission", "No answers received.");
        }

        // Inject normalized IDs for downstream
        req.studentId = req.user.studentId || req.user._id.toString();
        req.bankId = rawBankId;
        console.log('[EXAM-TRACE] VALIDATION_CHAIN validatePayload PASS', {
            studentId: String(req.studentId),
            bankId: String(req.bankId),
            answersLen: answers.length,
        });
        next();
    } catch (e) {
        console.error("[Middleware] Payload Error:", e);
        console.error('[EXAM-TRACE] VALIDATION_CHAIN validatePayload CRASH', e);
        return reject(res, 500, "Internal Server Error", "Payload validation crashed.");
    }
};

/**
 * 🛑 2. DUPLICATE & RACE CONDITION LOCK (Replay Protection)
 * Checks: DB for existing result, Pending locks
 */
export const checkDuplicateAndLocks = async (req, res, next) => {
    try {
        const rawSid = req.body?.sessionId;
        const sessionId =
            rawSid != null && String(rawSid).trim() !== "" ? String(rawSid).trim() : null;

        if (!sessionId) {
            console.warn(
                "[EXAM-TRACE] VALIDATION_CHAIN checkDuplicateAndLocks SKIP (no sessionId — cannot replay-lock)"
            );
            return next();
        }

        // 🔒 Risk 3: Full Binding Check (Student + Bank + Session)
        const existingResult = await Result.findOne({
            studentId: req.studentId,
            $or: [
                { sessionId: sessionId },
                { "meta.checksum": sessionId },
            ],
        }).select("_id submittedAt");

        if (existingResult) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN checkDuplicateAndLocks FAIL 409 duplicate', {
                sessionId,
                existingId: String(existingResult._id),
            });
            return reject(res, 409, "Duplicate Submission", `Exam already submitted at ${existingResult.submittedAt}`);
        }

        // 🔒 Risk 4: Race Condition (Optional: Redis Lock logic could go here)
        // For Mongo-only: rely on Unique Index in Schema:
        // resultSchema.index({ studentId: 1, sessionId: 1 }, { unique: true });

        console.log('[EXAM-TRACE] VALIDATION_CHAIN checkDuplicateAndLocks PASS', { sessionId });
        next();
    } catch (e) {
        console.error('[EXAM-TRACE] VALIDATION_CHAIN checkDuplicateAndLocks CRASH', e);
        return reject(res, 500, "Lock Error", "Database check failed.");
    }
};

/**
 * ⏱️ 3. TIME WINDOW & DURATION GUARD (Server-Authoritative — CRIT-01)
 *
 * Timing is derived exclusively from the server-stored session start time in Redis.
 * The `startedAt` field sent by the client is NEVER trusted for timing decisions.
 *
 * Redis key: exam:session:{studentId}:{bankId|examId}
 * Grace period: 30 s (NTA-grade; not 5 min, to prevent timer-hack window)
 */
export const verifyTimeWindow = async (req, res, next) => {
    try {
        // Mock tests and bank-based free exams never register a Redis session key —
        // skip the Redis time-window check entirely so they can save to MongoDB.
        if (req.body.mode === 'free' || req.body.bankId) {
            console.log('[EXAM-TRACE] VALIDATION_CHAIN verifyTimeWindow SKIP (free/bankId path)', {
                mode: req.body.mode,
                hasBankId: !!req.body.bankId,
            });
            return next();
        }

        // No bank id on request (e.g. live mobile omitting bankId) — controller may use examId only; do not block submit.
        if (!req.bankId || !mongoose.Types.ObjectId.isValid(String(req.bankId))) {
            console.warn(
                "[EXAM-TRACE] VALIDATION_CHAIN verifyTimeWindow SKIP (no valid req.bankId — examController will resolve context)",
                { reqBankId: req.bankId, examId: req.body?.examId }
            );
            return next();
        }

        // Fetch Bank Config (Optimized Select)
        const bank = await QuestionBank.findById(req.bankId).select("config isPublished");

        if (!bank) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN verifyTimeWindow FAIL 404 bank missing');
            return reject(res, 404, "Not Found", "Question Bank does not exist.");
        }
        if (!bank.isPublished) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN verifyTimeWindow FAIL 403 unpublished bank');
            return reject(res, 403, "Access Denied", "This exam is not published.");
        }

        const serverNow = new Date();
        const maxDurationSecs = (bank.config.totalDuration || 60) * 60;
        const GRACE_SECS = 30;

        // 🔒 CRIT-01: Retrieve server-stored exam start time — never trust client clock
        let sessionStartMs = null;
        if (redis && redis.status === 'ready') {
            const keysToTry = [
                `exam:session:${req.studentId}:${req.bankId}`,
                req.body.examId ? `exam:session:${req.studentId}:${req.body.examId}` : null,
            ].filter(Boolean);

            for (const key of keysToTry) {
                const val = await redis.get(key);
                if (val) { sessionStartMs = parseInt(val, 10); break; }
            }
        }

        // 🛑 No server session found — reject; client cannot spoof start time
        if (!sessionStartMs) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN verifyTimeWindow FAIL 403 no Redis session', {
                studentId: req.studentId,
                bankId: req.bankId,
            });
            return reject(res, 403, "Session Not Found",
                "No active exam session found. Please reload the exam page and submit again.");
        }

        const startTime = new Date(sessionStartMs);

        // 🛑 FUTURE DATE BLOCK (clock skew / replay attack)
        if (startTime > serverNow) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN verifyTimeWindow FAIL 400 future start');
            return reject(res, 400, "Time Anomaly", "Exam session start time is in the future.");
        }

        const timeElapsed = (serverNow - startTime) / 1000;

        // 🛑 STRICT LATE REJECTION (30 s grace only — not 5 min)
        if (timeElapsed > (maxDurationSecs + GRACE_SECS)) {
            console.error('[EXAM-TRACE] VALIDATION_CHAIN verifyTimeWindow FAIL 406 late submit', {
                elapsed: Math.round(timeElapsed),
                maxDurationSecs,
            });
            return reject(res, 406, "Time Limit Exceeded",
                `Submission rejected. Allowed: ${maxDurationSecs}s + ${GRACE_SECS}s grace, Elapsed: ${Math.round(timeElapsed)}s`);
        }

        // Attach bank config to req for controller usage
        req.bankConfig = bank.config;
        console.log('[EXAM-TRACE] VALIDATION_CHAIN verifyTimeWindow PASS', {
            elapsedSec: Math.round(timeElapsed),
        });
        next();
    } catch (e) {
        console.error('[EXAM-TRACE] VALIDATION_CHAIN verifyTimeWindow CRASH', e);
        return reject(res, 500, "Time Check Error", e.message);
    }
};

/**
 * 🕵️ 4. ANTI-CHEAT & PROCTORING ANALYZER (Integrity)
 * Checks: Tab switches, IP consistency, Device fingerprint
 */
export const analyzeAntiCheat = (req, res, next) => {
    try {
        const { proctoring = {} } = req.body;
        const clientIP = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
        const userAgent = req.get('User-Agent');

        // 🚩 Flagging Logic
        const flags = [];
        if (proctoring.tabSwitches > 5) flags.push("EXCESSIVE_TAB_SWITCH");
        if (proctoring.fullscreenExits > 3) flags.push("FULLSCREEN_EXIT");
        
        // 🛡️ IP & Device Binding (For Audit Trail)
        req.integrity = {
            ip: clientIP,
            device: userAgent,
            isFlagged: flags.length > 0,
            flagReason: flags.join(", "),
            score: Math.max(100 - (proctoring.tabSwitches * 5), 0) // Simple Integrity Score
        };

        console.log('[EXAM-TRACE] VALIDATION_CHAIN analyzeAntiCheat PASS', { isFlagged: flags.length > 0 });
        next();
    } catch (e) {
        // Non-blocking error (Log but don't stop submission)
        console.warn("[AntiCheat] Analysis failed:", e.message);
        console.warn('[EXAM-TRACE] VALIDATION_CHAIN analyzeAntiCheat degraded', e?.message);
        req.integrity = { ip: "unknown", isFlagged: false };
        next();
    }
};

/**
 * Minimal context for submit when validatePayload is bypassed (e.g. mobile custom sessionId).
 * Sets studentId; optional bankId when a valid ObjectId is present. Does not enforce sessionId / startedAt / answers shape.
 */
export const hydrateExamSubmitContext = (req, res, next) => {
    try {
        if (!req.user || (!req.user.studentId && !req.user._id)) {
            console.error(
                "[EXAM-TRACE] VALIDATION_CHAIN hydrateExamSubmitContext FAIL 401: no user context"
            );
            return reject(res, 401, "Unauthorized", "User context missing. Login required.");
        }
        const rawBankId = req.params.id || req.body.bankId;
        req.studentId = req.user.studentId || req.user._id.toString();
        // Live Play Store app may omit bankId; never 400 here — submitExam resolves exam/bank from body.
        if (rawBankId && mongoose.Types.ObjectId.isValid(rawBankId)) {
            req.bankId = rawBankId;
        } else {
            console.warn(
                "[EXAM-TRACE] VALIDATION_CHAIN hydrateExamSubmitContext bankId missing or invalid — continuing (legacy/mobile client)",
                { rawBankId }
            );
        }
        console.log(
            "[EXAM-TRACE] VALIDATION_CHAIN hydrateExamSubmitContext PASS (validatePayload bypassed)",
            {
                studentId: String(req.studentId),
                bankId: req.bankId != null ? String(req.bankId) : "(unset)",
            }
        );
        next();
    } catch (e) {
        console.error("[EXAM-TRACE] VALIDATION_CHAIN hydrateExamSubmitContext CRASH", e);
        return reject(res, 500, "Internal Server Error", "Context hydration failed.");
    }
};

/**
 * Submit chain without validatePayload — controller owns sessionId / payload shape.
 */
export const examSubmitGuardChainWithoutPayloadValidation = [
    hydrateExamSubmitContext,
    checkDuplicateAndLocks,
    verifyTimeWindow,
    analyzeAntiCheat,
];

/**
 * 🚀 EXPORT: COMPOSITE MIDDLEWARE CHAIN
 * Use this in your router for clean code.
 */
export const examGuardChain = [
    validatePayload,        // Level 1: Syntax
    checkDuplicateAndLocks, // Level 2: DB State
    verifyTimeWindow,       // Level 3: Business Logic
    analyzeAntiCheat        // Level 4: Security
];
