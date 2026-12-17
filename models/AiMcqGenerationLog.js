import mongoose from 'mongoose';

/** Per-user AI Question Bank generation audit (append-only). */
const aiMcqGenerationLogSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    targetExam: { type: String, default: '', trim: true, maxlength: 200 },
    subject: { type: String, default: '', trim: true, maxlength: 120 },
    outputLanguage: { type: String, default: 'English', trim: true, maxlength: 32 },
    requestedQuestions: { type: Number, default: 0, min: 0 },
    deliveredQuestions: { type: Number, default: 0, min: 0 },
    silverCharged: { type: Number, default: 0, min: 0 },
    goldDeduct: { type: Number, default: 0, min: 0 },
    freeUsed: { type: Number, default: 0, min: 0 },
    partial: { type: Boolean, default: false },
    onboardingDiagnostic: { type: Boolean, default: false },
    generationBatches: { type: Number, default: 0, min: 0 },
    estimatedTokens: { type: Number, default: 0, min: 0 },
    pipeline: { type: String, default: '', trim: true, maxlength: 80 },
    success: { type: Boolean, default: true },
    errorMessage: { type: String, default: '', maxlength: 500 },
  },
  { timestamps: true },
);

aiMcqGenerationLogSchema.index({ createdAt: -1 });

export default mongoose.models.AiMcqGenerationLog
  || mongoose.model('AiMcqGenerationLog', aiMcqGenerationLogSchema);
