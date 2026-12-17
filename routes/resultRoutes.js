/**
 * ======================================================================================
 * 🛡️ AIPC ENTERPRISE RESULT ROUTER (v8.0 - TITAN EDITION)
 * ======================================================================================
 * 👤 Author        : Nasim Bhay
 * 🔒 Auth          : JWT Protected via 'protect' middleware
 * 🚦 Traffic       : Granular Rate Limiting (Submit vs Read vs Export)
 * ⛓️ Security      : Context Injection, Input Validation & Fraud Detection
 * 📊 Analytics     : Comparison, Trends, and Subject-wise Breakdown
 * ======================================================================================
 */

import express from "express";
import rateLimit from "express-rate-limit";
import crypto from "crypto";

// 🔥 CONTROLLER IMPORTS
import {
    submitResult,
    getResultBySession,
    getResultReport,
    getStudentTrend,
    getLeaderboard,
    getStudentHistory,
    getSubjectWiseAnalysis, 
    compareWithTopper,
    generateCertificate,
    deleteResult,
    deleteMyResult,
    deleteAllMyResults,
    deleteSelectedMyResults,
    saveLocalResult,
} from "../controllers/resultController.js";
import { getStudentDashboard } from "../controllers/dashboardController.js";

import { protect, adminPanel, requireAdminPermission } from "../middleware/authMiddleware.js";

const router = express.Router();

/* ==================================================================================
   🚦 1. ADVANCED SECURITY & RATE LIMITING
   ================================================================================== */

// 🛑 Strict limit for submissions (Prevent Spam/DDoS)
const submitLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 Minutes
    max: 10, // Max 10 submissions per IP
    message: { success: false, message: "⚠️ Too many submission attempts. Cool down." },
    standardHeaders: true,
    legacyHeaders: false,
    validate: { trustProxy: false },
});

// 📖 Relaxed limit for reading results/history
const readLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 Minute
    max: 200, 
    message: { success: false, message: "⚠️ Traffic limit exceeded." },
    validate: { trustProxy: false },
});

// 📄 Strict limit for generating PDF Certificates (Heavy Operation)
const exportLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 Hour
    max: 20, 
    message: { success: false, message: "⚠️ Certificate generation limit reached." },
    validate: { trustProxy: false },
});

/* ==================================================================================
   🕵️ 2. CONTEXT INJECTOR MIDDLEWARE (Logic Core)
   ================================================================================== */
const injectSecurityContext = (req, res, next) => {
    try {
        // A. Capture Audit Metadata
        req.body.clientIP = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
        req.body.userAgent = req.get('User-Agent') || "Unknown Device";
        req.body.submissionTime = new Date();

        // B. Bonus Mode Logic (Shubh Muhurat)
        req.body.isBonusMode = req.shubhMuhurat || false;

        // C. Identity Theft Protection
        // HACKER PROOF: Overwrite body.studentId with verified Token ID
        if (req.user && req.user._id) {
            req.body.studentId = req.user._id.toString();
            req.body.studentName = req.user.name || "AIPC Student";
        }

        // D. Session ID Fail-safe
        if (!req.body.sessionId) {
            req.body.sessionId = `SESS_${crypto.randomUUID()}`;
            // console.log(`✨ [AUTO-FIX] Generated Session ID: ${req.body.sessionId}`);
        }

        next();
    } catch (error) {
        console.error("❌ Context Injection Failed:", error);
        res.status(500).json({ success: false, message: "Internal Security Error" });
    }
};

/* ==================================================================================
   👮 3. INPUT VALIDATION & FRAUD DETECTION MIDDLEWARE
   ================================================================================== */
const validateSubmission = (req, res, next) => {
    const { answers, timeSpent } = req.body;

    // A. Basic Validation
    if (!answers || !Array.isArray(answers)) {
        return res.status(400).json({ success: false, message: "Invalid submission format: 'answers' array missing." });
    }

    if (answers.length === 0) {
        return res.status(400).json({ success: false, message: "Cannot submit empty exam." });
    }

    // B. Fraud Detection: Impossible Speed
    // If student answers 100 questions in 10 seconds, flag them.
    const minTimeThreshold = 5; // 5 seconds
    if (timeSpent < minTimeThreshold) {
        req.body.isFlagged = true;
        req.body.flagReason = "Impossible Speed (Bot Detected)";
        // We still accept it but mark it as flagged for manual review
        console.warn(`⚠️ FRAUD ALERT: User ${req.body.studentName} submitted in ${timeSpent}s`);
    }

    next();
};

/* ==================================================================================
   🚀 4. ROUTE DEFINITIONS
   ================================================================================== */

// ---------------------------------------------------------
// GROUP A: EXAM SUBMISSION (Core)
// ---------------------------------------------------------

