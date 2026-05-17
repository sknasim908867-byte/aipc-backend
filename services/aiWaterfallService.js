/**
 * AI Waterfall Service — explicit sequential key fallback for MCQ generation.
 *
 * Cost & Load Optimized:
 *   - Text-only input (no file/PDF uploads to server — on-device extraction only)
 *   - Tries each key/provider in order; breaks immediately on first success
 *   - On 429 / rate-limit: logs a fallback warning and tries the next config
 *
 * Fallback array (in order):
 *   1. Groq_Key_1  → GROQ_KEY_1 (or GROQ_KEY legacy)
 *   2. Groq_Key_2  → GROQ_KEY_2
 *   3. Groq_Key_3  → GROQ_KEY_3
 *   4. Gemini_API  → GEMINI_KEY_1 / GEMINI_KEY / GEMINI_API_KEY
 *
 * BACKWARD COMPATIBILITY:
 *   The original generateMcqsFromText() in aiGenerationService.js is NOT modified.
 *   This service is an additive layer that can be used by the controller instead.
 */

import { GoogleGenerativeAI } from '@google/generative-ai';
import { geminiDefaultModel } from '../config/aiConfig.js';

// ─── Model / URL constants ────────────────────────────────────────────────────
const GROQ_CHAT_URL    = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL       = process.env.GROQ_MODEL       || 'llama-3.1-8b-instant';
const GEMINI_MODEL     = process.env.GEMINI_MCQ_MODEL  || geminiDefaultModel;
const FETCH_TIMEOUT_MS = 25_000;
const MCQ_MAX_TOKENS   = Math.min(8192, Math.max(256, Number(process.env.MCQ_MAX_TOKENS) || 8192));
const MAX_INPUT_CHARS  = 30_000;

// ─── Explicit waterfall configuration array ───────────────────────────────────
/**
 * Each entry is tried in order. First success breaks the loop.
 * Add new keys here without touching any other service.
 */
function buildWaterfallConfigs() {
    return [
        {
            label: 'Groq_Key_1',
            key:   (process.env.GROQ_KEY_1 || process.env.GROQ_KEY || '').trim(),
            type:  'groq',
        },
        {
            label: 'Groq_Key_2',
            key:   (process.env.GROQ_KEY_2 || '').trim(),
            type:  'groq',
        },
        {
            label: 'Groq_Key_3',
            key:   (process.env.GROQ_KEY_3 || '').trim(),
            type:  'groq',
        },
        {
            label: 'Gemini_API',
            key:   (process.env.GEMINI_KEY_1 || process.env.GEMINI_KEY || process.env.GEMINI_API_KEY || '').trim(),
            type:  'gemini',
        },
    ];
}

// ─── Prompt builder (mirrors aiGenerationService prompt exactly) ──────────────
function buildMcqPrompt(targetExam, pageRange, requestedQuestions, sourceText) {
    return `Act as a Senior Professor. The student is preparing for the '${targetExam}' exam. Analyze the provided text (from pages ${pageRange}) and generate EXACTLY ${requestedQuestions} PREMIUM, most probable MCQs based on the syllabus of this exam. Output MUST be a strict JSON array: [{"question":"...","options":["optA","optB","optC","optD"],"correctAnswer":0,"explanation":"..."}]. correctAnswer is the 0-based index of the correct option. Write every question, option, and explanation in clear English—even if the source is Bengali, Hindi, or mixed; translate faithfully and keep standard medical/scientific terms in common English exam usage. No garbage questions. No markdown fences. Only the JSON array.

SOURCE TEXT:
${sourceText}`;
}

// ─── JSON extraction helpers ──────────────────────────────────────────────────
function stripMarkdownFences(raw) {
    let t = String(raw ?? '').trim();
    let prev;
    do {
        prev = t;
        t = t.replace(/^```(?:json|JSON)?\s*\r?\n?/m, '').replace(/\r?\n?```\s*$/m, '').trim();
    } while (t !== prev);
    return t;
}

function extractJsonArray(raw) {
    const t = stripMarkdownFences(String(raw ?? '').trim());
    let parsed;
    try {
        parsed = JSON.parse(t);
    } catch {
        const start = t.indexOf('[');
        const end   = t.lastIndexOf(']');
        if (start < 0 || end <= start) throw new Error('Model output is not valid JSON');
        parsed = JSON.parse(stripMarkdownFences(t.slice(start, end + 1)));
    }
    if (Array.isArray(parsed))                       return parsed;
    if (parsed?.questions && Array.isArray(parsed.questions)) return parsed.questions;
    if (parsed?.mcqs      && Array.isArray(parsed.mcqs))      return parsed.mcqs;
    throw new Error('Model JSON must be an array of MCQs');
}

// ─── Rate-limit / quota error detection ──────────────────────────────────────
function isRateLimitError(err) {
    if (!err) return false;
    const status = err.status ?? err.statusCode ?? err?.response?.status;
    if (status === 429) return true;
    const msg = String(err.message ?? '').toLowerCase();
    return /429|rate.?limit|quota|resource_exhausted|too.?many.?requests|exhausted/i.test(msg);
}

