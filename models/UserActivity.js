/**
 * ======================================================================================
 * 🕵️ USER ACTIVITY & AUDIT LOG MODEL (Titan Edition v4.0 - STABLE)
 * ======================================================================================
 * 🏗️ ARCHITECT: AIPC Enterprise Systems
 * 🎯 PURPOSE: Centralized Logging, Fraud Detection, Exam Proctoring, and Analytics.
 * ⚡ PERFORMANCE: Sharded-ready, TTL-optimized, Aggregation-heavy.
 * * 🐛 FIXED: Removed Duplicate Schema Index on 'createdAt'
 * ======================================================================================
 */

import mongoose from "mongoose";

// ======================================================
// 1. 📝 SCHEMA DEFINITION
// ======================================================
const UserActivitySchema = new mongoose.Schema({
  // 🔗 IDENTITY LINKING
  userId: { 
    type: mongoose.Schema.Types.ObjectId, 
    ref: "User", 
    required: [true, "User ID is mandatory for audit logs"],
    index: true 
  },
  
  // 🏷️ EVENT CLASSIFICATION
  type: {
    type: String,
    required: true,
    enum: [
      "AUTH",            // Login, Logout, 2FA, Reset Password
      "EXAM_LIFECYCLE",  // Start Exam, Submit Exam, Auto-Submit
      "EXAM_EVENT",      // Question View, Answer Save, Mark for Review
      "PROCTORING",      // ⚠️ Tab Switch, Blur, Face Loss, Multiple Faces, Voice
      "NAVIGATION",      // Dashboard Visit, Profile View, Leaderboard
      "SYSTEM",          // API Errors, Crashes, Latency spikes
      "SECURITY",        // Suspicious IP, Brute Force Block, Token Reuse
      "MISTAKE_VAULT",   // Question Save, Notes Update
      "PAYMENT"          // Subscription Buy, Wallet Recharge
    ]
  },

  action: { 
    type: String, 
    required: true,
    trim: true,
    uppercase: true,
    index: true
    // e.g., "LOGIN_SUCCESS", "TAB_SWITCH_DETECTED", "QUESTION_ATTEMPTED"
  },

  // 🌡️ RISK ASSESSMENT (AI/Rule Engine Input)
  severity: {
    type: String,
    enum: ["INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL"],
    default: "INFO",
    index: true 
  },

  riskScore: { 
    type: Number, 
    default: 0, 
    min: 0, 
    max: 100,
    index: true
    // 0-20: Safe, 21-50: Watch, 51-80: Suspicious, 81+: Fraud
  },

  // 🛡️ SECURITY CONTEXT
  security: {
    sessionId: { type: String, index: true }, // Links exam sessions
    ip: { type: String, default: "0.0.0.0" },
    fingerprint: { type: String, index: true }, // Device Hash
    isProxy: { type: Boolean, default: false },
    isTor: { type: Boolean, default: false },
    vpnDetected: { type: Boolean, default: false }
  },

  // 🌍 GEO-LOCATION INTELLIGENCE
  geo: {
    country: { type: String, default: "Unknown" },
    city: { type: String, default: "Unknown" },
    region: { type: String, default: "Unknown" },
    lat: Number,
    lon: Number,
    isp: String,
    timezone: String
  },

  // 📱 DEVICE TELEMETRY
  device: {
    userAgent: String,
    browser: String,
    browserVersion: String,
    os: String,
    osVersion: String,
    type: { type: String, enum: ["Mobile", "Desktop", "Tablet", "Bot", "Unknown"], default: "Unknown" },
    isBot: { type: Boolean, default: false },
    screenResolution: String, // "1920x1080"
    windowSize: String,       // "1920x1000" (Checking full screen status)
    batteryLevel: Number,     // 0-100 (If available)
    isCharging: Boolean
  },

  // 📦 FLEXIBLE PAYLOAD (Exam/Proctor Data)
  meta: {
    examId: { type: mongoose.Schema.Types.ObjectId, ref: "QuestionBank", index: true }, 
    questionId: { type: String, index: true },    
    attemptId: { type: String, index: true },     // Unique Exam Attempt ID
    
    // Proctoring specific
    tabSwitchCount: Number,
    blurDuration: Number, // Seconds
    faceCount: Number,
    
    // System specific
    latency: Number, // API Response time in ms
    path: String,    // URL Path
    method: String,  // GET/POST
    
    // Custom Details
    description: String,
    oldValue: mongoose.Schema.Types.Mixed,
    newValue: mongoose.Schema.Types.Mixed,
    details: mongoose.Schema.Types.Mixed
  },

  // 🕒 TIMESTAMPS
  // ⚠️ FIX: 'createdAt' removed from here. 'timestamps: true' below handles it.
  // This prevents the "Duplicate schema index" warning.
  expiresAt: { type: Date, index: true } // Custom TTL override if needed
}, {
  timestamps: true, // ✅ Manages createdAt and updatedAt automatically
  versionKey: false,
  autoIndex: process.env.NODE_ENV !== 'production' // Disable auto-index in prod for speed
});

