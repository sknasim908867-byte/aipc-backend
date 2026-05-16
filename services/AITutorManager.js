/**
 * ========================================================================================================
 * 🤖 AI TUTOR MANAGER — DYNAMIC AI GATEWAY (MongoDB-Driven Cascade)
 * ========================================================================================================
 * Author     : Nasim Bhay
 * Strategy   : Active providers from DB, cascade order Groq→Gemini→OpenRouter→SambaNova; per-provider key rotation (ApiKeyRotator).
 * Cost Model : Each DB provider is tried only after the previous exhausts all configured keys.
 * ========================================================================================================
 */

import axios from 'axios';
import { defaultTutorModelForProviderKey, geminiDefaultModel, openRouterDefaultModel, sambaNovaDefaultModel } from '../config/aiConfig.js';
import AiProviderConfig from '../models/AiProviderConfig.js';
import { collectEnvKeys, tryKeys, ALL_KEYS_EXHAUSTED } from './ApiKeyRotator.js';
import { logAiTutorUsageSafe } from './aiTutorUsageLogger.js';
import { normalizeProviderKey, sortAiProvidersByDbOrder } from './aiProviderCascadeSort.js';

// ── Env key roots: GROQ_KEY_1…4 (and legacy GROQ_KEY + _2/_3/_4 via collectEnvKeys) ──
const ENV_GROQ = 'GROQ_KEY';
const ENV_GEMINI = 'GEMINI_KEY';
const ENV_OPENROUTER = 'OPENROUTER_KEY';
const ENV_SAMBANOVA = 'SAMBANOVA_KEY';

// ── Startup Key Diagnostics (logged once on first import) ───────────────────
const keyStatus = (envRoot) => {
    const keys = collectEnvKeys(envRoot);
    if (!keys.length) return '❌ MISSING';
    const n = keys.length;
    return `✅ ${n} key(s) (${String(keys[0]).slice(0, 8)}…)`;
};
console.log('┌─────────────────────────────────────────────────────────┐');
console.log('│  🤖 AITutorManager — KEY DIAGNOSTICS (per provider)     │');
console.log(`│  GROQ_KEY_*         : ${keyStatus(ENV_GROQ)}`.padEnd(60) + '│');
console.log(`│  GEMINI_KEY_*       : ${keyStatus(ENV_GEMINI)}`.padEnd(60) + '│');
console.log(`│  OPENROUTER_KEY_*   : ${keyStatus(ENV_OPENROUTER)}`.padEnd(60) + '│');
console.log(`│  SAMBANOVA_KEY_*    : ${keyStatus(ENV_SAMBANOVA)}`.padEnd(60) + '│');
console.log('└─────────────────────────────────────────────────────────┘');

// ── Prompt Builder ──────────────────────────────────────────────────────────
const buildPrompt = (questionText, correctOption, userOption) => {
    const qPart = questionText
        ? `The question is: "${questionText}".`
        : `(The question text was not available — work with just the answer context below.)`;
    const uPart =
        userOption && userOption !== 'nothing (student skipped this question)'
            ? `The student selected: "${userOption}".`
            : `The student did not answer (skipped).`;
    return `You are an expert teacher and exam coach for medical physics and radiation therapy board exams. ${qPart} The correct answer is: "${correctOption}". ${uPart} In 2-3 clear sentences: (1) explain why "${correctOption}" is the right answer, and (2) if the student answered, explain why their choice was wrong. Use simple language. If the question text is unavailable, still explain the concept behind the correct answer as best you can. If the question or options appear fundamentally incorrect, clearly flag it for the student.`;
};

// ── Low-level HTTP: one key per call ─────────────────────────────────────────

const groqRequest = async (prompt, apiKey, modelId) => {
    const mid = modelId || 'llama-3.1-8b-instant';
    console.log('  📡 [Groq] Sending request to api.groq.com...');
    const t0 = Date.now();
    const { data } = await axios.post(
        'https://api.groq.com/openai/v1/chat/completions',
        {
            model: mid,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: 350,
            temperature: 0.65,
        },
        {
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
            },
            timeout: 12000,
        }
    );
    const ms = Date.now() - t0;
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) {
        console.error('  ❌ [Groq] Empty response. Raw:', JSON.stringify(data).slice(0, 300));
        throw new Error('Groq returned an empty response.');
    }
    console.log(`  ✅ [Groq] Success in ${ms}ms — ${text.length} chars returned.`);
    const u = data.usage;
    return {
        text,
        usage: u
            ? {
                promptTokens: u.prompt_tokens,
                completionTokens: u.completion_tokens,
                totalTokens: u.total_tokens,
            }
            : null,
        latencyMs: ms,
    };
};

