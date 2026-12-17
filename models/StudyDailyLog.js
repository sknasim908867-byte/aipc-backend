import mongoose from "mongoose";

const RETENTION_SECONDS = 90 * 24 * 60 * 60;

/**
 * Daily study log — auto-deleted after 90 days (MongoDB TTL).
 */
const studyDailyLogSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
        dateKey: { type: String, required: true, index: true },
        examSlug: { type: String, default: "", index: true },
        skillBand: { type: String, default: "starter" },
        mcqDone: { type: Number, default: 0 },
        mcqCorrect: { type: Number, default: 0 },
        mcqWrong: { type: Number, default: 0 },
        studyMinutes: { type: Number, default: 0 },
        dailyGoal: { type: Number, default: 0 },
        goalMet: { type: Boolean, default: false },
        marksLostEquiv: { type: Number, default: 0 },
        marksRecoveredEquiv: { type: Number, default: 0 },
        lootClaimed: { type: Boolean, default: false },
        examBoostClaimed: { type: Boolean, default: false },
        rescueUsed: { type: Boolean, default: false },
        shareToken: { type: String, default: null, index: true },
        sharedToFeed: { type: Boolean, default: false },
        sharedWhatsApp: { type: Boolean, default: false },
        xpEarned: { type: Number, default: 0 },
    },
    { timestamps: true }
);

studyDailyLogSchema.index({ userId: 1, dateKey: 1 }, { unique: true });
studyDailyLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });

export default mongoose.models.StudyDailyLog
    || mongoose.model("StudyDailyLog", studyDailyLogSchema);
