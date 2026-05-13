/**
 * ======================================================================================
 * 🧠 TITAN PSYCHOLOGY ENGINE (v2026.FINAL)
 * ======================================================================================
 * * Purpose       : Tracks Behavior, Cognitive Load & Weakness (Non-Clinical)
 * * Architecture  : Global Singleton per Student (One Doc per User)
 * * Usage         : Dashboard Charts, AI Recommendations
 * ======================================================================================
 */

import mongoose from "mongoose";

const StudentAnalyticsSchema = new mongoose.Schema({
    // 🆔 IDENTITY
    studentId: { 
        type: mongoose.Schema.Types.ObjectId, 
        ref: 'User', 
        required: true, 
        unique: true, // One analytics doc per student
        index: true 
    },
    
    lastActive: { type: Date, default: Date.now },

    // ==================================================================================
    // 🧠 MODULE 1: COGNITIVE LOAD (Fatigue)
    // ==================================================================================
    cognitiveLoad: {
        fatigueIndex: { type: Number, default: 0, min: 0, max: 100 },
        peakAttentionWindow: { type: Number, default: 20 }, // Minutes
        sustainedSlowStreak: { type: Number, default: 0 },
        recoveryScore: { type: Number, default: 0 }
    },

    // ==================================================================================
    // 🎯 MODULE 2: DECISION MATRIX (Accuracy vs Speed)
    // ==================================================================================
    decisionMatrix: {
        masteryCount: { type: Number, default: 0 },       // Fast + Correct
        impulseErrorCount: { type: Number, default: 0 },  // Fast + Wrong (< 5s)
        hesitationCount: { type: Number, default: 0 },    // Slow + Correct (> 60s)
        struggleCount: { type: Number, default: 0 },      // Slow + Wrong
        confidenceBiasScore: { type: Number, default: 0 }
    },

    // ==================================================================================
    // 🦁 MODULE 3: BEHAVIOR STYLE
    // ==================================================================================
    behaviorStyle: {
        guessRatio: { type: Number, default: 0 },         // % of super fast answers
        strategicSkipRate: { type: Number, default: 0 },  // Skips hard questions?
        answerChangeCount: { type: Number, default: 0 }   // Re-checks
    },

    // ==================================================================================
    // 🔥 MODULE 4: MOTIVATION & STREAKS
    // ==================================================================================
    motivationProfile: {
        currentStreak: { type: Number, default: 0 },
        longestStreak: { type: Number, default: 0 },
        resilienceIndex: { type: Number, default: 50 }, // Base 50
        lastPracticeDate: { type: Date }
    },

    // ==================================================================================
    // 📊 MODULE 5: ACADEMIC STATS (The Smart Map)
    // ==================================================================================
    stats: {
        totalExams: { type: Number, default: 0 },
        totalQuestions: { type: Number, default: 0 },
        globalAccuracy: { type: Number, default: 0 },

        // 🗺️ Topic Performance Map
        // Key: "Algebra", Value: { correct: 10, total: 20... }
        topicMap: {
            type: Map,
            of: new mongoose.Schema({
                total: { type: Number, default: 0 },
                correct: { type: Number, default: 0 },
                avgSpeed: { type: Number, default: 0 },
                status: { type: String, enum: ['WEAK', 'AVERAGE', 'STRONG', 'MASTERED'], default: 'AVERAGE' }
            }, { _id: false })
        },

        // Fast Access Arrays for Frontend (Auto-synced via hook)
        strongTopics: [String],
        weakTopics: [String]
    },

    // ==================================================================================
    // 📉 MODULE 6: RECENT HISTORY (Capped)
    // ==================================================================================
    // ⚠️ RISK FIX: Capped at last 20 exams to prevent document explosion.
    // Full history stays in 'Result' collection.
    recentExams: [{
        resultId: { type: mongoose.Schema.Types.ObjectId, ref: "Result" },
        examTitle: String,
        score: Number,
        accuracy: Number,
        submittedAt: { type: Date, default: Date.now }
    }]

}, { timestamps: true });

// ======================================================
// 🪝 INTELLIGENT HOOKS & METHODS
// ======================================================

/**
 * 🔄 Auto-Sync Weak/Strong Lists
 * Runs before saving to ensure UI arrays match the Topic Map.
 */
StudentAnalyticsSchema.pre('save', function(next) {
    if (this.isModified('stats.topicMap')) {
        const strong = [];
        const weak = [];
        
        for (const [topic, data] of this.stats.topicMap) {
            if (data.status === 'MASTERED' || data.status === 'STRONG') strong.push(topic);
            if (data.status === 'WEAK') weak.push(topic);
        }
        
        this.stats.strongTopics = strong;
        this.stats.weakTopics = weak;
    }
    
    // 🛡️ Cap History Size
    if (this.recentExams.length > 20) {
        this.recentExams = this.recentExams.slice(-20); // Keep last 20 only
    }
    
    next();
});

/**
 * 🧠 Update Topic Data
 * Helper to update map safely.
 */
StudentAnalyticsSchema.methods.updateTopicStats = function(topic, isCorrect, timeTaken) {
    if (!this.stats.topicMap.has(topic)) {
        this.stats.topicMap.set(topic, { total: 0, correct: 0, avgSpeed: 0, status: 'AVERAGE' });
    }

    const data = this.stats.topicMap.get(topic);
    
    // Update Counts
    data.total += 1;
    if (isCorrect) data.correct += 1;
    
    // Update Moving Average Speed
    data.avgSpeed = ((data.avgSpeed * (data.total - 1)) + timeTaken) / data.total;

    // Determine Status
    const acc = (data.correct / data.total) * 100;
    if (data.total > 5) { // Only grade after 5 attempts
        if (acc >= 85) data.status = 'MASTERED';
        else if (acc >= 70) data.status = 'STRONG';
        else if (acc < 40) data.status = 'WEAK';
        else data.status = 'AVERAGE';
    }

    this.stats.topicMap.set(topic, data); // Mongoose Map requires set to trigger change tracking
};

const StudentAnalytics = mongoose.model("StudentAnalytics", StudentAnalyticsSchema);
export default StudentAnalytics;