const geminiRequest = async (prompt, apiKey, modelId) => {
    const mid = modelId || geminiDefaultModel;
    console.log('  📡 [Gemini] Sending request to generativelanguage.googleapis.com...');
    const t0 = Date.now();
    const { data } = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mid)}:generateContent?key=${apiKey}`,
        {
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
                maxOutputTokens: 350,
                temperature: 0.65,
            },
        },
        {
            headers: { 'Content-Type': 'application/json' },
            timeout: 15000,
        }
    );
    const ms = Date.now() - t0;
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!text) {
        console.error('  ❌ [Gemini] Empty response. Raw:', JSON.stringify(data).slice(0, 300));
        throw new Error('Gemini returned an empty response.');
    }
    console.log(`  ✅ [Gemini] Success in ${ms}ms — ${text.length} chars returned.`);
    const um = data.usageMetadata;
    return {
        text,
        usage: um
            ? {
                promptTokens: um.promptTokenCount,
                completionTokens: um.candidatesTokenCount,
                totalTokens: um.totalTokenCount,
            }
            : null,
        latencyMs: ms,
    };
};

const openRouterRequest = async (prompt, apiKey, modelId) => {
    const mid = modelId || openRouterDefaultModel;
    console.log('  📡 [OpenRouter] Sending request to openrouter.ai...');
    const t0 = Date.now();
    const { data } = await axios.post(
        'https://openrouter.ai/api/v1/chat/completions',
        {
            model: mid,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: 350,
        },
        {
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'HTTP-Referer': 'https://aipcportal.in',
                'X-Title': 'AIPC Portal AI Tutor',
            },
            timeout: 20000,
        }
    );
    const ms = Date.now() - t0;
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) {
        console.error('  ❌ [OpenRouter] Empty response. Raw:', JSON.stringify(data).slice(0, 300));
        throw new Error('OpenRouter returned an empty response.');
    }
    console.log(`  ✅ [OpenRouter] Success in ${ms}ms — ${text.length} chars returned.`);
    const u = data.usage;
    return {
        text,
        usage: u
            ? {
                promptTokens: u.prompt_tokens,
                completionTokens: u.completion_tokens,
                totalTokens: u.total_tokens,
            }
            : null,
        latencyMs: ms,
    };
};

const sambaNovaRequest = async (prompt, apiKey, modelId) => {
    const mid = modelId || sambaNovaDefaultModel;
    console.log('  📡 [SambaNova] Sending request to api.sambanova.ai...');
    const t0 = Date.now();
    const { data } = await axios.post(
        'https://api.sambanova.ai/v1/chat/completions',
        {
            model: mid,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: 350,
            temperature: 0.65,
        },
        {
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
            },
            timeout: 20000,
        }
    );
    const ms = Date.now() - t0;
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) {
        console.error('  ❌ [SambaNova] Empty response. Raw:', JSON.stringify(data).slice(0, 300));
        throw new Error('SambaNova returned an empty response.');
    }
    console.log(`  ✅ [SambaNova] Success in ${ms}ms — ${text.length} chars returned.`);
    const u = data.usage;
    return {
        text,
        usage: u
            ? {
                promptTokens: u.prompt_tokens,
                completionTokens: u.completion_tokens,
                totalTokens: u.total_tokens,
            }
            : null,
        latencyMs: ms,
    };
};

/** Env root per normalized provider id (for collectEnvKeys). */
const PROVIDER_ENV_ROOT = {
    groq: ENV_GROQ,
    gemini: ENV_GEMINI,
    openrouter: ENV_OPENROUTER,
    sambanova: ENV_SAMBANOVA,
};

/**
 * @param {string} normId normalized provider key (groq, gemini, …)
 * @param {string} prompt
 * @param {string} [tutorModelOverride] Mongo per-row override; empty → env/code default
 * @returns {Promise<{ text: string, usage: object|null, latencyMs: number, keySlot: number, model: string }>}
 */
function runTutorProvider(normId, prompt, tutorModelOverride) {
    const modelId =
        (tutorModelOverride || '').trim() || defaultTutorModelForProviderKey(normId);
    switch (normId) {
        case 'groq':
            return tryKeys(collectEnvKeys(ENV_GROQ), (key, i) =>
                groqRequest(prompt, key, modelId).then((r) => ({
                    ...r,
                    keySlot: i + 1,
                    model: modelId,
                }))
            );
        case 'gemini':
            return tryKeys(collectEnvKeys(ENV_GEMINI), (key, i) =>
                geminiRequest(prompt, key, modelId).then((r) => ({
                    ...r,
                    keySlot: i + 1,
                    model: modelId,
                }))
            );
        case 'openrouter':
            return tryKeys(collectEnvKeys(ENV_OPENROUTER), (key, i) =>
                openRouterRequest(prompt, key, modelId).then((r) => ({
                    ...r,
                    keySlot: i + 1,
                    model: modelId,
                }))
            );
        case 'sambanova':
            return tryKeys(collectEnvKeys(ENV_SAMBANOVA), (key, i) =>
                sambaNovaRequest(prompt, key, modelId).then((r) => ({
                    ...r,
                    keySlot: i + 1,
                    model: modelId,
                }))
            );
        default:
            return Promise.reject(new Error(`Unknown tutor provider: ${normId}`));
    }
}

function resolveProviderSlot(providerName) {
    const id = normalizeProviderKey(providerName);
    return {
        normId: id,
        envRoot: PROVIDER_ENV_ROOT[id] ?? null,
    };
}

// ── Public API ───────────────────────────────────────────────────────────────
/**
 * Fetches active providers from MongoDB (order), runs each tier with key rotation.
 * @param {object} params
 * @param {string} params.questionText
 * @param {string} params.correctOption
 * @param {string} params.userOption
 * @returns {Promise<{ explanationText: string, generatedBy: string }>}
 */
export const getAIExplanation = async ({ questionText, correctOption, userOption, userId }) => {
    const prompt = buildPrompt(questionText, correctOption, userOption);

    const providersRaw = await AiProviderConfig.find({ isActive: true }).sort({ order: 1 }).lean();
    const providers = sortAiProvidersByDbOrder(providersRaw);

    console.log('');
    console.log('╔══════════════════════════════════════════════════════════╗');
    console.log('║  🤖 AITutor Dynamic Gateway — DB cascade + key rotation ║');
    console.log(`║  Question (60c): "${String(questionText).slice(0, 60)}"`.padEnd(62) + '║');
    console.log(`║  Correct Ans   : "${String(correctOption).slice(0, 55)}"`.padEnd(62) + '║');
    console.log(`║  Student Ans   : "${String(userOption || 'skipped').slice(0, 55)}"`.padEnd(62) + '║');
    console.log(`║  Active tiers  : ${providers.map((p) => p.providerName).join(' → ') || '(none)'}`.padEnd(62) + '║');
    console.log('╚══════════════════════════════════════════════════════════╝');

    if (!providers.length) {
        console.error('💀 [AITutor] No active providers in AiProviderConfig.');
        throw new Error('Today free limit is over, retry tomorrow');
    }

    for (let i = 0; i < providers.length; i += 1) {
        const row = providers[i];
        const { providerName, _id, tutorModel } = row;
        const { normId, envRoot } = resolveProviderSlot(providerName);

        if (!envRoot) {
            console.warn(`⏭️  [Gateway ${i + 1}/${providers.length}] Unknown provider "${providerName}" — skipped.`);
            continue;
        }

        const keys = collectEnvKeys(envRoot);

        if (!keys.length) {
            console.warn(`⏭️  [Gateway ${i + 1}/${providers.length}] ${providerName} SKIPPED — no keys set.`);
            continue;
        }

        try {
            console.log(`🔷 [Gateway ${i + 1}/${providers.length}] ${providerName} (${keys.length} key(s))...`);
            const result = await runTutorProvider(normId, prompt, tutorModel);
            const explanationText = result.text;
            logAiTutorUsageSafe({
                provider: providerName,
                userId,
                usage: result.usage,
                latencyMs: result.latencyMs,
                promptLen: prompt.length,
                completionLen: explanationText.length,
                keySlot: result.keySlot,
                model: result.model,
            });
            console.log(`🏆 [Gateway] Success: ${providerName}\n`);
            return { explanationText, generatedBy: providerName };
        } catch (err) {
            if (err.code === ALL_KEYS_EXHAUSTED) {
                console.warn(`⚠️  [Gateway ${i + 1}/${providers.length}] ${providerName} — all keys exhausted, incrementing errorCount.`);
                await AiProviderConfig.updateOne({ _id }, { $inc: { errorCount: 1 } });
                continue;
            }
            throw err;
        }
    }

    console.error('💀 [Gateway] All configured providers failed or were skipped.');
    throw new Error('Today free limit is over, retry tomorrow');
};
