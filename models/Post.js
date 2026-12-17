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

    comments: [{
        author: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        text: { type: String, required: true, maxlength: 500, trim: true },
        isDeleted: { type: Boolean, default: false },
        createdAt: { type: Date, default: Date.now },
    }],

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
        enum: ['post', 'bank_share', 'bank_repost', 'result_share', 'study_progress', 'challenge', 'challenge_activity', 'mcq', 'video', 'reel', 'exam_countdown', 'note_share', 'youtube'],
        default: 'post',
        index: true
    },

    /** YouTube class video / playlist shared to feed (type `youtube`). */
    youtubeMeta: {
        youtubeUrl: { type: String, default: null, maxlength: 500 },
        videoId: { type: String, default: null, maxlength: 20 },
        playlistId: { type: String, default: null, maxlength: 80 },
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
        tags: { type: [String], default: [] },
        /** Subset share — selected MCQ ids from the bank */
        selectedQuestionIds: { type: [String], default: [] },
        selectedCount: { type: Number, default: 0 },
        /** Feed preview snippets (question text only, no answers) */
        previewQuestions: [{
            question: { type: String, default: '' },
            options: [{ type: String }],
        }],
        noteDocumentUrl: { type: String, default: null, maxlength: 900 },
        pageCount: { type: Number, default: 0 },
        attachmentKind: { type: String, enum: ['pdf', 'text', 'bank', 'none'], default: 'none' },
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

    // ── STUDY JOURNEY PROGRESS SHARE ─────────────────────────────────────
    studyProgressMeta: {
        shareToken:   { type: String, default: null, index: true },
        dateKey:      { type: String, default: '' },
        mcqDone:      { type: Number, default: 0 },
        dailyGoal:    { type: Number, default: 0 },
        examSlug:     { type: String, default: '' },
        skillBand:    { type: String, default: 'starter' },
        streak:       { type: Number, default: 0 },
        marksNet:     { type: Number, default: 0 },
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
        prizeUnit:        { type: String, default: 'silver' },
        questionCount:    { type: Number, default: 0 },
        bankTitle:        { type: String, default: '' },
        creatorCorrect:   { type: Number, default: 0 },
    },

    /** User-created exam countdown / notification card (feed + push to targetExams cohort). */
    examCountdownMeta: {
        examName:       { type: String, default: '', maxlength: 200 },
        examDate:       { type: Date, default: null },
        prizeText:      { type: String, default: '', maxlength: 300 },
        attachmentKind: { type: String, enum: ['jpeg', 'pdf', 'webp', 'png', 'none'], default: 'none' },
        documentUrl:    { type: String, default: null, maxlength: 900 },
        reviewStatus:   { type: String, enum: ['active', 'under_review', 'removed'], default: 'active' },
        /** YYYY-MM-DD — last daily prep reminder push for this post (not the initial alert). */
        lastDailyReminderYmd: { type: String, default: '', maxlength: 10 },
    },

    /** Countdown end (usually examDate) — used for feed badge + TTL-style UX. */
    expiresAt: { type: Date, default: null, index: true },

    /** PDF/text notes shared to feed (max 3MB for PDF). */
    noteMeta: {
        attachmentKind: { type: String, enum: ['pdf', 'text', 'none'], default: 'none' },
        documentUrl: { type: String, default: null, maxlength: 900 },
        pageCount: { type: Number, default: 0 },
        previewText: { type: String, default: '', maxlength: 2000 },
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

// For You / Trending list queries (isDeleted + isHidden + sort)
postSchema.index({ isDeleted: 1, isHidden: 1, _id: -1 });
postSchema.index({ isDeleted: 1, isHidden: 1, engagementScore: -1, createdAt: -1 });
postSchema.index({ isDeleted: 1, isHidden: 1, createdAt: -1 });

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
