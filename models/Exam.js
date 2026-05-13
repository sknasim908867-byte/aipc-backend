/**
 * ======================================================================================
 * 🏛️ AIPC TITAN EXAM ENGINE - THE ULTIMATE MODEL (v2026.PRO)
 * ======================================================================================
 * 👤 Author          : Nasim Bhay
 * 📅 Updated         : Feb 2026
 * 🎯 Architecture    : Distributed Schema Strategy (DSS)
 * 🛡️ Security        : Field Masking, Atomic Operations, Role-Based ACL
 * ⚡ Performance     : Lean Indexing, Hybrid Flattening, Lazy Loading
 * ======================================================================================
 * * 🛠️ CORE FEATURES INCLUDED:
 * 1. Hybrid Structure (Sections for UI + Flat Index for Grading)
 * 2. Decoupled Analytics (Prevents Hot Document Lock)
 * 3. Auto-Versioning (Audit Trail)
 * 4. Monetization (Coupons, Subscriptions, One-time)
 * 5. Gamification (XP, Badges, Coins)
 * 6. Advanced Scheduling & Proctoring Logic
 * ======================================================================================
 */

import mongoose from 'mongoose';
import slugify from 'slugify';
import crypto from 'crypto';

// ======================================================================================
// 🛑 [SECTION 1] SYSTEM CONSTANTS & ENUMS
// ======================================================================================

const EXAM_STATUS = {
    DRAFT: 'DRAFT',           // Work in progress (Hidden)
    REVIEW: 'REVIEW',         // Sent to senior admin
    SCHEDULED: 'SCHEDULED',   // Ready, waiting for start time
    PUBLISHED: 'PUBLISHED',   // Live & Attemptable
    LIVE_EVENT: 'LIVE_EVENT', // Synchronous (Everyone starts together)
    PAUSED: 'PAUSED',         // Emergency stop
    COMPLETED: 'COMPLETED',   // Expired
    ARCHIVED: 'ARCHIVED'      // Soft deleted
};

const ACCESS_TYPES = {
    FREE: 'FREE',             // Publicly available
    PREMIUM: 'PREMIUM',       // Subscription required
    PAID: 'PAID',             // One-time purchase required
    PRIVATE: 'PRIVATE',       // Password/Access Code required
    INVITE: 'INVITE',         // Whitelist emails only
    INSTITUTE: 'INSTITUTE'    // Specific batch IDs only
};

const DIFFICULTY_LEVELS = ['EASY', 'MODERATE', 'HARD', 'EXPERT', 'OLYMPIAD'];
const LANGUAGES = ["English", "Hindi", "Bengali", "Marathi", "Tamil", "Telugu", "Gujarati", "Kannada", "Urdu"];
const EXAM_CATEGORIES = [
    "SSC_CGL", "SSC_CHSL", "SSC_MTS", "SSC_CPO",
    "IBPS_PO", "IBPS_CLERK", "SBI_PO", "SBI_CLERK", "RRB_PO",
    "UPSC_CSAT", "CDS", "AFCAT", "NDA",
    "JEE_MAINS", "JEE_ADVANCED", "NEET",
    "GATE", "CAT", "MAT",
    "STATE_PSC", "TEACHING", "GENERAL_KNOWLEDGE", "OTHER"
];

// ======================================================================================
// 📊 [SECTION 2] DECOUPLED ANALYTICS MODEL
// ======================================================================================
// ⚠️ ARCHITECTURE NOTE: 
// This runs in a separate collection. The Main Exam Document only holds a reference (ID).
// This prevents write-locks on the main document during high-traffic submission.

