import mongoose from 'mongoose';

/**
 * Append-only AI tutor call metrics (tutor/explain cascade). Fire-and-forget writes.
 */
const aiTutorUsageLogSchema = new mongoose.Schema(
    {
        provider: { type: String, required: true, index: true },
        /** 1-based index in env key rotation for this provider (e.g. GEMINI_KEY_1 → 1). */
        keySlot: { type: Number, default: null, min: 1, max: 32, index: true },
        /** Model id used for this call (e.g. gemini-2.0-flash). */
        model: { type: String, default: '', trim: true, maxlength: 120 },
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true, default: null },
        promptTokens: { type: Number, default: null },
        completionTokens: { type: Number, default: null },
        totalTokens: { type: Number, default: null },
        /** True when API did not return usage — rough estimate from chars */
        estimated: { type: Boolean, default: false },
        latencyMs: { type: Number, default: null },
    },
    { timestamps: true },
);

aiTutorUsageLogSchema.index({ createdAt: -1 });

export default mongoose.models.AiTutorUsageLog
    || mongoose.model('AiTutorUsageLog', aiTutorUsageLogSchema);
