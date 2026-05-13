import mongoose from "mongoose";
import { feedDB } from "../config/db.js";

/**
 * Self-learning interest state (Feed DB). Updated on every tracked interaction.
 * Category scores are touched with exponential time decay on each write.
 */
const userProfileMatrixSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            unique: true,
            index: true,
        },
        /** Per-category affinity accumulator (decayed on interaction + read) */
        categoryScores: { type: mongoose.Schema.Types.Mixed, default: {} },
        /** Anchor for applying e^(-λ Δt) between writes */
        lastDecaySnapshotAt: { type: Date, default: () => new Date() },
        interactionCount: { type: Number, default: 0 },
        /** Optional taste vector for Atlas $vectorSearch (future) */
        tasteEmbedding: { type: [Number], default: undefined, select: false },
    },
    { timestamps: true }
);

const UserProfileMatrix =
    feedDB.models.UserProfileMatrix ||
    feedDB.model("UserProfileMatrix", userProfileMatrixSchema, "userprofilematrices");

export default UserProfileMatrix;
