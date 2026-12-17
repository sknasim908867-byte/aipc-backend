import mongoose from "mongoose";

/**
 * Persistent study squad (same exam cohort). Does NOT auto-expire.
 */
const studySquadSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true, maxlength: 40 },
        leaderId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
        memberIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
        examSlug: { type: String, default: "", index: true },
        skillBand: { type: String, default: "starter", index: true },
        status: {
            type: String,
            enum: ["idle", "searching", "in_battle"],
            default: "idle",
            index: true,
        },
        activeBattleId: { type: mongoose.Schema.Types.ObjectId, ref: "StudySquadBattle", default: null },
    },
    { timestamps: true }
);

studySquadSchema.index({ examSlug: 1, skillBand: 1, status: 1 });

export default mongoose.models.StudySquad
    || mongoose.model("StudySquad", studySquadSchema);
