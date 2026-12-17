/**
 * Vector semantic index — PYQ references + user bank questions for RAG & near-duplicate detection.
 * Scale path: MongoDB Atlas Vector Search on `embedding` (see config/dbIndex.js notes).
 */
import mongoose from 'mongoose';

const semanticIndexSchema = new mongoose.Schema(
  {
    refType: {
      type: String,
      enum: ['pyq', 'bank'],
      required: true,
      index: true,
    },
    refId: { type: mongoose.Schema.Types.ObjectId, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, index: true, default: null },
    examKey: { type: String, required: true, index: true },
    topic: { type: String, default: 'General', index: true },
    textHash: { type: String, required: true, index: true },
    textPreview: { type: String, default: '' },
    embedding: { type: [Number], default: undefined },
    embeddingModel: { type: String, default: '' },
    embeddingDims: { type: Number, default: 0 },
    embeddedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

semanticIndexSchema.index({ examKey: 1, refType: 1 });
semanticIndexSchema.index({ userId: 1, refType: 1, textHash: 1 });
semanticIndexSchema.index({ refType: 1, refId: 1, textHash: 1 }, { unique: true, sparse: true });

export default mongoose.models.SemanticIndex
  || mongoose.model('SemanticIndex', semanticIndexSchema);
