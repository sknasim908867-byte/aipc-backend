/**
 * ======================================================================================
 * 🧠 AIPC STUDENT PSYCHOLOGY MODEL (v1000.1 - FIXED)
 * ======================================================================================
 * 👤 Architect       : SK Nasim
 * 🛡️ Compliance      : NTA / Pearson VUE / ETS Standards
 * 🎯 Goal            : Ethical Behavioral Tracking (No Clinical Labeling)
 * --------------------------------------------------------------------------------------
 * ⚠️ DATA PRIVACY NOTICE:
 * This model stores 'derived behavioral patterns', not mental health diagnoses.
 * All metrics are objective (Time, Accuracy, Consistency).
 * ======================================================================================
 */

import mongoose from "mongoose";

const studentProgressSchema = new mongoose.Schema({

    // 🆔 IDENTITY & META
    // ----------------------------------------------------------------------------------
    // ✅ FIX: Removed 'index: true' to prevent duplicate warning.
    // 'unique: true' automatically creates the necessary index.
    studentId: { type: String, required: true, unique: true }, 
    
    studentName: { type: String, default: "Unknown Candidate" },
    joinedAt: { type: Date, default: Date.now },
    lastActive: { type: Date, default: Date.now },

    // ==================================================================================
    // 🧠 MODULE 1: COGNITIVE LOAD & FATIGUE INDICATORS (Objective Data)
    // ----------------------------------------------------------------------------------
    // Purpose: To understand when the student gets tired or mentally overloaded.
    // Calculation: Derived from time-spikes and accuracy drops in the last 25% of exams.
    // ==================================================================================
    cognitiveLoad: {

        // 📉 Fatigue Decay (Performance drop over time)
        // Compare: Accuracy in First 10 mins vs Last 10 mins
        fatigueIndex: { type: Number, default: 0 }, // 0 to 100 (Higher means gets tired fast)

        // ⏱️ Saturation Point
        // The minute-mark where accuracy typically drops below 50%
        peakAttentionWindow: { type: Number, default: 20 }, // e.g., "Student works best for 20 mins"

        // 🐢 Sustained Slow Streak
        // Count of consecutive questions where time > 2x average
        // Indicates: "Brain Fog" or "Stuck Loop"
        sustainedSlowStreak: { type: Number, default: 0 },

        // 🔄 Recovery Rate
        // If they get a wrong answer, do they get the next one right?
        // High = Resilient, Low = Spiraling
        recoveryScore: { type: Number, default: 0 }
    },

    // ==================================================================================
    // 🎯 MODULE 2: CONFIDENCE vs ACCURACY MATRIX (The "Power Quadrant")
    // ----------------------------------------------------------------------------------
    // Purpose: To detect Overconfidence vs Mastery vs Confusion.
    // Logic: Time Taken vs Correctness
    // ==================================================================================
    decisionMatrix: {

        // 🟢 ZONE A: MASTERY (Fast + Correct)
        // Response < 10s AND Correct
        masteryCount: { type: Number, default: 0 },

        // 🔴 ZONE B: OVERCONFIDENCE (Fast + Wrong)
        // Response < 5s AND Wrong (Impulsive)
        impulseErrorCount: { type: Number, default: 0 },

        // 🟡 ZONE C: UNDERCONFIDENCE (Slow + Correct)
        // Response > 90s AND Correct (Doubts self but knows answer)
        hesitationCount: { type: Number, default: 0 },

        // ⚫ ZONE D: CONFUSION (Slow + Wrong)
        // Response > 120s AND Wrong (Conceptual Gap)
        struggleCount: { type: Number, default: 0 },

        // 📊 Derived Metric: "Confidence Bias"
        // Ratio of (Impulse Errors) to (Total Errors)
        // Helps nudge: "Slow down, read carefully"
        confidenceBiasScore: { type: Number, default: 0 }
    },

    // ==================================================================================
    // 🦁 MODULE 3: RISK APPETITE & BEHAVIOR STYLE
    // ----------------------------------------------------------------------------------
    // Purpose: To understand if the student is a "Guesser" or "Perfectionist".
    // ==================================================================================
    behaviorStyle: {

        // 🎲 Guessing Tendency
        // Percentage of answers given in < 3 seconds
        guessRatio: { type: Number, default: 0 },

        // 🛑 Skip Tendency
        // Do they skip hard questions or waste time on them?
        // High skip on hard questions = Smart Strategy
        strategicSkipRate: { type: Number, default: 0 },

        // ⚖️ Option Elimination Usage (If tracked)
        // Did they strike out options before answering?
        eliminationUsageCount: { type: Number, default: 0 },

        // 🔄 Re-check Behavior
        // How often they change answers before submitting
        // High = Self-doubt / Thoroughness
        answerChangeCount: { type: Number, default: 0 }
    },

    // ==================================================================================
    // 🔥 MODULE 4: MOTIVATION & RESILIENCE ENGINE (Safe Nudging)
    // ----------------------------------------------------------------------------------
    // Purpose: To power the gamification system without manipulation.
    // ==================================================================================
    motivationProfile: {

        // 🔥 Consistency Streak
        // Days active in a row
        currentStreak: { type: Number, default: 0 },
        longestStreak: { type: Number, default: 0 },

        // 🦸 Comeback Score
        // Improvement % after a failed exam (< 40% score)
        // Used to display: "You bounce back stronger!"
        resilienceIndex: { type: Number, default: 0 },

        // 📅 Discipline Score
        // Variance in practice time (Do they practice at same time daily?)
        disciplineFactor: { type: Number, default: 0 }
    },

    // ==================================================================================
    // 📊 MODULE 5: ACADEMIC STATS (Standard Metrics)
    // ----------------------------------------------------------------------------------
    // Standard performance tracking per subject/topic.
    // ==================================================================================
    stats: {
        totalExamsGiven: { type: Number, default: 0 },
        totalQuestionsAttempted: { type: Number, default: 0 },
        totalScore: { type: Number, default: 0 },

        // Global Accuracy
        globalAccuracy: { type: Number, default: 0 }, // Running average

        // 🧠 Topic-Wise Breakdown (Smart Map)
        // Format: { "Algebra": { correct: 10, total: 15, avgSpeed: 45 }, "History": ... }
        topicPerformance: {
            type: Map,
            of: new mongoose.Schema({
                total: { type: Number, default: 0 },
                correct: { type: Number, default: 0 },
                avgSpeed: { type: Number, default: 0 }, // seconds
                lastAttempt: { type: Date, default: Date.now },
                status: { type: String, enum: ['WEAK', 'AVERAGE', 'STRONG', 'MASTERED'], default: 'AVERAGE' }
            }, { _id: false })
        },

        // Fast Access Lists for UI
        strongTopics: [{ type: String }], // > 80% accuracy
        weakTopics: [{ type: String }],   // < 40% accuracy
        slowTopics: [{ type: String }]    // Accuracy is fine, but speed is low
    },

    // ==================================================================================
    // 📈 MODULE 6: TREND HISTORY (Graph Data)
    // ----------------------------------------------------------------------------------
    // Lightweight history for rendering "Progress Over Time" charts.
    // ==================================================================================
    examHistory: [{
        resultId: { type: mongoose.Schema.Types.ObjectId, ref: "Result" },
        examTitle: { type: String },
        bankId: { type: mongoose.Schema.Types.ObjectId, ref: "QuestionBank" },

        // Snapshot Stats
        score: { type: Number },
        totalMarks: { type: Number },
        accuracy: { type: Number },
        timeTaken: { type: Number }, // seconds

        // Snapshot Behavior (For that specific day)
        fatigueLevel: { type: String, enum: ['LOW', 'MODERATE', 'HIGH'] },

        submittedAt: { type: Date, default: Date.now }
    }]
});

