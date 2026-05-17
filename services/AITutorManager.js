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
/**
 * True when the app sent a skip/blank placeholder or an empty attempt (not a real option choice).
 */
function isNoStudentAnswer(userOption) {
    const u = String(userOption ?? '').trim().toLowerCase();
    if (!u) return true;
    // Bare quotes or “empty string” markers from some clients
    if (u === "''" || u === '""' || u === "('')" || u === '(empty)') return true;

    const needles = [
        'nothing (student skipped',
        'student skipped',
        'skipped this question',
        'did not answer',
        'no answer',
        'not answered',
        'left blank',
        'blank (',
        'unattempted',
        'not attempted',
    ];
    if (needles.some((n) => u.includes(n))) return true;

    if (u === '-' || u === '—' || u === 'n/a' || u === 'na') return true;
    if (u === 'skipped' || u === '(skipped)') return true;

    return false;
}

const buildPrompt = (questionText, correctOption, userOption) => {
    const noAnswer = isNoStudentAnswer(userOption);

    const qPart = questionText
        ? `QUESTION:\n"""${questionText}"""`
        : `CONTEXT: The full question stem was not transmitted. Teach from the keyed correct option and any implied topic — still be specific and exam-useful.`;

    const attemptPart = noAnswer
        ? [
              'ATTEMPT: The learner did not submit an answer (skipped or timed out — very common in practice mode).',
              'They are reading this to learn — not to be judged.',
          ].join('\n')
        : [
              'ATTEMPT: The learner chose this option (may be option label or full text):',
              `"""${String(userOption).trim()}"""`,
              'They may be wrong, but they showed up to practice — honour that.',
          ].join('\n');

    const voiceBlock = [
        'VOICE & TONE (critical):',
        '- Sound like a real senior mentor: warm, conversational, a little encouraging — never stiff, never like a FAQ bot.',
        '- Do NOT use robotic outlines such as "(1) ... (2) ..." or "Point 1 / Point 2". Use natural short paragraphs.',
        '- Absolutely FORBIDDEN phrases (do not use or paraphrase closely): "Unfortunately", "the student\'s answer is not provided", "answer is missing", "cannot provide feedback", "general guidance", "if the answer is incorrect it is likely because they did not read carefully", "as an AI", perfunctory apologies.',
        '- Never scold, shame, or imply laziness. Exams are hard; practice in the app is already a win.',
        '',
        'STRUCTURE — weave all of this into flowing prose (do not label sections in your answer):',
        '- Start with a brief human opening: one line that normalises the situation and sets a positive tone.',
        '- Give the core teaching: why the keyed correct answer is right, with the clinical or exam reasoning that separates it from distractors.',
        noAnswer
            ? '- They skipped — do not dwell on the blank; frame it as locking the concept in before the next attempt.'
            : '- They were wrong — briefly name the trap or misconception their option often reflects, without making it personal.',
        '- Include a revision map: name 1–2 concrete study anchors they can open next — e.g. textbook section / unit (dosimetry, ionisation chambers & detectors, QA, brachytherapy physics, radiobiology, imaging, regulations). Infer the most likely chapter theme from the question and correct key if needed.',
        '- End with an upbeat closer: tie effort to progress and gently encourage another round of practice in AIPC (mock tests, question bank, Solutions review) — sound like a coach, not marketing.',
        '',
        'Length: about 160–260 words unless the idea truly needs one more short sentence. Plain text only; no markdown headings or bullet labels like "Summary:".',
    ].join('\n');

    return [
        'You are AIPC\'s AI Tutor — a gifted board-exam mentor in medical physics, radiation therapy, imaging physics, and adjacent clinical physics MCQs.',
        'Your job is to teach, motivate, and steer revision so the learner performs better on the next attempt and keeps building the habit of practice in the app.',
        '',
        qPart,
        '',
        `KEYED CORRECT ANSWER:\n"""${String(correctOption || 'the correct option').trim()}"""`,
        '',
        attemptPart,
        '',
        voiceBlock,
        '',
        'If stems/options look internally inconsistent, mention it once in passing and still teach confidently from the keyed correct answer.',
    ].join('\n');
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
            max_tokens: 480,
            temperature: 0.64,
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
                maxOutputTokens: 480,
                temperature: 0.64,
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
            max_tokens: 480,
            temperature: 0.64,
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
            max_tokens: 480,
            temperature: 0.64,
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
        throw new Error('AI tutor has no active providers configured.');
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
            const detail =
                err.response?.data?.error?.message ||
                err.response?.data?.message ||
                err.message ||
                String(err);
            if (err.code === ALL_KEYS_EXHAUSTED) {
                console.warn(
                    `⚠️  [Gateway ${i + 1}/${providers.length}] ${providerName} — all keys exhausted (${detail}), incrementing errorCount.`
                );
                await AiProviderConfig.updateOne({ _id }, { $inc: { errorCount: 1 } });
            } else {
                console.warn(`⚠️  [Gateway ${i + 1}/${providers.length}] ${providerName} failed — ${detail}`);
            }
            continue;
        }
    }

    console.error('💀 [Gateway] All configured providers failed or were skipped.');
    throw new Error('All AI providers failed. Please try again shortly.');
};
