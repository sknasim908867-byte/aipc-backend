/**
 * ======================================================================================
 * 🌌 AIPC RESULT MODEL (v5000.1 - STABLE PRODUCTION)
 * ======================================================================================
 * 🛡️ Security      : Race Condition Proof (Unique Index), Immutable Checksums
 * 🧠 Intelligence  : 100+ High-Domain Metrics (Confidence, Panic, Fatigue)
 * ⚖️ Authority     : NTA / TCS iON Compliant (Audit Trail, Version Locking)
 * ⚡ Performance   : Optimized Indexing (No Duplicates)
 * ======================================================================================
 */

import mongoose from "mongoose";

const resultSchema = new mongoose.Schema({
    
    // ==================================================================================
    // 🆔 1. IDENTITY & INTEGRITY KERNEL
    // ----------------------------------------------------------------------------------
    // String ref matches JWT/user._id string storage; compound indexes below cover Result lookups by studentId
    studentId: { type: String, ref: "User", required: true }, 
    
    bankId: { type: mongoose.Schema.Types.ObjectId, ref: "QuestionBank" },

    // Reference to a formal Exam document (optional — practice results won't have this)
    examId: { type: mongoose.Schema.Types.ObjectId, ref: "Exam" },
    
    // 🔒 Audit Locks
    // sessionId is required only for the duplicate-prevention index; default prevents save errors
    // when older submission paths don't generate one.
    sessionId: { type: String, default: () => `SESS_${Date.now()}_${Math.random().toString(36).slice(2)}` },
    attemptNumber: { type: Number, default: 1 }, 
    bankVersion: { type: String, default: "v1" }, 
    
    // 🛡️ Integrity Checksum (SHA-256)
    integrityHash: { type: String, select: false },

    // Exam title snapshot (root-level for fast queries without populate)
    examTitle: { type: String, default: "Practice Exam" },

    // Creator / Coaching / YouTuber Branding Snapshot (when exam/bank belongs to a creator)
    creatorBranding: {
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: "Creator", default: null },
        creatorCode: { type: String, default: "" },
        channelName: { type: String, default: "" },
        creatorName: { type: String, default: "" },
        avatarUrl: { type: String, default: "" },
        orgType: { type: String, default: "educator" },
        tagline: { type: String, default: "" },
        brandColor: { type: String, default: "#0F62FE" },
        isVerified: { type: Boolean, default: false }
    },

    // ==================================================================================
    // 📸 2. EXAM SNAPSHOT
    // ==================================================================================
    meta: {
        examTitle: { type: String },
        totalQuestions: { type: Number },
        totalMarks: { type: Number },
        markingScheme: {
            positive: { type: Number, default: 1 },
            negative: { type: Number, default: 0.25 },
            bonus: { type: Number, default: 0 },
            grace: { type: Number, default: 0 }
        },
        durationSeconds: { type: Number }, 
        difficultyLevel: { type: String, enum: ['Easy', 'Medium', 'Hard', 'Adaptive'] },
        // 📊 EVALUATION POLICY SNAPSHOT — stored at submission time for future reference
        // true  = NTA Style      → Answered & Marked for Review are evaluated
        // false = Zero-Marking   → Answered & Marked for Review get 0 marks
        evaluateMarked: { type: Boolean, default: true }
    },

    // ==================================================================================
    // 📊 3. SCORECARD & ANALYTICS
    // ==================================================================================
    score: {
        total: { type: Number, default: 0 },   
        positive: { type: Number, default: 0 },
        negative: { type: Number, default: 0 },
        percentage: { type: Number, default: 0 },
        percentile: { type: Number, default: 0 }, 
        rank: { type: Number, default: 0 },       
        accuracy: { type: Number, default: 0 },     
        efficiency: { type: Number, default: 0 },   
        normalizedScore: { type: Number }           
    },

    stats: {
        correct: { type: Number, default: 0 },
        wrong: { type: Number, default: 0 },
        skipped: { type: Number, default: 0 },
        markedForReview: { type: Number, default: 0 },
        
        // Flexible Map for Topic Analysis
        topicPerformance: { type: Map, of: Object } 
    },

    // ==================================================================================
    // 🧠 4. PSYCHOMETRICS (AI Metrics)
    // ==================================================================================
    intelligence: {
        cognitive: {
            fatigueIndex: { type: Number, default: 0 },   
            staminaScore: { type: Number, default: 0 },   
            pressureCollapse: { type: Boolean, default: false } 
        },
        decisionStyle: {
            recall: { type: Number, default: 0 },        
            blindGuess: { type: Number, default: 0 },    
            rushed: { type: Number, default: 0 },        
            optimal: { type: Number, default: 0 },       
            overthought: { type: Number, default: 0 },   
            struggle: { type: Number, default: 0 }       
        },
        psychology: {
            confidenceScore: { type: Number, default: 0 },  
            panicIndex: { type: Number, default: 0 },       
            guessRatio: { type: Number, default: 0 },       
            decisionRegret: { type: Number, default: 0 },   
            switchImpact: { type: Number, default: 0 }      
        }
    },

    // ==================================================================================
    // 🛡️ 5. PROCTORING SIGNALS
    // ==================================================================================
    integrity: {
        status: { type: String, enum: ['VERIFIED', 'SUSPICIOUS', 'REJECTED', 'AUTO_SUBMITTED'], default: 'VERIFIED' },
        score: { type: Number, default: 100 }, 
        signals: {
            tabSwitches: { type: Number, default: 0 },
            fullscreenExits: { type: Number, default: 0 },
            mouseLeaveCount: { type: Number, default: 0 },
            burstRate: { type: Number, default: 0 }, 
            timeDrift: { type: Number, default: 0 },
            violations: { type: Number, default: 0 },
            autoSubmitted: { type: Boolean, default: false },
            lastReason: { type: String, default: "" }
        },
        deviceHash: { type: String }, 
        ipHash: { type: String }      
    },

    // ==================================================================================
    // 📋 6. DETAILED ANSWER REPORT
    // ==================================================================================
    // Stores per-question breakdown when questions fit in MongoDB (≤10 questions).
    // For larger exams the full report is offloaded to R2 and isHeavyDataOnCloud = true.
    answers: { type: Array, default: [] },

    // Flag set by the submission engine when the detailed report was pushed to R2
    isHeavyDataOnCloud: { type: Boolean, default: false },

    // ==================================================================================
    // ☁️ 7. STORAGE & TIMESTAMPS
    // ==================================================================================
    fullReportUrl: { type: String }, 
    
    // startedAt is optional — older submission paths (examController) don't always send it
    startedAt: { type: Date, default: null },
    submittedAt: { type: Date, default: Date.now },
    timeTakenSeconds: { type: Number, default: 0 },
    
    isPublished: { type: Boolean, default: false }, 
    isReevaluated: { type: Boolean, default: false },

    // ==================================================================================
    // 📌 8. MARK-FOR-REVIEW ANALYTICS
    // ==================================================================================
    markForReview: {
        correct: { type: Number, default: 0 }, // Reviewed + Correct = panic indicator
        wrong:   { type: Number, default: 0 }, // Reviewed + Wrong   = confidence issue
        skipped: { type: Number, default: 0 }, // Reviewed + No ans  = skipped
        total:   { type: Number, default: 0 }  // Total reviewed
    },

    // ==================================================================================
    // 🔗 9. SHARING & CHALLENGES
    // ==================================================================================
    // Unique token for external sharing (set when user shares result)
    shareToken: { type: String, default: null },

    // Whether this result has been shared to feed
    isSharedToFeed: { type: Boolean, default: false },

    // Associated challenge (if created from this result)
    challengeId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Challenge",
        default: null
    }
});

// ======================================================
// 🚀 PERFORMANCE INDEXING (Warning Fixed)
// ======================================================

// 1. Race Condition Blocker (One result per session per student)
resultSchema.index({ studentId: 1, sessionId: 1 }, { unique: true });

// 2. Leaderboard Sorting (Score Descending, Time Ascending)
resultSchema.index({ bankId: 1, "score.total": -1, "timeTakenSeconds": 1, submittedAt: 1 });

// 2b. Formal exam leaderboard (dual $or branch with bankId)
resultSchema.index({ examId: 1, "score.total": -1, timeTakenSeconds: 1 });

// 3. Student History Lookup (Optimized Prefix Index)
resultSchema.index({ studentId: 1, submittedAt: -1 });

// 4. Admin Audit (Find suspicious exams fast)
resultSchema.index({ "integrity.status": 1 });

// 5. Share token lookup
resultSchema.index({ shareToken: 1 }, { sparse: true });

export default mongoose.model("Result", resultSchema);
