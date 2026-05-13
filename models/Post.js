/**
 * ======================================================================================
 * 📝 TITAN POST MODEL (v1.0 - Social Feed Engine)
 * ======================================================================================
 * Optimized for 50k+ users on 1GB VPS with MongoDB free tier.
 * Compound indexes for feed algorithm efficiency.
 * ======================================================================================
 */

import mongoose from "mongoose";
import { feedDB } from "../config/db.js";

const postSchema = new mongoose.Schema({
    // ------------------------------------------------
    // 👤 AUTHOR
    // ------------------------------------------------
    author: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
        index: true
    },

    // ------------------------------------------------
    // 📝 CONTENT
    // ------------------------------------------------
    text: {
        type: String,
        trim: true,
        maxlength: [1000, "Post too long (max 1000 chars)"],
        default: ''
    },

    imageUrl: { type: String, default: null, maxlength: 500 },

    /** R2 (or CDN) URL for video / reel media — preferred for short-form delivery. */
    r2MediaUrl: { type: String, default: null, maxlength: 800 },

    /** Direct playable video URL (legacy or non-R2). */
    videoUrl: { type: String, default: null, maxlength: 800 },

    /** HLS master playlist URL (reels / short video after admin or story pipeline). */
    hlsMasterUrl: { type: String, default: null, maxlength: 900 },

    /** Canonical discipline tag for feed ranking (e.g. Medical, Engineering). */
    categoryTag: { type: String, default: "", trim: true, maxlength: 120, index: true },

    /** 1 (easiest) — 5 (hardest); used with MCQ / concept pacing. */
    difficultyLevel: { type: Number, min: 1, max: 5, default: 3, index: true },

    // Exam tags for algorithm targeting
    targetExams: { type: [String], default: [], index: true },

    // SEO keywords / hashtags (100 chars max) — boosts feed ranking
    keywords: { type: String, default: '', maxlength: 200, trim: true },

    // @mentioned user IDs
    mentions: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],

    // ------------------------------------------------
    // 💬 ENGAGEMENT
    // ------------------------------------------------
    likes: { type: [mongoose.Schema.Types.ObjectId], ref: "User", select: false },
    likeCount: { type: Number, default: 0, index: true },

    /** Video / card impressions; Redis buffer flushed periodically (see engagementService). */
    viewCount: { type: Number, default: 0, min: 0 },

    commentCount: { type: Number, default: 0 },

    shareCount: { type: Number, default: 0 },

    // ------------------------------------------------
    // 🚩 MODERATION
    // ------------------------------------------------
    reports: [{
        user: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        reason: { type: String, maxlength: 200, default: "spam" },
        createdAt: { type: Date, default: Date.now }
    }],
    reportCount: { type: Number, default: 0 },
    isHidden: { type: Boolean, default: false }, // Hidden by moderator
    isDeleted: { type: Boolean, default: false, index: true },

    // ------------------------------------------------
    // 🔒 VISIBILITY
    // ------------------------------------------------
    visibility: {
        type: String,
        enum: ['public', 'followers', 'private'],
        default: 'public'
    },

    // ------------------------------------------------
    // 📚 BANK SHARE / REPOST FIELDS
    // ------------------------------------------------
    // type: 'post'         = regular text post (default)
    //       'bank_share'   = user shared a question bank to feed
    //       'bank_repost'  = user re-shared someone else's bank post
    //       'result_share' = user shared their exam result to feed
    //       'challenge'    = user created / promoted a challenge on feed
    type: {
        type: String,
        enum: ['post', 'bank_share', 'bank_repost', 'result_share', 'challenge', 'challenge_activity', 'mcq', 'video', 'reel'],
        default: 'post',
        index: true
    },

    /** Optional inline MCQ for edu-feed posts (type `mcq`). */
    mcq: {
        question: { type: String, default: '' },
        options: [{ type: String }],
        correctIndex: { type: Number, default: 0 },
        correctKey: { type: String, default: '' },
        votes: [{ type: Number }],
        /** Gzip(utf8 markdown) — expanded to `explanationMarkdown` on feed read. */
        explanationGzip: { type: Buffer, default: undefined },
    },

    // Reference to the QuestionBank document
    bankId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'QuestionBank',
        default: null
    },

    // Denormalized bank metadata — avoids DB join on every feed load
    bankMeta: {
        title: { type: String, default: '' },
        questionCount: { type: Number, default: 0 },
        thumbnailUrl: { type: String, default: '' },
        tags: { type: [String], default: [] }
    },

    // How many users imported this bank from this post
    importCount: { type: Number, default: 0 },

    // For bank_repost: reference to the original bank_share post
    originalPostId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Post',
        default: null
    },

    // ── RESULT SHARE FIELDS ────────────────────────────────────────────────
    // For type='result_share': denormalized result snapshot (no heavy populate)
    resultMeta: {
        shareToken:  { type: String, default: null },
        examTitle:   { type: String, default: '' },
        score:       { type: Number, default: 0 },
        totalMarks:  { type: Number, default: 0 },
        percentage:  { type: Number, default: 0 },
        rank:        { type: Number, default: 0 },
        correct:     { type: Number, default: 0 },
        wrong:       { type: Number, default: 0 },
        timeTaken:   { type: Number, default: 0 }  // seconds
    },

    // ── CHALLENGE FIELDS ──────────────────────────────────────────────────
    // For type='challenge': reference + denormalized meta
    challengeId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Challenge',
        default: null
    },
    challengeMeta: {
        shareToken:       { type: String, default: null },
        title:            { type: String, default: '' },
        type:             { type: String, enum: ['free', 'paid', ''], default: '' },
        participantCount: { type: Number, default: 0 },
        expiresAt:        { type: Date,   default: null },
        prizePool:        { type: Number, default: 0 },
        prizeUnit:        { type: String, default: 'silver' }
    },

    // ------------------------------------------------
    // 🔥 ALGORITHM SCORE (Updated periodically)
    // ------------------------------------------------
    // engagementScore = likeCount*2 + commentCount*3 + shareCount*1
    // Used for trending feed mixing
    engagementScore: { type: Number, default: 0, index: true }

}, {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
});

// ======================================================
// 📉 INDEXES (Optimized for feed algorithm)
// ======================================================

// Feed: posts by followed users (sorted by time)
postSchema.index({ author: 1, createdAt: -1, isDeleted: 1 });

// Trending feed: high engagement + recent
postSchema.index({ engagementScore: -1, createdAt: -1 });

// Exam-specific feed
postSchema.index({ targetExams: 1, createdAt: -1 });

// Global feed
postSchema.index({ createdAt: -1, isDeleted: 1 });

// Bank posts lookup (by bankId)
postSchema.index({ bankId: 1, isDeleted: 1 });

// ======================================================
// 🛠️ METHODS
// ======================================================

postSchema.methods.updateEngagement = function() {
    this.engagementScore = (this.likeCount * 2) + (this.commentCount * 3) + (this.shareCount * 1);
};

const Post = feedDB.models.Post || feedDB.model("Post", postSchema);
export default Post;
