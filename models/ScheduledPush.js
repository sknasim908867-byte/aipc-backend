import mongoose from "mongoose";

const AUDIENCES = ["single", "followers", "broadcast"];

const scheduledPushSchema = new mongoose.Schema(
    {
        audience: { type: String, enum: AUDIENCES, required: true, index: true },
        targetUserId: { type: String, trim: true, default: "" },
        hostUserId: { type: String, trim: true, default: "" },
        excludeUserId: { type: String, trim: true, default: "" },
        payload: {
            title: { type: String, required: true },
            body: { type: String, required: true },
            type: { type: String, default: "system" },
            route: { type: String, default: "" },
            link: { type: String, default: "" },
            imageUrl: { type: String, default: "" },
            actionLabel: { type: String, default: "" },
            senderId: { type: String, default: "" },
            postId: { type: String, default: "" },
            senderAvatar: { type: String, default: "" },
            bigText: { type: String, default: "" },
            badge: { type: String, default: "" },
            promoId: { type: String, default: "" },
            videoUrl: { type: String, default: "" },
            data: { type: mongoose.Schema.Types.Mixed, default: {} },
        },
        scheduledAt: { type: Date, required: true, index: true },
        status: {
            type: String,
            enum: ["pending", "processing", "sent", "failed", "cancelled"],
            default: "pending",
            index: true,
        },
        sentAt: { type: Date, default: null },
        result: {
            count: { type: Number, default: 0 },
            message: { type: String, default: "" },
            error: { type: String, default: "" },
        },
        createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        createdByEmail: { type: String, trim: true, default: "" },
        label: { type: String, trim: true, default: "" },
    },
    { timestamps: true },
);

scheduledPushSchema.index({ status: 1, scheduledAt: 1 });

const ScheduledPush =
    mongoose.models.ScheduledPush || mongoose.model("ScheduledPush", scheduledPushSchema);

export default ScheduledPush;
