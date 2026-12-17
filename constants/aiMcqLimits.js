/** Shared AI MCQ wizard limits — any count from 10–200 (e.g. 11, 53, 55). */
export const AI_MCQ_MIN_QUESTIONS = 10;
export const AI_MCQ_MAX_QUESTIONS = 200;

export function clampAiMcqQuestionCount(raw, fallback = AI_MCQ_MIN_QUESTIONS) {
  const n = parseInt(String(raw), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(AI_MCQ_MAX_QUESTIONS, Math.max(AI_MCQ_MIN_QUESTIONS, n));
}

/** Server fast path targets ~10 min for 200 Q; poll ceiling slightly above. */
export function getAiMcqGenerateTimeoutMs(questionCount) {
  const q = clampAiMcqQuestionCount(questionCount);
  if (q >= 150) return 720_000;
  if (q >= 80) return 660_000;
  if (q >= 40) return 600_000;
  return 600_000;
}
