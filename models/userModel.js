/**
 * ======================================================================================
 * 🛡️ TITAN USER MODEL (v2025.ULTIMATE - ESM PRODUCTION READY - BUG FIXED)
 * ======================================================================================
 * 🏗️ ARCHITECT: AIPC Engineering Team
 * 🎯 PURPOSE: Core Identity Management, Auth, Profile & Subscription.
 * ⚡ MEMORY OPTIMIZATION: 
 * - Strict Schema Types (No 'Mixed' types to prevent bloating)
 * - Auto-trimming Arrays (Login History capped at 50)
 * - Sparse Indexing for optional fields
 * - FIXED: Removed password validation traps & duplicate email indexes
 * ======================================================================================
 */

import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { v4 as uuidv4 } from 'uuid';

// ======================================================
// 1. 📏 CONSTANTS & ENUMS (Centralized Control)
// ======================================================
const ROLES = {
    STUDENT: 'student',
    ADMIN: 'admin',
    SUPERADMIN: 'superadmin',
    SUBADMIN: 'subadmin',
    MODERATOR: 'moderator',
    SUPPORT: 'support'
};

const PLANS = {
    FREE: 'free',
    BASIC: 'basic',
    PRO: 'pro',
    ELITE: 'elite'
};

const AUTH_SOURCES = {
    LOCAL: 'local',
    EMAIL: 'email',
    GOOGLE: 'google',
    FACEBOOK: 'facebook',
    INSTAGRAM: 'instagram',
    HYBRID: 'hybrid'
};