// URL: POST /api/results/submit/:bankId
router.post(
    "/submit/:bankId",
    protect,                // 1. Check Auth
    submitLimiter,          // 2. Anti-DDoS
    validateSubmission,     // 3. Check Data Integrity
    injectSecurityContext,  // 4. Inject Logic & Security
    submitResult            // 5. Save to DB & Calculate Score
);

// ---------------------------------------------------------
// GROUP B: STUDENT ANALYTICS (Personal)
// ---------------------------------------------------------

// Get History (List of all exams taken)
// URL: GET /api/results/history/my-exams
router.get(
    "/history/my-exams",
    protect,
    readLimiter,
    getStudentHistory
);

// Get Trend (Graph data for performance over time)
// URL: GET /api/results/analytics/trend
router.get(
    "/analytics/trend",
    protect,
    readLimiter,
    getStudentTrend
);

// Get Subject-wise Weakness Analysis
// URL: GET /api/results/analytics/subject-strength
router.get(
    "/analytics/subject-strength",
    protect,
    readLimiter,
    getSubjectWiseAnalysis || ((req, res) => res.json({ msg: "Feature coming soon" }))
);

// Compare with Topper (Graph)
// URL: GET /api/results/analytics/compare/:sessionId
router.get(
    "/analytics/compare/:sessionId",
    protect,
    readLimiter,
    compareWithTopper || ((req, res) => res.json({ msg: "Feature coming soon" }))
);

// ---------------------------------------------------------
// GROUP C: PUBLIC & GAMIFICATION
// ---------------------------------------------------------

// Leaderboard (Publicly visible)
// URL: GET /api/results/leaderboard/:bankId
router.get(
    "/leaderboard/:bankId",
    readLimiter,
    getLeaderboard
);

// Generate Certificate (PDF Download)
// URL: GET /api/results/certificate/:sessionId
router.get(
    "/certificate/:sessionId",
    protect,
    exportLimiter, // Strict limit for PDF generation
    generateCertificate || ((req, res) => res.json({ msg: "Certificate Engine Loading..." }))
);

// ---------------------------------------------------------
// GROUP D: ADMIN OPERATIONS
// ---------------------------------------------------------

// Delete a suspicious result (Admin only)
// URL: DELETE /api/results/admin/:id
router.delete(
    "/admin/:id",
    protect,
    adminPanel,
    requireAdminPermission("analytics"),
    deleteResult || ((req, res) => res.status(403).json({ msg: "Admin Access Required" }))
);

// ---------------------------------------------------------
// GROUP D2: STUDENT SELF-DELETE OPERATIONS
// ⚠️ These MUST be above the dynamic /:id route
// ---------------------------------------------------------

// Student deletes ALL their own results
// URL: DELETE /api/results/my/all
router.delete(
    "/my/all",
    protect,
    submitLimiter,
    deleteAllMyResults
);

// Student deletes SELECTED results by IDs (bulk)
// URL: DELETE /api/results/my/selected
// Body: { ids: ["id1","id2",...] }
router.delete(
    "/my/selected",
    protect,
    submitLimiter,
    deleteSelectedMyResults
);

// Student deletes a single result (ownership-checked)
// URL: DELETE /api/results/my/:id
router.delete(
    "/my/:id",
    protect,
    submitLimiter,
    deleteMyResult
);

// ---------------------------------------------------------
// GROUP E: SYNC PRE-GRADED LOCAL RESULT
// ExamPage saves results locally with 'res_*' IDs and calls this endpoint
// to persist them so the dashboard can later fetch from the server too.
// ---------------------------------------------------------

// URL: POST /api/results/save
router.post(
    "/save",
    protect,
    submitLimiter,
    saveLocalResult
);

// ---------------------------------------------------------
// GROUP F: SINGLE RESULT FETCH (Dynamic Routes)
// ⚠️ Static sub-routes MUST come before the /:id catch-all
// ---------------------------------------------------------

// Dashboard summary (static route — prevents /:id from matching "dashboard")
// URL: GET /api/results/dashboard
router.get(
    "/dashboard",
    protect,
    readLimiter,
    getStudentDashboard
);

// Stream report JSON through the server (avoids CORS when client fetches R2 directly)
// URL: GET /api/results/:id/report
router.get(
    "/:id/report",
    protect,
    readLimiter,
    getResultReport
);

// Student deletes a single result (ownership-checked) — alias for mobile clients
// URL: DELETE /api/v1/results/:id
router.delete(
    "/:id",
    protect,
    submitLimiter,
    deleteMyResult
);

// URL: GET /api/results/:id  (supports ObjectIds, SESS_*, res_*, RES-* etc.)
router.get(
    "/:id",
    protect,
    readLimiter,
    getResultBySession
);

// Health Check
router.get("/", (req, res) => {
    res.status(200).json({ 
        status: "🟢 AIPC Result Engine Online",
        features: ["FraudDetection", "Analytics", "Leaderboard", "Certificates"]
    });
});

export default router;
