import mongoose from "mongoose";

const adminActionLogSchema = new mongoose.Schema(
    {
        actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
        actorEmail: { type: String, trim: true, lowercase: true },
        actorRole: { type: String },
        action: { type: String, required: true, index: true },
        resource: { type: String },
        targetId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        details: { type: mongoose.Schema.Types.Mixed },
        ip: { type: String, default: "" },
    },
    { timestamps: true }
);

adminActionLogSchema.index({ createdAt: -1 });

const AdminActionLog =
    mongoose.models.AdminActionLog || mongoose.model("AdminActionLog", adminActionLogSchema);

export default AdminActionLog;