// ======================================================
// 2. 📝 SCHEMA DEFINITION
// ======================================================
const userSchema = new mongoose.Schema(
  {
    // --------------------------------------------------
    // 🆔 IDENTITY & INDEXING
    // --------------------------------------------------
    userId: {
      type: String,
      unique: true, 
      immutable: true,
      index: true, // Fast Lookup
      default: function () {
        return `user_${uuidv4().split('-')[0]}`;
      }
    },

    // --------------------------------------------------
    // 👤 PERSONAL INFORMATION
    // --------------------------------------------------
    name: { 
      type: String,
      required: [true, "Full Name is required"],
      trim: true,
      minlength: [3, "Name must be at least 3 characters"],
      maxlength: [100, "Name cannot exceed 100 characters"] // Memory Guard
    },

    email: {
      type: String,
      required: [true, "Email is required"],
      unique: true, // This automatically creates the required index
      trim: true,
      lowercase: true,
      match: [
        /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\.[a-zA-Z]{2,}$/,
        "Please provide a valid email address"
      ]
    },

    phone: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
      validate: {
        validator: function(v) {
            return v === null || v === undefined || v === "" || /^[6-9]\d{9}$/.test(v);
        },
        message: "Invalid phone number. Enter a 10-digit Indian mobile number."
      }
    },

    state: {
      type: String,
      trim: true,
      default: '',
      maxlength: [100, "State name too long"]
    },

    photoUrl: {
        type: String,
        default: "https://aipcportal.in/assets/default-avatar.png",
        validate: {
            validator: function(v) {
                return v.length < 500; // Prevent massive base64 injection
            },
            message: "URL too long"
        }
    },

    // --------------------------------------------------
    // 🔐 AUTHENTICATION
    // --------------------------------------------------
    password: {
      type: String,
      select: false  // 🔥 MEMORY WIN & BUG FIX: Removed 'required' and 'minlength' to prevent Firebase Sync Crashes
    },

    authSource: { 
        type: String, 
        enum: Object.values(AUTH_SOURCES), 
        default: AUTH_SOURCES.LOCAL
    },

    // Supplementary provider tag for Firebase-based auth flows
    authProvider: { type: String, default: null },

    // --------------------------------------------------
    // 🎙️ DISCORD ACCOUNT LINK (HD Audio Engine)
    // --------------------------------------------------
    discordId: {
        type: String,
        default: null,
        sparse: true,
        index: true,
    },

    // --------------------------------------------------
    // 🎯 ONBOARDING STATUS
    // --------------------------------------------------
    isProfileComplete: {
        type: Boolean,
        default: false,
        index: true
    },

    /** First free 13-Q diagnostic after onboarding */
    hasCompletedOnboardingDiagnostic: {
        type: Boolean,
        default: false,
        index: true,
    },

    // --------------------------------------------------
    // 🤝 REFERRAL & INVITE
    // --------------------------------------------------
    myReferralCode: {
        type: String,
        unique: true,
        sparse: true,
        trim: true,
        uppercase: true,
        maxlength: [16, 'Referral code too long'],
    },

    referredBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
        index: true,
    },

    referralLinkedAt: {
        type: Date,
        default: null,
    },

    referralFirstExamAt: {
        type: Date,
        default: null,
    },

    referralStats: {
        invitesSent: { type: Number, default: 0, min: 0 },
        successfulReferrals: { type: Number, default: 0, min: 0 },
        goldEarned: { type: Number, default: 0, min: 0 },
    },

    /** UI language code — en, hi, bn, etc. */
    appLanguage: {
        type: String,
        default: 'en',
        trim: true,
        maxlength: [8, 'appLanguage too long'],
    },

    onboardingDiagnosticBankId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'QuestionBank',
        default: null,
    },

    onboardingDiagnosticResultId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Result',
        default: null,
    },

    // --------------------------------------------------
    // 📊 ONBOARDING DATA (Top-level for fast access)
    // --------------------------------------------------
    age: {
        type: Number,
        default: null,
        min: [10, "Age must be at least 10"],
        max: [100, "Age cannot exceed 100"]
    },

    gender: {
        type: String,
        enum: ['Male', 'Female', 'Other', ''],
        default: ''
    },

    location: {
        type: String,
        default: '',
        trim: true,
        maxlength: [100, "Location too long"]
    },

    targetExams: {
        type: [String],
        default: [],
        index: true,
        validate: [
            { validator: v => v.length <= 20, message: 'Maximum 20 exams allowed' },
            { validator: v => v.every(e => typeof e === 'string' && e.length <= 200), message: 'Exam name too long' }
        ]
    },

    latestAuditRef: { type: String },

    // Oracle sync tracking (updated by the HybridDB worker)
    syncState: {
        oracleVersion: { type: Number, default: 0 },
        lastSyncedAt: { type: Date }
    },

    deviceInfo: {
        model: { type: String, default: 'Unknown' },
        os: { type: String, default: 'Unknown' },
        lastIp: { type: String }
    },

    googleId: { 
        type: String, 
        select: false,
        index: { unique: true, sparse: true }
    },

    facebookId: {
        type: String,
        select: false,
        index: { unique: true, sparse: true }
    },

    instagramId: {
        type: String,
        select: false,
        index: { unique: true, sparse: true }
    },

    // --------------------------------------------------
    // 🚦 RBAC (Role Based Access Control)
    // --------------------------------------------------
    role: { 
        type: String, 
        enum: Object.values(ROLES), 
        default: ROLES.STUDENT,
        index: true 
    },

    /** Panel permissions for `subadmin` only (ignored for full admins). */
    adminPermissions: {
        type: [String],
        default: [],
    },

    isVerified: { type: Boolean, default: false },
    isBanned: { type: Boolean, default: false, index: true },
    banReason: { type: String, default: null, maxlength: 200 },

    /** Set when admin or user deletes the account — hidden from user lists and blocked at auth. */
    accountDeletedAt: { type: Date, default: null, index: true },

    /** While an exam countdown post is flagged fake (under review), author cannot post another. */
    examCountdownUnderReviewPostId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Post",
        default: null,
        sparse: true,
    },

    /** Admin penalty: cannot report feed posts until this date (false report on exam alerts). */
    reportBanUntil: { type: Date, default: null, index: true, sparse: true },
    reportBanCount: { type: Number, default: 0 },

    /**
     * Client device IDs (same format as x-device-id / FCM map keys) blocked for this account.
     * Checked in auth middleware when the client sends x-device-id.
     */
    blockedDeviceIds: {
        type: [String],
        default: [],
        validate: [{ validator: (v) => v.length <= 50, message: 'At most 50 blocked devices' }],
    },

    // 🚫 PAID PUBLISH BAN (set by admin when bank repeatedly removed for fraud)
    paidPublishBan: {
        bannedUntil: { type: Date, default: null },  // null = not banned
        reason:      { type: String, default: '' },
        banCount:    { type: Number, default: 0 }    // total bans received
    },

    // --------------------------------------------------
    // 👥 SOCIAL — Follow / Followers / Block
    // --------------------------------------------------
    following:  [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
    followers:  [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

    // Blocked users list (max 500 to prevent bloat)
    blockedUsers: {
        type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
        default: [],
        validate: [
            { validator: v => v.length <= 500, message: "Cannot block more than 500 users" }
        ]
    },

    // Firebase Cloud Messaging token for push notifications (legacy — single device)
    fcmToken: {
        type: String,
        default: null,
        select: false // Don't leak tokens in API responses
    },

    // Multi-device FCM token map: { [deviceId]: fcmToken }
    // Google Play Compliance: one token per device prevents spoofing.
    // Select:false keeps tokens out of all API responses by default.
    fcmTokens: {
        type: Map,
        of: String,
        default: {},
        select: false,
    },

    /** In-app / push category opt-in (defaults true). pushAll=false stops all non-system pushes. */
    notificationPrefs: {
        pushAll:        { type: Boolean, default: true },
        likes:          { type: Boolean, default: true },
        comments:       { type: Boolean, default: true },
        follows:        { type: Boolean, default: true },
        newPosts:       { type: Boolean, default: true },
        friendActivity: { type: Boolean, default: true },
        challenges:     { type: Boolean, default: true },
        live:           { type: Boolean, default: true },
        exams:          { type: Boolean, default: true },
        coins:          { type: Boolean, default: true },
        marketing:      { type: Boolean, default: true },
        /** all = activity from your followers/network; following_only = only people you follow */
        activityScope:  { type: String, enum: ["all", "following_only"], default: "all" },
    },

    /** Discoverability — opt-in only (Play Store / privacy). */
    privacy: {
        /** Show approximate location on Nearby Friends map for other opted-in users. */
        nearbyVisible: { type: Boolean, default: false },
        /** Let mutual contacts see online / last seen in DMs (WhatsApp-style). */
        showLastSeen: { type: Boolean, default: true },
        /** Auto-save incoming chat media on device (client-side; default ON). */
        autoDownloadMedia: { type: Boolean, default: true },
        /** Only auto-download on Wi‑Fi when autoDownloadMedia is on. */
        autoDownloadWifiOnly: { type: Boolean, default: false },
        /** Send read receipts (blue ticks) to senders. */
        readReceipts: { type: Boolean, default: true },
    },

    // Bio / short description for social profile
    bio: {
        type: String,
        default: "",
        maxlength: [200, "Bio cannot exceed 200 characters"],
        trim: true
    },

    headline: { type: String, default: "" },

    // Social post count (denormalized for speed)
    postCount: { type: Number, default: 0 },

    // --------------------------------------------------
    // 💰 WALLET & ECONOMY
    // --------------------------------------------------
    walletBalance: { 
        type: Number, 
        default: 0,
        min: [0, "Negative balance not allowed"]
    },

    goldBalance: {
        type: Number,
        default: 0,
        min: [0, "Gold balance cannot be negative"]
    },

    silverBalance: {
        type: Number,
        default: 0,
        min: [0, "Silver balance cannot be negative"]
    },

    /** UTC date (YYYY-MM-DD) for daily Quiz Ladder Gold cap */
    kbcGoldCapUtcYmd: { type: String, default: '' },
    /** Gold credited from Quiz Ladder on kbcGoldCapUtcYmd (UTC); resets when date changes */
    kbcGoldWonUtc: { type: Number, default: 0, min: 0 },

    /** Free tier: personal-context app-guide answers ([PERSONAL]) before Silver is charged */
    freePersonalQueries: {
        type: Number,
        default: 10,
        min: [0, "freePersonalQueries cannot be negative"],
    },

    /** AI voice companion display name (wake word), set during onboarding */
    assistantName: {
        type: String,
        default: "",
        trim: true,
        maxlength: [40, "Assistant name too long"],
    },

    /** User-chosen personal name for their AI (e.g. "Jarvis", "Alexa") */
    customAiName: {
        type: String,
        default: "aipc agent",
        trim: true,
        maxlength: [40, "Custom AI name too long"],
    },

    /**
     * Longitudinal mentor context — weak subjects, confidence, short feedback excerpts.
     * Updated by app-guide flows and optional PATCH /users/companion.
     */
    userPsychology: {
        weakSubjects: {
            type: [String],
            default: [],
            validate: [
                { validator: (v) => v.length <= 40, message: "Too many weak-subject tags" },
                { validator: (v) => v.every((s) => String(s).length <= 80), message: "Subject tag too long" },
            ],
        },
        confidenceNotes: { type: String, default: "", maxlength: 2000 },
        pastFeedback: {
            type: [
                {
                    text: { type: String, maxlength: 500 },
                    at: { type: Date, default: Date.now },
                },
            ],
            default: [],
            validate: [{ validator: (v) => v.length <= 50, message: "Too many psychology feedback rows" }],
        },
    },

    /** UTC calendar day (YYYY-MM-DD) for app-guide LLM call counter */
    aiGuideDailyYmd: { type: String, default: "" },
    /** LLM / paid guide calls counted today (resets when aiGuideDailyYmd rolls) */
    aiGuideDailyLlmCalls: { type: Number, default: 0, min: 0 },

    /** Explicit opt-in: agent may invoke navigate/follow tools on behalf of the user */
    agentActionsEnabled: { type: Boolean, default: false },

    /** Cultural honorific / how the mentor addresses the user (e.g. Dada, Bhai, Sir/Ma'am) */
    preferredTitle: {
        type: String,
        default: "Sir/Ma'am",
        trim: true,
        maxlength: [80, "preferredTitle too long"],
    },

    /** TTS / voice preset for the assistant */
    assistantVoice: {
        type: String,
        default: "default",
        trim: true,
        maxlength: [80, "assistantVoice too long"],
    },

    /** AI Mentor reply language: English | Bengali | Hindi (empty until user chooses) */
    preferredLanguage: {
        type: String,
        default: "",
        trim: true,
        maxlength: [32, "preferredLanguage too long"],
    },

    /** Bank / exam IDs the user has paid Silver to unlock (server-authoritative; never trust client cache) */
    unlockedExams: {
        type: [String],
        default: [],
    },

    /** AI PDF→MCQ: UTC calendar day (YYYY-MM-DD) + free MCQs consumed that day (cap 10/day) */
    aiMcqDaily: {
        ymd: { type: String, default: '' },
        freeUsed: { type: Number, default: 0, min: 0 },
    },

    /** Masti Live wealth progression (1 coin spent → 10 XP on live-server) */
    xp: {
        type: Number,
        default: 0,
        min: [0, "XP cannot be negative"]
    },
    wealthLevel: {
        type: Number,
        default: 1,
        min: [1, "Invalid wealth level"]
    },
    isVip: { type: Boolean, default: false },
    vipExpiry: { type: Date, default: null },

    // ─── Feed Engagement: Streak + XP + Gamification ───
    feedStreak: { type: Number, default: 0, min: 0 },
    feedStreakLastDate: { type: String, default: '' },
    feedXp: { type: Number, default: 0, min: 0 },
    feedLevel: { type: Number, default: 1, min: 1 },
    feedMilestones: {
        type: [String],
        default: [],
        validate: [{ validator: v => v.length <= 50, message: 'Too many milestones' }],
    },

    adsWatchedToday: {
        type: Number,
        default: 0
    },

    lastAdWatchDate: {
        type: Date,
        default: null
    },

    /** Canonical daily ad cap for `POST .../reward-ad` (10 silver / ad, max 10/day) */
    dailyAdCount: {
        type: Number,
        default: 0,
        min: [0, "dailyAdCount cannot be negative"],
    },
    lastAdWatchedDate: {
        type: Date,
    },

    lastDailyCheckin: {
        type: Date,
        default: null
    },

    // --------------------------------------------------
    // 🔒 DAILY GOLD CAPS (Anti-exploit: VPN / server-restart proof)
    // Both fields reset automatically when the IST calendar day rolls over.
    // The live-server enforces the cap via Redis; these DB fields serve as
    // a persistent audit trail and fallback when Redis is unavailable.
    // --------------------------------------------------

    /** Number of Ad Gift claims made today (IST). Hard cap: 5 claims × 10 Gold = 50 Gold/day. */
    dailyGoldGiftCount: {
        type: Number,
        default: 0,
        min: [0, "dailyGoldGiftCount cannot be negative"],
    },
    /** IST calendar date of the last ad-gift claim (stored as UTC Date). */
    lastGoldGiftDate: {
        type: Date,
        default: null,
    },

    /** Number of Treasure chest claims made today (IST). Hard cap: 10 claims × max 5 Gold = 50 Gold/day. */
    dailyTreasureCount: {
        type: Number,
        default: 0,
        min: [0, "dailyTreasureCount cannot be negative"],
    },
    /** IST calendar date of the last treasure claim (stored as UTC Date). */
    lastTreasureDate: {
        type: Date,
        default: null,
    },

    /** Number of question banks uploaded today (IST) that earned a Silver reward. Hard cap: 15/day. */
    dailyBankUploadCount: {
        type: Number,
        default: 0,
        min: [0, "dailyBankUploadCount cannot be negative"],
    },
    /** IST calendar date of the last bank-upload reward claim (stored as UTC Date). */
    lastBankUploadDate: {
        type: Date,
        default: null,
    },

    transactions: {
        type: [{
            type: { type: String, maxlength: 50 },
            amount: { type: Number },
            unit: { type: String, enum: ['Gold', 'Silver'], default: 'Gold' },
            description: { type: String, maxlength: 200 },
            productId: { type: String, maxlength: 120 },
            source: { type: String, maxlength: 40 },
            createdAt: { type: Date, default: Date.now }
        }],
        default: []
    },

    /** Atomic Gold→Silver swaps (1 Gold = 10 Silver); capped in DB via $slice on push */
    conversionHistory: {
        type: [{
            goldConverted:  { type: Number, required: true, min: 0 },
            silverReceived: { type: Number, required: true, min: 0 },
            rate:           { type: Number, default: 10 },
            createdAt:      { type: Date, default: Date.now },
        }],
        default: [],
    },

    isPremium: { type: Boolean, default: false },
    
    subscriptionPlan: {
        type: String,
        enum: Object.values(PLANS),
        default: PLANS.FREE
    },

    subscriptionExp: { type: Date, default: null },

    /**
     * Question Bank extra-storage subscription.
     * FREE tier: 200 banks.
     * With an active subscription the user may exceed the 200-bank limit.
     *   gold_monthly  — 1 Gold / month  → +50 slots (frontend triggers this prompt)
     *   silver_daily  — Daily Silver    → +50 slots for the day
     * Checked server-side in uploadBank before any new bank is saved.
     */
    bankStorageSubscription: {
        active:    { type: Boolean, default: false },
        type:      { type: String, enum: ['gold_monthly', 'silver_daily'], default: null },
        expiresAt: { type: Date,    default: null },
    },

    // --------------------------------------------------
    // 📄 RESUME UPDATE QUOTA
    // Free tier : 1 upload / calendar month
    // PRO / ELITE: up to 10 uploads / 24 h (daily window)
    // --------------------------------------------------
    resumeStats: {
        lastUpdateDate:     { type: Date,   default: null },
        monthlyUpdateCount: { type: Number, default: 0, min: 0 },
        dailyUpdateCount:   { type: Number, default: 0, min: 0 },
        dailyResetDate:     { type: Date,   default: null },
    },

    // --------------------------------------------------
    // 📱 DEVICE FINGERPRINT (India IT Act 2000 §43A Compliant)
    // Collected with user consent per Privacy Policy.
    // --------------------------------------------------
    deviceFingerprint: {
        // Last known device type
        deviceType: { type: String, enum: ['mobile', 'tablet', 'desktop', 'tv', 'unknown'], default: 'unknown' },
        // OS: Android, iOS, Windows, Linux, macOS
        os: { type: String, maxlength: 50, default: '' },
        osVersion: { type: String, maxlength: 30, default: '' },
        // Browser: Chrome, Firefox, Safari, etc.
        browser: { type: String, maxlength: 50, default: '' },
        browserVersion: { type: String, maxlength: 20, default: '' },
        // Screen resolution
        screenResolution: { type: String, maxlength: 20, default: '' },
        // Device model (if available from UA or expo-device)
        model: { type: String, maxlength: 100, default: '' },
        // Device brand (Samsung, Google, OnePlus, Apple — from expo-device)
        brand: { type: String, maxlength: 60, default: '' },
        // App version at time of last fingerprint send
        appVersion: { type: String, maxlength: 20, default: '' },
        // Last IP address
        lastIp: { type: String, maxlength: 45, default: '' },
        // ISP / Carrier (from IP geolocation — geoip-lite)
        isp: { type: String, maxlength: 100, default: '' },
        // Network type (wifi/4G/5G — from frontend navigator.connection)
        networkType: { type: String, maxlength: 30, default: '' },
        // GPS location (only if user granted permission)
        gpsLat: { type: Number, default: null },
        gpsLng: { type: Number, default: null },
        // Reverse-geocoded place (from device GPS)
        address: { type: String, maxlength: 240, default: '' },
        placeName: { type: String, maxlength: 160, default: '' },
        region: { type: String, maxlength: 80, default: '' },
        district: { type: String, maxlength: 80, default: '' },
        postalCode: { type: String, maxlength: 20, default: '' },
        // City & country — GPS reverse-geocode when available, else IP geolocation
        city: { type: String, maxlength: 80, default: '' },
        country: { type: String, maxlength: 60, default: '' },
        // Last updated
        updatedAt: { type: Date, default: Date.now },
    },

    // --------------------------------------------------
    // 📍 PRIVACY-FIRST GEO (GeoJSON Point — query via 2dsphere)
    // coordinates: [longitude, latitude]. Grid-snapped server-side (~500 m).
    // Legacy nearby map still reads deviceFingerprint until migrated.
    // --------------------------------------------------
    locationGeo: {
        type: {
            type: String,
            enum: ["Point"],
            default: "Point",
        },
        coordinates: {
            type: [Number],
        },
    },

    // --------------------------------------------------
    // 📊 AUDIT & SECURITY
    // --------------------------------------------------
    lastLogin: { type: Date, default: Date.now },

    // 🕒 LAST ACTIVE — used by TTL index to auto-delete dormant accounts
    lastActive: { type: Date, default: Date.now },

    /** DM inbox: peer user ids hidden by this user (soft-delete conversation). */
    hiddenDmPeers: {
        type: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
        default: [],
    },

    /** Pinned DM message id per peer user (WhatsApp-style). */
    dmPinnedMessages: {
        type: Map,
        of: {
            messageId: { type: String, default: "" },
            pinnedAt: { type: Date, default: Date.now },
        },
        default: {},
    },

    /** Last push suggesting a same-exam competitor to follow (72 h cooldown). */
    lastCompetitorSuggestAt: { type: Date, default: null },

    // 🔥 MEMORY OPTIMIZATION: Capped Array
    // We only store the last 50 logins to prevent document unlimited growth.
    loginHistory: {
        type: [{
            ip: { type: String, maxlength: 45 },
            device: { type: String, maxlength: 100 },
            os: { type: String, maxlength: 50 },
            browser: { type: String, maxlength: 50 },
            city: { type: String, maxlength: 80 },
            isp: { type: String, maxlength: 100 },
            /** e.g. email_password · firebase:google.com */
            loginVia: { type: String, maxlength: 120, default: '' },
            timestamp: { type: Date, default: Date.now }
        }],
        select: false 
    },

    resetPasswordToken: String,
    resetPasswordExpire: Date,

    // --------------------------------------------------
    // 🎓 STUDENT PROFILE (Flattened for Performance)
    // --------------------------------------------------
    profile: {
        gender: { type: String, enum: ['Male', 'Female', 'Other', ''], default: "" },
        dob: { type: Date },
        qualification: { type: String, default: "", maxlength: 100 },
        institute: { type: String, default: "", maxlength: 150 },
        passingYear: { type: String, default: "", maxlength: 4 },
        state: { type: String, default: "", maxlength: 50 },
        city: { type: String, default: "", maxlength: 50 },
        address: { type: String, default: "", maxlength: 300 }, // Prevent huge text
        targetExam: { type: String, default: "", maxlength: 200 }, // CSV format
        
        // URLs (kept strictly as strings)
        resumeUrl: { type: String, default: "" },
        idProofUrl: { type: String, default: "" }
    }
  },
  {
    timestamps: true, // Auto createdAt/updatedAt
    optimisticConcurrency: true, // Prevents write conflicts
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
  }
);

