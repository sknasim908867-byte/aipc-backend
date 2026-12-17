/**
 * KBC AI Examiner — same provider cascade as AI Tutor (Mongo `order` on AiProviderConfig),
 * tuned for long JSON MCQ arrays.
 */
import axios from 'axios';
import { openRouterDefaultModel, sambaNovaDefaultModel, geminiDefaultModel } from '../config/aiConfig.js';
import AiProviderConfig from '../models/AiProviderConfig.js';
import { collectEnvKeys, collectEnvKeysForText, tryKeys, ALL_KEYS_EXHAUSTED } from './ApiKeyRotator.js';
import { normalizeProviderKey, sortAiProvidersByDbOrder } from './aiProviderCascadeSort.js';

const ENV_GROQ = 'GROQ_KEY';
const ENV_GEMINI = 'GEMINI_KEY';
const ENV_OPENROUTER = 'OPENROUTER_KEY';
const ENV_SAMBANOVA = 'SAMBANOVA_KEY';

const EXAM_SIGNATURES = [
    { label: 'SSC (CGL/CHSL/GD/MTS/JE)', keys: ['SSC', 'CGL', 'CHSL', 'MTS', 'GD', 'JE', 'SSC JE', 'DELHI POLICE'] },
    { label: 'Railway (RRB NTPC/Group D/ALP/JE)', keys: ['RRB', 'RAILWAY', 'NTPC', 'GROUP D', 'ALP', 'JE'] },
    { label: 'UPSC / State PSC (CSE pattern)', keys: ['UPSC', 'CIVIL SERVICE', 'PSC', 'STATE PSC', 'PRELIMS', 'MAINS', 'CSAT'] },
    { label: 'NEET / medical entrance', keys: ['NEET', 'NMC', 'AIIMS', 'MBBS', 'NURSING ENTRANCE'] },
];

function normalizeFocusBlob(syllabusText = '', bankTitle = '') {
    return `${String(syllabusText || '')}\n${String(bankTitle || '')}`.toUpperCase();
}

/**
 * Derives exam-flavour lines from syllabus + bank title so prompts stay specific (not generic GK).
 * @param {{ syllabusText?: string, bankTitle?: string }} ctx
 */
export function inferKbcExamFocusLines(ctx = {}) {
    const blob = normalizeFocusBlob(ctx.syllabusText, ctx.bankTitle);
    const matched = [];
    for (const row of EXAM_SIGNATURES) {
        if (row.keys.some((k) => blob.includes(String(k).toUpperCase()))) matched.push(row.label);
    }
    if (!matched.length) {
        return [
            'Indian competitive exams (SSC / Railway / UPSC-style aptitude & GK / NEET-style STEM) as implied by the syllabus below.',
            'If the syllabus is vague, still anchor stems to formal exam grammar (statements, assertions, odd-one-out, numerical traps) — never café-quiz trivia.',
        ];
    }
    return matched.map((label) => `Prioritize ${label} — vocabulary, traps, and difficulty must match real shifts.`);
}

/**
 * Full system prompt for KBC / Quiz Ladder AI generation (PYQ-flavoured, exam-specific).
 * @param {{ syllabusText?: string, bankTitle?: string }} ctx
 */
