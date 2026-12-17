import mongoose from "mongoose";

const RETENTION_SECONDS = 90 * 24 * 60 * 60;

/**
 * Audit / analytics events for admin tracking — 90-day TTL.
 */
const studyJourneyEventSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true, default: null },
        eventType: { type: String, required: true, index: true, trim: true },
        examSlug: { type: String, default: "", index: true },
        skillBand: { type: String, default: "" },
        meta: { type: mongoose.Schema.Types.Mixed, default: {} },
        ipHash: { type: String, default: "" },
    },
    { timestamps: true }
);

studyJourneyEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });

export default mongoose.models.StudyJourneyEvent
    || mongoose.model("StudyJourneyEvent", studyJourneyEventSchema);
