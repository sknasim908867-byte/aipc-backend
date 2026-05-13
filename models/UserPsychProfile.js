/**
 * ======================================================================================
 * 🧠 USER PSYCHOLOGY PROFILE MODEL
 * ======================================================================================
 * Stores a compressed behavioral profile for each user.
 * Used by the feed algorithm to deliver personalized, high-dopamine content.
 *
 * Architecture:
 * - Top-level fields = fast-read summary (used directly in feed queries)
 * - compressedData   = gzip Buffer of full behavioral event history (stored in MongoDB)
 *
 * Update frequency: Every 15 minutes for active users (via PsychProfilerService)
 * ======================================================================================
 */

import mongoose from "mongoose";

const UserPsychProfileSchema = new mongoose.Schema({
    // ── Identity ────────────────────────────────────────────────
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        unique: true,
        index: true
    },

    // ── Fast-Read: Top interest categories (max 10, sorted by score desc) ──
    // Example: [{ category: 'SSC', score: 87 }, { category: 'Medical', score: 42 }]
    topCategories: [{
        category: { type: String },
        score:    { type: Number, default: 0 }
    }],

    // ── Fast-Read: Top keywords extracted from interactions ──
    // Example: ['reasoning', 'current affairs', 'anatomy']
    topKeywords: [{ type: String }],

    // ── Fast-Read: Content preference ──
    contentPreference: {
        banksRatio:   { type: Number, default: 0.5 },  // 0 = prefers posts, 1 = prefers banks
        paidInterest: { type: Boolean, default: false } // has purchased paid content
    },

    // ── Fast-Read: Engagement level ──
    engagementLevel: {
        type: String,
        enum: ['high', 'medium', 'low', 'new'],
        default: 'new'
    },

    // ── Fast-Read: Peak active hours (0-23) — max 5 ──
    peakHours: [{ type: Number, min: 0, max: 23 }],

    // ── Compressed detailed behavioral data (gzip Buffer) ──
    // Decompressed structure:
    // {
    //   categoryScores: { SSC: 87, Medical: 42, ... },
    //   keywordScores:  { reasoning: 30, anatomy: 20, ... },
    //   recentTags: ['SSC', 'Quant', ...],  // last 50 tags interacted with
    //   hourlyActivity: [0,0,0,3,5,...],   // 24-element array
    //   eventCount: { like: 45, import: 12, study: 8, purchase: 1 },
    //   topFollowingCategories: ['SSC', 'Banking']
    // }
    compressedData: { type: Buffer, default: null },

    // ── Version counter — increment on every profile rebuild ──
    version: { type: Number, default: 0 },

    lastUpdated: { type: Date, default: Date.now }

}, {
    timestamps: true
});

// Compound index for fast profile lookups
UserPsychProfileSchema.index({ userId: 1, lastUpdated: -1 });

const UserPsychProfile = mongoose.models.UserPsychProfile ||
    mongoose.model('UserPsychProfile', UserPsychProfileSchema);

export default UserPsychProfile;
