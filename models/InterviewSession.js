import mongoose from "mongoose";

const turnSchema = new mongoose.Schema(
    {
        role: { type: String, enum: ["coach", "student"], required: true },
        text: { type: String, required: true, maxlength: 500 },
        grammarScore: { type: Number, default: null },
        fluencyScore: { type: Number, default: null },
        mistakeFix: { type: String, default: "", maxlength: 220 },
        at: { type: Date, default: Date.now },
    },
    { _id: false }
);

/**
 * Compact per-user Spoken English & AI Interview Coach memory.
 * Keeps only the latest 10 turns so the AI picks up exactly where the
 * student left off — fast reads, near-zero DB bloat, 365-day TTL.
 */
const interviewSessionSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
        mode: {
            type: String,
            enum: ["interview", "spoken", "gd"],
            default: "interview",
        },
        targetRole: { type: String, default: "Government / Private Job Interview", trim: true, maxlength: 80 },
        turns: { type: [turnSchema], default: [] },
        lastGrammarScore: { type: Number, default: 0 },
        lastFluencyScore: { type: Number, default: 0 },
        lastConfidenceScore: { type: Number, default: 0 },
        overallScore: { type: Number, default: 0 },
        weakAreas: { type: [String], default: [] },
        turnCount: { type: Number, default: 0 },
        expiresAt: {
            type: Date,
            default: () => new Date(Date.now() + 365 * 24 * 3600 * 1000),
        },
    },
    { timestamps: true }
);

interviewSessionSchema.index({ userId: 1, mode: 1 }, { unique: true });
interviewSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.models.InterviewSession
    || mongoose.model("InterviewSession", interviewSessionSchema);