// ======================================================
// 🚀 INDEXING STRATEGY (Performance Optimization)
// ======================================================

// 1. Fast User Lookup
// ✅ FIX: Removed explicit index to avoid duplicate warning (covered by unique: true)
// studentProgressSchema.index({ studentId: 1 }); 

// 2. Leaderboard Sorting (Score & Accuracy)
studentProgressSchema.index({ "stats.totalScore": -1, "stats.globalAccuracy": -1 });

// 3. Weakness Analysis (Find students weak in Algebra)
studentProgressSchema.index({ "stats.weakTopics": 1 });

// 4. Activity Tracking (Find inactive students)
studentProgressSchema.index({ lastActive: 1 });


// ======================================================
// 🛠️ HELPER METHODS (Business Logic Layer)
// ======================================================

/**
 * 🧠 Method: Update Topic Mastery
 * Automatically categorizes a topic based on accuracy.
 */
studentProgressSchema.methods.updateTopicStatus = function(topic) {
    if (!this.stats.topicPerformance.has(topic)) return;

    const data = this.stats.topicPerformance.get(topic);
    // ✅ FIX: Divide by zero protection
    const total = data.total > 0 ? data.total : 1; 
    const acc = (data.correct / total) * 100;

    if (acc >= 85) data.status = 'MASTERED';
    else if (acc >= 70) data.status = 'STRONG';
    else if (acc >= 40) data.status = 'AVERAGE';
    else data.status = 'WEAK';

    // Sync lists
    this.refreshTopicLists();
};

/**
 * 🔄 Method: Refresh Lists
 * Updates the simple string arrays for fast UI rendering.
 */
studentProgressSchema.methods.refreshTopicLists = function() {
    this.stats.strongTopics = [];
    this.stats.weakTopics = [];

    for (const [topic, data] of this.stats.topicPerformance) {
        if (data.status === 'STRONG' || data.status === 'MASTERED') {
            this.stats.strongTopics.push(topic);
        } else if (data.status === 'WEAK') {
            this.stats.weakTopics.push(topic);
        }
    }
};

/**
 * ⚡ Method: Calculate Resilience
 * Updates the "Comeback Score" based on recent exams.
 */
studentProgressSchema.methods.updateResilience = function(lastScorePct, currentScorePct) {
    // If previous exam was bad (<40%) and current is good (>70%)
    if (lastScorePct < 40 && currentScorePct > 70) {
        this.motivationProfile.resilienceIndex += 10; // Gamification points
    }
};

// Keep the psychology / trend profile on its own model so it never collides
// with the per-bank practice history buckets stored in `models/StudentProgress.js`.
export default mongoose.models.StudentBehaviorProfile
    || mongoose.model("StudentBehaviorProfile", studentProgressSchema);
