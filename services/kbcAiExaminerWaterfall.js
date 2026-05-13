/**
 * KBC AI Examiner — same provider cascade as AI Tutor (Mongo `order` on AiProviderConfig),
 * tuned for long JSON MCQ arrays.
 */
import axios from 'axios';
import { openRouterDefaultModel, sambaNovaDefaultModel } from '../config/aiConfig.js';
import AiProviderConfig from '../models/AiProviderConfig.js';
import { collectEnvKeys, tryKeys, ALL_KEYS_EXHAUSTED } from './ApiKeyRotator.js';
import { normalizeProviderKey, sortAiProvidersByDbOrder } from './aiProviderCascadeSort.js';

const ENV_GROQ = 'GROQ_KEY';
const ENV_GEMINI = 'GEMINI_KEY';
const ENV_OPENROUTER = 'OPENROUTER_KEY';
const ENV_SAMBANOVA = 'SAMBANOVA_KEY';

const KBC_SYSTEM_PROMPT = `Act as a strict, expert examiner for the year 2026. Generate highly relevant, 100% exam-oriented MCQs. No repeats. Output strictly in our KBC JSON format: a JSON array only, no markdown, like [{"question":"...","options":["A","B","C","D"],"correctAnswer":0}] where correctAnswer is 0-3.`;

const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.1-8b-instant';

const groqReq = async (userContent, apiKey, maxTokens) => {
    const { data } = await axios.post(
        'https://api.groq.com/openai/v1/chat/completions',
        {
            model: GROQ_MODEL,
            messages: [
                { role: 'system', content: KBC_SYSTEM_PROMPT },
                { role: 'user', content: userContent },
            ],
            max_tokens: maxTokens,
            temperature: 0.45,
        },
        {
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            timeout: 45000,
        }
    );
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('Groq empty');
    return text;
};

const geminiReq = async (userContent, apiKey, maxTokens) => {
    const { data } = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
        {
            contents: [{ parts: [{ text: `${KBC_SYSTEM_PROMPT}\n\n${userContent}` }] }],
            generationConfig: { maxOutputTokens: maxTokens, temperature: 0.45 },
        },
        { headers: { 'Content-Type': 'application/json' }, timeout: 60000 }
    );
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!text) throw new Error('Gemini empty');
    return text;
};

const openRouterReq = async (userContent, apiKey, maxTokens) => {
    const { data } = await axios.post(
        'https://openrouter.ai/api/v1/chat/completions',
        {
            model: process.env.KBC_OPENROUTER_MODEL || openRouterDefaultModel,
            messages: [
                { role: 'system', content: KBC_SYSTEM_PROMPT },
                { role: 'user', content: userContent },
            ],
            max_tokens: maxTokens,
            temperature: 0.45,
        },
        {
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'HTTP-Referer': 'https://aipcportal.in',
                'X-Title': 'AIPC KBC Examiner',
            },
            timeout: 60000,
        }
    );
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('OpenRouter empty');
    return text;
};

const sambaNovaReq = async (userContent, apiKey, maxTokens) => {
    const { data } = await axios.post(
        'https://api.sambanova.ai/v1/chat/completions',
        {
            model: process.env.KBC_SAMBANOVA_MODEL || sambaNovaDefaultModel,
            messages: [
                { role: 'system', content: KBC_SYSTEM_PROMPT },
                { role: 'user', content: userContent },
            ],
            max_tokens: maxTokens,
            temperature: 0.45,
        },
        {
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            timeout: 60000,
        }
    );
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('SambaNova empty');
    return text;
};

const PROVIDER_RUNNERS = {
    groq: (uc, k, m) => groqReq(uc, k, m),
    gemini: (uc, k, m) => geminiReq(uc, k, m),
    openrouter: (uc, k, m) => openRouterReq(uc, k, m),
    sambanova: (uc, k, m) => sambaNovaReq(uc, k, m),
};

const PROVIDER_ENV_ROOT = {
    groq: ENV_GROQ,
    gemini: ENV_GEMINI,
    openrouter: ENV_OPENROUTER,
    sambanova: ENV_SAMBANOVA,
};

function resolveProviderSlot(providerName) {
    const id = normalizeProviderKey(providerName);
    return {
        runner: PROVIDER_RUNNERS[id] ?? null,
        envRoot: PROVIDER_ENV_ROOT[id] ?? null,
    };
}

/** Parse model output into JSON array. */
export function parseKbcJsonArray(rawText) {
    const txt = String(rawText || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/```\s*$/i, '');
    try {
        const parsed = JSON.parse(txt);
        return Array.isArray(parsed) ? parsed : null;
    } catch (_) {
        const s = txt.indexOf('[');
        const e = txt.lastIndexOf(']');
        if (s < 0 || e <= s) return null;
        try {
            const parsed = JSON.parse(txt.slice(s, e + 1));
            return Array.isArray(parsed) ? parsed : null;
        } catch {
            return null;
        }
    }
}

/**
 * @param {object} opts
 * @param {string} opts.syllabusText - exam topics / user "Others" syllabus
 * @param {number} opts.count - MCQs needed
 * @param {string} [opts.bankTitle]
 * @returns {Promise<string>} raw model text (caller parses)
 */
export async function runKbcAiExaminerWaterfall({ syllabusText, count, bankTitle = '' }) {
    const userContent = `Syllabus / focus:\n${String(syllabusText || '').trim()}\n\nGenerate EXACTLY ${count} MCQs.${bankTitle ? `\nQuestion bank context title: ${bankTitle}.` : ''}\nReturn ONLY the JSON array.`;

    const maxTokens = Math.min(8192, 800 + count * 220);

    const providersRaw = await AiProviderConfig.find({ isActive: true }).sort({ order: 1 }).lean();
    const providers = sortAiProvidersByDbOrder(providersRaw);

    if (!providers.length) {
        throw new Error('NO_AI_PROVIDERS');
    }

    for (let i = 0; i < providers.length; i += 1) {
        const row = providers[i];
        const { providerName, _id } = row;
        const { runner, envRoot } = resolveProviderSlot(providerName);
        if (!runner || !envRoot) continue;
        const keys = collectEnvKeys(envRoot);
        if (!keys.length) continue;

        try {
            const text = await tryKeys(keys, (key) => runner(userContent, key, maxTokens));
            if (text && String(text).includes('[')) return String(text);
        } catch (err) {
            if (err.code === ALL_KEYS_EXHAUSTED) {
                await AiProviderConfig.updateOne({ _id }, { $inc: { errorCount: 1 } });
                continue;
            }
            console.warn('[kbcAiExaminerWaterfall]', providerName, err?.message);
        }
    }

    throw new Error('ALL_AI_PROVIDERS_FAILED');
}
