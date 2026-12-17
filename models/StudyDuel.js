import mongoose from "mongoose";

const RETENTION_SECONDS = 90 * 24 * 60 * 60;

const studyDuelSchema = new mongoose.Schema(
    {
        challengerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
        opponentId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
        examSlug: { type: String, default: "", index: true },
        status: {
            type: String,
            enum: ["pending", "active", "completed", "declined", "expired"],
            default: "pending",
            index: true,
        },
        challengerMcq: { type: Number, default: 0 },
        opponentMcq: { type: Number, default: 0 },
        targetMcq: { type: Number, default: 30 },
        winnerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        expiresAt: { type: Date, required: true, index: true },
        message: { type: String, default: "", trim: true, maxlength: 200 },
    },
    { timestamps: true }
);

studyDuelSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });

export default mongoose.models.StudyDuel
    || mongoose.model("StudyDuel", studyDuelSchema);
