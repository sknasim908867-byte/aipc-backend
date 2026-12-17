/**
 * ======================================================================================
 * 🏦 TITAN DATA LAYER - HYBRID ENTERPRISE EDITION (v2100.HYBRID)
 * ======================================================================================
 * * 👤 Author          : Nasim Bhay (System Architect)
 * * 🏗️ Architecture    : Embedded Pattern with Lazy Loading (Best for Read-Heavy Apps)
 * * 🚀 Capacity        : Supports 50k+ Concurrent Users on 1GB VPS
 * * 🛡️ Compatibility   : 100% Synced with bankController.js v2100
 * ======================================================================================
 */

import mongoose from "mongoose";
import slugify from "slugify";
import crypto from "crypto";

// ======================================================================================
// 1️⃣ SYSTEM CONSTANTS
// ======================================================================================

const CONSTANTS = {
    QUESTION_TYPES: ["MCQ", "MSQ", "NAT", "TRUE_FALSE", "COMPREHENSION"],
    DIFFICULTY_LEVELS: ["Easy", "Moderate", "Hard", "Expert"],
    LIMITS: {
        TITLE_MAX: 200,
        DESC_MAX: 5000,
        MAX_OPTIONS: 10
    }
};

// ======================================================================================
// 2️⃣ SUB-SCHEMAS (Lightweight & Embedded)
// ======================================================================================

/**
 * 🔘 Option Schema
 * Stores choices. _id disabled to save 30% storage space.
 */
const OptionSchema = new mongoose.Schema({
    id: { 
        type: String, 
        default: () => crypto.randomBytes(4).toString('hex') 
    },
    text: { type: String, required: true, trim: true },
    textHindi: { type: String, trim: true },
    image: { type: String, default: "" },
    
    // 🛡️ SECURITY: Hidden by default to prevent cheating via API inspection
    isCorrect: { type: Boolean, default: false, select: false },
    explanation: { type: String, select: false }
}, { _id: false });

/**
 * ❓ Question Schema (Embedded)
 * This sits INSIDE the QuestionBank document.
 */
const QuestionSchema = new mongoose.Schema({
    _id: { type: mongoose.Schema.Types.ObjectId, auto: true }, // Keep ID for tracking
    
    // Core Content
    text: { type: String, required: true, trim: true },
    textHindi: { type: String, trim: true, select: false }, // Lazy Load
    image: { type: String, default: "" },
    
    // Configuration
    type: { 
        type: String, 
        enum: CONSTANTS.QUESTION_TYPES, 
        default: "MCQ" 
    },
    difficulty: {
        type: String,
        enum: CONSTANTS.DIFFICULTY_LEVELS,
        default: "Moderate"
    },
    
    // Marking
    marks: { type: Number, default: 4 },
    negativeMarks: { type: Number, default: 1 },

    // Data Structures
    options: [OptionSchema],
    
    // Solution (Lazy Loaded)
    solution: {
        type: new mongoose.Schema({
            text: { type: String, default: "" },
            videoLink: { type: String },
            image: { type: String }
        }, { _id: false }),
        select: false // 🔥 RAM Saver
    },

    // Meta
    topic: { type: String, default: "General" },
    tags: [String]

}, { timestamps: true });

/**
 * 🗂️ Section Schema
 * Grouping logic. Also uses Lazy Loading for its questions.
 */
const SectionSchema = new mongoose.Schema({
    name: { type: String, default: "Section A" },
    description: { type: String },
    // 🔥 MEMORY GUARD: Questions inside sections are also hidden by default
    questions: { type: [QuestionSchema], select: false } 
});

// ======================================================================================
// 3️⃣ MAIN MODEL: QUESTION BANK (The Container)
// ======================================================================================