// ─── Provider: Groq (OpenAI-compatible chat completions) ─────────────────────
async function callGroq(apiKey, prompt) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
        res = await fetch(GROQ_CHAT_URL, {
            method:  'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body:    JSON.stringify({
                model:       GROQ_MODEL,
                messages:    [{ role: 'user', content: prompt }],
                max_tokens:  MCQ_MAX_TOKENS,
                temperature: 0.65,
            }),
            signal: controller.signal,
        });
    } catch (err) {
        if (err?.name === 'AbortError') {
            const e = new Error(`Groq request timed out after ${FETCH_TIMEOUT_MS}ms`);
            e.status = 408;
            throw e;
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }

    const rawText = await res.text();
    if (res.status === 429) {
        const e = new Error(rawText || 'Groq: rate limited (429)');
        e.status = 429;
        throw e;
    }
    if (!res.ok) {
        let msg = rawText;
        try { msg = JSON.parse(rawText)?.error?.message || msg; } catch { /* keep raw */ }
        const e = new Error(msg || `Groq HTTP ${res.status}`);
        e.status = res.status;
        throw e;
    }

    let data;
    try { data = JSON.parse(rawText); } catch { throw new Error('Groq: response is not JSON'); }
    const content = data?.choices?.[0]?.message?.content;
    if (!content?.trim()) throw new Error('Groq: empty completion content');
    return extractJsonArray(content);
}

// ─── Provider: Gemini (Google Generative AI SDK) ─────────────────────────────
async function callGemini(apiKey, prompt) {
    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({
        model: GEMINI_MODEL,
        generationConfig: {
            temperature:      0.35,
            maxOutputTokens:  8192,
            responseMimeType: 'application/json',
        },
    });

    const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Gemini timed out after ${FETCH_TIMEOUT_MS}ms`)), FETCH_TIMEOUT_MS)
    );

    const result = await Promise.race([model.generateContent(prompt), timeoutPromise]);
    const text   = result?.response?.text?.();
    if (!text) throw new Error('Gemini: empty model response');
    return extractJsonArray(text);
}

// ─── Main export: explicit waterfall ─────────────────────────────────────────
/**
 * Tries [Groq_Key_1, Groq_Key_2, Groq_Key_3, Gemini_API] in sequence.
 * Succeeds on the FIRST working key — breaks the loop immediately.
 * Falls back with a warning log on any failure (rate-limit or otherwise).
 *
 * NOTE: accepts only pre-extracted plain text — no file uploads to server.
 *
 * @param {{ text: string, requestedQuestions: number, targetExam: string, pageRange: string }} params
 * @returns {Promise<Array<{question:string, options:string[], correctAnswer:number, explanation?:string}>>}
 */
export async function generateMcqsWithExplicitWaterfall({ text, requestedQuestions, targetExam, pageRange }) {
    // Truncate to server-safe limit (identical to aiGenerationService.AI_MCQ_MAX_INPUT_CHARS)
    const safeText = String(text ?? '').trim().slice(0, MAX_INPUT_CHARS);
    if (!safeText) throw new Error('No text provided for MCQ generation.');

    const prompt = buildMcqPrompt(
        String(targetExam || 'General').slice(0, 120),
        String(pageRange  || 'all').slice(0, 80),
        requestedQuestions,
        safeText,
    );

    const configs = buildWaterfallConfigs();
    const errors  = [];

    for (const config of configs) {
        // Skip if key is not set in environment
        if (!config.key) {
            console.info(`[AI Waterfall] ⏭️  ${config.label} — key not configured, skipping.`);
            continue;
        }

        try {
            console.info(`[AI Waterfall] 🔄 Attempting ${config.label}…`);

            let result;
            if (config.type === 'groq') {
                result = await callGroq(config.key, prompt);
            } else if (config.type === 'gemini') {
                result = await callGemini(config.key, prompt);
            } else {
                throw new Error(`Unknown provider type: ${config.type}`);
            }

            console.info(`[AI Waterfall] ✅ ${config.label} succeeded — ${result?.length ?? 0} MCQs generated.`);
            return result; // ← break: first success wins

        } catch (err) {
            const brief = err?.message || String(err);
            if (isRateLimitError(err)) {
                console.warn(`[AI Waterfall] ⚠️  ${config.label} — rate limited (429). Falling back to next…`);
            } else {
                console.warn(`[AI Waterfall] ⚠️  ${config.label} failed: ${brief}. Falling back to next…`);
            }
            errors.push(`${config.label}: ${brief}`);
        }
    }

    // All configs exhausted
    const allRateLimited = errors.length > 0 &&
        errors.every((e) => isRateLimitError({ message: e }));

    if (allRateLimited) {
        throw new Error('All AI providers are currently rate-limited. Please try again in a moment.');
    }

    throw new Error(
        errors.length
            ? `AI Waterfall exhausted all providers. ${errors.join(' | ')}`
            : 'No AI API keys are configured. Set GROQ_KEY_1–3 or GEMINI_KEY in .env.',
    );
}