// ======================================================
// 2. 🚀 ADVANCED INDEXING STRATEGY
// ======================================================

// ✅ A. TTL Index (Auto-delete logs after 90 days)
// Data Retention Policy: 90 Days
// Note: This is the ONLY index on createdAt now, so no duplicates.
UserActivitySchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 });

// ✅ B. Student Kundali Index (Core Feature)
// Query: Find all events for User X in Session Y, sorted by time.
UserActivitySchema.index({ userId: 1, "security.sessionId": 1, createdAt: -1 });

// ✅ C. Fraud Detection Index
// Query: Find all HIGH/CRITICAL events for a specific Exam Attempt
UserActivitySchema.index({ "meta.attemptId": 1, severity: 1 });

// ✅ D. IP Correlation Index
// Query: Detect multiple users on same IP (Exam Hall Cheating)
UserActivitySchema.index({ "security.ip": 1, createdAt: -1 });

// ✅ E. Question Analytics Index
// Query: How many times a question was viewed vs answered
UserActivitySchema.index({ "meta.questionId": 1, action: 1 });

// ======================================================
// 3. 🛡️ MIDDLEWARE (AUTOMATION)
// ======================================================

// 🔒 Pre-Save: Auto Risk Calculation based on Severity
UserActivitySchema.pre("save", function (next) {
  // If riskScore is not manually set, calculate it based on severity
  if (this.isModified("severity") && this.riskScore === 0) {
    switch (this.severity) {
      case "CRITICAL": this.riskScore = 90; break;
      case "HIGH": this.riskScore = 70; break;
      case "MEDIUM": this.riskScore = 40; break;
      case "LOW": this.riskScore = 10; break;
      default: this.riskScore = 0;
    }
  }

  // Ensure Geo defaults
  if (!this.geo) this.geo = {};
  if (!this.geo.country) this.geo.country = "Unknown";

  next();
});

// ======================================================
// 4. 🧠 STATIC ANALYTICS METHODS (Business Logic)
// ======================================================

/**
 * 🔮 STUDENT KUNDALI GENERATOR
 * Fetches a complete timeline of a user's activity for a specific exam attempt.
 * @param {string} userId 
 * @param {string} attemptId 
 */
UserActivitySchema.statics.getStudentKundali = async function (userId, attemptId) {
  return await this.aggregate([
    { 
      $match: { 
        userId: new mongoose.Types.ObjectId(userId),
        "meta.attemptId": attemptId 
      } 
    },
    { $sort: { createdAt: 1 } }, // Chronological order
    {
      $project: {
        time: "$createdAt",
        action: 1,
        severity: 1,
        message: "$meta.description",
        risk: "$riskScore",
        metadata: "$meta"
      }
    }
  ]);
};

/**
 * 🕵️ CHEAT PROBABILITY CALCULATOR
 * Analyzes logs to determine if a user is likely cheating.
 * Returns a score from 0-100.
 */
