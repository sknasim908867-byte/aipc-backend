import mongoose from "mongoose";
import crypto from "crypto";

const variationSchema = new mongoose.Schema(
    {
        compressedText: {
            type: Buffer,
            required: true,
        },
        variationScore: {
            type: Number,
            default: 0,
        },
        /** English | Hindi — omit on legacy rows (treated as English for selection) */
        language: {
            type: String,
            required: false,
            trim: true,
            maxlength: 32,
        },
    },
    { _id: false }
);

/**
 * Zipped answer cache + per-variation learning signals for AIPC Support (MongoDB).
 * `question` is indexed for $text search; `questionKey` dedupes normalized queries.
 * Legacy `compressedAnswer` is optional — migrated to `variations` on read.
 */
const supportCacheSchema = new mongoose.Schema(
    {
        question: {
            type: String,
            required: true,
            trim: true,
            maxlength: 4000,
        },
        questionKey: {
            type: String,
            required: true,
            index: true,
            unique: true,
        },
        /** @deprecated Prefer `variations`; kept for backward compatibility until migrated */
        compressedAnswer: {
            type: Buffer,
            required: false,
        },
        variations: {
            type: [variationSchema],
            default: undefined,
        },
        frequency: {
            type: Number,
            default: 1,
            min: 0,
        },
        /** Document-level aggregate / legacy; per-answer scores live on `variations` */
        feedbackScore: {
            type: Number,
            default: 0,
        },
        isProfitDriven: {
            type: Boolean,
            default: false,
        },
        /** Flagged by users as incorrect — excluded from cache serving until reviewed/deleted */
        reported: {
            type: Boolean,
            default: false,
            index: true,
        },
    },
    { timestamps: true }
);

supportCacheSchema.index({ question: "text" });

supportCacheSchema.statics.hashQuestionKey = function hashQuestionKey(normalized) {
    return crypto.createHash("sha256").update(String(normalized || "").trim()).digest("hex");
};

export default mongoose.models.SupportCache || mongoose.model("SupportCache", supportCacheSchema);
