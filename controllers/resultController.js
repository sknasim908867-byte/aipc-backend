/**
 * ======================================================================================
 * ☢️ TITAN UNIFIED ENGINE - MEMORY SAFE & NUCLEAR EDITION (v9000.ULTIMATE)
 * ======================================================================================
 * * Author          : Nasim Bhay (System Architect)
 * * Strategy        : Embedded Document Extraction + Analytics Hook + Cloud Offload
 * * Capabilities    : Zero-Question Fix, Thundering Herd Protection, Memory Guard
 * * Status          : PRODUCTION READY (ALL FEATURES INCLUDED) 🚀
 * ======================================================================================
 */

import redis from "../config/redis.js";
import debug from "../utils/debugLogger.js";
import QuestionBank from "../models/QuestionBank.js";
import PracticeProgress from "../models/StudentProgress.js";
import StudentBehaviorProfile from "../models/studentProgressModel.js";
import StudentAnalytics from "../models/StudentAnalytics.js";
import Exam from "../models/Exam.js";
import Result from "../models/resultModel.js";
import { syncStudyJourneyFromExamSubmit } from "../services/studyJourney/studyJourneyHook.js";
import { invalidateResultsDashboard } from "../services/dashboardResponseCache.js";
import {
    normalizeCreatorBranding,
    resolveCreatorBrandingForBankOrExam,
} from "../services/creatorBrandingResolver.js";
import mongoose from "mongoose";
import crypto from "crypto";
import zlib from "zlib";
import { promisify } from "util";
import { performance } from 'perf_hooks';
import { canViewAnyStudentResult } from "../middleware/authMiddleware.js";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { HEAVY_REPORT_QUESTION_THRESHOLD } from "../services/resultReportR2.js";

const gzipAsync   = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

// Max stored results per student (old ones are pruned)
const MAX_RESULTS_PER_USER = 10;

// ============================================================================
// ⚙️ SYSTEM CONFIGURATION
// ============================================================================

const R2_BUCKET = process.env.R2_BUCKET_NAME || "aipc-results";
const R2_PUBLIC_URL = process.env.R2_PUBLIC_URL;
const INTEGRITY_SECRET = process.env.INTEGRITY_SECRET || "titan_secret_hash_v9";

// ☁️ CLOUD CLIENT (R2/S3)
const isCloudEnabled = process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY;
const r2 = isCloudEnabled ? new S3Client({
    region: "auto",
    endpoint: process.env.R2_ENDPOINT,
    credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
}) : null;

// ============================================================================
// 🧹 RESULT PRUNER (Keep last N results per student — protects DB/R2 storage)
// ============================================================================

/**
 * Delete oldest results beyond MAX_RESULTS_PER_USER.
 * Runs fire-and-forget after each save so it never blocks the response.
 */
const pruneOldResults = async (studentId) => {
    try {
        const all = await Result.find({ studentId })
            .sort({ submittedAt: -1 })
            .limit(200)
            .select('_id fullReportUrl submittedAt')
            .lean();

        if (all.length <= MAX_RESULTS_PER_USER) return;

        const toDelete = all.slice(MAX_RESULTS_PER_USER);
        const ids = toDelete.map(r => r._id);

        // Delete R2 objects (fire each delete without awaiting all — avoids slow serial loop)
        if (isCloudEnabled && r2) {
            const delPromises = toDelete
                .filter(r => r.fullReportUrl)
                .map(async (r) => {
                    try {
                        let key = r.fullReportUrl;
                        if (key.startsWith('http')) key = new URL(key).pathname.substring(1);
                        await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
                    } catch (e) {
                        console.warn(`⚠️ [PRUNE] R2 delete failed ${r._id}:`, e.message);
                    }
                });
            await Promise.allSettled(delPromises);
        }

        await Result.deleteMany({ _id: { $in: ids } });
        console.log(`🧹 [PRUNE] Removed ${toDelete.length} old results for student ${studentId}`);
    } catch (e) {
        console.warn('⚠️ [PRUNE] Failed:', e.message);
    }
};

// ============================================================================
// ☁️ R2 QUESTION HYDRATION HELPER
// ============================================================================

/**
 * Fetch + decompress a question-bank JSON file from Cloudflare R2.
 * Handles both .json.gz (gzip-compressed, new format) and plain .json (legacy).
 */