const analyticsSchema = new mongoose.Schema({
    examId: { 
        type: mongoose.Schema.Types.ObjectId, 
        ref: 'Exam', 
        required: true, 
        unique: true,
        index: true 
    },
    
    // ⚡ Atomic Counters (High Concurrency Safe)
    totalAttempts: { type: Number, default: 0 },
    totalPass: { type: Number, default: 0 },
    totalFail: { type: Number, default: 0 },
    
    // 🧮 Aggregates (For fast averages without aggregation pipeline)
    sumScore: { type: Number, default: 0 },
    sumTimeTaken: { type: Number, default: 0 }, // Total seconds spent by all users
    
    // 🏆 Records
    highestScore: { type: Number, default: 0 },
    lowestScore: { type: Number, default: 0 },
    
    // ⭐ Sentiment
    ratingSum: { type: Number, default: 0 },
    ratingCount: { type: Number, default: 0 },
    
    // 🧠 Question Level Stats (Optimized Map)
    // Key: QuestionID -> Value: { correct: 100, wrong: 20, skipped: 5 }
    // NOTE: Updated via Background Job (BullMQ) to save HTTP Latency
    questionStats: { 
        type: Map, 
        of: new mongoose.Schema({
            correct: { type: Number, default: 0 },
            wrong: { type: Number, default: 0 },
            skipped: { type: Number, default: 0 }
        }, { _id: false }),
        default: {} 
    },
    
    lastUpdated: { type: Date, default: Date.now }
}, { timestamps: false }); // Manually managed timestamps

const ExamAnalytics = mongoose.model('ExamAnalytics', analyticsSchema);

// ======================================================================================
// 🏛️ [SECTION 3] VERSION CONTROL MODEL
// ======================================================================================
// ⚠️ ARCHITECTURE NOTE:
// Every time a "Critical" field (questions, marks) changes, a snapshot is saved here.

const versionSchema = new mongoose.Schema({
    examId: { type: mongoose.Schema.Types.ObjectId, ref: 'Exam', required: true, index: true },
    versionNumber: { type: Number, required: true },
    snapshot: { type: Object, required: true }, // The entire Exam Object
    changeLog: { type: String, default: 'System Update' },
    editorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    createdAt: { type: Date, default: Date.now }
});

const ExamVersion = mongoose.model('ExamVersion', versionSchema);

// ======================================================================================
// 🧩 [SECTION 4] MODULAR SUB-SCHEMAS
// ======================================================================================

/**
 * 🧱 SECTION SCHEMA
 * Stores the UI structure of the exam (e.g., Section A, Section B).
 */
const sectionSchema = new mongoose.Schema({
    id: { 
        type: String, 
        default: () => crypto.randomBytes(4).toString('hex') 
    },
    name: { 
        type: String, 
        required: [true, 'Section Name is required'], 
        trim: true,
        default: "General Section"
    },
    instructions: { type: String },
    
    // 🛡️ MEMORY GUARD: References Only. 
    // Do NOT embed full question objects here to avoid 16MB Limit.
    questions: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Question',
        required: true
    }],
    
    // Section Logic
    sectionMarks: { type: Number, default: 0 },
    cutoffMarks: { type: Number, default: 0 }, // For Banking
    order: { type: Number, default: 1 },
    
    // Rules
    duration: { type: Number, default: 0 }, // 0 = Inherit Exam Time
    isMandatory: { type: Boolean, default: false },
    shuffleQuestions: { type: Boolean, default: true },
    maxQuestionsToAttempt: { type: Number } // e.g., "Attempt any 5"
}, { _id: true });


/**
 * 💰 ACCESS CONTROL & MONETIZATION
 */
const accessSchema = new mongoose.Schema({
    type: { 
        type: String, 
        enum: Object.values(ACCESS_TYPES), 
        default: ACCESS_TYPES.FREE,
        index: true 
    },
    // Real Money
    price: { type: Number, default: 0, min: 0 },
    discountPrice: { type: Number, default: 0, min: 0 },
    currency: { type: String, default: 'INR' },
    
    // Virtual Money
    coinCost: { type: Number, default: 0, min: 0 },
    
    // Access Rules
    validityDays: { type: Number, default: 365 },
    expiresAt: { type: Date },
    maxAttempts: { type: Number, default: 9999 }, // 9999 = Unlimited
    
    // Security
    accessCode: { type: String, select: false }, // Password protected
    allowedEmails: [String], // Whitelist
    allowedBatches: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Batch' }]
}, { _id: false });


