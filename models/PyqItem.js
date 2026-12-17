/**
 * PYQ Data Lake — one document per verified previous-year question reference.
 * Ingest via admin/import; aggregated by examPyqWeightageCron → ExamPyqIntelligence.
 */
import mongoose from 'mongoose';

const pyqItemSchema = new mongoose.Schema(
  {
    examKey: { type: String, required: true, index: true },
    examName: { type: String, default: '' },
    subject: { type: String, default: '' },
    board: { type: String, default: '' },
    year: { type: Number, required: true, index: true },
    topic: { type: String, default: 'General', index: true },
    chapter: { type: String, default: '' },
    questionFingerprint: { type: String, index: true },
    questionText: { type: String, default: '' },
    questionType: {
      type: String,
      enum: ['single', 'multi_statement', 'assertion_reason', 'match', 'other'],
      default: 'single',
    },
    source: { type: String, default: '' },
    paperCode: { type: String, default: '' },
    /** Vector embedding for Atlas Vector Search / semantic RAG (text-embedding-004). */
    embedding: { type: [Number], default: undefined },
    embeddingModel: { type: String, default: '' },
    embeddedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

pyqItemSchema.index({ examKey: 1, year: 1, topic: 1 });
pyqItemSchema.index({ examKey: 1, questionFingerprint: 1 }, { unique: true, sparse: true });

export default mongoose.models.PyqItem || mongoose.model('PyqItem', pyqItemSchema);