const fetchQuestionsFromR2 = async (fileUrl) => {
    if (!r2) throw new Error("R2 not configured");
    const keyMatch = fileUrl.match(/banks\/[^/?#]+\.json(\.gz)?/);
    if (!keyMatch) throw new Error(`Cannot extract R2 key from fileUrl: ${fileUrl}`);
    const fileKey = keyMatch[0];

    const response = await r2.send(new GetObjectCommand({
        Bucket: R2_BUCKET,
        Key: fileKey,
    }));
    const chunks = [];
    for await (const chunk of response.Body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBuffer = Buffer.concat(chunks);

    // Gzip first (new format), fallback to plain JSON (legacy)
    try {
        const decompressed = await gunzipAsync(rawBuffer);
        return JSON.parse(decompressed.toString("utf-8"));
    } catch {
        return JSON.parse(rawBuffer.toString("utf-8"));
    }
};

// ============================================================================
// 🛠️ INTERNAL UTILITIES (CORE LOGIC)
// ============================================================================

/**
 * 🧠 MEMORY GUARD (Protects 1GB VPS)
 * Stops execution if RAM usage exceeds safe limits.
 */
const checkMemory = () => {
    const used = process.memoryUsage().rss / 1024 / 1024;
    // Soft Limit: 850MB (Warn), Hard Limit: 950MB (Block)
    if (used > 850) console.warn(`⚠️ [TITAN MEMORY] High Usage: ${used.toFixed(2)} MB`);
    
    if (used > 950) {
        if (global.gc) {
            console.log(`🧹 [TITAN MEMORY] Critical Usage: ${used.toFixed(0)}MB. GC Triggered.`);
            global.gc();
        }
        throw new Error("Server Busy (High Memory Load). Please try again in 30s.");
    }
};

/**
 * 🎰 Robust Fisher-Yates Shuffle
 */
const shuffleArray = (array) => {
    if (!array || !Array.isArray(array)) return [];
    const newArr = [...array];
    for (let i = newArr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [newArr[i], newArr[j]] = [newArr[j], newArr[i]];
    }
    return newArr;
};

/**
 * 🧹 Data Flattener & Sanitizer
 * Extracts questions from both root and sections.
 * 🔥 FIX: Handles null/undefined sections safely.
 */
const flattenQuestions = (bank) => {
    if (!bank) return [];
    let questions = [];

    // 1. Get Root Questions
    if (Array.isArray(bank.questions) && bank.questions.length > 0) {
        questions = [...bank.questions];
    }

    // 2. Get Section Questions
    if (Array.isArray(bank.sections) && bank.sections.length > 0) {
        bank.sections.forEach(sec => {
            if (sec.questions && Array.isArray(sec.questions)) {
                // Attach section name metadata
                const secQs = sec.questions.map(q => ({ ...q, sectionName: sec.name }));
                questions = [...questions, ...secQs];
            }
        });
    }

    return questions;
};

/**
 * 🔒 Integrity Hash Generator
 */
const generateIntegrityHash = (payload) => {
    try {
        const dataString = JSON.stringify({
            sid: payload.sessionId,
            uid: payload.studentId,
            score: payload.totalMarks,
            time: payload.submissionTime,
            ansHash: crypto.createHash('md5').update(JSON.stringify(payload.answersSummary)).digest('hex')
        });
        return crypto.createHmac('sha256', INTEGRITY_SECRET).update(dataString).digest('hex');
    } catch (e) { return "hash_error"; }
};

/**
 * 🧠 Cognitive Bucket Logic
 */
const getCognitiveBucket = (timeSpent, difficulty = 'Medium', isCorrect) => {
    const t = {
        'Easy': { rush: 2, optimal: 15, struggle: 45 },
        'Medium': { rush: 5, optimal: 30, struggle: 90 },
        'Hard': { rush: 8, optimal: 60, struggle: 150 }
    }[difficulty] || { rush: 5, optimal: 30, struggle: 90 };

    if (timeSpent < t.rush) return isCorrect ? 'recall' : 'blind_guess';
    if (timeSpent < t.optimal) return 'rushed';
    if (timeSpent > t.struggle) return 'overthought';
    return 'optimal';
};

/**
 * 📊 Rank Percentile Estimator
 */
const calculateRankPercentile = async (bankId, score) => {
    try {
        const cacheKey = `aipc:cache:rank:${bankId}`;
        let totalAttempts, beaten;

        try {
            const cached = await redis.get(cacheKey);
            if (cached) {
                totalAttempts = JSON.parse(cached);
            }
        } catch {}

        if (totalAttempts == null) {
            totalAttempts = await Result.countDocuments({ bankId });
            try { await redis.set(cacheKey, JSON.stringify(totalAttempts), "EX", 120); } catch {}
        }

        if (totalAttempts < 5) return 99.9;
        beaten = await Result.countDocuments({ bankId, "score.total": { $lt: score } });
        return ((beaten / totalAttempts) * 100).toFixed(1);
    } catch (e) { return 0; }
};

/**
 * 🔄 BACKGROUND ANALYTICS SYNC
 */
export const updateAnalyticsProfile = async (studentId, examDetails, answers, finalResult) => {
    try {
        let analytics = await StudentAnalytics.findOne({ studentId });
        if (!analytics) analytics = new StudentAnalytics({ studentId });

        // Update Total Stats
        analytics.stats.totalExams = (analytics.stats.totalExams || 0) + 1;
        analytics.stats.totalQuestions = (analytics.stats.totalQuestions || 0) + answers.length;

        // Behavioral Tracking
        let mastery = 0;
        let impulse = 0;
        let struggle = 0;

        answers.forEach(ans => {
            const time = ans.timeTaken || 0;
            if (ans.isCorrect && (time < 10 && time > 0)) mastery++;
            if (!ans.isCorrect && (time < 5 && time > 0)) impulse++;
            if (!ans.isCorrect && (time > 120)) struggle++;
        });

        // Update Matrix
        if (!analytics.decisionMatrix) analytics.decisionMatrix = {}; 
        analytics.decisionMatrix.masteryCount = (analytics.decisionMatrix.masteryCount || 0) + mastery;
        analytics.decisionMatrix.impulseErrorCount = (analytics.decisionMatrix.impulseErrorCount || 0) + impulse;
        analytics.decisionMatrix.struggleCount = (analytics.decisionMatrix.struggleCount || 0) + struggle;

        // Update History
        analytics.recentExams.push({
            resultId: finalResult._id,
            examTitle: examDetails.title || "Practice Session",
            score: finalResult.score.total, // Use total from Result model
            accuracy: finalResult.score.accuracy,
            submittedAt: new Date()
        });

        if (analytics.recentExams.length > 20) analytics.recentExams.shift(); 
        analytics.lastActive = new Date();

        await analytics.save();
        
        // Also update StudentProgress (User Trends)
        await StudentBehaviorProfile.findOneAndUpdate(
            { studentId },
            { 
                $inc: { 
                    "stats.totalExamsGiven": 1, 
                    "stats.totalScore": finalResult.score.total,
                },
                $set: { lastActive: new Date() },
                $push: { 
                    examHistory: { 
                        resultId: finalResult._id, 
                        score: finalResult.score.total, 
                        accuracy: finalResult.score.accuracy,
                        examTitle: examDetails.title,
                        totalMarks: finalResult?.meta?.totalMarks || 0,
                        timeTaken: finalResult?.timeTakenSeconds || 0,
                        submittedAt: new Date() 
                    } 
                }
            },
            { upsert: true }
        );

    } catch (e) {
        console.error("⚠️ [ANALYTICS] Sync Failed:", e.message);
    }
};

// ============================================================================
// 🟢 MODULE 1: PRACTICE ENGINE
// ============================================================================

export const getPracticeQuestions = async (req, res) => {
    const { id } = req.params;
    const { studentId, count = 10 } = req.body;
    const start = performance.now();

    if (!studentId) return res.status(400).json({ error: "studentId required" });
    const safeCount = Math.max(1, Math.min(parseInt(count) || 10, 50));

    try {
        checkMemory(); 

        const query = mongoose.isValidObjectId(id) ? { _id: id } : { slug: id };
        const bank = await QuestionBank.findOne(query).select("+questions +sections +fileUrl +questions.options.isCorrect +sections.questions.options.isCorrect title").lean();
        
        if (!bank) return res.status(404).json({ error: "Bank Not Found" });

        // ── R2 Hydration: load questions from cloud if bank uses R2 storage ──
        if (bank.fileUrl && isCloudEnabled && r2) {
            try {
                const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
                bank.questions = r2Data.questions || [];
                bank.sections  = r2Data.sections  || [];
                console.log(`☁️ [PRACTICE-RC] R2 hydrated: ${bank.questions.length} root Qs, ${bank.sections.length} sections`);
            } catch (r2Err) {
                console.error("🔥 [PRACTICE-RC] R2 hydration failed (falling back to embedded):", r2Err.message);
            }
        }

        const allQuestions = flattenQuestions(bank);
        
        if (allQuestions.length === 0) {
            return res.json({ success: true, finished: true, message: "Empty Bank" });
        }

        // History Filter
        const seenIds = await PracticeProgress.getAllSeenIds(studentId, bank._id);
        const seenSet = new Set(seenIds.map(String));
        const unseen = allQuestions.filter(q => !seenSet.has(String(q._id)));

        if (unseen.length === 0) {
            return res.json({ success: true, finished: true, message: "All questions practiced!" });
        }

        const selected = shuffleArray(unseen).slice(0, safeCount);
        
        const responseQuestions = selected.map(q => ({
            _id: q._id,
            text: q.text || q.question,
            image: q.image,
            marks: q.marks || 4,
            options: shuffleArray(q.options || []).map(o => ({ 
                id: o.id, 
                text: o.text, 
                image: o.image 
            }))
        }));

        // Fire & Forget History Update
        await PracticeProgress.markAsSeen(studentId, bank._id, selected.map(q => q._id));

        const end = performance.now();
        res.json({
            success: true,
            title: bank.title,
            questions: responseQuestions,
            totalAvailable: unseen.length - selected.length,
            time: (end - start).toFixed(2) + "ms"
        });

    } catch (e) {
        console.error("Practice Error:", e);
        res.status(500).json({ error: "Server Error" });
    }
};

export const resetPracticeSession = async (req, res) => {
    const { studentId } = req.body;
    const { id } = req.params;
    
    if (!studentId) return res.status(400).json({ error: "ID Required" });

    try {
        const query = mongoose.isValidObjectId(id) ? { _id: id } : { slug: id };
        const bank = await QuestionBank.findOne(query).select("_id").lean();
        if (!bank) return res.status(404).json({ error: "Bank not found" });

        await PracticeProgress.resetProgress(studentId, bank._id);
        
        if (redis && redis.status === 'ready') {
            await redis.del(`practice:${studentId}:${bank._id}`);
        }

        res.json({ success: true, message: "History Reset" });
    } catch (e) {
        res.status(500).json({ error: "Reset Failed" });
    }
};

// ============================================================================
// 🔵 MODULE 2: SELF MOCK ENGINE
// ============================================================================

export const createSelfMock = async (req, res) => {
    const { id } = req.params;
    const { count = 10 } = req.body;
    const safeCount = Math.min(parseInt(count) || 10, 50);

    try {
        checkMemory(); 

        const query = mongoose.isValidObjectId(id) ? { _id: id } : { slug: id };
        const bank = await QuestionBank.findOne(query).select("questions sections title").lean();

        if (!bank) return res.status(404).json({ error: "Bank Not Found" });

        const allQuestions = flattenQuestions(bank);
        if (allQuestions.length === 0) return res.json({ success: false, message: "Bank is empty" });

        const selected = shuffleArray(allQuestions).slice(0, safeCount);
        
        const processed = selected.map(q => ({
            _id: q._id,
            text: q.text || q.question,
            // Never expose isCorrect in self-mock payload before submission.
            options: shuffleArray(q.options || []).map(({ id: oid, text, image }) => ({ id: oid, text, ...(image ? { image } : {}) })),
            marks: q.marks || 4
        }));

        res.json({
            success: true,
            examId: `self_${Date.now()}`,
            title: bank.title,
            questions: processed
        });
    } catch (e) {
        res.status(500).json({ error: "Mock Failed" });
    }
};

// ============================================================================
// 🔴 MODULE 3: UNIFIED SUBMISSION ENGINE (EXAM + PRACTICE + MOCK)
// ============================================================================

export const submitExam = async (req, res) => {
    const startHrTime = process.hrtime();
    let r2UploadUrl = null;

    try {
        console.log(`[EXAM-SUBMIT] Incoming request from User: ${req.user?.id} | Session: ${req.body.sessionId}`);
        console.log("🚨 [BACKEND-DEBUG] Incoming Submit Payload:", JSON.stringify(req.body).substring(0, 500) + "... [TRUNCATED]");
        console.log('[EXAM-TRACE] ENTRY resultController.submitExam (unified /results path)', {
            user: req.user ? { _id: req.user._id } : null,
            origin: req.get('origin') || null,
            bodyKeys: req.body && typeof req.body === 'object' ? Object.keys(req.body) : [],
            examId: req.body?.examId,
            bankId: req.body?.bankId,
            answersLen: Array.isArray(req.body?.answers) ? req.body.answers.length : null,
        });
        checkMemory(); // 🛡️

        const { examId, answers, bankId: bodyBankId, timeTakenSeconds } = req.body;
        const bankId = bodyBankId || req.params?.bankId;
        const studentId = req.user._id.toString();

        if (!studentId) {
            console.error('[EXAM-TRACE] VALIDATION FAIL resultController submit: no studentId');
            return res.status(401).json({ success: false, message: "Unauthorized" });
        }

        // 1. Identify Source & Fetch Metadata
        let source, allQs = [];
        let examTitle = "Exam Result";

        if (examId && !bankId) {
            // It's a specific Exam instance
            source = await Exam.findById(examId).populate('questions').lean();
            if (!source) {
                console.error('[EXAM-TRACE] VALIDATION FAIL resultController: exam not found', { examId });
                return res.status(404).json({ error: "Exam Not Found" });
            }
            allQs = source.questions; // Exam model has direct questions
            examTitle = source.title;
        } else {
            // It's a QuestionBank (Practice/Mock)
            source = await QuestionBank.findById(bankId || examId)
                .select('+questions +sections +questions.options.isCorrect +sections.questions.options.isCorrect +config +questions.solution +sections.questions.solution +fileUrl')
                .lean();
            if (!source) {
                console.error('[EXAM-TRACE] VALIDATION FAIL resultController: bank not found', { bankId: bankId || examId });
                return res.status(404).json({ error: "Bank Not Found" });
            }

            // ── R2 Hydration: load questions from cloud if bank uses R2 storage ──
            if (source.fileUrl && isCloudEnabled && r2) {
                try {
                    const r2Data = await fetchQuestionsFromR2(source.fileUrl);
                    source.questions = r2Data.questions || [];
                    source.sections  = r2Data.sections  || [];
                    console.log(`☁️ [SUBMIT] R2 hydrated: ${source.questions.length} root Qs, ${source.sections.length} sections`);
                } catch (r2Err) {
                    console.error("🔥 [SUBMIT] R2 hydration failed:", r2Err.message);
                    return res.status(502).json({ error: "Failed to load question data. Please try again." });
                }
            }

            allQs = flattenQuestions(source);
            examTitle = source.title;
        }

        const sessionId = req.body.sessionId || `RES-${crypto.randomUUID()}`;
        const submissionTime = new Date();

        const parseMark = (...vals) => {
            for (const v of vals) {
                if (v == null) continue;
                if (typeof v === 'string' && v.trim() === '') continue;
                const n = Number(v);
                if (Number.isFinite(n)) return n;
            }
            return undefined;
        };
        const reqPosMark = parseMark(
            req.body.marksPerQuestion,
            req.body.markingScheme?.positive,
            req.body.positiveMarks,
        );
        const reqNegMark = parseMark(
            req.body.negativeMarks,
            req.body.markingScheme?.negative,
            req.body.negativeMark,
        );
        const hasReqPos = reqPosMark !== undefined && reqPosMark > 0;
        const hasReqNeg = reqNegMark !== undefined && reqNegMark >= 0;
        const evaluateMarked = req.body.evaluateMarked !== false;

        // 2. Build Grading Map (O(1))
        const qMap = new Map();
        allQs.forEach(q => {
            let correctId = null, correctText = "Hidden";
            
            if (q.options && Array.isArray(q.options)) {
                const opt = q.options.find(o => o.isCorrect === true);
                if (opt) { correctId = String(opt.id || opt._id); correctText = opt.text; }
            }
            if (!correctId && q.correctOption) correctId = String(q.correctOption);

            if (correctId) {
                const posMark = hasReqPos ? reqPosMark : (parseMark(q.marks, q.positiveMarks) ?? 4);
                const negMark = hasReqNeg ? reqNegMark : (parseMark(q.negativeMarks, q.negative) ?? 1);
                qMap.set(String(q._id), {
                    correct: correctId,
                    correctText,
                    marks: posMark,
                    neg: negMark,
                    topic: q.topic || "General",
                    difficulty: q.difficulty || "Medium",
                    questionText: q.text || q.questionText,
                    solution: q.solution ? (q.solution.text || q.solution) : "",
                    section: q.sectionName || "General",
                    options: (q.options || []).map(o => ({
                        id:   String(o.id || o._id || ""),
                        text: o.text || ""
                    }))
                });
            }
        });

        // 3. Grading Loop
        let stats = { correct: 0, wrong: 0, skipped: 0, score: 0, positive: 0, negative: 0 };
        let totalPossibleMarks = 0;
        let sumNegScheme = 0;
        let gradedQuestionCount = 0;
        const topicMap = {};
        const sectionPerformance = {};
        let burstCount = 0, streak = 0, panicIndex = 0;

        const detailedReport = answers.map((ans) => {
            const qId = String(ans.questionId);
            const masterQ = qMap.get(qId);
            const timeSpent = Math.max(ans.timeTaken || 0, 1);

            const processed = {
                questionId: qId,
                selectedOptionId: ans.selectedOption || ans.selectedOptionId, // Support both
                selectedText: ans.selectedText || "—",
                correctOptionId: masterQ ? masterQ.correct : null,
                timeTaken: timeSpent,
                isCorrect: false,
                scoreAwarded: 0,
                status: 'SKIPPED',
                // Detailed data for Report
                question: masterQ ? masterQ.questionText : "Question Removed",
                questionText: masterQ ? masterQ.questionText : "Question Removed",
                topic: masterQ ? masterQ.topic : "Unknown",
                section: masterQ ? masterQ.section : "General",
                correctText: masterQ ? masterQ.correctText : "—",
                solution: masterQ ? masterQ.solution : "",
                options: masterQ ? (masterQ.options || []) : [],
                bucket: 'skipped'
            };

            if (!masterQ) return processed;

            const ansPosMark = parseMark(ans.marksPerQuestion, ans.marks, ans.positiveMarks);
            const qPosMark = (ansPosMark !== undefined && ansPosMark > 0) ? ansPosMark : masterQ.marks;
            const ansNegMark = parseMark(ans.negativeMarks, ans.negative, ans.negativeMark);
            const qNegMark = (ansNegMark !== undefined && ansNegMark >= 0) ? ansNegMark : masterQ.neg;
            const isMarkedForReview = !!(ans.isMarkedForReview ?? ans.isMarked);

            gradedQuestionCount++;
            totalPossibleMarks += qPosMark;
            sumNegScheme += qNegMark;
            processed.marks = qPosMark;
            processed.negative = qNegMark;

            // Stats Update
            if (!topicMap[masterQ.topic]) topicMap[masterQ.topic] = { total: 0, correct: 0, time: 0 };
            topicMap[masterQ.topic].total++;
            topicMap[masterQ.topic].time += timeSpent;

            if (!sectionPerformance[masterQ.section]) sectionPerformance[masterQ.section] = { right: 0, wrong: 0, total: 0, time: 0 };
            sectionPerformance[masterQ.section].total++;
            sectionPerformance[masterQ.section].time += timeSpent;

            // Checking Answer
            if (processed.selectedOptionId) {
                processed.status = 'ANSWERED';
                const isMatch = String(processed.selectedOptionId).trim() === masterQ.correct;
                processed.isCorrect = isMatch;
                processed.bucket = getCognitiveBucket(timeSpent, masterQ.difficulty, isMatch);

                if (isMarkedForReview && !evaluateMarked) {
                    processed.scoreAwarded = 0;
                    stats.skipped++;
                } else if (isMatch) {
                    stats.correct++;
                    stats.positive += qPosMark;
                    processed.scoreAwarded = qPosMark;
                    topicMap[masterQ.topic].correct++;
                    sectionPerformance[masterQ.section].right++;
                } else {
                    stats.wrong++;
                    stats.negative += qNegMark;
                    processed.scoreAwarded = qNegMark > 0 ? -qNegMark : 0;
                    sectionPerformance[masterQ.section].wrong++;
                    if (timeSpent < 5) panicIndex++;
                }

                if (timeSpent < 2) {
                    streak++;
                    if (streak > 4) burstCount++;
                } else { streak = 0; }
            } else {
                stats.skipped++;
            }
            return processed;
        });

        // 4. Final Metrics
        // Allow negative totals (Indian competitive exams permit negative marking to go below 0)
        stats.score = parseFloat((stats.positive - stats.negative).toFixed(2));
        // Use actual per-question / session marks from question data (0 is valid)
        const totalMarks = totalPossibleMarks > 0
            ? totalPossibleMarks
            : allQs.reduce((sum, q) => {
                const m = hasReqPos ? reqPosMark : (parseMark(q.marks, q.positiveMarks) ?? 4);
                return sum + m;
            }, 0);
        const accuracy = stats.correct / ((stats.correct + stats.wrong) || 1);
        const percentage = totalMarks > 0 ? ((stats.score / totalMarks) * 100).toFixed(1) : "0.0";
        const integrityStatus = (burstCount > 5) ? 'SUSPICIOUS' : 'VERIFIED';

        // 5. Cloud Offload (R2) — GZIP compressed to reduce storage and transfer costs
        console.log("🚨 [BACKEND-DEBUG] R2 Decision — isCloudEnabled:", isCloudEnabled, "| Questions graded:", detailedReport.length, "| Threshold >" + HEAVY_REPORT_QUESTION_THRESHOLD + ":", detailedReport.length > HEAVY_REPORT_QUESTION_THRESHOLD, "| Will upload to R2:", isCloudEnabled && detailedReport.length > HEAVY_REPORT_QUESTION_THRESHOLD);
        if (isCloudEnabled && detailedReport.length > HEAVY_REPORT_QUESTION_THRESHOLD) {
            const r2Key = `results/${studentId}/${sessionId}.json.gz`;
            const rawPayload = JSON.stringify({
                report: detailedReport,
                meta: { title: examTitle, totalQuestions: allQs.length, totalMarks },
                analysis: { sectionPerformance, topicMap }
            });
            const compressed = await gzipAsync(Buffer.from(rawPayload, 'utf-8'));
            await r2.send(new PutObjectCommand({
                Bucket:          R2_BUCKET,
                Key:             r2Key,
                Body:            compressed,
                ContentType:     "application/json",
                ContentEncoding: "gzip",
            }));
            r2UploadUrl = `${R2_PUBLIC_URL}/${r2Key}`;
            console.log("🚨 [BACKEND-DEBUG] R2 Upload SUCCESS. URL:", r2UploadUrl);
        }

        const resolvedCreatorBranding = await resolveCreatorBrandingForBankOrExam({
            bankDoc: bankId ? source : null,
            examDoc: bankId ? null : source,
            creatorCode: req.body?.creatorCode || source?.creatorCode || '',
            explicitBranding: req.body?.creatorBranding || null,
        });

        const incomingIntegrity = req.body?.integrity && typeof req.body.integrity === 'object' ? req.body.integrity : {};
        const incomingSignals = incomingIntegrity.signals && typeof incomingIntegrity.signals === 'object' ? incomingIntegrity.signals : {};
        const effectiveIntegrityStatus = incomingSignals.autoSubmitted
            ? 'AUTO_SUBMITTED'
            : Number(incomingSignals.violations || 0) >= 3
              ? 'SUSPICIOUS'
              : integrityStatus;

        // 6. DB Save
        const resultEntry = new Result({
            sessionId, studentId, 
            bankId: source._id, 
            examTitle,
            ...(resolvedCreatorBranding ? { creatorBranding: resolvedCreatorBranding } : {}),
            integrityHash: generateIntegrityHash({ sessionId, studentId, totalMarks: stats.score, submissionTime, answersSummary: detailedReport.map(r=>r.selectedOptionId) }),
            submittedAt: submissionTime,
            timeTakenSeconds: timeTakenSeconds || 0,
            meta: {
                examTitle,
                totalQuestions: allQs.length,
                totalMarks,
                markingScheme: {
                    positive: gradedQuestionCount > 0 && totalMarks > 0
                        ? parseFloat((totalMarks / gradedQuestionCount).toFixed(4))
                        : (hasReqPos
                            ? reqPosMark
                            : (allQs[0] ? (parseMark(allQs[0].marks, allQs[0].positiveMarks) ?? 4) : 4)),
                    negative: stats.wrong > 0
                        ? parseFloat((stats.negative / stats.wrong).toFixed(4))
                        : (gradedQuestionCount > 0
                            ? parseFloat((sumNegScheme / gradedQuestionCount).toFixed(4))
                            : (hasReqNeg
                                ? reqNegMark
                                : (allQs[0] ? (parseMark(allQs[0].negativeMarks, allQs[0].negative) ?? 1) : 1))),
                },
            },
            score: {
                total: stats.score,
                percentage: parseFloat(percentage),
                accuracy: parseFloat((accuracy * 100).toFixed(1)),
                positive: parseFloat(stats.positive.toFixed(2)),
                negative: parseFloat(stats.negative.toFixed(2))
            },
            stats: {
                correct: stats.correct,
                wrong: stats.wrong,
                skipped: stats.skipped,
                topicPerformance: topicMap,
                sectionPerformance: sectionPerformance
            },
            integrity: {
                status: effectiveIntegrityStatus,
                signals: { ...incomingSignals, burstCount }
            },
            intelligence: {
                psychology: {
                    confidenceScore: (accuracy * 100) - (burstCount * 2),
                    panicIndex: panicIndex,
                    focusScore: Math.min(100, Math.max(0, 100 - Math.abs(30 - (timeTakenSeconds / detailedReport.length)) * 2))
                },
                cognitive: {
                    staminaScore: Math.max(0, 100 - (timeTakenSeconds / (detailedReport.length * 2)))
                }
            },
            fullReportUrl: r2UploadUrl,
            isHeavyDataOnCloud: !!r2UploadUrl,
            answers: r2UploadUrl ? [] : detailedReport
        });

        console.log('[EXAM-TRACE] DB_SAVE before Result.save() (resultController)', { studentId });
        try {
            await resultEntry.save();
            console.log('[EXAM-TRACE] DB_SAVE success (resultController)', { _id: String(resultEntry._id) });
        } catch (saveErr) {
            console.error('[EXAM-TRACE] DB_SAVE FAIL raw Mongoose error (resultController):', saveErr);
            throw saveErr;
        }
        console.log(`[EXAM-SUBMIT] Result Saved Successfully! ID: ${resultEntry._id} | Status: ${resultEntry.status}`);
        console.log('[EXAM-TRACE] REWARD: resultController.submitExam does not credit silverBalance');
        console.log("🚨 [BACKEND-DEBUG] Saved Result to DB! ID:", resultEntry._id, "| Has detailed questions array?", !!(resultEntry.detailedResults?.length) || !!(resultEntry.questions?.length) || !!(resultEntry.answers?.length));

        syncStudyJourneyFromExamSubmit(studentId, {
            correct: stats.correct,
            wrong: stats.wrong,
            minutes: Math.round((Number(timeTakenSeconds) || 0) / 60),
        });

        invalidateResultsDashboard(studentId).catch(() => {});

        // 7. Async Analytics
        updateAnalyticsProfile(studentId, { title: examTitle }, detailedReport, resultEntry);
        
        // Calculate Percentile (Async)
        calculateRankPercentile(source._id, stats.score).then(p => {
            Result.findByIdAndUpdate(resultEntry._id, { "score.percentile": p }).catch(console.error);
        });

        const submitOut = {
            success: true,
            score: stats.score,
            correct: stats.correct,
            wrong: stats.wrong,
            resultId: resultEntry._id,
            redirect: `/spg/result/${resultEntry._id}`
        };
        console.log('[EXAM-TRACE] EXIT resultController.submitExam', { status: 200, body: submitOut });
        res.json(submitOut);

    } catch (error) {
        console.error(`[RESULT-ERROR] Failure in ${req.path}: `, error);
        console.error("❌ Submit Error:", error);
        console.error('[EXAM-TRACE] EXIT resultController.submitExam ERROR', error);
        res.status(500).json({ error: "Grading Failed" });
    }
};

// ============================================================================
// 📊 MODULE 5: RESULT VIEWS & TRENDS
// ============================================================================

/**
 * GET /api/v1/results/:id
 *
 * RAM-Safe Strategy for 1 GB VPS / 50 000+ users:
 *  • NEVER load the full answers/report JSON into Node.js memory.
 *  • For R2 results: generate a 1-hour signed URL and let the browser fetch directly.
 *  • For DB-embedded results (< 25 questions, no R2): return the small array inline.
 *  • Redis caches the signed URL (avoids re-signing on every page refresh).
 */
export const getResultById = async (req, res) => {
    try {
        console.log(`[RESULT-FETCH] Request for Result ID: ${req.params.id} from User: ${req.user?.id}`);
        const rawId = req.params.id || req.params.sessionId;
        console.log("🚨 [BACKEND-DEBUG] Fetch Request Received for ID:", rawId);
        console.log('[EXAM-TRACE] GET /api/v1/results/:id (resultController)', {
            requestedId: rawId,
            userId: req.user?._id ? String(req.user._id) : null,
        });
        if (!rawId) {
            console.error('[EXAM-TRACE] GET result: missing id');
            return res.status(400).json({ success: false, message: "Result ID is required" });
        }

        console.log(`\n🟡 [RESULT] Fetching: "${rawId}"`);

        // ── 1. DB lookup (never select the answers array — saves RAM) ──────────────
        const selectFields = '-answers';
        let result = null;

        if (mongoose.isValidObjectId(rawId)) {
            result = await Result.findById(rawId)
                .select(selectFields)
                .populate("bankId", "title subject totalMarks")
                .lean();
        }
        if (!result) {
            result = await Result.findOne({ sessionId: rawId })
                .select(selectFields)
                .populate("bankId", "title subject totalMarks")
                .lean();
        }

        if (!result) {
            console.log('[EXAM-TRACE] GET result: DB miss 404 (resultController)', { requestedId: rawId });
            return res.status(404).json({ success: false, message: "Result not found" });
        }

        console.log('[EXAM-TRACE] GET result: DB hit (resultController)', {
            requestedId: rawId,
            result_id: String(result._id),
        });
        console.log("🚨 [BACKEND-DEBUG] Result found in DB. isHeavyDataOnCloud:", result.isHeavyDataOnCloud, "| fullReportUrl:", result.fullReportUrl ? "EXISTS ✅" : "MISSING ❌", "| answers embedded:", result.answers ? "(not selected in main query)" : "none");

        // ── 2. Access control ──────────────────────────────────────────────────────
        const ownerId     = String(result.studentId?._id || result.studentId);
        const requesterId = String(req.user._id);
        if (ownerId !== requesterId && !canViewAnyStudentResult(req.user)) {
            console.error('[EXAM-TRACE] GET result: 403 not owner (resultController)', {
                requestedId: rawId,
                ownerId,
                requesterId,
            });
            return res.status(403).json({ success: false, message: "Not authorized" });
        }

        // ── 3. For small DB-embedded results, fetch answers separately ─────────────
        // (Only when NOT in R2 — protects RAM by not selecting in the main query)
        let inlineDetailedResults = [];
        if (!result.isHeavyDataOnCloud) {
            const raw = await Result.findById(result._id).select('answers').lean();
            const arr = raw?.answers || [];
            console.log("🚨 [BACKEND-DEBUG] DB Answers fetch (non-R2 path) — raw.answers count:", arr.length, "| Result will have detailedResults:", arr.length > 0 ? arr.length + " items" : "EMPTY ⚠️");
            inlineDetailedResults = arr.map(ans => ({
                ...ans,
                question:     ans.question    || ans.questionText || "",
                questionText: ans.questionText || ans.question    || "",
                selectedText: ans.selectedText || ans.userAns     || "",
                correctText:  ans.correctText  || ans.realAns     || "—",
                timeTaken:    ans.timeTaken    || ans.timeSpent    || 0,
                options:      Array.isArray(ans.options) ? ans.options : [],
            }));
        }

        // ── 4. Generate signed R2 URL (client fetches report directly — zero server RAM) ──
        let signedReportUrl = result.fullReportUrl || null;

        if (result.isHeavyDataOnCloud && result.fullReportUrl && isCloudEnabled && r2) {
            // Try Redis cache first (signed URLs are valid 1 hour)
            const cacheKey = `signed:result:${result._id}`;
            let cached = null;
            if (redis?.status === 'ready') {
                try { cached = await redis.get(cacheKey); } catch (_) {}
            }

            if (cached) {
                signedReportUrl = cached;
                console.log(`⚡ [RESULT] Signed URL from Redis: ${cacheKey}`);
            } else {
                try {
                    let key = result.fullReportUrl;
                    if (key.startsWith('http')) key = new URL(key).pathname.substring(1);
                    signedReportUrl = await getSignedUrl(
                        r2,
                        new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }),
                        { expiresIn: 3600 }
                    );
                    // Cache signed URL for 55 minutes (5 min buffer before R2 expiry)
                    if (redis?.status === 'ready') {
                        redis.setex(cacheKey, 3300, signedReportUrl).catch(() => {});
                    }
                    console.log(`✅ [RESULT] Signed URL generated for ${key}`);
                } catch (e) {
                    console.warn("⚠️ [RESULT] URL signing failed (non-fatal):", e.message);
                }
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
        if (!creatorBranding && result.bankId?._id) {
            const bDoc = await QuestionBank.findById(result.bankId._id)
                .select('createdBy user creatorId creatorCode')
                .lean();
            creatorBranding = await resolveCreatorBrandingForBankOrExam({ bankDoc: bDoc });
        }

        const resultData = {
            ...result,
            examTitle,
            ...(creatorBranding ? { creatorBranding } : {}),
            fullReportUrl:      signedReportUrl,
            r2Url,
            isCloudStored:      !!r2Url,
            // Empty for R2 results — app fetches r2Url directly and attaches answers
            detailedResults:    inlineDetailedResults,
            meta: {
                ...(result.meta || {}),
                examTitle,
                totalMarks,
                totalQuestions,
            },
        };
        console.log("🚨 [BACKEND-DEBUG] Sending Result to Client. Result Data Keys:", Object.keys(resultData), "| isCloudStored:", resultData.isCloudStored, "| Questions count:", resultData.detailedResults?.length || 0);

        console.log('[EXAM-TRACE] EXIT GET /results/:id (resultController)', {
            status: 200,
            requestedId: rawId,
            result_id: String(result._id),
            summary: {
                isCloudStored: !!resultData.isCloudStored,
                detailedCount: resultData.detailedResults?.length ?? 0,
            },
        });
        return res.json({
            success: true,
            result: resultData,
        });

    } catch (error) {
        console.error(`[RESULT-ERROR] Failure in ${req.path}: `, error);
        console.error("🔥 [RESULT] Fetch crash:", error);
        console.error('[EXAM-TRACE] GET /results/:id crash (resultController)', error?.message);
        res.status(500).json({
            success: false,
            message: "Failed to fetch result",
            debug: process.env.NODE_ENV !== 'production' ? error.message : undefined,
        });
    }
};

// ============================================================================
// 📦 MODULE 5b: STREAMING REPORT PROXY
// GET /api/v1/results/:id/report
//
// Streams the R2 report JSON directly to the client — server-side, so no
// CORS issues, no Authorization header leaking, and near-zero RAM (Node.js
// streams the S3 response body byte-by-byte without buffering the whole file).
// Falls back to inline DB answers if the result was not uploaded to R2.
// ============================================================================
export const getResultReport = async (req, res) => {
    try {
        const rawId = req.params.id;
        console.log(`\n📄 [REPORT] Fetching report for: "${rawId}"`);

        if (!rawId || !mongoose.isValidObjectId(rawId)) {
            return res.status(400).json({ success: false, message: "Valid result ID required" });
        }

        // 1. Fetch lightweight result doc (no answers array)
        const result = await Result.findById(rawId)
            .select('studentId isHeavyDataOnCloud fullReportUrl answers')
            .lean();

        if (!result) {
            console.warn(`⚠️ [REPORT] Result not found: ${rawId}`);
            return res.status(404).json({ success: false, message: "Result not found" });
        }

        // 2. Ownership check
        const ownerId     = String(result.studentId?._id || result.studentId);
        const requesterId = String(req.user._id);
        if (ownerId !== requesterId && !canViewAnyStudentResult(req.user)) {
            return res.status(403).json({ success: false, message: "Not authorized" });
        }

        // 3a. DB-embedded answers (small results not uploaded to R2)
        // Also fallback here if isHeavyDataOnCloud=true but fullReportUrl is missing
        if (!result.isHeavyDataOnCloud || !result.fullReportUrl) {
            const raw = await Result.findById(rawId).select('answers').lean();
            const items = (raw?.answers || []).map(ans => ({
                ...ans,
                question:     ans.question     || ans.questionText || "",
                questionText: ans.questionText || ans.question     || "",
                selectedText: ans.selectedText || ans.userAns      || "",
                correctText:  ans.correctText  || ans.realAns      || "—",
                timeTaken:    ans.timeTaken     || ans.timeSpent    || 0,
                options:      Array.isArray(ans.options) ? ans.options : [],
            }));
            console.log(`📦 [REPORT] Serving ${items.length} answers from DB for: ${rawId}`);
            return res.json({ success: true, report: items });
        }

        // 3b. R2 cloud report — pipe raw bytes directly to client (zero server CPU)
        if (!isCloudEnabled || !r2) {
            return res.status(503).json({ success: false, message: "Cloud storage not configured on this server" });
        }

        let key = result.fullReportUrl;
        if (key.startsWith('http')) key = new URL(key).pathname.substring(1);
        console.log("🚨 [BACKEND-DEBUG] [REPORT PROXY] Fetching from R2. Bucket:", R2_BUCKET, "| Key:", key);

        const r2Res = await r2.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }));

        const isGzipped =
            r2Res.ContentEncoding === 'gzip' ||
            key.endsWith('.gz');

        // Tell the browser what it is receiving.
        // When Content-Encoding: gzip is present the browser's native C++ engine
        // decompresses the payload — Node.js never touches the bytes, CPU cost = 0.
        res.setHeader('Content-Type', 'application/json');
        if (isGzipped) {
            res.setHeader('Content-Encoding', 'gzip');
        }

        // Forward Content-Length when R2 supplies it so the browser can verify
        // it received every byte (implicit integrity check + progress support).
        if (r2Res.ContentLength) {
            res.setHeader('Content-Length', r2Res.ContentLength);
        }

        // Guard against mid-stream R2 errors (network blip, object deleted mid-read).
        // If headers have already been flushed we can no longer send a JSON error, so
        // we destroy the socket instead of letting the client hang indefinitely.
        r2Res.Body.on('error', (streamErr) => {
            console.error('🔥 [REPORT PROXY] R2 stream error mid-transfer:', streamErr.message);
            if (!res.headersSent) {
                res.status(500).json({ success: false, message: 'Stream interrupted' });
            } else {
                res.destroy(streamErr);
            }
        });

        // Pure byte-forward: R2 Body → Express res.
        // No gunzip, no JSON.parse — raw gzip bytes land in the browser untouched.
        r2Res.Body.pipe(res);

    } catch (error) {
        // S3 NoSuchKey = R2 object deleted but DB doc still exists
        if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) {
            return res.status(404).json({ success: false, message: "Report file not found. It may have been deleted." });
        }
        console.error("🔥 [REPORT PROXY] Error:", error.message);
        res.status(500).json({ success: false, message: "Failed to fetch report" });
    }
};

