/**
 * AI Waterfall Service — MCQ generation entry (delegates to aiGenerationService).
 *
 * Uses the same cascade as AI Tutor / KBC:
 *   - Provider order from Admin → AI Engine (AiProviderConfig.order)
 *   - Per-provider key rotation from Redis/env (GROQ_KEY_1…4, GROQ_API_KEY, …)
 */

import { generateMcqsFromText } from './aiGenerationService.js';

/**
 * @param {{ text: string, requestedQuestions: number, targetExam: string, pageRange: string }} params
 * @returns {Promise<Array<{question:string, options:string[], correctAnswer:number, explanation?:string}>>}
 */
export async function generateMcqsWithExplicitWaterfall({
    text,
    requestedQuestions,
    targetExam,
    pageRange,
}) {
    return generateMcqsFromText({ text, requestedQuestions, targetExam, pageRange });
}
