/**
 * ======================================================================================
 * ☢️ TITAN UNIFIED ENGINE - CLOUD FIRST EDITION (v9500.ADMIN-READY)
 * ======================================================================================
 * * Author          : Nasim Bhay (System Architect)
 * * Strategy        : MongoDB (Index) + R2 Cloud (Data Warehouse)
 * * Admin Ready     : All detailed reports are archived in R2 for Admin Panel
 * ======================================================================================
 */

import redis from "../config/redis.js";
import QuestionBank from "../models/QuestionBank.js";
import PracticeProgress from "../models/StudentProgress.js";
import StudentBehaviorProfile from "../models/studentProgressModel.js";
import StudentAnalytics from "../models/StudentAnalytics.js";
import Exam from "../models/Exam.js";
import Result from "../models/resultModel.js";
import mongoose from "mongoose";
import crypto from "crypto";
import { performance } from 'perf_hooks';
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

// ============================================================================
// ⚙️ SYSTEM CONFIGURATION
// ============================================================================

const R2_BUCKET = process.env.R2_BUCKET_NAME || "aipc-results";
const R2_PUBLIC_URL = process.env.R2_PUBLIC_URL;
const INTEGRITY_SECRET = process.env.INTEGRITY_SECRET || "titan_secret_hash_v9";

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
// 🛠️ INTERNAL UTILITIES
// ============================================================================

const checkMemory = () => {
    const used = process.memoryUsage().rss / 1024 / 1024;
    if (used > 850) console.warn(`⚠️ [TITAN MEMORY] High Usage: ${used.toFixed(2)} MB`);
    if (used > 950) {
        if (global.gc) global.gc();
        throw new Error("Server Busy. Please wait 30s.");
    }
};

const shuffleArray = (array) => {
    if (!array || !Array.isArray(array)) return [];
    const newArr = [...array];
    for (let i = newArr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [newArr[i], newArr[j]] = [newArr[j], newArr[i]];
    }
    return newArr;
};

const flattenQuestions = (bank) => {
    if (!bank) return [];
    let questions = [];
    if (Array.isArray(bank.questions)) questions = [...bank.questions];
    if (Array.isArray(bank.sections)) {
        bank.sections.forEach(sec => {
            if (sec.questions) {
                const secQs = sec.questions.map(q => ({ ...q, sectionName: sec.name }));
                questions = [...questions, ...secQs];
            }
        });
    }
    return questions;
};

const generateIntegrityHash = (payload) => {
    try {
        const dataString = JSON.stringify({
            sid: payload.sessionId,
            uid: payload.studentId,
            score: payload.totalMarks,
            time: payload.submissionTime
        });
        return crypto.createHmac('sha256', INTEGRITY_SECRET).update(dataString).digest('hex');
    } catch (e) { return "hash_error"; }
};

const getCognitiveBucket = (timeSpent, difficulty = 'Medium', isCorrect) => {
    const t = { 'Easy': 15, 'Medium': 30, 'Hard': 60 }[difficulty] || 30;
    if (timeSpent < 2) return isCorrect ? 'recall' : 'blind_guess';
    if (timeSpent < t) return 'optimal';
    return 'overthought';
};

const calculateRankPercentile = async (bankId, score) => {
    try {
        const totalAttempts = await Result.countDocuments({ bankId });
        if (totalAttempts < 5) return 99.9;
        const beaten = await Result.countDocuments({ bankId, "score.total": { $lt: score } });
        return ((beaten / totalAttempts) * 100).toFixed(1);
    } catch (e) { return 0; }
};

const updateAnalyticsProfile = async (studentId, examDetails, answers, finalResult) => {
    try {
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
    } catch (e) { console.error("⚠️ Analytics Error:", e.message); }
};

// ============================================================================
// 🟢 MODULE 1: PRACTICE & MOCK
// ============================================================================