export const getStudentTrend = async (req, res) => {
    try {
        const studentId = req.user._id.toString();
        const history = await Result.find({ studentId })
            .sort({ submittedAt: -1 })
            .limit(50)
            .select("examTitle score.total score.accuracy timeTakenSeconds submittedAt fullReportUrl")
            .lean();

        const totalExams = history.length;
        const avgAccuracy = history.reduce((sum, h) => sum + Number(h.score.accuracy), 0) / (totalExams || 1);

        // Reverse so the array is chronological (oldest → newest) for trend charts.
        // The DB query sorts newest-first to ensure limit(50) captures the most
        // recent 50 results (not the oldest 50 as it was with ascending sort).
        const normalizedHistory = history.reverse().map(h => ({
            resultId: h._id,
            title: h.examTitle,
            date: h.submittedAt,
            score: h.score.total,
            accuracy: Number(h.score.accuracy).toFixed(1),
            efficiency: (Number(h.score.accuracy) * 0.9).toFixed(1),
            timeTaken: h.timeTakenSeconds
        }));

        res.json({
            success: true,
            profile: { totalExams, avgAccuracy: avgAccuracy.toFixed(1), history: normalizedHistory }
        });
    } catch (e) { res.status(500).json({ error: "Trend Error" }); }
};

// ============================================================================
// 📜 MODULE 6: CERTIFICATE & EXTRAS
// ============================================================================

