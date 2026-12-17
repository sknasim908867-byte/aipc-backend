import mongoose from "mongoose";

const pushEngagementEventSchema = new mongoose.Schema(
    {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
        campaignId: { type: String, index: true },
        pushType: { type: String, default: "exam_daily_update", index: true },
        event: { type: String, enum: ["sent", "click", "open"], required: true, index: true },
        examName: { type: String, default: "" },
        meta: { type: mongoose.Schema.Types.Mixed, default: {} },
    },
    { timestamps: true },
);

pushEngagementEventSchema.index({ createdAt: -1 });
pushEngagementEventSchema.index({ campaignId: 1, event: 1 });

export default mongoose.models.PushEngagementEvent
    || mongoose.model("PushEngagementEvent", pushEngagementEventSchema);
