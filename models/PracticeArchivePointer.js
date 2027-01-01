import mongoose from "mongoose";

/** Strict 1-year retention: 365 days in seconds / milliseconds */
export const PRACTICE_RETENTION_DAYS = 365;
export const PRACTICE_RETENTION_SECONDS = PRACTICE_RETENTION_DAYS * 24 * 60 * 60;
export const PRACTICE_RETENTION_MS = PRACTICE_RETENTION_SECONDS * 1000;

/**
 * Ultra-lightweight MongoDB pointer ONLY (~400 bytes/session).
 * Full question text, options, user answers, and explanations live strictly
 * gzip-compressed in Cloudflare R2 (`practice-logs/{userId}/{YYYY-MM}/{sessionId}.json.gz`).
 * Auto-expires after 1 year via MongoDB TTL index AND R2 cleanup cron.
 */
const practiceArchivePointerSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
        sessionId: { type: String, required: true, unique: true, trim: true },
        dateKey: { type: String, required: true, index: true },
        weekKey: { type: String, required: true, index: true },
        examSlug: { type: String, default: "general", trim: true },
        examLabel: { type: String, default: "", trim: true, maxlength: 80 },

        // Cloudflare R2 link ONLY — zero question/answer arrays in MongoDB!
        r2Key: { type: String, required: true, trim: true },
        r2Url: { type: String, required: true, trim: true },
        rawBytes: { type: Number, default: 0 },
        gzipBytes: { type: Number, default: 0 },

        // Compact numeric stats for instant dashboard/history reads
        mode: { type: String, enum: ["practice", "exam"], default: "practice" },
        timerSecPerQ: { type: Number, default: 0 },
        positiveMark: { type: Number, default: 1 },
        negativeMark: { type: Number, default: 0 },
        finalScore: { type: Number, default: 0 },
        maxScore: { type: Number, default: 10 },
        total: { type: Number, required: true, min: 1, max: 50 },
        correct: { type: Number, default: 0 },
        wrong: { type: Number, default: 0 },
        skipped: { type: Number, default: 0 },
        accuracyPct: { type: Number, default: 0 },
        timeSec: { type: Number, default: 0 },

        // Target & weekly upgrade flags
        dailyMcqAfter: { type: Number, default: 0 },
        dailyGoalAfter: { type: Number, default: 0 },
        dailyGoalMet: { type: Boolean, default: false },
        targetUpgraded: { type: Boolean, default: false },
        weeklyMcqTotal: { type: Number, default: 0 },
        weeklyTarget: { type: Number, default: 150 },
        weeklyLevel: { type: Number, default: 1 },
        weeklyUpgraded: { type: Boolean, default: false },

        // Explicit 1-year expiry for TTL + paired R2 deletion cron
        expiresAt: {
            type: Date,
            required: true,
            default: () => new Date(Date.now() + PRACTICE_RETENTION_MS),
        },
    },
    { timestamps: true }
);

practiceArchivePointerSchema.index({ userId: 1, createdAt: -1 });
practiceArchivePointerSchema.index({ userId: 1, weekKey: 1 });
practiceArchivePointerSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.models.PracticeArchivePointer
    || mongoose.model("PracticeArchivePointer", practiceArchivePointerSchema);