export const generateCertificate = async (req, res) => {
    try {
        const rawId = req.params.sessionId || req.params.id;

        // Support both MongoDB ObjectId and custom sessionId formats (SESS_*, RES-*, etc.)
        let result = null;
        if (mongoose.isValidObjectId(rawId)) {
            result = await Result.findById(rawId)
                .populate("studentId", "name email photoUrl")
                .populate("bankId", "title slug category")
                .lean();
        }
        if (!result) {
            result = await Result.findOne({ sessionId: rawId })
                .populate("studentId", "name email photoUrl")
                .populate("bankId", "title slug category")
                .lean();
        }

        if (!result) return res.status(404).json({ success: false, message: "Result not found." });

        // Eligibility: student must have scored >= 40% (or pass mark if stored)
        const passThreshold = result.meta?.passPercentage ?? 40;
        const pct = result.score?.percentage ?? 0;
        if (pct < passThreshold) {
            return res.status(400).json({
                success: false,
                message: `Not eligible. Minimum ${passThreshold}% required; you scored ${pct.toFixed(1)}%.`,
            });
        }

        res.json({
            success: true,
            certificate: {
                studentName: result.studentId.name,
                examTitle: result.examTitle,
                score: result.score.total,
                date: result.submittedAt,
                certId: `AIPC-${result._id.toString().slice(-8).toUpperCase()}`,
                qrCodeData: `${process.env.FRONTEND_URL}/verify/${result._id}`
            }
        });
    } catch (e) { res.status(500).json({ message: "Error" }); }
};

