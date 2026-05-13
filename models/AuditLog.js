import mongoose from "mongoose";

const auditLogSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
    action: { type: String, required: true }, // LOGIN, REGISTER, MERGE, BLOCK
    status: { type: String, enum: ['SUCCESS', 'FAILURE', 'BLOCKED'], required: true },
    ip: { type: String, required: true },
    userAgent: { type: String },
    meta: { type: mongoose.Schema.Types.Mixed }, // Flexible storage
    timestamp: { type: Date, default: Date.now, expires: '180d' } // 🧹 Auto-Delete after 6 months
});

// Analytics Index
auditLogSchema.index({ action: 1, timestamp: -1 });

export default mongoose.model("AuditLog", auditLogSchema);
