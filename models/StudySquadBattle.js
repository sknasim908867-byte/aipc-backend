import mongoose from "mongoose";

const RETENTION_SECONDS = 90 * 24 * 60 * 60;

const studySquadBattleSchema = new mongoose.Schema(
    {
        squadAId: { type: mongoose.Schema.Types.ObjectId, ref: "StudySquad", required: true, index: true },
        squadBId: { type: mongoose.Schema.Types.ObjectId, ref: "StudySquad", required: true, index: true },
        examSlug: { type: String, default: "", index: true },
        skillBand: { type: String, default: "starter" },
        status: {
            type: String,
            enum: ["active", "completed", "cancelled"],
            default: "active",
            index: true,
        },
        squadAMcq: { type: Number, default: 0 },
        squadBMcq: { type: Number, default: 0 },
        targetMcqPerMember: { type: Number, default: 25 },
        winnerSquadId: { type: mongoose.Schema.Types.ObjectId, ref: "StudySquad", default: null },
        rewardsPaid: { type: Boolean, default: false },
        endsAt: { type: Date, required: true, index: true },
    },
    { timestamps: true }
);

studySquadBattleSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });

export default mongoose.models.StudySquadBattle
    || mongoose.model("StudySquadBattle", studySquadBattleSchema);