// Admin-only hard delete (existing)
export const deleteResult = async (req, res) => {
    try {
        const { id } = req.params;
        const adminId = req.user?._id;
        debug.divider("ADMIN DELETE");
        debug.del(`Admin [${adminId}] deleting result ID: ${id}`);

        const result = await Result.findById(id).select('fullReportUrl isHeavyDataOnCloud studentId').lean();
        if (!result) {
            debug.warn(`Result not found: ${id}`);
            return res.status(404).json({ success: false, message: "Result not found" });
        }

        debug.db(`Found result — owner: ${result.studentId}, hasCloud: ${!!result.fullReportUrl}`);

        // Delete R2 file if present
        if (isCloudEnabled && r2 && result.fullReportUrl) {
            try {
                let key = result.fullReportUrl;
                if (key.startsWith('http')) key = new URL(key).pathname.substring(1);
                await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
                debug.ok(`R2 object deleted: ${key}`);
            } catch (e) {
                debug.warn(`R2 delete failed (non-fatal): ${e.message}`);
            }
        }

        await Result.findByIdAndDelete(id);
        debug.ok(`Admin deleted result ${id} ✓`);
        res.json({ success: true, message: "Result deleted permanently" });
    } catch (e) {
        debug.error(`[deleteResult] ${e.message}`);
        res.status(500).json({ error: "Delete Failed" });
    }
};