/**
 * 🏆 REWARDS & GAMIFICATION
 */
const rewardSchema = new mongoose.Schema({
    // Experience Points
    xpOnCompletion: { type: Number, default: 50 },
    xpOnPass: { type: Number, default: 100 },
    xpOnPerfect: { type: Number, default: 500 },
    
    // Coins
    coinReward: { type: Number, default: 10 },
    
    // Digital Assets
    badgeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Badge' },
    certificateTemplateId: { type: String }, // Link to PDF Generator Template
    
    // Threshold
    minScoreForReward: { type: Number, default: 35 } // % Percentage
}, { _id: false });


/**
 * ⚙️ ENGINE CONFIGURATION
 */
const configSchema = new mongoose.Schema({
    // Grading
    negativeMarking: { type: Number, default: 0.25, min: 0, max: 5 }, // Marks to deduct
    passPercentage: { type: Number, default: 33 },
    
    // Security / Proctoring
    isProctored: { type: Boolean, default: false },
    fullScreenMode: { type: Boolean, default: false },
    disableTabSwitch: { type: Boolean, default: false },
    webcamRequired: { type: Boolean, default: false },
    deviceRestriction: { type: String, enum: ['ANY', 'MOBILE', 'DESKTOP'], default: 'ANY' },
    
    // UX / Behavior
    shuffleQuestions: { type: Boolean, default: true },
    shuffleOptions: { type: Boolean, default: false },
    showResultsInstant: { type: Boolean, default: true },
    showLeaderboard: { type: Boolean, default: true },
    enableCalculator: { type: Boolean, default: false },
    enableQuestionPalette: { type: Boolean, default: true },
    
    // Post-Exam
    showSolutionsAfter: { type: Date }, // Null = Immediately
    allowReview: { type: Boolean, default: true },

    // 📊 EVALUATION POLICY — Controls how "Answered & Marked for Review" are scored
    // true  (NTA Style)      → Evaluated normally (+marks correct | -neg wrong)
    // false (Zero-Marking)   → Treated like unattempted (0 marks, 0 negative)
    evaluateMarked: { type: Boolean, default: true }
}, { _id: false });

// ======================================================================================
// 📜 [SECTION 5] THE MASTER EXAM SCHEMA
// ======================================================================================