export const getPracticeQuestions = async (req, res) => {
    // ... (Same as before - keeping existing logic)
    const { id } = req.params;
    const { studentId, count = 10 } = req.body;
    try {
        const query = mongoose.isValidObjectId(id) ? { _id: id } : { slug: id };
        const bank = await QuestionBank.findOne(query).select("questions sections title").lean();
        if (!bank) return res.status(404).json({ error: "Bank Not Found" });

        const allQuestions = flattenQuestions(bank);
        const seenIds = await PracticeProgress.getAllSeenIds(studentId, bank._id);
        const seenSet = new Set(seenIds.map(String));
        const unseen = allQuestions.filter(q => !seenSet.has(String(q._id)));

        if (unseen.length === 0) return res.json({ success: true, finished: true, message: "All practiced!" });

        const selected = shuffleArray(unseen).slice(0, Math.min(count, 50));
        const responseQuestions = selected.map(q => ({
            _id: q._id, text: q.text, image: q.image, marks: q.marks, 
            options: shuffleArray(q.options || []).map(o => ({ id: o.id, text: o.text, image: o.image }))
        }));

        await PracticeProgress.markAsSeen(studentId, bank._id, selected.map(q => q._id));
        res.json({ success: true, title: bank.title, questions: responseQuestions });
    } catch (e) { res.status(500).json({ error: "Server Error" }); }
};

// ============================================================================
// 🔴 MODULE 3: SUBMIT EXAM (ADMIN & CLOUD READY)
// ============================================================================

export const submitExam = async (req, res) => {
    const startHrTime = process.hrtime();
    let r2UploadUrl = null;

    try {
        checkMemory(); 

        const { examId, answers, bankId, timeTakenSeconds } = req.body;
        const studentId = req.user._id.toString();
        const sessionId = req.body.sessionId || `RES-${crypto.randomUUID()}`;

        // 1. Fetch Source
        let source, allQs = [], examTitle = "Exam";
        if (examId && !bankId) {
            source = await Exam.findById(examId).populate('questions').lean();
            allQs = source?.questions || [];
            examTitle = source?.title;
        } else {
            source = await QuestionBank.findById(bankId || examId).select('+questions +sections +questions.options.isCorrect +sections.questions.options.isCorrect +config +questions.solution +sections.questions.solution').lean();
            allQs = flattenQuestions(source);
            examTitle = source?.title;
        }

        if (!allQs.length) return res.status(404).json({ error: "Questions Not Found" });

        const positiveMarksFor = (q) =>
            q.marks !== undefined
                ? Number(q.marks)
                : (q.positiveMarks !== undefined ? Number(q.positiveMarks) : 4);
        const negativeMarksFor = (q) =>
            q.negativeMarks !== undefined
                ? Number(q.negativeMarks)
                : (q.negative !== undefined ? Number(q.negative) : 1);

        // 2. Grading
        const qMap = new Map();
        allQs.forEach(q => {
            let correctId = q.correctOption;
            let correctText = "Hidden";
            if (q.options) {
                const opt = q.options.find(o => o.isCorrect === true);
                if (opt) { correctId = String(opt._id || opt.id); correctText = opt.text; }
            }
            if (correctId) qMap.set(String(q._id), { ...q, correct: correctId, correctText });
        });

        let stats = { correct: 0, wrong: 0, skipped: 0, score: 0 };
        const detailedReport = answers.map(ans => {
            const masterQ = qMap.get(ans.questionId);
            const time = ans.timeTaken || 1;
            
            const res = {
                questionId: ans.questionId,
                questionText: masterQ?.text || "Unknown",
                selectedOptionId: ans.selectedOptionId,
                selectedText: ans.selectedText || "-",
                correctText: masterQ?.correctText,
                solution: masterQ?.solution?.text || masterQ?.solution || "",
                timeTaken: time,
                isCorrect: false,
                section: masterQ?.sectionName || "General"
            };

            if (masterQ && ans.selectedOptionId) {
                if (String(ans.selectedOptionId) === String(masterQ.correct)) {
                    stats.correct++;
                    stats.score += positiveMarksFor(masterQ);
                    res.isCorrect = true;
                } else {
                    stats.wrong++;
                    stats.score -= negativeMarksFor(masterQ);
                }
            } else {
                stats.skipped++;
            }
            return res;
        });

        const totalMarks = allQs.reduce((sum, q) => sum + positiveMarksFor(q), 0); 
        const accuracy = ((stats.correct / (stats.correct + stats.wrong)) * 100).toFixed(1) || 0;

        // 🔥 3. CLOUD UPLOAD (ADMIN DATA WAREHOUSE)
        // আমরা সব সময় R2 তে ডাটা পাঠাব, যাতে অ্যাডমিন প্যানেল ফাস্ট হয়।
        if (isCloudEnabled) {
            const r2Key = `admin_archive/${studentId}/${sessionId}_${Date.now()}.json`;
            
            // Full Admin Report Payload
            const adminData = {
                sessionId,
                studentId,
                examTitle,
                stats,
                submittedAt: new Date(),
                userAgent: req.headers['user-agent'],
                detailedReport // Full 5MB+ JSON
            };

            await r2.send(new PutObjectCommand({
                Bucket: R2_BUCKET,
                Key: r2Key,
                Body: JSON.stringify(adminData),
                ContentType: "application/json"
            }));

            r2UploadUrl = `${R2_PUBLIC_URL}/${r2Key}`;
            console.log(`☁️ [TITAN CLOUD] Archived to: ${r2Key}`);
        }

        // 4. Save to MongoDB (Lightweight Index for Admin Table)
        const resultEntry = await Result.create({
            sessionId,
            studentId,
            bankId: source._id,
            examTitle,
            score: {
                total: stats.score,
                accuracy,
                percentage: totalMarks > 0
                    ? parseFloat(((stats.score / totalMarks) * 100).toFixed(1))
                    : 0,
            },
            stats,
            timeTakenSeconds: timeTakenSeconds || 0,
            submittedAt: new Date(),
            fullReportUrl: r2UploadUrl, // Link to R2
            isHeavyDataOnCloud: !!r2UploadUrl,
            answers: r2UploadUrl ? [] : detailedReport // DB খালি রাখি যদি ক্লাউডে থাকে
        });

        updateAnalyticsProfile(studentId, { title: examTitle }, detailedReport, resultEntry);

        res.json({
            success: true,
            resultId: resultEntry._id,
            score: stats.score,
            redirect: `/spg/result/${resultEntry._id}`
        });

    } catch (e) {
        console.error("Submit Error:", e);
        res.status(500).json({ error: "Processing Failed" });
    }
};