// ============================================================================
// 🗑️ STUDENT SELF-DELETE: Single Result
// DELETE /api/results/my/:id
// Student can only delete their OWN results — ownership is enforced.
// ============================================================================
export const deleteMyResult = async (req, res) => {
    try {
        const studentId = req.user._id.toString();
        const { id } = req.params;

        debug.divider("STUDENT SINGLE DELETE");
        debug.del(`Student [${studentId}] deleting result ID: ${id}`);

        const result = await Result.findById(id).select('studentId fullReportUrl isHeavyDataOnCloud').lean();
        if (!result) {
            debug.warn(`Result not found: ${id}`);
            return res.status(404).json({ success: false, message: "Result not found" });
        }

        // Ownership check — student can only delete their own
        if (String(result.studentId) !== studentId) {
            debug.warn(`Ownership mismatch! Result owner: ${result.studentId}, requester: ${studentId}`);
            return res.status(403).json({ success: false, message: "You can only delete your own results" });
        }

        debug.db(`Ownership verified ✓ | hasCloud: ${!!result.fullReportUrl}`);

        // Clean up R2 cloud file if present
        if (isCloudEnabled && r2 && result.fullReportUrl) {
            try {
                let key = result.fullReportUrl;
                if (key.startsWith('http')) key = new URL(key).pathname.substring(1);
                await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
                debug.ok(`R2 object deleted: ${key}`);
            } catch (e) {
                debug.warn(`R2 delete failed (non-fatal): ${e.message}`);
            }
        }

        // Remove Redis signed-URL cache if present
        if (redis?.status === 'ready') {
            redis.del(`signed:result:${id}`).catch(() => {});
            debug.cache(`Redis cache cleared: signed:result:${id}`);
        }

        await Result.findByIdAndDelete(id);
        debug.ok(`Student deleted result ${id} ✓`);

        invalidateResultsDashboard(studentId).catch(() => {});

        return res.json({ success: true, message: "Result deleted successfully" });
    } catch (e) {
        debug.error(`[deleteMyResult] ${e.message}`);
        return res.status(500).json({ success: false, message: "Failed to delete result" });
    }
};

// ============================================================================
// 🗑️ STUDENT SELF-DELETE: ALL Results (Bulk)
// DELETE /api/results/my/all
// Deletes every result belonging to the authenticated student.
// ============================================================================
export const deleteAllMyResults = async (req, res) => {
    try {
        const studentId = req.user._id.toString();

        debug.divider("STUDENT DELETE ALL");
        debug.del(`Student [${studentId}] deleting ALL results`);

        // Batch-fetch results in pages to avoid loading all documents into RAM at once
        const BATCH = 100;
        let totalDeleted = 0;
        let batchResults;

        do {
            // Always fetch from offset 0 since we delete the previous batch immediately.
            batchResults = await Result.find({ studentId })
                .limit(BATCH)
                .select('_id fullReportUrl')
                .lean();

            if (!batchResults.length) break;

            debug.db(`Processing batch of ${batchResults.length} results`);

            // Delete R2 cloud files for this batch (fire-and-forget style — errors are non-fatal)
            if (isCloudEnabled && r2) {
                const withCloud = batchResults.filter(r => r.fullReportUrl);
                const r2Deletes = withCloud.map(async (r) => {
                    try {
                        let key = r.fullReportUrl;
                        if (key.startsWith('http')) key = new URL(key).pathname.substring(1);
                        await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
                        debug.ok(`R2 deleted: ${key}`);
                    } catch (e) {
                        debug.warn(`R2 delete failed for ${r._id}: ${e.message}`);
                    }
                });
                await Promise.allSettled(r2Deletes);
            }

            // Clear Redis cache keys for this batch
            if (redis?.status === 'ready') {
                const pipeline = redis.pipeline();
                batchResults.forEach(r => pipeline.del(`signed:result:${r._id}`));
                pipeline.exec().catch(() => {});
            }

            // Delete this batch from MongoDB
            const batchIds = batchResults.map(r => r._id);
            const batchDelete = await Result.deleteMany({ _id: { $in: batchIds } });
            totalDeleted += batchDelete.deletedCount;
        } while (batchResults.length === BATCH);

        if (totalDeleted === 0) {
            debug.info("No results found for this student — nothing to delete.");
            return res.json({ success: true, message: "No results to delete", deleted: 0 });
        }

        invalidateResultsDashboard(studentId).catch(() => {});

        return res.json({
            success: true,
            message: `${totalDeleted} result(s) deleted permanently`,
            deleted: totalDeleted,
        });
    } catch (e) {
        debug.error(`[deleteAllMyResults] ${e.message}`);
        return res.status(500).json({ success: false, message: "Failed to delete all results" });
    }
};

// ============================================================================
// 🗑️ STUDENT SELF-DELETE: Selected Results (Bulk by IDs)
// DELETE /api/results/my/selected
// Body: { ids: ["id1","id2",...] }
// Only deletes results that belong to the authenticated student.
// ============================================================================
export const deleteSelectedMyResults = async (req, res) => {
    try {
        const studentId = req.user._id.toString();
        const { ids } = req.body;

        debug.divider("STUDENT DELETE SELECTED");
        debug.del(`Student [${studentId}] deleting ${ids?.length ?? 0} selected results`);
        debug.inspect("Requested IDs", ids);

        if (!Array.isArray(ids) || ids.length === 0) {
            debug.warn("No IDs provided in request body");
            return res.status(400).json({ success: false, message: "No result IDs provided" });
        }

        // Fetch only results that belong to this student
        const ownedResults = await Result.find({
            _id: { $in: ids },
            studentId,
        }).select('_id fullReportUrl').lean();

        debug.db(`Ownership check: ${ownedResults.length} / ${ids.length} IDs belong to this student`);

        if (!ownedResults.length) {
            debug.warn("No owned results matched — returning 404");
            return res.status(404).json({ success: false, message: "No matching results found for your account" });
        }

        // Delete R2 cloud files concurrently (non-fatal)
        if (isCloudEnabled && r2) {
            const withCloud = ownedResults.filter(r => r.fullReportUrl);
            debug.info(`Deleting ${withCloud.length} R2 cloud files...`);
            const r2Deletes = withCloud.map(async (r) => {
                try {
                    let key = r.fullReportUrl;
                    if (key.startsWith('http')) key = new URL(key).pathname.substring(1);
                    await r2.send(new DeleteObjectCommand({ Bucket: R2_BUCKET, Key: key }));
                    debug.ok(`R2 deleted: ${key}`);
                } catch (e) {
                    debug.warn(`R2 delete failed for ${r._id}: ${e.message}`);
                }
            });
            await Promise.allSettled(r2Deletes);
        }

        // Clear Redis cache for each
        if (redis?.status === 'ready') {
            const pipeline = redis.pipeline();
            ownedResults.forEach(r => pipeline.del(`signed:result:${r._id}`));
            pipeline.exec().catch(() => {});
            debug.cache(`Cleared ${ownedResults.length} Redis cache keys`);
        }

        const ownedIds = ownedResults.map(r => r._id);
        const deleteResult = await Result.deleteMany({ _id: { $in: ownedIds } });

        debug.ok(`Selected delete complete: ${deleteResult.deletedCount} results removed for student ${studentId} ✓`);

        invalidateResultsDashboard(studentId).catch(() => {});

        return res.json({
            success: true,
            message: `${deleteResult.deletedCount} result(s) deleted permanently`,
            deleted: deleteResult.deletedCount,
        });
    } catch (e) {
        debug.error(`[deleteSelectedMyResults] ${e.message}`);
        return res.status(500).json({ success: false, message: "Failed to delete selected results" });
    }
};

