/**
 * Fire-and-forget AI MCQ generation metrics for admin analytics.
 */
import AiMcqGenerationLog from '../models/AiMcqGenerationLog.js';

export function estimateMcqGenerationTokens({ deliveredQuestions = 0, generationBatches = 0 }) {
  const q = Math.max(0, Number(deliveredQuestions) || 0);
  const b = Math.max(0, Number(generationBatches) || 0);
  return Math.round(q * 450 + b * 2800);
}

export function logAiMcqGenerationSafe(payload) {
  const userId = payload?.userId;
  if (!userId) return;

  const delivered = Math.max(0, Number(payload.deliveredQuestions) || 0);
  const batches = Math.max(0, Number(payload.generationBatches) || 0);

  AiMcqGenerationLog.create({
    userId,
    targetExam: String(payload.targetExam || '').slice(0, 200),
    subject: String(payload.subject || '').slice(0, 120),
    outputLanguage: String(payload.outputLanguage || 'English').slice(0, 32),
    requestedQuestions: Math.max(0, Number(payload.requestedQuestions) || 0),
    deliveredQuestions: delivered,
    silverCharged: Math.max(0, Number(payload.silverCharged) || 0),
    goldDeduct: Math.max(0, Number(payload.goldDeduct) || 0),
    freeUsed: Math.max(0, Number(payload.freeUsed) || 0),
    partial: Boolean(payload.partial),
    onboardingDiagnostic: Boolean(payload.onboardingDiagnostic),
    generationBatches: batches,
    estimatedTokens: payload.estimatedTokens ?? estimateMcqGenerationTokens({ deliveredQuestions: delivered, generationBatches: batches }),
    pipeline: String(payload.pipeline || '').slice(0, 80),
    success: payload.success !== false,
    errorMessage: String(payload.errorMessage || '').slice(0, 500),
  }).catch((err) => {
    console.warn('[AiMcqGenerationLog] write failed:', err?.message || err);
  });
}
