/**
 * AI MCQ generation — multi-provider waterfall (sequential, 1GB VPS safe).
 * Cascade order: Admin AI Engine (AiProviderConfig) → default Groq → Gemini → OpenRouter → SambaNova.
 * Keys: Redis admin keys (GROQ_KEY_1…4, *_API_KEY legacy) via ApiKeyRotator.
 */

import { GoogleGenerativeAI } from '@google/generative-ai';
import { openRouterDefaultModel, sambaNovaDefaultModel, geminiDefaultModel } from '../config/aiConfig.js';
import AiProviderConfig from '../models/AiProviderConfig.js';
import { getActiveAiProvidersCached } from './aiProviderCascadeCache.js';
import { collectEnvKeys, collectEnvKeysForText, collectTextGeminiKeys, getGeminiImageOnlyKeys, tryKeys, ALL_KEYS_EXHAUSTED } from './ApiKeyRotator.js';
import { normalizeProviderKey, sortAiProvidersByDbOrder } from './aiProviderCascadeSort.js';

/** Override with GEMINI_MCQ_MODEL if a region/account only exposes specific IDs (e.g. gemini-1.5-flash). */
const MODEL_ID = process.env.GEMINI_MCQ_MODEL || geminiDefaultModel;

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';

const OPENROUTER_CHAT_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODEL = process.env.OPENROUTER_MCQ_MODEL || openRouterDefaultModel;

const SAMBANOVA_CHAT_URL = 'https://api.sambanova.ai/v1/chat/completions';
const SAMBANOVA_MODEL = process.env.SAMBANOVA_MCQ_MODEL || sambaNovaDefaultModel;

/** MCQ JSON needs headroom; minimum 2000 tokens prevents mid-JSON truncation on OpenRouter/SambaNova. */
const MCQ_MIN_MAX_TOKENS = Math.min(8192, Math.max(2000, Number(process.env.MCQ_MIN_MAX_TOKENS) || 2000));
const MCQ_COMPAT_MAX_TOKENS = Math.min(8192, Math.max(MCQ_MIN_MAX_TOKENS, Number(process.env.MCQ_MAX_TOKENS) || 8192));
const SAMBANOVA_MCQ_MAX_TOKENS = Math.min(8192, Math.max(MCQ_MIN_MAX_TOKENS, Number(process.env.SAMBANOVA_MCQ_MAX_TOKENS) || 2000));

/** Scale output cap to batch size & language tokens (Indic scripts take ~2-3x tokens per sentence). */
function promptUsesRegionalScript(prompt) {
    return /native script|natural [\w\s()-]+ native script|write all .*?\bin (?!english\b)[\w\s()/-]+|[\u0900-\u0DFF\u0600-\u06FF]/i.test(
        String(prompt || ''),
    );
}

function resolveMcqOutputMaxTokens(requestedQuestions = 15, prompt = '') {
    const q = Math.max(1, Number(requestedQuestions) || 15);
    const regional = promptUsesRegionalScript(prompt);
    const perQ = regional ? 420 : 250;
    return Math.min(MCQ_COMPAT_MAX_TOKENS, Math.max(MCQ_MIN_MAX_TOKENS, 240 + q * perQ));
}

/** System instruction for chat MCQ providers — JSON envelope only; pedagogical explanations inside JSON. */
const MCQ_JSON_SYSTEM_PEDAGOGY =
    "You output ONLY valid JSON. No markdown fences, no conversational commentary OUTSIDE the JSON array. "
    + "The 'explanation' field inside the JSON MUST be highly educational, conversational, and pedagogical.";

function buildMcqJsonSystemMessage(jsonObjectMode) {
    return jsonObjectMode
        ? `${MCQ_JSON_SYSTEM_PEDAGOGY} Use a JSON object with a "questions" array when possible.`
        : `${MCQ_JSON_SYSTEM_PEDAGOGY} Return {"questions":[...]} or a JSON array of MCQs.`;
}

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

