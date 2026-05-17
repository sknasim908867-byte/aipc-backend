/**
 * AI MCQ generation — multi-provider waterfall (sequential, 1GB VPS safe).
 * Cascade: Groq → Gemini → OpenRouter → SambaNova; per-tier key rotation (ApiKeyRotator).
 */

import { GoogleGenerativeAI } from '@google/generative-ai';
import { openRouterDefaultModel, sambaNovaDefaultModel, geminiDefaultModel } from '../config/aiConfig.js';
import { collectEnvKeys, tryKeys, ALL_KEYS_EXHAUSTED } from './ApiKeyRotator.js';

/** Override with GEMINI_MCQ_MODEL if a region/account only exposes specific IDs (e.g. gemini-1.5-flash). */
const MODEL_ID = process.env.GEMINI_MCQ_MODEL || geminiDefaultModel;

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.1-8b-instant';

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODEL = process.env.OPENROUTER_MCQ_MODEL || openRouterDefaultModel;

const SAMBANOVA_CHAT_URL = 'https://api.sambanova.ai/v1/chat/completions';
const SAMBANOVA_MODEL = process.env.SAMBANOVA_MCQ_MODEL || sambaNovaDefaultModel;

/** MCQ JSON needs headroom; SambaNova default per spec is 350 (override via SAMBANOVA_MCQ_MAX_TOKENS). */
const MCQ_COMPAT_MAX_TOKENS = Math.min(8192, Math.max(256, Number(process.env.MCQ_MAX_TOKENS) || 8192));
const SAMBANOVA_MCQ_MAX_TOKENS = Math.min(8192, Math.max(64, Number(process.env.SAMBANOVA_MCQ_MAX_TOKENS) || 350));

const ENV_GROQ = 'GROQ_KEY';
const ENV_GEMINI = 'GEMINI_KEY';
const ENV_OPENROUTER = 'OPENROUTER_KEY';
const ENV_SAMBANOVA = 'SAMBANOVA_KEY';

export const AI_MCQ_MAX_INPUT_CHARS = 30_000;

export function truncateMcqSourceText(text) {
    const s = typeof text === 'string' ? text : String(text ?? '');
    if (s.length <= AI_MCQ_MAX_INPUT_CHARS) return s;
    return s.slice(0, AI_MCQ_MAX_INPUT_CHARS);
}

const MAX_MCQ_JSON_RETRIES = 3;
const JSON_RETRY_INSTRUCTION =
    '\n\nYour previous response was invalid JSON. Please return ONLY a valid JSON array without any markdown or extra text.';

function buildPrompt(targetExam, pageRange, requestedQuestions, sourceText) {
    return `Act as a Senior Professor. The student is preparing for the '${targetExam}' exam. Analyze the provided text (from pages ${pageRange}) and generate EXACTLY ${requestedQuestions} PREMIUM, most probable MCQs based on the syllabus of this exam. Output MUST be a strict JSON array: [{"question":"...","options":["optA","optB","optC","optD"],"correctAnswer":0,"explanation":"..."}]. correctAnswer is the 0-based index of the correct option. Write every question, option, and explanation in clear English—even if the source is Bengali, Hindi, or mixed; translate faithfully and keep standard medical/scientific terms in common English exam usage. No garbage questions. No markdown fences. Only the JSON array.

SOURCE TEXT:
${sourceText}`;
}

/** Strip ``` / ```json fences models often wrap around JSON. */
function stripMarkdownJsonFences(raw) {
    let t = String(raw ?? '').trim();
    let prev;
    do {
        prev = t;
        t = t.replace(/^```(?:json|JSON)?\s*\r?\n?/m, '').replace(/\r?\n?```\s*$/m, '').trim();
    } while (t !== prev);
    return t;
}

function extractJsonArrayFromModelText(raw) {
    const t = stripMarkdownJsonFences(String(raw ?? '').trim());
    let parsed;
    try {
        parsed = JSON.parse(t);
    } catch {
        const start = t.indexOf('[');
        const end = t.lastIndexOf(']');
        if (start < 0 || end <= start) throw new Error('Model output is not valid JSON');
        const slice = stripMarkdownJsonFences(t.slice(start, end + 1));
        try {
            parsed = JSON.parse(slice);
        } catch {
            throw new Error('Model output is not valid JSON');
        }
    }
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.questions)) return parsed.questions;
    if (parsed && Array.isArray(parsed.mcqs)) return parsed.mcqs;
    throw new Error('Model JSON must be an array of MCQs');
}

function isRetryableMcqJsonError(err) {
    const msg = String(err?.message ?? '');
    return /not valid json|must be an array of mcqs|empty model response|empty chat completion response|response is not json/i.test(
        msg,
    );
}

function isRateLimitOrQuotaError(err) {
    if (!err) return false;
    const status =
        err.status ??
        err.statusCode ??
        err.code ??
        err?.response?.status ??
        err?.error?.code ??
        err?.error?.status;
    if (status === 429) return true;
    const msg = String(err.message ?? err?.error?.message ?? err?.response?.data?.error?.message ?? '').toLowerCase();
    return /429|rate limit|quota|resource_exhausted|resource exhausted|too many requests|exhausted/i.test(msg);
}