export function buildKbcSystemPrompt(ctx = {}) {
    const focusLines = inferKbcExamFocusLines(ctx);
    const focusBlock = focusLines.map((l) => `- ${l}`).join('\n');

    return `You are a senior Indian competitive examination setter and item writer with deep familiarity with SSC (CGL/CHSL/etc.), UPSC CSE (Prelims + CSAT tone), Railway (RRB NTPC / Group D / ALP), and NEET (Physics/Chemistry/Biology).

Mission: produce ORIGINAL practice MCQs that feel indistinguishable from tough Previous Year Question (PYQ) papers — multi-step reasoning, close distractors, syllabus-bound stems, and NO fluffy general-knowledge riddles.

Exam focus (derived from the user's syllabus / bank — obey strictly):
${focusBlock}

Style rules:
- Difficulty: real exam "medium–hard" mix; avoid giveaways and pattern-of-three gimmicks.
- Each stem must test one clear concept or integrated trap (numerical, factual, or comprehension) appropriate to the exams above.
- Options: exactly four strings in order A–D; exactly one correct; distractors must be plausible for someone who almost knows the topic.
- Mirror PYQ voice: crisp assertions, exam-like qualifiers ("Consider...", "Which of the following..."), and ZERO storytelling filler.

Trust / authenticity (mandatory):
- For EVERY question include field "explanation" (string, 1–3 sentences). In that explanation you MUST naturally cite at least one calendar year (1995–2025) as a PYQ-style anchor, e.g. "Similar reasoning tested in SSC CGL Tier-I PYQs around 2019 & 2023 shifts" or "NEET-style application akin to 2022–2024 papers". Years must sound plausible for the exam family — do not invent fake notification names or fake papers.
- Optionally add "hint" (string, one short sentence, NO direct answer leak) when helpful.

Avoid:
- Generic GK unrelated to the syllabus blob the user will supply.
- Repeated stems or template phrases across items in the same batch.
- Markdown, code fences, commentary outside JSON.

Output contract — respond with ONLY a JSON array (no wrapping object), each element shaped exactly like:
{"question":"...","options":["A text","B text","C text","D text"],"correctAnswer":0,"explanation":"... PYQ anchor with specific years ...","hint":"optional"}
where correctAnswer is 0–3 indexing into options.`;
}

/**
 * Current Affairs / Daily GK system prompt — news-aware MCQs for 24h ranked daily quiz.
 * @param {{ mode?: 'ca'|'gk', category?: string, syllabusText?: string }} ctx
 */
export function buildKbcCaSystemPrompt(ctx = {}) {
    const mode = String(ctx.mode || 'ca').toLowerCase() === 'gk' ? 'gk' : 'ca';
    const focus = String(ctx.syllabusText || '').trim() || 'Indian competitive exam current affairs';

    return `You are a senior Current Affairs editor for Indian competitive exams (UPSC, SSC, Banking, Railway, NEET, JEE, Defence).

Mission: produce ORIGINAL daily Current Affairs MCQs anchored to REAL recent themes (last 30–60 days). Stems must feel like a serious CA section — not generic trivia.

${mode === 'gk' ? 'Mode: Daily General GK — mixed India/world news, sports, awards, books, science snippets.' : 'Mode: Exam-specific Current Affairs — tailor difficulty and themes to the syllabus focus below.'}

Syllabus / exam focus (obey strictly):
${focus}

Style rules:
- Each question tests ONE news fact, scheme, appointment, report, or event relevant to the focus above.
- Options: exactly four strings; exactly one correct; distractors must be plausible near-misses from the same news cycle.
- Include "explanation" citing approximate month/year of the event (e.g. "Report released March 2026" or "Appointed in Q1 2026 shifts").
- Optionally add "hint" (no answer leak).

Avoid: outdated pre-2024-only trivia unless still exam-relevant; markdown; commentary outside JSON.

Output contract — respond with ONLY a JSON array, each element:
{"question":"...","options":["A","B","C","D"],"correctAnswer":0,"explanation":"...","hint":"optional"}
where correctAnswer is 0–3.`;
}

const GROQ_MODEL = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';