// ============================================================================
// 🔌 ALIASES & MISSING EXPORTS (for resultRoutes.js compatibility)
// ============================================================================

// Alias: submitResult → submitExam
export const submitResult = submitExam;

// Alias: getResultBySession → getResultById
export const getResultBySession = getResultById;

// Stub: getLeaderboard
export const getLeaderboard = async (req, res) => {
    try {
        const { bankId } = req.params;
        const topResults = await Result.find({ bankId })
            .sort({ "score.total": -1 })
            .limit(20)
            .populate("studentId", "name email")
            .select("studentId score.total score.accuracy examTitle submittedAt")
            .lean();

        const leaderboard = topResults.map((r, i) => ({
            rank: i + 1,
            studentName: r.studentId?.name || "Anonymous",
            score: r.score.total,
            accuracy: r.score.accuracy,
            examTitle: r.examTitle,
            date: r.submittedAt
        }));

        res.json({ success: true, leaderboard });
    } catch (e) {
        res.status(500).json({ error: "Leaderboard Error" });
    }
};

// Stub: getStudentHistory
export const getStudentHistory = async (req, res) => {
    try {
        const studentId = req.user._id.toString();
        const history = await Result.find({ studentId })
            .sort({ submittedAt: -1 })
            .limit(50)
            .select("examTitle score stats timeTakenSeconds submittedAt bankId")
            .lean();

        res.json({ success: true, history });
    } catch (e) {
        res.status(500).json({ error: "History Error" });
    }
};

// Stub: getSubjectWiseAnalysis
export const getSubjectWiseAnalysis = async (req, res) => {
    try {
        const studentId = req.user._id.toString();
        const results = await Result.find({ studentId })
            .limit(100)
            .select("stats.topicPerformance submittedAt")
            .lean();

        const topicAgg = {};
        results.forEach(r => {
            const tp = r.stats?.topicPerformance || {};
            Object.entries(tp).forEach(([topic, data]) => {
                if (!topicAgg[topic]) topicAgg[topic] = { total: 0, correct: 0 };
                topicAgg[topic].total += data.total || 0;
                topicAgg[topic].correct += data.correct || 0;
            });
        });

        const analysis = Object.entries(topicAgg).map(([topic, data]) => ({
            topic,
            total: data.total,
            correct: data.correct,
            accuracy: data.total > 0 ? ((data.correct / data.total) * 100).toFixed(1) : "0.0"
        }));

        res.json({ success: true, analysis });
    } catch (e) {
        res.status(500).json({ error: "Analysis Error" });
    }
};

// Stub: compareWithTopper
export const compareWithTopper = async (req, res) => {
    try {
        const { sessionId } = req.params;
        const myResult = await Result.findOne({ sessionId }).lean();
        if (!myResult) return res.status(404).json({ success: false, message: "Result not found" });

        const topper = await Result.findOne({ bankId: myResult.bankId })
            .sort({ "score.total": -1 })
            .populate("studentId", "name")
            .lean();

        res.json({
            success: true,
            comparison: {
                mine: { score: myResult.score.total, accuracy: myResult.score.accuracy },
                topper: topper ? {
                    name: topper.studentId?.name || "Anonymous",
                    score: topper.score.total,
                    accuracy: topper.score.accuracy
                } : null
            }
        });
    } catch (e) {
        res.status(500).json({ error: "Compare Error" });
    }
};

// ============================================================================
// 💾 MODULE 7: SAVE PRE-GRADED LOCAL RESULT (Sync from ExamPage offline flow)
// ============================================================================

/**
 * POST /api/v1/results/save
 *
 * Re-grades client sync payloads server-side (never trusts client score/isCorrect).
 * Uses the same truth-map engine as POST /exams/submit before persisting to Mongo/R2.
 */