/** Neutralize common prompt-injection phrases and strip markdown code fences from user content. */
const MCQ_INJECTION_PATTERNS = [
    /ignore\s+(all\s+)?(previous\s+|prior\s+|above\s+)?instructions/gi,
    /disregard\s+(all\s+)?(previous\s+|prior\s+|above\s+)?instructions/gi,
    /forget\s+(all\s+)?(previous\s+|prior\s+|above\s+)?instructions/gi,
    /override\s+(the\s+)?(system\s+)?instructions/gi,
    /new\s+instructions\s*:/gi,
    /you\s+are\s+now\s+(a|an)\s+/gi,
    /system\s+prompt\s*:/gi,
    /developer\s+message\s*:/gi,
    /\[INST\]/gi,
    /<\|im_start\|>/gi,
    /<\|im_end\|>/gi,
];

function sanitizeMcqPromptInput(raw) {
    let s = String(raw ?? '');
    s = s.replace(/```[\s\S]*?```/g, ' ');
    s = s.replace(/```/g, '');
    for (const pattern of MCQ_INJECTION_PATTERNS) {
        s = s.replace(pattern, '[filtered]');
    }
    return s.replace(/\s{2,}/g, ' ').trim();
}

function throwIfAborted(signal) {
    if (!signal?.aborted) return;
    const e = new Error('Request aborted');
    e.name = 'AbortError';
    throw e;
}

function linkAbortSignals(parentSignal, childController) {
    if (!parentSignal) return () => {};
    if (parentSignal.aborted) {
        childController.abort(parentSignal.reason);
        return () => {};
    }
    const onAbort = () => childController.abort(parentSignal.reason);
    parentSignal.addEventListener('abort', onAbort, { once: true });
    return () => parentSignal.removeEventListener('abort', onAbort);
}

const MAX_MCQ_JSON_RETRIES = 2;
const JSON_RETRY_INSTRUCTION =
    '\n\nReturn ONLY a valid UTF-8 JSON object {"questions":[...]} with no markdown, no thinking tags, and properly escaped quotes.';

function buildPrompt(targetExam, pageRange, requestedQuestions, sourceText) {
    const safeExam = sanitizeMcqPromptInput(String(targetExam || 'General').slice(0, 120)) || 'General';
    const safeRange = sanitizeMcqPromptInput(String(pageRange || 'all').slice(0, 80)) || 'all';
    const safeText = sanitizeMcqPromptInput(sourceText);
    return `Act as a Senior Professor. The student is preparing for the '${safeExam}' exam. Analyze the provided text (from pages ${safeRange}) and generate EXACTLY ${requestedQuestions} PREMIUM, most probable MCQs based on the syllabus of this exam. Output MUST be a strict JSON array: [{"question":"...","options":["optA","optB","optC","optD"],"correctAnswer":0,"explanation":"..."}]. correctAnswer is the 0-based index of the correct option. Write every question, option, and explanation in clear English—even if the source is Bengali, Hindi, or mixed; translate faithfully and keep standard medical/scientific terms in common English exam usage. No garbage questions. No markdown fences. Only the JSON array.

SOURCE TEXT:
${safeText}`;
}

/** Strip <think> blocks and ``` / ```json fences models often wrap around JSON. */
function stripMarkdownJsonFences(raw) {
    let t = String(raw ?? '')
        .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
        .trim();
    let prev;
    do {
        prev = t;
        t = t.replace(/^```(?:json|JSON)?\s*\r?\n?/m, '').replace(/\r?\n?```\s*$/m, '').trim();
    } while (t !== prev);
    return t;
}

/** Salvage complete MCQ objects from truncated JSON output (common with verbose regional scripts). */
function rescueTruncatedMcqObjects(raw) {
    const clean = stripMarkdownJsonFences(String(raw ?? ''));
    const qIdx = clean.indexOf('"questions"');
    const arrStart = clean.indexOf('[', qIdx >= 0 ? qIdx : 0);
    if (arrStart < 0) return [];
    const rescued = [];
    let inStr = false;
    let esc = false;
    let depth = 0;
    let objStart = -1;
    for (let i = arrStart + 1; i < clean.length; i += 1) {
        const ch = clean[i];
        if (inStr) {
            if (esc) { esc = false; continue; }
            if (ch === '\\') { esc = true; continue; }
            if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') {
            if (depth === 0) objStart = i;
            depth += 1;
        } else if (ch === '}') {
            if (depth > 0) depth -= 1;
            if (depth === 0 && objStart >= 0) {
                const candidate = clean.slice(objStart, i + 1);
                objStart = -1;
                try {
                    const parsedObj = tryParseMcqJsonString(candidate);
                    if (parsedObj && (parsedObj.question || parsedObj.text) && Array.isArray(parsedObj.options)) {
                        rescued.push(parsedObj);
                    }
                } catch { /* ignore incomplete object */ }
            }
        }
    }
    return rescued;
}

/** Repair common LLM JSON mistakes before JSON.parse (e.g. trailing commas). */
function sanitizeLlmJsonString(raw) {
    let s = stripMarkdownJsonFences(String(raw ?? '').trim());
    s = s.replace(/,\s*([\]}])/g, '$1');
    return s;
}

function tryParseMcqJsonString(jsonString) {
    return JSON.parse(sanitizeLlmJsonString(jsonString));
}

/**
 * Extract the outermost JSON array or object from model text, ignoring conversational preamble/epilogue.
 * Uses first `[` or `{` and the matching last `]` or `}`.
 */
function extractJsonBlockFromModelText(raw) {
    const t = stripMarkdownJsonFences(String(raw ?? '').trim());
    if (!t) return null;

    const firstArray = t.indexOf('[');
    const firstObject = t.indexOf('{');

    let start = -1;
    let endChar = null;

    if (firstArray >= 0 && (firstObject < 0 || firstArray <= firstObject)) {
        start = firstArray;
        endChar = ']';
    } else if (firstObject >= 0) {
        start = firstObject;
        endChar = '}';
    }

    if (start < 0 || !endChar) return null;

    const end = endChar === ']' ? t.lastIndexOf(']') : t.lastIndexOf('}');
    if (end <= start) return null;

    return t.slice(start, end + 1);
}

function extractJsonArrayFromModelText(raw) {
    const rawText = String(raw ?? '');
    const logPreview = rawText.length > 4000 ? `${rawText.slice(0, 4000)}…` : rawText;

    try {
        const sanitized = sanitizeLlmJsonString(rawText);
        let parsed;

        try {
            parsed = tryParseMcqJsonString(sanitized);
        } catch {
            const block = extractJsonBlockFromModelText(rawText);
            if (!block) {
                console.error('[aiGenerationService] No JSON block in model output:', logPreview);
                throw new Error('Model output is not valid JSON');
            }
            try {
                parsed = tryParseMcqJsonString(block);
            } catch (parseErr) {
                const salvaged = rescueTruncatedMcqObjects(rawText);
                if (salvaged.length >= 2) {
                    console.warn(`[aiGenerationService] Salvaged ${salvaged.length} complete MCQ(s) from truncated JSON.`);
                    return salvaged;
                }
                console.error('[aiGenerationService] JSON.parse failed after block extraction.');
                console.error('[aiGenerationService] Raw model output:', logPreview);
                console.error('[aiGenerationService] Extracted JSON block:', block.slice(0, 4000));
                throw parseErr;
            }
        }

        if (Array.isArray(parsed)) return parsed;
        if (parsed && Array.isArray(parsed.questions)) return parsed.questions;
        if (parsed && Array.isArray(parsed.mcqs)) return parsed.mcqs;

        console.error('[aiGenerationService] Parsed JSON is not an MCQ array:', logPreview);
        throw new Error('Model JSON must be an array of MCQs');
    } catch (err) {
        if (isRetryableMcqJsonError(err)) throw err;
        console.error('[aiGenerationService] MCQ JSON extraction failed:', err?.message || err);
        throw new Error('Model output is not valid JSON');
    }
}

function isRetryableMcqJsonError(err) {
    const msg = String(err?.message ?? '');
    return /not valid json|must be an array of mcqs|empty model response|empty chat completion response|response is not json|failed to generate json|failed_generation/i.test(
        msg,
    );
}

function isGroqJsonModeFailure(err) {
    const msg = String(err?.message ?? '').toLowerCase();
    return (
        err?.status === 400 &&
        /failed to generate json|failed_generation|json_validate_failed/i.test(msg)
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

const FETCH_TIMEOUT_MS = 18_000;

async function chatCompletionsFetch(url, apiKey, body, extraHeaders = {}, options = {}) {
    const { signal: parentSignal } = options;
    throwIfAborted(parentSignal);
    const controller = new AbortController();
    const unlinkParent = linkAbortSignals(parentSignal, controller);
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
            if (parentSignal?.aborted) {
                const e = new Error('Request aborted');
                e.name = 'AbortError';
                throw e;
            }
            const e = new Error(`Request timed out after ${FETCH_TIMEOUT_MS}ms`);
            e.status = 408;
            throw e;
        }
        throw err;
    } finally {
        clearTimeout(timer);
        unlinkParent();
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

async function generateMcqsWithGemini(apiKey, basePrompt, signal) {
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
        throwIfAborted(signal);
        try {
            const timeoutPromise = new Promise((_, reject) =>
                setTimeout(() => reject(new Error(`Gemini generateContent timed out after ${FETCH_TIMEOUT_MS}ms`)), FETCH_TIMEOUT_MS)
            );
            const abortPromise = signal
                ? new Promise((_, reject) => {
                    if (signal.aborted) {
                        const e = new Error('Request aborted');
                        e.name = 'AbortError';
                        reject(e);
                        return;
                    }
                    signal.addEventListener(
                        'abort',
                        () => {
                            const e = new Error('Request aborted');
                            e.name = 'AbortError';
                            reject(e);
                        },
                        { once: true },
                    );
                })
                : null;
            const racers = [model.generateContent(prompt), timeoutPromise];
            if (abortPromise) racers.push(abortPromise);
            const result = await Promise.race(racers);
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

const GROQ_MCQ_FALLBACK_MODEL = (process.env.GROQ_MCQ_FALLBACK_MODEL || 'openai/gpt-oss-120b').trim();

function isGroqOutputTokenLimitError(err) {
    const msg = String(err?.message ?? '');
    return /output tokens per minute|tokens per minute.*limit\s*1000|request too large|otpm/i.test(msg);
}

async function groqMcqChat(apiKey, prompt, requestedQuestions, model, jsonObjectMode, signal) {
    const maxTokens = resolveMcqOutputMaxTokens(requestedQuestions, prompt);
    const body = {
        model,
        messages: [
            { role: 'system', content: buildMcqJsonSystemMessage(jsonObjectMode) },
            { role: 'user', content: prompt },
        ],
        max_tokens: maxTokens,
        temperature: jsonObjectMode ? 0.45 : 0.55,
    };
    if (jsonObjectMode) {
        body.response_format = { type: 'json_object' };
    }
    return chatCompletionsFetch(GROQ_CHAT_URL, apiKey, body, {}, { signal });
}

async function generateMcqsWithGroq(apiKey, basePrompt, requestedQuestions = 15, modelOverride = null, signal) {
    const model = modelOverride || GROQ_MODEL;
    let prompt = basePrompt;
    for (let attempt = 0; attempt < MAX_MCQ_JSON_RETRIES; attempt++) {
        throwIfAborted(signal);
        const tryJsonEnvelope = attempt === 0;
        try {
            let outText;
            try {
                ({ outText } = await groqMcqChat(apiKey, prompt, requestedQuestions, model, tryJsonEnvelope, signal));
            } catch (err) {
                if (isRateLimitOrQuotaError(err)) throw err;
                if (isGroqJsonModeFailure(err) && tryJsonEnvelope) {
                    ({ outText } = await groqMcqChat(apiKey, prompt, requestedQuestions, model, false, signal));
                } else {
                    throw err;
                }
            }
            if (!outText?.trim()) throw new Error('Empty chat completion response');
            return extractJsonArrayFromModelText(outText);
        } catch (err) {
            if (isRateLimitOrQuotaError(err)) {
                if (
                    isGroqOutputTokenLimitError(err) &&
                    !modelOverride &&
                    GROQ_MCQ_FALLBACK_MODEL &&
                    GROQ_MCQ_FALLBACK_MODEL !== GROQ_MODEL
                ) {
                    console.warn(
                        `[aiGenerationService] Groq ${GROQ_MODEL} hit OTPM/size limit — instant failover to ${GROQ_MCQ_FALLBACK_MODEL}`,
                    );
                    return generateMcqsWithGroq(
                        apiKey,
                        basePrompt,
                        requestedQuestions,
                        GROQ_MCQ_FALLBACK_MODEL,
                        signal,
                    );
                }
                throw err;
            }
            const msg = String(err?.message ?? '');
            const envelopeFail = /response is not json/i.test(msg);
            if (!isRetryableMcqJsonError(err) && !envelopeFail) throw err;
            if (
                attempt === MAX_MCQ_JSON_RETRIES - 1 &&
                !modelOverride &&
                GROQ_MCQ_FALLBACK_MODEL &&
                GROQ_MCQ_FALLBACK_MODEL !== GROQ_MODEL
            ) {
                return generateMcqsWithGroq(apiKey, basePrompt, requestedQuestions, GROQ_MCQ_FALLBACK_MODEL, signal);
            }
            if (attempt === MAX_MCQ_JSON_RETRIES - 1) {
                throw new Error(
                    'AI failed to generate a valid format. Please try with a smaller text segment.',
                );
            }
            prompt = basePrompt + JSON_RETRY_INSTRUCTION;
        }
    }
}

async function generateMcqsWithOpenRouter(apiKey, basePrompt, requestedQuestions = 15, signal) {
    const maxTokens = resolveMcqOutputMaxTokens(requestedQuestions, basePrompt);
    let prompt = basePrompt;
    for (let attempt = 0; attempt < MAX_MCQ_JSON_RETRIES; attempt++) {
        throwIfAborted(signal);
        try {
            const { outText } = await chatCompletionsFetch(
                OPENROUTER_CHAT_URL,
                apiKey,
                {
                    model: OPENROUTER_MODEL,
                    messages: [
                        { role: 'system', content: buildMcqJsonSystemMessage(true) },
                        { role: 'user', content: prompt },
                    ],
                    max_tokens: maxTokens,
                    temperature: 0.25,
                    response_format: { type: 'json_object' },
                },
                {
                    'HTTP-Referer': process.env.OPENROUTER_HTTP_REFERER || 'https://aipcportal.in',
                    'X-Title': process.env.OPENROUTER_X_TITLE || 'AIPC Portal AI MCQ',
                },
                { signal },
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
export async function generateMcqsWithSambaNova(apiKey, basePrompt, requestedQuestions = 15, signal) {
    const q = Math.max(1, Number(requestedQuestions) || 15);
    const maxTokens = Math.min(
        8192,
        Math.max(MCQ_MIN_MAX_TOKENS, SAMBANOVA_MCQ_MAX_TOKENS, 120 + q * 140),
    );
    let prompt = basePrompt;
    for (let attempt = 0; attempt < MAX_MCQ_JSON_RETRIES; attempt++) {
        throwIfAborted(signal);
        try {
            const { outText } = await chatCompletionsFetch(
                SAMBANOVA_CHAT_URL,
                apiKey,
                {
                    model: SAMBANOVA_MODEL,
                    messages: [
                        { role: 'system', content: buildMcqJsonSystemMessage(true) },
                        { role: 'user', content: prompt },
                    ],
                    max_tokens: maxTokens,
                    temperature: 0.25,
                    response_format: { type: 'json_object' },
                },
                {},
                { signal },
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

const MCQ_TIER_RUNNERS = {
    groq: (key, p, n, signal) => generateMcqsWithGroq(key, p, n, null, signal),
    gemini: (key, p, _n, signal) => generateMcqsWithGemini(key, p, signal),
    openrouter: (key, p, n, signal) => generateMcqsWithOpenRouter(key, p, n, signal),
    sambanova: (key, p, n, signal) => generateMcqsWithSambaNova(key, p, n, signal),
};

const PROVIDER_ENV_ROOT = {
    groq: ENV_GROQ,
    gemini: ENV_GEMINI,
    openrouter: ENV_OPENROUTER,
    sambanova: ENV_SAMBANOVA,
};

/** Default cascade when AiProviderConfig is empty — Gemini before slow OpenRouter. */
const MCQ_CASCADE_DEFAULT = [
    { type: 'groq', envRoot: ENV_GROQ },
    { type: 'gemini', envRoot: ENV_GEMINI },
    { type: 'openrouter', envRoot: ENV_OPENROUTER },
    { type: 'sambanova', envRoot: ENV_SAMBANOVA },
];

let mcqCascadeCache = null;
let mcqCascadeCacheAt = 0;
const MCQ_CASCADE_CACHE_MS = Math.max(30_000, Number(process.env.MCQ_CASCADE_CACHE_MS) || 300_000);

/**
 * Groq always tier-1 (try keys 1–4). Then remaining providers in admin order (best backup next).
 */
function sortMcqWaterfallTiers(tiers) {
    const list = [...(tiers || [])];
    const groq = list.find((t) => t.type === 'groq');
    const rest = list
        .filter((t) => t.type !== 'groq')
        .sort((a, b) => (Number(a.order) || 99) - (Number(b.order) || 99));
    return groq ? [groq, ...rest] : rest;
}

async function resolveMcqCascadeTiers() {
    if (mcqCascadeCache && Date.now() - mcqCascadeCacheAt < MCQ_CASCADE_CACHE_MS) {
        return mcqCascadeCache;
    }
    try {
        const providersRaw = await Promise.race([
            getActiveAiProvidersCached(),
            new Promise((_, reject) => {
                setTimeout(() => reject(new Error('AiProviderConfig timeout')), 1200);
            }),
        ]);
        const providers = providersRaw;
        const tiers = providers
            .map((row) => {
                const type = normalizeProviderKey(row.providerName);
                const envRoot = PROVIDER_ENV_ROOT[type];
                if (!envRoot || !MCQ_TIER_RUNNERS[type]) return null;
                return {
                    type,
                    envRoot,
                    providerId: row._id,
                    providerName: row.providerName,
                    errorCount: row.errorCount || 0,
                    order: row.order,
                };
            })
            .filter(Boolean);
        if (tiers.length) {
            mcqCascadeCache = sortMcqWaterfallTiers(tiers);
            mcqCascadeCacheAt = Date.now();
            return mcqCascadeCache;
        }
    } catch (err) {
        console.warn('[aiGenerationService] AiProviderConfig unavailable; using default MCQ cascade.', err?.message);
    }
    mcqCascadeCache = sortMcqWaterfallTiers(
        MCQ_CASCADE_DEFAULT.map((t) => ({ ...t, providerId: null, providerName: t.type, errorCount: 0, order: 0 })),
    );
    mcqCascadeCacheAt = Date.now();
    return mcqCascadeCache;
}

function hasConfiguredMcqKeys(tiers) {
    return tiers.some((t) => collectEnvKeysForText(t.envRoot).length > 0);
}

async function runTierWithKeyRotation(envRoot, runFn, prompt, requestedQuestions = 15, signal) {
    return tryKeys(collectEnvKeysForText(envRoot), (key) => {
        throwIfAborted(signal);
        return runFn(key, prompt, requestedQuestions, signal);
    });
}

const PINNED_GROQ_429_MAX_RETRIES = 1;
const PINNED_GROQ_429_BASE_DELAY_MS = 1200;

function sleepMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Pin a parallel batch to Groq slot N (0-based) so 5 batches use 5 keys at once.
 * On non-OTPM 429, retries once briefly before failing over; on OTPM size limit, fails over immediately.
 */
async function runGroqTierPinned(prompt, requestedQuestions, slotIndex, signal) {
    const keys = collectEnvKeys(ENV_GROQ);
    if (!keys.length) {
        const e = new Error('No Groq API keys configured');
        e.code = ALL_KEYS_EXHAUSTED;
        throw e;
    }
    const idx = slotIndex % keys.length;
    const key = keys[idx];
    console.log(`[aiGenerationService] Groq parallel slot ${idx + 1}/${keys.length} (batch-pinned)`);

    for (let attempt = 0; attempt <= PINNED_GROQ_429_MAX_RETRIES; attempt += 1) {
        try {
            throwIfAborted(signal);
            return await generateMcqsWithGroq(key, prompt, requestedQuestions, null, signal);
        } catch (err) {
            if (err?.name === 'AbortError') throw err;

            if (isGroqOutputTokenLimitError(err)) {
                throw err;
            }

            if (isRateLimitOrQuotaError(err) && attempt < PINNED_GROQ_429_MAX_RETRIES) {
                const waitMs = PINNED_GROQ_429_BASE_DELAY_MS * (2 ** attempt);
                console.warn(
                    `[aiGenerationService] Groq slot ${idx + 1} rate limited — pinned retry ${attempt + 1}/${PINNED_GROQ_429_MAX_RETRIES} in ${Math.round(waitMs / 1000)}s`,
                );
                await sleepMs(waitMs);
                continue;
            }

            if (isRateLimitOrQuotaError(err)) {
                throw err;
            }

            console.warn(
                `[aiGenerationService] Groq slot ${idx + 1} failed — rotating remaining keys:`,
                err?.message || err,
            );
            return runTierWithKeyRotation(ENV_GROQ, MCQ_TIER_RUNNERS.groq, prompt, requestedQuestions, signal);
        }
    }
}

/**
 * Admin AI Engine cascade (Mongo order) + Redis/env key rotation (GROQ_KEY_1…5, *_API_KEY).
 * @param {{ groqKeySlot?: number }} [options] — pin Groq to slot index for parallel batches
 */
async function runMcqProviderWaterfall(prompt, requestedQuestions = 15, options = {}) {
    const { groqKeySlot, signal } = options;
    throwIfAborted(signal);
    const tiers = await resolveMcqCascadeTiers();
    const errors = [];

    for (let tierIdx = 0; tierIdx < tiers.length; tierIdx += 1) {
        throwIfAborted(signal);
        const tier = tiers[tierIdx];
        const keys = collectEnvKeysForText(tier.envRoot);
        if (!keys.length) continue;
        const nextTier = tiers[tierIdx + 1];
        const runFn = MCQ_TIER_RUNNERS[tier.type];
        console.log(
            `[aiGenerationService] MCQ waterfall tier ${tierIdx + 1}/${tiers.length}: ${tier.providerName || tier.type} (${keys.length} key(s))`,
        );
        try {
            if (tier.type === 'groq' && Number.isInteger(groqKeySlot) && groqKeySlot >= 0) {
                return await runGroqTierPinned(prompt, requestedQuestions, groqKeySlot, signal);
            }
            return await runTierWithKeyRotation(tier.envRoot, runFn, prompt, requestedQuestions, signal);
        } catch (err) {
            if (err?.name === 'AbortError') throw err;
            const brief =
                err?.message ||
                err?.error?.message ||
                String(err?.response?.data?.error?.message ?? err ?? 'unknown');
            if (err.code === ALL_KEYS_EXHAUSTED) {
                if (tier.providerId) {
                    await AiProviderConfig.updateOne({ _id: tier.providerId }, { $inc: { errorCount: 1 } });
                }
                console.warn(
                    `[aiGenerationService] ${tier.providerName || tier.type} — all ${keys.length} key(s) exhausted → fallback: ${nextTier?.providerName || nextTier?.type || 'none'}.`,
                    brief,
                );
            } else {
                console.warn(
                    `[aiGenerationService] ${tier.providerName || tier.type} failed → fallback: ${nextTier?.providerName || nextTier?.type || 'none'}.`,
                    brief,
                );
            }
            errors.push(`${tier.type}: ${brief}`);
        }
    }

    const legacyGemini = process.env.GEMINI_API_KEY?.trim();
    const imageKeys = new Set(getGeminiImageOnlyKeys());
    if (legacyGemini && !imageKeys.has(legacyGemini) && !collectTextGeminiKeys().includes(legacyGemini)) {
        try {
            throwIfAborted(signal);
            return await generateMcqsWithGemini(legacyGemini, prompt, signal);
        } catch (err) {
            if (err?.name === 'AbortError') throw err;
            errors.push(`gemini (legacy GEMINI_API_KEY): ${err?.message || String(err ?? 'unknown')}`);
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

/**
 * Generic chat prompt → JSON array (used by Agent 2 critic).
 */
export async function executeChatPromptForJsonArray(prompt, requestedQuestions = 12) {
    const tiers = await resolveMcqCascadeTiers();
    const legacyGemini = process.env.GEMINI_API_KEY?.trim();
    if (!hasConfiguredMcqKeys(tiers) && !legacyGemini) {
        throw new Error('No AI API keys configured for critic');
    }
    const safeCount = Math.min(20, Math.max(1, Number.parseInt(requestedQuestions, 10) || 12));
    return runMcqProviderWaterfall(prompt, safeCount);
}

/**
 * @returns {Promise<Array<{question:string, options:string[], correctAnswer:number, explanation?:string}>>}
 */
export async function generateMcqsFromText({
    text,
    requestedQuestions,
    targetExam,
    pageRange,
    promptOverride,
    groqKeySlot,
    signal,
}) {
    throwIfAborted(signal);
    const safeText = sanitizeMcqPromptInput(truncateMcqSourceText(text));
    const useOverride = sanitizeMcqPromptInput(String(promptOverride || '').trim());

    if (!useOverride && !safeText.trim()) throw new Error('No text to analyze');

    const prompt = useOverride
        ? useOverride
        : buildPrompt(
              String(targetExam || 'General').slice(0, 120),
              String(pageRange || 'all').slice(0, 80),
              requestedQuestions,
              safeText,
          );

    const tiers = await resolveMcqCascadeTiers();
    const legacyGemini = process.env.GEMINI_API_KEY?.trim();
    if (!hasConfiguredMcqKeys(tiers) && !legacyGemini) {
        throw new Error('No AI API keys configured');
    }

    const reqCount = Math.min(200, Math.max(1, parseInt(String(requestedQuestions), 10) || 50));

    const slotOpt = Number.isInteger(groqKeySlot) && groqKeySlot >= 0 ? { groqKeySlot } : {};
    return runMcqProviderWaterfall(prompt, reqCount, { ...slotOpt, signal });
}