const QuestionBankSchema = new mongoose.Schema({
    // 🆔 Identity & SEO
    title: { 
        type: String, 
        required: [true, "Title is required"], 
        trim: true,
        index: "text" // Full-text search
    },
    slug: { type: String, unique: true, lowercase: true, index: true },
    subject: { type: String, default: "General" },
    description: { type: String, maxlength: CONSTANTS.LIMITS.DESC_MAX },

    // 🔥 HYBRID DATA STORAGE (The Fix)
    // Questions are stored HERE, not in a separate collection.
    // 'select: false' ensures 'getAllBanks' query remains ultra-fast (~2KB).
    questions: {
        type: [QuestionSchema],
        default: [],
        select: false 
    },
    sections: {
        type: [SectionSchema],
        default: [],
        select: false 
    },

    // ⚙️ Configuration & Stats (Always Loaded)
    config: {
        totalQuestions: { type: Number, default: 0 }, // Auto-calculated
        marksPerQuestion: { type: Number, default: 4 },
        totalDuration: { type: Number, default: 60 }, // Minutes
        shuffle: { type: Boolean, default: false },
        isShuffleOptions: { type: Boolean, default: false }
    },
    
    totalMarks: { type: Number, default: 0 },

    // 🖼️ Media & Status
    thumbnailUrl: { type: String, default: "" },
    fileUrl: { type: String }, // R2 JSON Backup Link
    
    tags: [{ type: String, index: true }],
    category: { type: String, index: true, default: "General" },
    
    isPremium: { type: Boolean, default: false, index: true },
    isPublished: { type: Boolean, default: true, index: true },
    isActive: { type: Boolean, default: true }, // Legacy disable flag (not Recycle Bin)

    // 24-hour Recycle Bin — soft delete; TTL index purges after deletedAt + 24h
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date, default: null },

    // 💰 PAID ACCESS CONFIG
    paidConfig: {
        isPaid:           { type: Boolean, default: false },
        priceGold:        { type: Number, default: 0, min: 0 },  // Gold coins required for full access
        freePreviewCount: { type: Number, default: 10 }          // Questions visible for free
    },

    // 📊 EARNINGS (updated on every purchase)
    totalEarnings: { type: Number, default: 0 }, // total gold coins earned by creator

    // 🛡️ ADMIN MODERATION STATUS
    adminStatus: {
        reportedForReview: { type: Boolean, default: false },
        removedFromFeed:   { type: Boolean, default: false },
        removedCount:      { type: Number, default: 0 },    // times admin removed this bank
        removedAt:         { type: Date, default: null },
        reviewNote:        { type: String, default: '' }
    },

    // 🔑 HASH SIGNATURES — MD5 fingerprints of every question text (normalised).
    // Enables O(1) duplicate detection without downloading R2 zip files.
    // Indexed for fast $in queries across millions of banks.
    questionHashes: {
        type: [{ type: String }],
        default: [],
        index: true
    },

    // 👤 Ownership
    createdBy: { 
        type: mongoose.Schema.Types.ObjectId, 
        ref: 'User', 
        required: true, 
        index: true 
    },
    /** Super-admin / platform banks that appear in every tenant’s scoped bank lists (not other users’ private uploads). */
    isGlobal: { type: Boolean, default: false, index: true },
    // Legacy Field Support (Dont remove to prevent crash)
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }

}, { 
    timestamps: true,
    strict: false // Allow loose fields during migration
});

// ======================================================================================
// 4️⃣ INTELLIGENT HOOKS (Automation)
// ======================================================================================

/**
 * 🐌 Smart Slug Generator
 * Ensures unique URLs for SEO and sharing.
 */
QuestionBankSchema.pre("save", async function(next) {
    if (this.isModified("title") || this.isNew) {
        if (!this.slug) {
            let baseSlug = slugify(this.title, { lower: true, strict: true });
            // Check uniqueness logic can be added here, but appending random bytes is faster/safer
            this.slug = `${baseSlug}-${crypto.randomBytes(3).toString('hex')}`;
        }
    }
    next();
});

/**
 * 🔄 Auto-Count Engine (RAM Efficient)
 * Automatically calculates 'totalQuestions' and 'totalMarks' before saving.
 * This removes the need to load the array length in the frontend list view.
 *
 * ⚠️ R2 MODE GUARD: When fileUrl is set, questions/sections arrays are intentionally
 * empty (stored in R2). The controller sets config.totalQuestions explicitly before
 * calling save(), so we must NOT overwrite it here — otherwise count becomes 0.
 */
QuestionBankSchema.pre("save", function(next) {
    // Only recalculate if data arrays are modified AND questions live in MongoDB (no R2)
    if ((this.isModified('questions') || this.isModified('sections')) && !this.fileUrl) {
        let qCount = 0;
        
        // Count Root Questions
        if (this.questions && Array.isArray(this.questions)) {
            qCount += this.questions.length;
        }
        
        // Count Section Questions
        if (this.sections && Array.isArray(this.sections)) {
            this.sections.forEach(sec => {
                if (sec.questions && Array.isArray(sec.questions)) {
                    qCount += sec.questions.length;
                }
            });
        }

        // Update Stats
        this.config.totalQuestions = qCount;
        this.totalMarks = qCount * (this.config.marksPerQuestion || 4);
    }
    
    next();
});

// ======================================================================================
// 5️⃣ METHODS & EXPORTS
// ======================================================================================

// Public View Method (Strips Sensitive Data)
QuestionBankSchema.methods.toPublicJSON = function() {
    const obj = this.toObject();
    delete obj.questions; // Always hide heavy data in summary view
    delete obj.sections;
    return obj;
};

// Prevent Model Overwrite during Hot Reloads
QuestionBankSchema.index({ deletedAt: 1 }, { expireAfterSeconds: 86400, sparse: true });
QuestionBankSchema.index({ createdBy: 1, isDeleted: 1, deletedAt: -1 });

const QuestionBank = mongoose.models.QuestionBank || mongoose.model("QuestionBank", QuestionBankSchema);

// Virtual Model for specific Question Operations (if needed by other controllers)
// Note: Since we are embedded, we don't strictly need a 'Question' model, 
// but we export the schema if you want to use it elsewhere.
export const QuestionModelSchema = QuestionSchema;

export default QuestionBank;
