import mongoose from "mongoose";
import { extractYoutubeVideoId } from "../utils/extractYoutubeVideoId.js";

const tutorialSchema = new mongoose.Schema(
    {
        title: { type: String, required: true, trim: true, maxlength: 200 },
        youtubeUrl: { type: String, required: true, trim: true, maxlength: 500 },
        videoId: { type: String, required: true, trim: true, maxlength: 32 },
        isActive: { type: Boolean, default: true },
    },
    { timestamps: true }
);

tutorialSchema.index({ isActive: 1, createdAt: -1 });
tutorialSchema.index({ videoId: 1 });

tutorialSchema.pre("validate", function normalizeVideoId(next) {
    if (this.videoId) {
        this.videoId = String(this.videoId).trim();
    }
    if ((!this.videoId || !this.videoId.length) && this.youtubeUrl) {
        const id = extractYoutubeVideoId(this.youtubeUrl);
        if (id) this.videoId = id;
    }
    next();
});

tutorialSchema.set("toJSON", {
    virtuals: true,
    transform: (_doc, ret) => {
        if (ret._id) {
            ret.id = ret._id.toString();
            delete ret._id;
        }
        delete ret.__v;
        return ret;
    },
});

export default mongoose.models.Tutorial || mongoose.model("Tutorial", tutorialSchema);
