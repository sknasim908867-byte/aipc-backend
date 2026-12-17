/**
 * Save AI MCQ generation progress after each batch — survives 502 / network drops.
 */
import AiMcqGenerationCheckpoint from '../models/AiMcqGenerationCheckpoint.js';

import { AI_MCQ_MIN_QUESTIONS, AI_MCQ_MAX_QUESTIONS } from '../constants/aiMcqLimits.js';

export { AI_MCQ_MIN_QUESTIONS as AI_MCQ_MIN_RECOVERABLE };

/** Partial recovery threshold scales with requested count (min 6 for small papers). */
export function getMinRecoverableQuestionCount(targetCount) {
  const target = Math.min(AI_MCQ_MAX_QUESTIONS, Math.max(1, Number(targetCount) || AI_MCQ_MIN_QUESTIONS));
  if (target <= 20) return Math.max(6, Math.floor(target * 0.5));
  return Math.max(AI_MCQ_MIN_QUESTIONS, Math.floor(target * 0.5));
}

export async function saveMcqGenerationCheckpoint(userId, payload) {
  const uid = String(userId || '').trim();
  if (!uid || !Array.isArray(payload?.rows)) return null;

  const doc = await AiMcqGenerationCheckpoint.findOneAndUpdate(
    { userId: uid },
    {
      $set: {
        targetCount: Math.min(AI_MCQ_MAX_QUESTIONS, Math.max(1, Number(payload.targetCount) || AI_MCQ_MIN_QUESTIONS)),
        batchIndex: Number(payload.batchIndex) || 0,
        totalBatches: Number(payload.totalBatches) || 0,
        wizard: payload.wizard || null,
        rows: payload.rows.slice(0, 220),
        status: payload.status || 'in_progress',
        lastError: String(payload.lastError || '').slice(0, 500),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();

  return doc;
}

export async function loadMcqGenerationCheckpoint(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return null;
  const doc = await AiMcqGenerationCheckpoint.findOne({ userId: uid }).lean();
  if (!doc?.rows?.length) return null;
  return doc;
}

export async function clearMcqGenerationCheckpoint(userId) {
  const uid = String(userId || '').trim();
  if (!uid) return;
  await AiMcqGenerationCheckpoint.deleteOne({ userId: uid }).catch(() => {});
}

export function isRecoverableCheckpoint(checkpoint) {
  const min = getMinRecoverableQuestionCount(checkpoint?.targetCount);
  return Array.isArray(checkpoint?.rows) && checkpoint.rows.length >= min;
}

/** True when stored checkpoint wizard matches the current generate request. */
export function checkpointWizardMatches(stored, current) {
  if (!stored || !current) return true;
  const keys = ['targetExam', 'subject', 'targetYear', 'questionCount'];
  for (const k of keys) {
    const a = String(stored[k] ?? '').trim().toLowerCase();
    const b = String(current[k] ?? '').trim().toLowerCase();
    if (a && b && a !== b) return false;
  }
  return true;
}