const examSchema = new mongoose.Schema({
    // 🆔 IDENTITY & SEO
    // ----------------------------------------------------------------------------------
    title: {
        type: String,
        required: [true, 'Exam Title is required'],
        trim: true,
        minlength: [5, 'Title too short'],
        maxlength: [250, 'Title too long'],
        index: 'text' // Full text search
    },
    slug: { 
        type: String, 
        lowercase: true, 
        unique: true, 
        index: true 
    },
    description: {
        type: String,
        trim: true,
        maxlength: [5000, 'Description limit exceeded']
    },
    thumbnailUrl: { type: String, default: 'https://cdn.aipcportal.in/default.png' },
    bannerUrl: { type: String },
    instructions: { type: String },

    // 🏷️ CATEGORIZATION & METADATA
    // ----------------------------------------------------------------------------------
    category: {
        type: String,
        required: [true, 'Category is required'],
        enum: EXAM_CATEGORIES,
        index: true
    },
    subCategory: { type: String, index: true },
    tags: {
        type: [String],
        validate: [arr => arr.length <= 25, 'Max 25 tags allowed']
    },
    difficulty: { 
        type: String, 
        enum: DIFFICULTY_LEVELS, 
        default: 'MODERATE',
        index: true 
    },
    languages: { 
        type: [String], 
        default: ["English"],
        enum: LANGUAGES
    },

    // ⏱️ TIMING & LIFECYCLE (State Machine)
    // ----------------------------------------------------------------------------------
    duration: {
        type: Number, // Minutes
        required: [true, 'Duration is required'],
        min: [1, 'Minimum 1 minute'],
        max: [720, 'Maximum 12 hours']
    },
    startTime: { 
        type: Date, 
        required: [true, 'Start Time is required'], 
        index: true 
    },
    endTime: { 
        type: Date, 
        required: [true, 'End Time is required'],
        index: true 
    },
    
    // Status Flow Control
    status: {
        type: String,
        enum: Object.values(EXAM_STATUS),
        default: EXAM_STATUS.DRAFT,
        index: true
    },
    
    version: { type: Number, default: 1 },
    isDeleted: { type: Boolean, default: false, select: false },

    // 🧱 HYBRID STRUCTURE (The Core Logic)
    // ----------------------------------------------------------------------------------
    // 1. UI Structure: Users see sections
    sections: [sectionSchema],
    
    // 2. Grading Structure: Flattened Array of Question IDs
    // ⚠️ CRITICAL: This allows the Grading Engine to run O(1) without parsing sections.
    // It is automatically synced with 'sections' via pre-save hooks.
    questions: [{ 
        type: mongoose.Schema.Types.ObjectId, 
        ref: 'Question',
        select: false // 🛡️ Hidden to save bandwidth on list views
    }],

    // 📊 SCORING CACHE
    // ----------------------------------------------------------------------------------
    totalMarks: { type: Number, default: 0 },
    totalQuestions: { type: Number, default: 0 },
    passMarks: { type: Number, default: 0 },

    // 📦 EMBEDDED MODULES
    // ----------------------------------------------------------------------------------
    access: { type: accessSchema, default: () => ({}) },
    config: { type: configSchema, default: () => ({}) },
    rewards: { type: rewardSchema, default: () => ({}) },

    // 🔗 DECOUPLED ANALYTICS
    // ----------------------------------------------------------------------------------
    analyticsId: { 
        type: mongoose.Schema.Types.ObjectId, 
        ref: 'ExamAnalytics',
        index: true
    },

    // 👤 OWNERSHIP & ACL
    // ----------------------------------------------------------------------------------
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    /** Platform-wide exams visible in all users’ exam lists (e.g. super-admin curated). */
    isGlobal: { type: Boolean, default: false, index: true },
    authorName: { type: String, default: "AIPC Team" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    
    // Multi-Admin / Creator Collaboration
    collaborators: [{
        user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        role: { type: String, enum: ['EDITOR', 'VIEWER'], default: 'VIEWER' }
    }]

}, {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true },
    minimize: false // Ensures nested default objects are saved
});

// ======================================================================================
// ⚡ INDEXES (Query latency targets)
// - Supports fast "list upcoming exams" queries: filter by status + sort by startTime
// ======================================================================================
examSchema.index({ status: 1, startTime: 1 });

// ======================================================================================
// 🪝 [SECTION 6] MIDDLEWARE & AUTOMATION (The Brain)
// ======================================================================================

/**
 * 🧠 PRE-SAVE HOOK
 * Handles data integrity, flattening, slug generation, and analytics binding.
 */