// ======================================================
// 3. 🛡️ MIDDLEWARES (Hooks)
// ======================================================

/**
 * 🔒 PRE-SAVE: HASH PASSWORD
 * Safely ignores empty/missing passwords from OAuth flows to prevent bcrypt crashes.
 */
userSchema.pre("save", async function (next) {
  // CRITICAL FIX: Safe exit if password doesn't exist or is an empty string
  if (!this.password || this.password.trim() === '') return next();
  
  if (!this.isModified("password")) return next();

  try {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (error) {
    return next(error);
  }
});

/**
 * 🛡️ POST-INIT: LEGACY DOCUMENT BACKFILL
 * Ensures documents created before isProfileComplete existed
 * always return `false` instead of `undefined` on hydration.
 */
userSchema.post("init", function() {
    if (this.isProfileComplete === undefined || this.isProfileComplete === null) {
        this.isProfileComplete = false;
    }
    if (!Array.isArray(this.targetExams)) {
        this.targetExams = [];
    }
    if (!Array.isArray(this.unlockedExams)) {
        this.unlockedExams = [];
    }
});

/**
 * 🧹 PRE-SAVE: DATA SANITIZATION
 * Ensures UserId & Trims Login History
 */
userSchema.pre("save", function(next) {
    // 1. Ensure UUID
    if (!this.userId) {
        this.userId = `user_${uuidv4().split('-')[0]}`;
    }

    // 2. Cap Login History (Memory Safety)
    if (this.loginHistory && this.loginHistory.length > 50) {
        this.loginHistory = this.loginHistory.slice(this.loginHistory.length - 50);
    }

    // 3. Cap Transactions (prevent document bloat at scale)
    if (this.transactions && this.transactions.length > 100) {
        this.transactions = this.transactions.slice(this.transactions.length - 100);
    }
    
    next();
});

// ======================================================
// 4. ✨ VIRTUALS (Computed Properties)
// ======================================================

/**
 * ⏳ Subscription Active Status
 * Checks if current date is before expiration.
 */
userSchema.virtual('isSubscriptionActive').get(function() {
    if (!this.subscriptionExp) return false;
    return this.subscriptionExp > new Date();
});

/**
 * 👤 Initials
 * Generates "JD" from "John Doe"
 */
userSchema.virtual('initials').get(function() {
    if (!this.name) return "U";
    return this.name.split(' ').map(n => n[0]).join('').toUpperCase().substring(0, 2);
});

// ======================================================
// 5. 🛠️ INSTANCE METHODS (Actions on a specific user)
// ======================================================

/**
 * 🔑 Verify Password
 */
userSchema.methods.matchPassword = async function (enteredPassword) {
  if (!this.password || enteredPassword == null || typeof enteredPassword !== 'string') {
    return false;
  }
  return await bcrypt.compare(enteredPassword, this.password);
};

/**
 * 🎟️ Generate Reset Token
 */
userSchema.methods.getResetPasswordToken = function () {
  const resetToken = crypto.randomBytes(20).toString("hex");
  this.resetPasswordToken = crypto.createHash("sha256").update(resetToken).digest("hex");
  this.resetPasswordExpire = Date.now() + 10 * 60 * 1000; // 10 Minutes
  return resetToken;
};

/**
 * 📄 Safe Public Profile (Sanitizer)
 * Removes all sensitive backend fields before sending to frontend.
 */
userSchema.methods.toPublicProfile = function() {
    const userObj = this.toObject();
    const sensitive = [
        'password', 'loginHistory', 'resetPasswordToken', 
        'resetPasswordExpire', 'googleId', 'facebookId', 'instagramId', '__v', 
        'authSource'
    ];
    sensitive.forEach(field => delete userObj[field]);
    return userObj;
};

/**
 * 👮 Role Checker
 */
userSchema.methods.hasRole = function(requiredRole) {
    const hierarchy = [ROLES.STUDENT, ROLES.MODERATOR, ROLES.ADMIN];
    return hierarchy.indexOf(this.role) >= hierarchy.indexOf(requiredRole);
};

// ======================================================
// 6. 🧠 STATIC METHODS (Analytics & Bulk Ops)
// ======================================================

/**
 * 📊 Get Active Premium Users
 * Optimized query for analytics dashboard
 */
userSchema.statics.getPremiumStats = async function() {
    return await this.aggregate([
        { $match: { isPremium: true } },
        { $group: { _id: "$subscriptionPlan", count: { $sum: 1 } } }
    ]);
};

/**
 * 🔍 Find User By Login (Email or Phone)
 * Flexible login handler helper
 */
userSchema.statics.findByLogin = async function(login) {
    return await this.findOne({
        $or: [{ email: login }, { phone: login }]
    }).select('+password').lean();
};

// ======================================================
// 7. 📉 INDEX OPTIMIZATION (Memory & Speed)
// ======================================================

// ✅ 1. Admin Dashboard Filter
// Helps admin quickly find banned or premium users without full scan.
userSchema.index({ isBanned: 1, isPremium: 1 });

// ✅ 3. Search Index (Text Search)
// ⚠️ WARNING: Text indexes are heavy. Keep names short.
userSchema.index({ name: "text", email: "text" }); 

// ✅ 4. Subscription Expiry (TTL-like queries)
// Helps finding expired subscriptions quickly
userSchema.index({ subscriptionExp: 1 });

// ✅ 5. AUTO-DELETE TTL Index (1 year = 31536000 seconds)
// MongoDB automatically removes user documents where lastActive is older than 1 year.
userSchema.index({ lastActive: 1 }, { expireAfterSeconds: 31536000 });

// ✅ 6. Nearby / geo queries on privacy-snapped coordinates
userSchema.index({ locationGeo: "2dsphere" });

const User = mongoose.models.User || mongoose.model("User", userSchema);

// 🔥 EXPORT DEFAULT (ESM Requirement)
export default User;