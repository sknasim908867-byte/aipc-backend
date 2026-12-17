import mongoose from "mongoose";
import { feedDB } from "../config/db.js";

/**
 * Feed analytics events (stored on FEED_DB_URI).
 * Uses legacy collection `useractions` so existing documents remain readable.
 * `action` is canonical; `actionType` is optional for older rows.
 */
const userBehaviorSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true,
        },
        postId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Post",
            required: true,
            index: true,
        },
        action: {
            type: String,
            enum: [
                "view",
                "like",
                "comment",
                "share",
                "more",
                "mcq_correct",
                "mcq_wrong",
                "watchTime",
                "deep_learning",
                "image_fullscreen",
            ],
            index: true,
        },
        /** @deprecated Same as `action`; kept for legacy documents. */
        actionType: {
            type: String,
            enum: [
                "view",
                "like",
                "comment",
                "share",
                "more",
                "mcq_correct",
                "mcq_wrong",
                "watchTime",
                "deep_learning",
                "image_fullscreen",
            ],
            index: true,
        },
        watchTimeSeconds: { type: Number, default: 0, min: 0, max: 3600 },
        categoryTag: { type: String, default: "General", trim: true, index: true },
        /** 1 (easy) — 5 (hard); aligns with Post.difficultyLevel */
        difficulty: { type: Number, min: 1, max: 5, default: 3 },
        /** @deprecated Use `difficulty`; kept for legacy reads. */
        difficultyLevel: { type: Number, min: 1, max: 5 },
    },
    { timestamps: true, strict: false }
);

userBehaviorSchema.index({ userId: 1, createdAt: -1 });
userBehaviorSchema.index({ userId: 1, categoryTag: 1, createdAt: -1 });
userBehaviorSchema.index({ postId: 1, createdAt: -1 });
userBehaviorSchema.index({ postId: 1, userId: 1, createdAt: -1 });

const UserBehavior =
    feedDB.models.UserBehavior || feedDB.model("UserBehavior", userBehaviorSchema, "useractions");

export default UserBehavior;