UserActivitySchema.statics.calculateCheatScore = async function (attemptId) {
  const result = await this.aggregate([
    { $match: { "meta.attemptId": attemptId } },
    {
      $group: {
        _id: null,
        totalEvents: { $sum: 1 },
        tabSwitches: { 
          $sum: { $cond: [{ $eq: ["$action", "TAB_SWITCH"] }, 1, 0] } 
        },
        criticalErrors: { 
          $sum: { $cond: [{ $eq: ["$severity", "CRITICAL"] }, 1, 0] } 
        },
        highRiskEvents: {
          $sum: { $cond: [{ $eq: ["$severity", "HIGH"] }, 1, 0] }
        },
        avgRiskScore: { $avg: "$riskScore" }
      }
    }
  ]);

  if (!result.length) return 0;

  const stats = result[0];
  let score = 0;

  // Weighted Scoring Logic
  score += stats.tabSwitches * 5;       // Each tab switch = 5 points
  score += stats.criticalErrors * 20;   // Critical error = 20 points
  score += stats.highRiskEvents * 10;   // High risk = 10 points
  score += stats.avgRiskScore * 0.5;    // Base risk

  return Math.min(score, 100); // Cap at 100%
};

/**
 * 📊 DAILY SYSTEM HEALTH CHECK
 * Returns counts of errors and warnings for Admin Dashboard.
 */
UserActivitySchema.statics.getSystemHealth = async function () {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);

  return await this.aggregate([
    { 
      $match: { 
        createdAt: { $gte: startOfDay },
        type: "SYSTEM"
      } 
    },
    {
      $group: {
        _id: "$severity",
        count: { $sum: 1 }
      }
    }
  ]);
};

/**
 * 🌍 IP COLLISION DETECTOR
 * Finds if multiple users are taking exams from the same IP (Potential Lab Cheating).
 */
UserActivitySchema.statics.detectIpCollisions = async function (examId) {
  return await this.aggregate([
    { 
      $match: { 
        "meta.examId": new mongoose.Types.ObjectId(examId),
        type: "EXAM_LIFECYCLE",
        action: "EXAM_STARTED"
      } 
    },
    {
      $group: {
        _id: "$security.ip",
        users: { $addToSet: "$userId" },
        count: { $sum: 1 }
      }
    },
    { 
      $match: { count: { $gt: 2 } } // Alert if more than 2 users on same IP
    },
    { $sort: { count: -1 } }
  ]);
};

// ======================================================
// 5. 🛠️ HELPER METHODS (Quick Logging)
// ======================================================

/**
 * ⚡ QUICK LOGGER
 * Use this in controllers for one-line logging.
 */
UserActivitySchema.statics.quickLog = async function (userId, action, meta = {}, severity = "INFO") {
  try {
    // Non-blocking write (Fire & Forget)
    this.create({
      userId,
      type: "SYSTEM",
      action,
      severity,
      meta,
      security: {
        ip: "Internal",
        sessionId: "SYSTEM_AUTO"
      }
    }).catch(err => console.error("⚠️ Log Write Failed:", err.message));
  } catch (e) {
    // Silent fail to not disrupt main flow
  }
};

/**
 * 🚨 SECURITY ALERT
 * Logs a high-priority security event.
 */
UserActivitySchema.statics.securityAlert = async function (userId, action, req, details) {
  try {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const ua = req.get('User-Agent');

    return await this.create({
      userId,
      type: "SECURITY",
      action,
      severity: "CRITICAL",
      riskScore: 90,
      security: { ip, fingerprint: "UNKNOWN_ALERT" },
      device: { userAgent: ua, type: "Unknown" },
      meta: { description: "Automated Security Flag", details }
    });
  } catch (e) {
    console.error("❌ Security Log Failed:", e);
  }
};

// ======================================================
// 6. 🧹 EXPORT MODEL (ESM COMPATIBLE)
// ======================================================

const UserActivity = mongoose.models.UserActivity || mongoose.model("UserActivity", UserActivitySchema);

// 🔥 CRITICAL FIX: Export Default for ESM
export default UserActivity;
