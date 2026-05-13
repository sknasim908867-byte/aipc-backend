import mongoose from "mongoose";
import { feedDB } from "../config/db.js";

const storySchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
        index: true,
    },
    mediaFilename: {
        type: String,
        required: true,
        trim: true,
    },
    mediaType: {
        type: String,
        required: true,
        enum: ["image", "video"],
    },
    text: {
        type: String,
        default: "",
        trim: true,
        maxlength: [500, "Text too long"],
    },
    createdAt: {
        type: Date,
        default: Date.now,
    },
    expiresAt: {
        type: Date,
        required: true,
    },

    /** R2 folder id under stories/hls/{id}/ (HLS ladder). */
    hlsVideoId: { type: String, default: null, trim: true, maxlength: 200 },
    /** Public master playlist URL (Cloudflare R2 / CDN). */
    hlsMasterUrl: { type: String, default: null, trim: true, maxlength: 900 },
    videoDurationSec: { type: Number, default: null },
    /** 2×2 PNG as base64 (instant placeholder while first segment loads). */
    firstFrameBlurB64: { type: String, default: null, maxlength: 500 },
});

/** MongoDB removes the document when `expiresAt` is reached (user-defined lifetime, up to 7 days). */
storySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

const Story = feedDB.models.Story || feedDB.model("Story", storySchema);

export default Story;
