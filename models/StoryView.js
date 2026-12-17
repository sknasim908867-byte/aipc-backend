import mongoose from "mongoose";
import { feedDB } from "../config/db.js";

const storyViewSchema = new mongoose.Schema(
    {
        storyId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Story",
            required: true,
            index: true,
        },
        viewerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true,
        },
        viewedAt: { type: Date, default: Date.now },
    },
    { timestamps: false },
);

storyViewSchema.index({ storyId: 1, viewerId: 1 }, { unique: true });
storyViewSchema.index({ viewerId: 1, viewedAt: -1 });

const StoryView = feedDB.models.StoryView || feedDB.model("StoryView", storyViewSchema);

export default StoryView;