examSchema.pre('save', async function(next) {
    
    // 1. GENERATE SLUG (Collision Proof)
    if (this.isModified('title') || this.isNew) {
        const baseSlug = slugify(this.title, { lower: true, strict: true });
        const randomHex = crypto.randomBytes(3).toString('hex');
        this.slug = `${baseSlug}-${randomHex}`;
    }

    // 2. BIND ANALYTICS (Self-Healing)
    // If analytics document is missing, flag it for creation in post-save
    if (this.isNew && !this.analyticsId) {
        this._needsAnalytics = true;
    }

    // 3. DATE LOGIC VALIDATION
    if (this.startTime && this.endTime && this.startTime >= this.endTime) {
        return next(new Error('Start Time must be before End Time.'));
    }

    // 4. ⚡ HYBRID SYNC: FLATTEN SECTIONS
    // Only runs if sections are modified to save CPU.
    // Converts [ {questions: [1,2]}, {questions: [3,4]} ] -> questions: [1,2,3,4]
    if (this.isModified('sections')) {
        const flatQuestions = [];
        let calcTotalQuestions = 0;
        
        for (const section of this.sections) {
            if (section.questions && section.questions.length > 0) {
                flatQuestions.push(...section.questions);
                calcTotalQuestions += section.questions.length;
            }
        }
        
        // 🛡️ MAX LIMIT GUARD
        if (calcTotalQuestions > 1000) {
            return next(new Error('Exam exceeds 1000 questions. Please split into parts.'));
        }

        this.questions = flatQuestions;
        this.totalQuestions = calcTotalQuestions;
    }

    // 5. AUTO-CALCULATE PASS MARKS
    // If not set, use percentage from config
    if (!this.passMarks && this.totalMarks && this.config.passPercentage) {
        this.passMarks = Math.floor(this.totalMarks * (this.config.passPercentage / 100));
    }

    // 6. VERSIONING TRIGGER
    // If specific fields change, flag for snapshot
    if (!this.isNew && (this.isModified('questions') || this.isModified('config'))) {
        this.version = (this.version || 1) + 1;
        this._needsSnapshot = true;
    }

    // 7. STATUS AUTOMATION
    const now = new Date();
    if (this.status === EXAM_STATUS.PUBLISHED && now > this.endTime) {
        this.status = EXAM_STATUS.COMPLETED;
    }

    next();
});

/**
 * 🧠 POST-SAVE HOOK (Async / Non-Blocking)
 * Handles Analytics creation and Version snapshots.
 */
examSchema.post('save', async function(doc) {
    
    // A. Create Analytics Doc
    if (doc._needsAnalytics) {
        try {
            // Using findOneAndUpdate with upsert for race-condition safety
            const analytics = await ExamAnalytics.findOneAndUpdate(
                { examId: doc._id },
                { $setOnInsert: { examId: doc._id } },
                { upsert: true, new: true }
            );
            // Silent update to avoid infinite save loop
            await mongoose.model('Exam').updateOne({ _id: doc._id }, { analyticsId: analytics._id });
        } catch (e) {
            console.error(`[Titan Model] Analytics Init Failed for ${doc._id}:`, e);
        }
    }

    // B. Create Version Snapshot
    if (doc._needsSnapshot) {
        try {
            await ExamVersion.create({
                examId: doc._id,
                version: doc.version - 1, // Save previous version state
                snapshot: doc.toObject(),
                changeLog: "Auto-generated snapshot",
                editorId: doc.updatedBy || doc.createdBy
            });
        } catch (e) {
            console.error(`[Titan Model] Snapshot Failed for ${doc._id}:`, e);
        }
    }
});

// ======================================================================================
// ⚡ [SECTION 7] INSTANCE METHODS (Business Logic)
// ======================================================================================

/**
 * 🟢 isActive (Virtual)
 * Determines if the exam is currently playable.
 */
examSchema.virtual('isActive').get(function() {
    const now = new Date();
    return (
        (this.status === EXAM_STATUS.PUBLISHED || this.status === EXAM_STATUS.LIVE_EVENT) &&
        now >= this.startTime &&
        now <= this.endTime
    );
});

/**
 * 🔒 canAccess(user)
 * Determines if a specific user is allowed to take the exam.
 * Handles Free, Premium, Paid, Private, and Institute logic.
 */
examSchema.methods.canAccess = function(user) {
    if (!user) return false;

    // 1. Admin/Superadmin Override
    if (user.role === 'admin' || user.role === 'superadmin') return true;

    // 2. Creator/Collaborator Override
    if (this.createdBy.toString() === user._id.toString()) return true;
    if (this.collaborators.some(c => c.user.toString() === user._id.toString())) return true;

    // 3. Free Logic
    if (this.access.type === ACCESS_TYPES.FREE) return true;

    // 4. Premium Subscription Logic
    if (this.access.type === ACCESS_TYPES.PREMIUM) {
        // Check user.isPremium AND expiry
        return user.isPremium === true && (!user.premiumExpiry || new Date(user.premiumExpiry) > new Date());
    }

    // 5. Paid / Private Logic
    if (this.access.type === ACCESS_TYPES.PAID || this.access.type === ACCESS_TYPES.PRIVATE) {
        return user.purchasedExams && user.purchasedExams.includes(this._id);
    }

    // 6. Institute/Batch Logic
    if (this.access.type === ACCESS_TYPES.INSTITUTE) {
        return user.batchId && this.access.allowedBatches.includes(user.batchId);
    }

    return false;
};