// ============================================================================
// 📊 MODULE 5: RESULT FETCH (SMART CLOUD RETRIEVAL)
// ============================================================================

export const getResultById = async (req, res) => {
    try {
        const { id } = req.params;
        const query = mongoose.isValidObjectId(id) ? { _id: id } : { sessionId: id };

        const result = await Result.findOne(query).populate("bankId", "title totalMarks").lean();
        if (!result) return res.status(404).json({ success: false, message: "Not Found" });

        // Cloud URL Signing (If Private) or Direct Access
        let signedUrl = result.fullReportUrl;
        if (signedUrl && isCloudEnabled && !signedUrl.includes("pub")) {
             // Logic for signing if bucket is private
        }

        let detailedResults = result.answers;
        // If data is in cloud, Frontend will fetch it using URL. 
        // We just ensure URL is passed.

        res.json({ 
            success: true, 
            result: {
                ...result,
                fullReportUrl: signedUrl,
                detailedResults: detailedResults.length ? detailedResults : null, // If null, frontend fetches cloud
                meta: {
                    examTitle: result.examTitle,
                    totalQuestions: result.stats.correct + result.stats.wrong + result.stats.skipped
                }
            } 
        });
    } catch (e) { res.status(500).json({ error: "Server Error" }); }
};

export const getLatestResult = async (req, res) => {
    try {
        const studentId = req.user._id;
        const latest = await Result.findOne({ studentId }).sort({ submittedAt: -1 }).lean();
        if (!latest) return res.status(404).json({ message: "No exams found" });
        
        // Reuse logic
        req.params.id = latest._id;
        return getResultById(req, res);
    } catch (e) { res.status(500).json({ error: "Error" }); }
};

export const getStudentTrend = async (req, res) => {
    try {
        const history = await Result.find({ studentId: req.params.studentId })
            .sort({ submittedAt: 1 }).limit(20)
            .select("score.total score.accuracy examTitle submittedAt")
            .lean();
        res.json({ success: true, profile: { history } });
    } catch (e) { res.status(500).json({ error: "Trend Error" }); }
};

// 🔥 EXPORT
export default {
    getPracticeQuestions,
    submitExam,
    getResultById,
    getLatestResult,
    getStudentTrend,
    // Add other module exports...
};
