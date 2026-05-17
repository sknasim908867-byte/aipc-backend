/**
 * ======================================================================================
 * ⚔️ CHALLENGE MODEL (v1.0 — Share & Compete Engine)
 * ======================================================================================
 * Supports free and paid challenges linked to a QuestionBank exam.
 * Participants join, take the same exam, and are ranked by:
 *   1. Score (desc)  2. Wrong answers (asc)  3. Time taken (asc)
 * Paid challenges distribute silver/gold coin prizes via BullMQ on expiry.
 * Designed for 50K+ users on 1GB VPS — lean queries, Redis-cached leaderboard.
 * ======================================================================================
 */

import mongoose from "mongoose";
import crypto from "crypto";

// ── Participant subdocument ─────────────────────────────────────────────────
const participantSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    // Reference to the Result document after they complete the exam
    resultId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Result",
        default: null
    },
    // Denormalized from result for fast leaderboard (no populate needed)
    score:        { type: Number, default: 0 },
    correctAnswers: { type: Number, default: 0 },
    wrongAnswers: { type: Number, default: 0 },
    timeTaken:    { type: Number, default: 0 }, // seconds
    rank:         { type: Number, default: 0 },

    hasCompleted: { type: Boolean, default: false },
    joinedAt:     { type: Date,   default: Date.now },
    completedAt:  { type: Date,   default: null },

    // 2-Phase Commit guard — true once wallet has been credited on expiry
    prizePaid:    { type: Boolean, default: false }
}, { _id: false });

// ── Prize distribution tier ──────────────────────────────────────────────────
const prizeSchema = new mongoose.Schema({
    rank:   { type: Number, required: true },         // 1st, 2nd, 3rd …
    amount: { type: Number, required: true, min: 0 },
    unit:   { type: String, enum: ['silver', 'gold'], default: 'silver' }
}, { _id: false });

// ── Main challenge schema ─────────────────────────────────────────────────────
const challengeSchema = new mongoose.Schema({

    // ── IDENTITY ──────────────────────────────────────────────────────────────
    creator: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
        index: true
    },

    // The exam students take when they join
    bankId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "QuestionBank",
        required: true
    },

    title:       { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 400, default: "" },

    // ── TYPE & PRICING ─────────────────────────────────────────────────────────
    type: {
        type: String,
        enum: ['free', 'paid'],
        default: 'free',
        index: true
    },

    // Entry fee for paid challenges
    entryFee: {
        amount: { type: Number, default: 0, min: 0 },
        unit:   { type: String, enum: ['silver', 'gold'], default: 'silver' }
    },

    // Prize pool — rank-based distribution
    prizeDistribution: { type: [prizeSchema], default: [] },

    // Total prize pool collected (entryFee.amount × participantCount)
    prizePoolTotal: { type: Number, default: 0 },

    // ── STATUS & TIMING ────────────────────────────────────────────────────────
    status: {
        type: String,
        enum: ['active', 'expired', 'cancelled'],
        default: 'active',
        index: true
    },

    // Default: 7 days from creation. Creator can override.
    expiresAt: {
        type: Date,
        default: () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    },

    // The date when results are published and prizes are distributed.
    // Must be <= 7 days from creation. BullMQ job fires at this date.
    // Defaults to expiresAt if not specified.
    publishDate: {
        type: Date,
        default: null
    },

    // Platform fee deducted from each prize payout (percentage, 0-100).
    // Default: 30% (platform keeps 30%, winner gets 70%).
    platformRake: {
        type: Number,
        default: 30,
        min: 0,
        max: 100
    },

    // 2-Phase Commit flag: true while prize payout loop is in-flight.
    // On crash/retry, the worker checks prizePaid on each participant
    // to ensure idempotent, no-double-pay behaviour.
    prizesPending: {
        type: Boolean,
        default: false
    },

    // ── SHARE TOKEN ────────────────────────────────────────────────────────────
    // Short token for /challenge/c/:shareToken public URL
    shareToken: {
        type: String,
        unique: true,
        default: () => crypto.randomBytes(8).toString("hex") // 16-char hex
    },

    // ── PARTICIPANTS ───────────────────────────────────────────────────────────
    participants: { type: [participantSchema], default: [] },

    // Denormalized count for fast card rendering (no array length needed)
    participantCount: { type: Number, default: 0 },

    // ── LINKED FEED POST ──────────────────────────────────────────────────────
    // The Post document created when creator shares this challenge to feed
    feedPostId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Post",
        default: null
    },

    // ── CREATOR STATS (denormalized at creation for public page) ──────────────
    creatorMeta: {
        name:          { type: String, default: "" },
        photoUrl:      { type: String, default: "" },
        totalGiveaway: { type: Number, default: 0 }, // total coins given away by creator
        freeChallenges:{ type: Number, default: 0 }  // how many free challenges creator made
    },

    // Creator's score snapshot at challenge creation time (from the result they shared)
    creatorScore: {
        score:            { type: Number, default: 0 },
        percentage:       { type: Number, default: 0 },
        correct:          { type: Number, default: 0 },
        wrong:            { type: Number, default: 0 },
        timeTakenSeconds: { type: Number, default: 0 }
    },

    // ── BANK META (denormalized for cards, no populate) ───────────────────────
    bankMeta: {
        title:         { type: String, default: "" },
        questionCount: { type: Number, default: 0 },
        subject:       { type: String, default: "" },
        thumbnailUrl:  { type: String, default: "" }
    },

    // ── FIXED PAPER (optional) ─────────────────────────────────────────────────
    // When set (e.g. from creator's result when the challenge is created), every
    // entrant receives the same ordered QuestionBank _ids — fair comparison.
    paperQuestionIds: {
        type: [mongoose.Schema.Types.ObjectId],
        default: undefined
    }

}, {
    timestamps: true,
    toJSON:   { virtuals: true },
    toObject: { virtuals: true }
});

// ── INDEXES ───────────────────────────────────────────────────────────────────

// Public listing: active challenges sorted by newest
challengeSchema.index({ status: 1, type: 1, createdAt: -1 });

// Creator's challenge history
challengeSchema.index({ creator: 1, createdAt: -1 });

// Participant lookup (check if user already joined)
challengeSchema.index({ "participants.userId": 1 });

// Auto-cleanup: remove expired challenges 7 days after expiry
// (grace period so users can still see results briefly)
challengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

// ── UTILITY METHOD ────────────────────────────────────────────────────────────

/**
 * Rank all completed participants using:
 *   1. Score (desc)  2. Wrong answers (asc)  3. Time taken (asc)
 * Tied on all three → same rank.
 * Returns sorted array with rank numbers set.
 */
challengeSchema.methods.computeRanks = function () {
    const completed = this.participants.filter(p => p.hasCompleted);

    completed.sort((a, b) => {
        if (b.score !== a.score)             return b.score - a.score;
        if (a.wrongAnswers !== b.wrongAnswers) return a.wrongAnswers - b.wrongAnswers;
        return a.timeTaken - b.timeTaken;
    });

    let rank = 1;
    completed.forEach((p, i) => {
        if (i > 0) {
            const prev = completed[i - 1];
            const sameGroup =
                p.score        === prev.score &&
                p.wrongAnswers === prev.wrongAnswers &&
                p.timeTaken    === prev.timeTaken;
            if (!sameGroup) rank = i + 1;
        }
        p.rank = rank;
    });

    return completed;
};

const Challenge = mongoose.models.Challenge || mongoose.model("Challenge", challengeSchema);
export default Challenge;