export const saveLocalResult = async (req, res) => {
    try {
        console.log(`[EXAM-SUBMIT] Incoming request from User: ${req.user?.id} | Session: ${req.body.sessionId}`);
        console.log("🚨 [BACKEND-DEBUG] Incoming Submit Payload (saveLocalResult):", JSON.stringify(req.body).substring(0, 500) + "... [TRUNCATED]");
        const studentId = req.user._id.toString();
        const {
            sessionId, title,
            detailedResults = [], date, timeTakenSeconds = 0,
            bankId, bankIds, examId,
            marksPerQuestion,
            negativeMarks,
            evaluateMarked      = true,
        } = req.body;

        if (!sessionId) {
            return res.status(400).json({ success: false, message: "sessionId is required" });
        }

        // ── Idempotency ──────────────────────────────────────────────────────────
        const existing = await Result.findOne({ studentId, sessionId }).select('_id fullReportUrl').lean();
        if (existing) {
            return res.json({
                success:   true,
                resultId:  existing._id,
                reportUrl: existing.fullReportUrl || null,
                message:   "Already synced",
            });
        }

        if (!Array.isArray(detailedResults) || detailedResults.length === 0) {
            return res.status(400).json({ success: false, message: "detailedResults required for server grading" });
        }

        // Only trust answer selections + timing — never client score / isCorrect flags.
        const answers = detailedResults.map((q, idx) => ({
            questionId: q.questionId || q._id || String(q.qNo ?? idx + 1),
            selectedOptionId: q.selectedOptionId ?? q.selected ?? q.selectedOption ?? null,
            selectedText: q.selectedText || q.userAns || '',
            timeTaken: Number(q.timeTaken || q.timeSpent || 0),
            isMarkedForReview: !!(q.isMarkedForReview ?? q.isMarked),
            ...(q.marksPerQuestion != null && String(q.marksPerQuestion).trim() !== '' ? { marksPerQuestion: Number(q.marksPerQuestion) } : {}),
            ...(q.marks != null && String(q.marks).trim() !== '' ? { marks: Number(q.marks) } : {}),
            ...(q.positiveMarks != null && String(q.positiveMarks).trim() !== '' ? { positiveMarks: Number(q.positiveMarks) } : {}),
            ...(q.negativeMarks != null && String(q.negativeMarks).trim() !== '' ? { negativeMarks: Number(q.negativeMarks) } : {}),
            ...(q.negative != null && String(q.negative).trim() !== '' ? { negative: Number(q.negative) } : {}),
        }));

        const { gradeExamSubmission } = await import('./examController.js');

        let graded;
        try {
            graded = await gradeExamSubmission({
                studentId,
                bankId,
                bankIds,
                examId,
                answers,
                evaluateMarked,
                timeTakenSeconds,
                marksPerQuestion,
                negativeMarks,
                markingScheme: req.body.markingScheme,
            });
        } catch (gradeErr) {
            const status = gradeErr?.statusCode || 400;
            console.error('[saveLocalResult] Server re-grade failed:', gradeErr.message);
            return res.status(status).json({
                success: false,
                message: gradeErr.message || 'Server grading failed',
            });
        }

        if (!graded.qMapResolved) {
            return res.status(400).json({
                success: false,
                message: 'Could not resolve questions from database. Provide bankId or examId.',
            });
        }

        const {
            detailedResults: serverDetailed,
            score: serverScore,
            correctCount: right,
            wrongCount: wrong,
            unattemptedCount,
            markedReviewCorrect,
            markedReviewWrong,
            markedReviewSkipped,
            markedReviewTotal,
            sumPositiveAwarded: posMarks,
            sumNegativeApplied: negMarksDeducted,
            totalMarks: totalMaxMarks,
            totalQs,
            accuracy: finalAccuracy,
            percentage: pct,
            stdPosMark,
            stdNegMark,
        } = graded;

        const skipped = unattemptedCount + markedReviewSkipped;

        const mappedAnswers = serverDetailed.map((q, idx) => ({
            qNo: Number(detailedResults[idx]?.qNo ?? idx + 1),
            ...q,
            question: q.question || q.questionText || '',
            questionText: q.questionText || q.question || '',
        }));

        // ── R2 Upload (gzip, organised path) — lean DB when >10 questions ────────
        let r2Key        = null;
        let r2UploadUrl  = null;

        if (isCloudEnabled && r2 && mappedAnswers.length > HEAVY_REPORT_QUESTION_THRESHOLD) {
            const now        = date ? new Date(date) : new Date();
            const yearMonth  = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            r2Key = `results/${studentId}/${yearMonth}/${sessionId}.json.gz`;

            const payload = JSON.stringify({
                meta: {
                    sessionId,
                    title:              title || "Exam Result",
                    submittedAt:        now.toISOString(),
                    score:              Number(serverScore),
                    right,
                    wrong,
                    skipped,
                    total:              totalQs,
                    totalMarks:         totalMaxMarks,
                    marksPerQuestion:   Number(stdPosMark ?? marksPerQuestion ?? 4),
                    negativeMarks:      Number(stdNegMark ?? negativeMarks ?? 1),
                    timeTakenSeconds:   timeTakenSeconds || 0,
                    accuracy:           finalAccuracy,
                    percentage:         pct,
                    markForReview: {
                        correct: markedReviewCorrect,
                        wrong:   markedReviewWrong,
                        skipped: markedReviewSkipped,
                        total:   markedReviewTotal,
                    },
                    evaluateMarked: evaluateMarked !== false,
                    serverGraded: true,
                },
                detailedResults: mappedAnswers,
            });

            try {
                const compressed = await gzipAsync(Buffer.from(payload, 'utf-8'));
                await r2.send(new PutObjectCommand({
                    Bucket:          R2_BUCKET,
                    Key:             r2Key,
                    Body:            compressed,
                    ContentType:     "application/json",
                    ContentEncoding: "gzip",
                    Metadata: {
                        studentId,
                        sessionId,
                        title: (title || "Exam Result").substring(0, 128),
                    },
                }));
                r2UploadUrl = R2_PUBLIC_URL ? `${R2_PUBLIC_URL}/${r2Key}` : r2Key;
                console.log(`☁️ [saveLocalResult] Uploaded ${r2Key} (${(compressed.length / 1024).toFixed(1)} KB gzipped)`);
            } catch (uploadErr) {
                console.error("⚠️ [saveLocalResult] R2 upload failed — falling back to DB:", uploadErr.message);
                r2Key = null;
            }
        }

        // ── Persist Metadata to MongoDB ───────────────────────────────────────────
        const [localBankDoc, localExamDoc] = await Promise.all([
            bankId && mongoose.isValidObjectId(bankId)
                ? QuestionBank.findById(bankId).select('createdBy user creatorId creatorCode creatorBranding').lean()
                : Promise.resolve(null),
            examId && mongoose.isValidObjectId(examId)
                ? Exam.findById(examId).select('createdBy creatorId creatorCode creatorBranding').lean()
                : Promise.resolve(null),
        ]);
        const resolvedCreatorBranding = await resolveCreatorBrandingForBankOrExam({
            bankDoc: localBankDoc,
            examDoc: localExamDoc,
            creatorCode: req.body?.creatorCode || '',
            explicitBranding: req.body?.creatorBranding || null,
        });
        const localIntegrity = req.body?.integrity && typeof req.body.integrity === 'object' ? req.body.integrity : {};
        const localSignals = localIntegrity.signals && typeof localIntegrity.signals === 'object' ? localIntegrity.signals : {};

        const resultEntry = new Result({
            sessionId,
            studentId,
            bankId:          bankId || undefined,
            examTitle:       title  || "Exam Result",
            ...(resolvedCreatorBranding ? { creatorBranding: resolvedCreatorBranding } : {}),
            submittedAt:     date   ? new Date(date) : new Date(),
            timeTakenSeconds,
            meta: {
                examTitle:      title || "Exam Result",
                totalQuestions: totalQs,
                totalMarks:     totalMaxMarks,
                markingScheme: {
                    positive: Number(stdPosMark ?? marksPerQuestion ?? 4),
                    negative: Number(stdNegMark ?? negativeMarks ?? 1),
                },
                evaluateMarked: evaluateMarked !== false,
            },
            score: {
                total:      Number(serverScore),
                positive:   posMarks,
                negative:   negMarksDeducted,
                percentage: pct,
                accuracy:   finalAccuracy,
            },
            stats: { correct: right, wrong, skipped },
            fullReportUrl:       r2UploadUrl || null,
            isHeavyDataOnCloud:  !!r2UploadUrl,
            answers: r2UploadUrl ? [] : mappedAnswers,
            intelligence: {
                psychology: {
                    confidenceScore: finalAccuracy || 0,
                    panicIndex:      markedReviewCorrect,
                    guessRatio:      markedReviewWrong,
                },
                cognitive:  { staminaScore: 0 },
            },
            integrity: {
                status: localSignals.autoSubmitted
                    ? 'AUTO_SUBMITTED'
                    : Number(localSignals.violations || 0) >= 3
                      ? 'SUSPICIOUS'
                      : 'VERIFIED',
                score: 100,
                signals: localSignals,
            },
            markForReview: {
                correct: markedReviewCorrect,
                wrong:   markedReviewWrong,
                skipped: markedReviewSkipped,
                total:   markedReviewTotal,
            },
        });

        await resultEntry.save();
        console.log(`[EXAM-SUBMIT] Result Saved Successfully! ID: ${resultEntry._id} | Status: ${resultEntry.status}`);
        console.log("🚨 [BACKEND-DEBUG] Saved Result to DB (saveLocalResult)! ID:", resultEntry._id, "| Has detailed questions array?", !!(resultEntry.answers?.length) || !!(resultEntry.detailedResults?.length));

        invalidateResultsDashboard(studentId).catch(() => {});

        // ── Fire-and-forget prune (never blocks response) ────────────────────────
        pruneOldResults(studentId).catch(() => {});

        return res.json({
            success:   true,
            resultId:  resultEntry._id,
            reportUrl: r2UploadUrl || null,
            message:   "Result saved to cloud",
        });

    } catch (error) {
        console.error(`[RESULT-ERROR] Failure in ${req.path}: `, error);
        console.error("❌ [saveLocalResult] Fatal:", error.message);
        return res.status(500).json({ success: false, message: "Failed to sync result" });
    }
};

// ==================================================================================
// 📋 getPaginatedResults — Paginated result history for mobile app
// Called by:
//   GET /api/v1/spg/results?page=1&limit=15
//   GET /api/v1/student/results?page=1&limit=15
//
// Response shape: { data: Result[], hasMore: boolean, stats: { avgPercentage, bestScore } }
// Each Result:  { _id, examTitle, score, totalMarks, percentage, correct, wrong,
//                  skipped, timeTaken, createdAt, bankId, bankTitle }
// ==================================================================================
export const getPaginatedResults = async (req, res) => {
    try {
        const studentId = (req.user._id || req.user.id).toString();
        const page  = Math.max(1, parseInt(req.query.page)  || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 15));
        const skip  = (page - 1) * limit;

        const [rows, total] = await Promise.all([
            Result.find({ studentId })
                .sort({ submittedAt: -1 })
                .skip(skip)
                .limit(limit + 1)          // fetch one extra to determine hasMore
                .select("examTitle score.total score.percentage meta.totalMarks stats.correct stats.wrong stats.skipped timeTakenSeconds submittedAt bankId creatorBranding")
                .lean(),
            page === 1
                ? Result.countDocuments({ studentId })
                : Promise.resolve(null),   // skip expensive count on subsequent pages
        ]);

        const hasMore = rows.length > limit;
        const data = rows.slice(0, limit).map(r => ({
            _id:        r._id,
            examTitle:  r.examTitle || "Practice Exam",
            score:      r.score?.total      ?? 0,
            totalMarks: r.meta?.totalMarks  ?? 0,
            percentage: r.score?.percentage ?? 0,
            correct:    r.stats?.correct    ?? 0,
            wrong:      r.stats?.wrong      ?? 0,
            skipped:    r.stats?.skipped    ?? 0,
            timeTaken:  r.timeTakenSeconds  ?? 0,
            createdAt:  r.submittedAt,
            bankId:     r.bankId ?? null,
            creatorBranding: normalizeCreatorBranding(r.creatorBranding),
        }));

        // Aggregate stats only on first page (includes ALL results, not just this page)
        let stats = null;
        if (page === 1 && total > 0) {
            const agg = await Result.aggregate([
                { $match: { studentId } },
                { $group: {
                    _id:            null,
                    avgPercentage:  { $avg: "$score.percentage" },
                    bestScore:      { $max: "$score.total" },
                }},
            ]);
            if (agg.length > 0) {
                stats = {
                    avgPercentage: Math.round((agg[0].avgPercentage || 0) * 10) / 10,
                    bestScore:     agg[0].bestScore ?? 0,
                };
            }
        }

        res.json({ data, hasMore, stats, total: total ?? undefined });
    } catch (e) {
        console.error("❌ [getPaginatedResults]:", e.message);
        res.status(500).json({ error: "Failed to fetch results" });
    }
};

// 🔥 EXPORT EVERYTHING
export default {
    getPracticeQuestions,
    submitExam,
    submitResult,
    resetPracticeSession,
    createSelfMock,
    getResultById,
    getResultBySession,
    getResultReport,
    getStudentTrend,
    getStudentHistory,
    getLeaderboard,
    getSubjectWiseAnalysis,
    compareWithTopper,
    generateCertificate,
    deleteResult,
    deleteMyResult,
    deleteAllMyResults,
    saveLocalResult,
    getPaginatedResults,
};