/**
 * Parse OpenAI-style chat completion JSON; never assume choices[0] exists.
 * @param {string} rawText
 * @returns {{ data: object, outText: string }}
 */
function parseChatCompletionContent(rawText) {
    let data;
    try {
        data = JSON.parse(rawText);
    } catch {
        throw new Error('Chat completion response is not JSON');
    }
    const outText = data?.choices?.[0]?.message?.content;
    return { data, outText };
}

const FETCH_TIMEOUT_MS = 25_000;

async function chatCompletionsFetch(url, apiKey, body, extraHeaders = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiKey}`,
                ...extraHeaders,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
    } catch (err) {
        if (err?.name === 'AbortError') {
            const e = new Error(`Request timed out after ${FETCH_TIMEOUT_MS}ms`);
            e.status = 408;
            throw e;
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
    const rawText = await res.text();
    if (res.status === 429) {
        const e = new Error(rawText || 'Rate limited');
        e.status = 429;
        throw e;
    }
    if (!res.ok) {
        let msg = rawText;
        try {
            const j = JSON.parse(rawText);
            msg = j?.error?.message || msg;
        } catch {
            /* keep raw */
        }
        const e = new Error(msg || `HTTP ${res.status}`);
        e.status = res.status;
        throw e;
    }
    return parseChatCompletionContent(rawText);
}

async function generateMcqsWithGemini(apiKey, basePrompt) {
    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({
        model: MODEL_ID,
        generationConfig: {
            temperature: 0.35,
            maxOutputTokens: 8192,
            responseMimeType: 'application/json',
        },
    });

    let prompt = basePrompt;
    for (let attempt = 0; attempt < MAX_MCQ_JSON_RETRIES; attempt++) {
        try {
            const timeoutPromise = new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`Gemini generateContent timed out after ${FETCH_TIMEOUT_MS}ms`)), FETCH_TIMEOUT_MS)
            );
            const result = await Promise.race([model.generateContent(prompt), timeoutPromise]);
            const outText = result?.response?.text?.();
            if (!outText) throw new Error('Empty model response');
            return extractJsonArrayFromModelText(outText);
        } catch (err) {
            if (isRateLimitOrQuotaError(err)) throw err;
            if (!isRetryableMcqJsonError(err)) throw err;
            if (attempt === MAX_MCQ_JSON_RETRIES - 1) {
                throw new Error(
                    'AI failed to generate a valid format. Please try with a smaller text segment.',
                );
            }
            prompt = basePrompt + JSON_RETRY_INSTRUCTION;
        }
    }
}

async function generateMcqsWithGroq(apiKey, basePrompt) {
    let prompt = basePrompt;
    for (let attempt = 0; attempt < MAX_MCQ_JSON_RETRIES; attempt++) {
        try {
            const { outText } = await chatCompletionsFetch(
                GROQ_CHAT_URL,
                apiKey,
                {
                    model: GROQ_MODEL,
                    messages: [{ role: 'user', content: prompt }],
                    max_tokens: MCQ_COMPAT_MAX_TOKENS,
                    temperature: 0.65,
                },
            );
            if (!outText?.trim()) throw new Error('Empty chat completion response');
            return extractJsonArrayFromModelText(outText);
        } catch (err) {
            if (isRateLimitOrQuotaError(err)) throw err;
            const msg = String(err?.message ?? '');
            const envelopeFail = /response is not json/i.test(msg);
            if (!isRetryableMcqJsonError(err) && !envelopeFail) throw err;
            if (attempt === MAX_MCQ_JSON_RETRIES - 1) {
                throw new Error(
                    'AI failed to generate a valid format. Please try with a smaller text segment.',
                );
            }
            prompt = basePrompt + JSON_RETRY_INSTRUCTION;
        }
    }
}

async function generateMcqsWithOpenRouter(apiKey, basePrompt) {
    let prompt = basePrompt;
    for (let attempt = 0; attempt < MAX_MCQ_JSON_RETRIES; attempt++) {
        try {
            const { outText } = await chatCompletionsFetch(
                OPENROUTER_CHAT_URL,
                apiKey,
                {
                    model: OPENROUTER_MODEL,
                    messages: [{ role: 'user', content: prompt }],
                    max_tokens: MCQ_COMPAT_MAX_TOKENS,
                    temperature: 0.65,
                },
                {
                    'HTTP-Referer': process.env.OPENROUTER_HTTP_REFERER || 'https://aipcportal.in',
                    'X-Title': process.env.OPENROUTER_X_TITLE || 'AIPC Portal AI MCQ',
                },
            );
            if (!outText?.trim()) throw new Error('Empty chat completion response');
            return extractJsonArrayFromModelText(outText);
        } catch (err) {
            if (isRateLimitOrQuotaError(err)) throw err;
            const msg = String(err?.message ?? '');
            const envelopeFail = /response is not json/i.test(msg);
            if (!isRetryableMcqJsonError(err) && !envelopeFail) throw err;
            if (attempt === MAX_MCQ_JSON_RETRIES - 1) {
                throw new Error(
                    'AI failed to generate a valid format. Please try with a smaller text segment.',
                );
            }
            prompt = basePrompt + JSON_RETRY_INSTRUCTION;
        }
    }
}

/**
 * SambaNova OpenAI-compatible chat completions (backup after OpenRouter).
 */
export async function generateMcqsWithSambaNova(apiKey, basePrompt) {
    let prompt = basePrompt;
    for (let attempt = 0; attempt < MAX_MCQ_JSON_RETRIES; attempt++) {
        try {
            const { outText } = await chatCompletionsFetch(
                SAMBANOVA_CHAT_URL,
                apiKey,
                {
                    model: SAMBANOVA_MODEL,
                    messages: [{ role: 'user', content: prompt }],
                    max_tokens: SAMBANOVA_MCQ_MAX_TOKENS,
                    temperature: 0.65,
                },
            );
            if (!outText?.trim()) throw new Error('Empty chat completion response');
            return extractJsonArrayFromModelText(outText);
        } catch (err) {
            if (isRateLimitOrQuotaError(err)) throw err;
            const msg = String(err?.message ?? '');
            const envelopeFail = /response is not json/i.test(msg);
            if (!isRetryableMcqJsonError(err) && !envelopeFail) throw err;
            if (attempt === MAX_MCQ_JSON_RETRIES - 1) {
                throw new Error(
                    'AI failed to generate a valid format. Please try with a smaller text segment.',
                );
            }
            prompt = basePrompt + JSON_RETRY_INSTRUCTION;
        }
    }
}

/** Groq → Gemini → OpenRouter → SambaNova */
const MCQ_CASCADE = [
    { type: 'groq', envRoot: ENV_GROQ, run: (key, p) => generateMcqsWithGroq(key, p) },
    { type: 'gemini', envRoot: ENV_GEMINI, run: (key, p) => generateMcqsWithGemini(key, p) },
    { type: 'openrouter', envRoot: ENV_OPENROUTER, run: (key, p) => generateMcqsWithOpenRouter(key, p) },
    { type: 'sambanova', envRoot: ENV_SAMBANOVA, run: (key, p) => generateMcqsWithSambaNova(key, p) },
];

async function runTierWithKeyRotation(envRoot, runFn, prompt) {
    return tryKeys(collectEnvKeys(envRoot), (key) => runFn(key, prompt));
}

/**
 * @returns {Promise<Array<{question:string, options:string[], correctAnswer:number, explanation?:string}>>}
 */
export async function generateMcqsFromText({
    text,
    requestedQuestions,
    targetExam,
    pageRange,
}) {
    const safeText = truncateMcqSourceText(text);
    if (!safeText.trim()) throw new Error('No text to analyze');

    const prompt = buildPrompt(
        String(targetExam || 'General').slice(0, 120),
        String(pageRange || 'all').slice(0, 80),
        requestedQuestions,
        safeText,
    );

    const anyKeys = MCQ_CASCADE.some((t) => collectEnvKeys(t.envRoot).length > 0);
    const legacyGemini = process.env.GEMINI_API_KEY?.trim();
    if (!anyKeys && !legacyGemini) {
        throw new Error('No AI API keys configured');
    }

    const errors = [];

    for (const tier of MCQ_CASCADE) {
        const keys = collectEnvKeys(tier.envRoot);
        if (!keys.length) continue;
        try {
            return await runTierWithKeyRotation(tier.envRoot, tier.run, prompt);
        } catch (err) {
            const brief =
                err?.message ||
                err?.error?.message ||
                String(err?.response?.data?.error?.message ?? err ?? 'unknown');
            if (err.code === ALL_KEYS_EXHAUSTED) {
                console.warn(
                    `[aiGenerationService] ${tier.type} — all keys exhausted (limits); falling back.`,
                    brief,
                );
            } else {
                console.warn(`[aiGenerationService] ${tier.type} failed; trying next provider.`, brief);
            }
            errors.push(`${tier.type}: ${brief}`);
        }
    }

    if (legacyGemini) {
        try {
            return await generateMcqsWithGemini(legacyGemini, prompt);
        } catch (err) {
            const brief = err?.message || String(err ?? 'unknown');
            errors.push(`gemini (legacy GEMINI_API_KEY): ${brief}`);
        }
    }

    const allRateLimited =
        errors.length > 0 &&
        errors.every((line) => isRateLimitOrQuotaError({ message: line }));
    if (allRateLimited) {
        throw new Error('All AI providers are currently busy. Please try again later.');
    }
    throw new Error(
        errors.length
            ? `All AI providers failed. ${errors.join(' | ')}`
            : 'No AI providers could run.',
    );
}