/**
 * 🎮 getPlayableVersion()
 * Sanitizes the exam object for the student frontend.
 * Removes sensitive data (Answers, Analytics, Admin Metadata).
 */
examSchema.methods.getPlayableVersion = function() {
    const examObj = this.toObject();

    // 1. Deep Clean Questions (Strip Answers)
    if (examObj.sections) {
        examObj.sections = examObj.sections.map(sec => ({
            ...sec,
            questions: sec.questions.map(q => {
                // If question is populated object
                if (typeof q === 'object' && q !== null) {
                    const { correctAnswer, explanation, solution, internalNotes, ...safeQ } = q;
                    
                    // Strip 'isCorrect' from options
                    if (safeQ.options) {
                        safeQ.options = safeQ.options.map(opt => {
                            const { isCorrect, ...safeOpt } = opt;
                            return safeOpt;
                        });
                    }
                    return safeQ;
                }
                // If ID only, allow it (will be fetched securely later)
                return q;
            })
        }));
    }

    // 2. Remove Sensitive Fields
    delete examObj.access.accessCode;
    delete examObj.analyticsId;
    delete examObj.questions; // Hide flat index
    delete examObj.collaborators;
    delete examObj.history;
    delete examObj.isDeleted;
    delete examObj.updatedBy;
    delete examObj.__v;

    return examObj;
};

// ======================================================================================
// 📊 [SECTION 8] STATIC METHODS (Atomic Analytics Engine)
// ======================================================================================

/**
 * ⚡ updateAnalyticsAtomic(examId, data)
 * Thread-safe update of the decoupled analytics collection.
 * Uses MongoDB Atomic Operators ($inc, $max) to handle 50k+ concurrency.
 */
examSchema.statics.updateAnalyticsAtomic = async function(examId, { score, isPass, rating, timeTaken }) {
    // 1. Prepare Update Operation
    const updateOps = {
        $inc: {
            totalAttempts: 1,
            sumScore: score,
            sumTimeTaken: timeTaken || 0
        },
        $max: { highestScore: score },
        $min: { lowestScore: score }
    };

    // 2. Conditional Increments
    if (isPass) updateOps.$inc.totalPass = 1;
    else updateOps.$inc.totalFail = 1;

    if (rating) {
        updateOps.$inc.ratingSum = rating;
        updateOps.$inc.ratingCount = 1;
    }

    // 3. Fire & Forget Atomic Update
    // We update the Analytics collection directly via examId
    await ExamAnalytics.findOneAndUpdate({ examId: examId }, updateOps);
};

/**
 * 🔍 searchPublic(filters)
 * Optimized search for marketplace/dashboard using Lean Queries.
 */
examSchema.statics.searchPublic = function({ query, category, difficulty, page = 1, limit = 10 }) {
    const filter = { 
        status: { $in: [EXAM_STATUS.PUBLISHED, EXAM_STATUS.LIVE_EVENT] },
        isDeleted: false
    };

    if (query) filter.$text = { $search: query };
    if (category && category !== 'ALL') filter.category = category;
    if (difficulty && difficulty !== 'ALL') filter.difficulty = difficulty;

    return this.find(filter)
        .select('title slug thumbnailUrl category duration totalMarks access.type access.price startTime difficulty')
        .sort({ startTime: -1, createdBy: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(); // Faster JSON return
};

// ======================================================================================
// 🏁 [SECTION 9] EXPORTS
// ======================================================================================

const Exam = mongoose.model('Exam', examSchema);

// Exporting auxiliary models for use in other controllers/services
export { ExamAnalytics, ExamVersion };
export default Exam;