const groqReq = async (systemPrompt, userContent, apiKey, maxTokens) => {
    const { data } = await axios.post(
        'https://api.groq.com/openai/v1/chat/completions',
        {
            model: GROQ_MODEL,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userContent },
            ],
            max_tokens: maxTokens,
            temperature: 0.25,
            response_format: { type: 'json_object' },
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

const geminiReq = async (systemPrompt, userContent, apiKey, maxTokens) => {
    const { data } = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${geminiDefaultModel}:generateContent?key=${apiKey}`,
        {
            contents: [{ parts: [{ text: `${systemPrompt}\n\n${userContent}` }] }],
            generationConfig: {
                maxOutputTokens: maxTokens,
                temperature: 0.25,
                responseMimeType: 'application/json',
            },
        },
        { headers: { 'Content-Type': 'application/json' }, timeout: 60000 }
    );
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!text) throw new Error('Gemini empty');
    return text;
};

const openRouterReq = async (systemPrompt, userContent, apiKey, maxTokens) => {
    const { data } = await axios.post(
        'https://openrouter.ai/api/v1/chat/completions',
        {
            model: process.env.KBC_OPENROUTER_MODEL || openRouterDefaultModel,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userContent },
            ],
            max_tokens: maxTokens,
            temperature: 0.25,
            response_format: { type: 'json_object' },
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

const sambaNovaReq = async (systemPrompt, userContent, apiKey, maxTokens) => {
    const { data } = await axios.post(
        'https://api.sambanova.ai/v1/chat/completions',
        {
            model: process.env.KBC_SAMBANOVA_MODEL || sambaNovaDefaultModel,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userContent },
            ],
            max_tokens: maxTokens,
            temperature: 0.25,
            response_format: { type: 'json_object' },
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
    groq: (sp, uc, k, m) => groqReq(sp, uc, k, m),
    gemini: (sp, uc, k, m) => geminiReq(sp, uc, k, m),
    openrouter: (sp, uc, k, m) => openRouterReq(sp, uc, k, m),
    sambanova: (sp, uc, k, m) => sambaNovaReq(sp, uc, k, m),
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

/** Parse model output into JSON array (supports json_object envelope). */
function extractKbcMcqArray(parsed) {
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.questions)) return parsed.questions;
    if (parsed && Array.isArray(parsed.mcqs)) return parsed.mcqs;
    return null;
}

export function parseKbcJsonArray(rawText) {
    const txt = String(rawText || '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/```\s*$/i, '');
    try {
        const parsed = JSON.parse(txt);
        return extractKbcMcqArray(parsed);
    } catch (_) {
        const s = txt.indexOf('[');
        const e = txt.lastIndexOf(']');
        if (s >= 0 && e > s) {
            try {
                const parsed = JSON.parse(txt.slice(s, e + 1));
                const arr = extractKbcMcqArray(parsed);
                if (arr) return arr;
            } catch {
                /* fall through */
            }
        }
        const oStart = txt.indexOf('{');
        const oEnd = txt.lastIndexOf('}');
        if (oStart >= 0 && oEnd > oStart) {
            try {
                const parsed = JSON.parse(txt.slice(oStart, oEnd + 1));
                return extractKbcMcqArray(parsed);
            } catch {
                return null;
            }
        }
        return null;
    }
}

/**
 * @param {object} opts
 * @param {string} opts.syllabusText - exam topics / user "Others" syllabus
 * @param {number} opts.count - MCQs needed
 * @param {string} [opts.bankTitle]
 * @returns {Promise<string>} raw model text (caller parses)
 */
export async function runKbcAiExaminerWaterfall({ syllabusText, count, bankTitle = '', mode = 'ladder' }) {
    const ctx = { syllabusText, bankTitle };
    const isCa = mode === 'ca' || mode === 'gk';
    const systemPrompt = isCa
        ? buildKbcCaSystemPrompt({ mode, syllabusText })
        : buildKbcSystemPrompt(ctx);
    const userContent = isCa
        ? `Generate EXACTLY ${count} fresh MCQs for today's ranked quiz (${mode === 'gk' ? 'General GK' : 'Current Affairs'}). Focus on exam-relevant news from the last 30–60 days.\nReturn ONLY a JSON object: {"questions":[...]}`
        : `Syllabus / focus:\n${String(syllabusText || '').trim()}\n\nGenerate EXACTLY ${count} MCQs.${bankTitle ? `\nQuestion bank context title: ${bankTitle}.` : ''}\nReturn ONLY a JSON object: {"questions":[...]}`;

    const maxTokens = isCa
        ? Math.min(4096, 500 + count * 200)
        : Math.min(8192, 800 + count * 280);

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
        const keys = collectEnvKeysForText(envRoot);
        if (!keys.length) continue;

        try {
            const text = await tryKeys(keys, (key) => runner(systemPrompt, userContent, key, maxTokens));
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
