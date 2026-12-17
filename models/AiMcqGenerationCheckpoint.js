/**
 * Persist in-progress AI MCQ batches so network/server errors do not lose tokens.
 */
import mongoose from 'mongoose';

const aiMcqGenerationCheckpointSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
    targetCount: { type: Number, default: 50 },
    batchIndex: { type: Number, default: 0 },
    totalBatches: { type: Number, default: 0 },
    wizard: { type: mongoose.Schema.Types.Mixed, default: null },
    rows: { type: [mongoose.Schema.Types.Mixed], default: [] },
    status: { type: String, enum: ['in_progress', 'ready', 'failed'], default: 'in_progress' },
    lastError: { type: String, default: '' },
  },
  { timestamps: true },
);

aiMcqGenerationCheckpointSchema.index({ updatedAt: 1 }, { expireAfterSeconds: 86400 });

export default mongoose.models.AiMcqGenerationCheckpoint
  || mongoose.model('AiMcqGenerationCheckpoint', aiMcqGenerationCheckpointSchema);
