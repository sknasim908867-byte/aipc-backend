import mongoose from "mongoose";

/** Portal / admin notices (distinct from scraped govt `Notification` docs). */
const noticeSchema = new mongoose.Schema(
    {
        title: { type: String, required: true, trim: true },
        body: { type: String, default: "", trim: true },
    },
    { timestamps: true }
);

noticeSchema.index({ createdAt: -1 });

export default mongoose.models.Notice || mongoose.model("Notice", noticeSchema);
