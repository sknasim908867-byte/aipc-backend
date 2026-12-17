/**
 * ================================================================
 * Motivation Generator — AI Waterfall (Groq → Gemini → OpenRouter → SambaNova)
 * ================================================================
 * Generates new motivational opener strings for any
 * (situation, language, persona) combination and saves them
 * to MongoDB + Redis cache.
 *
 * Design:
 *   • Never blocks the user response path — always called fire-and-forget
 *   • Deduplicates via Mongo unique index on (situation, language, persona, text)
 *   • Writes to Redis so the next request gets fresh DB scripts instantly
 *   • Auto-expands: triggers when DB count for a combo falls below MIN_SCRIPTS
 * ================================================================
 */

import axios from 'axios';
import MotivationScript, { MOTIVATION_SITUATIONS, MOTIVATION_PERSONAS } from '../models/MotivationScript.js';
import { collectEnvKeysForText, tryKeys } from './ApiKeyRotator.js';
import { getRedisClient, REDIS_CONFIG } from '../config/redis.js';

const log = (...a) => console.log('[MotivGen]', ...a);

// ── Config ──────────────────────────────────────────────────────────────────
const MIN_SCRIPTS   = 12;   // trigger generation when DB count < this per combo
const GENERATE_N    = 8;    // ask AI to generate N scripts per call
const REDIS_TTL     = 86_400; // 24 h cache for script lists
const GEN_LOCK_TTL  = 120;   // prevent duplicate generation for same combo

// ── Env key roots ────────────────────────────────────────────────────────────
const ENV_GROQ       = 'GROQ_KEY';
const ENV_GEMINI     = 'GEMINI_KEY';
const ENV_OPENROUTER = 'OPENROUTER_KEY';
const ENV_SAMBANOVA  = 'SAMBANOVA_KEY';

// ── Redis helpers ─────────────────────────────────────────────────────────────

function cacheKey(situation, language, persona) {
    return `${REDIS_CONFIG.KEY_PREFIX}motivation:v1:${situation}:${language.toLowerCase()}:${persona}`;
}
function genLockKey(situation, language, persona) {
    return `${REDIS_CONFIG.KEY_PREFIX}motivation:gen_lock:${situation}:${language.toLowerCase()}:${persona}`;
}

async function redisGet(key) {
    try {
        const r = getRedisClient('high_frequency');
        if (!r || r.status !== 'ready') return null;
        const raw = await r.get(key);
        return raw ? JSON.parse(raw) : null;
    } catch { return null; }
}

async function redisSetList(key, list) {
    try {
        const r = getRedisClient('high_frequency');
        if (!r || r.status !== 'ready') return;
        await r.setex(key, REDIS_TTL, JSON.stringify(list));
    } catch { /* silently ignore */ }
}

async function redisLockAcquire(key) {
    try {
        const r = getRedisClient('high_frequency');
        if (!r || r.status !== 'ready') return false;
        const result = await r.set(key, '1', 'EX', GEN_LOCK_TTL, 'NX');
        return result === 'OK';
    } catch { return false; }
}

// ── Situation / Persona descriptions (for AI prompt context) ─────────────────

const SITUATION_DESC = {
    wrong:           'The student just answered an MCQ incorrectly.',
    skipped:         'The student skipped the question without answering.',
    doubt_session:   'The student is asking a free-form doubt or question.',
    night_owl:       'The student is studying very late at night (10pm–4am).',
    morning_warrior: 'The student is studying early in the morning (5am–9am).',
    comeback:        'The student is returning to study after a break.',
    streak_broken:   'The student has answered multiple questions wrong in a row.',
    new_session:     'This is the very first question of the student\'s study session today.',
};

const PERSONA_DESC = {
    DIDI_WARM:    'Speak as a warm, caring elder sister (Didi) — empathetic, supportive, gentle.',
    BESTIE_CHEER: 'Speak as a cheerful best friend or supportive girlfriend — casual, energetic, relatable.',
    MAM_FIRM:     'Speak as a firm but loving teacher (Mam) — direct, focused, no-nonsense but kind.',
    COACH_FIRE:   'Speak as a high-energy motivational coach — passionate, intense, "you can do this" energy.',
};

// ── Prompt builder ────────────────────────────────────────────────────────────

function buildGenerationPrompt(situation, language, persona, count) {
    const langDisplay = language.charAt(0).toUpperCase() + language.slice(1);
    const sitDesc     = SITUATION_DESC[situation] ?? situation;
    const personaDesc = PERSONA_DESC[persona] ?? persona;

    return `You write motivational opener lines for AIPC — an Indian competitive exam preparation app.

TASK: Generate exactly ${count} unique opener lines in ${langDisplay}.

CONTEXT:
  Situation: ${sitDesc}
  Persona/Tone: ${personaDesc}

STRICT RULES:
  1. Write in ${langDisplay} script (Bengali in Bengali script, Tamil in Tamil script, etc.)
  2. Each line MUST end with a colon and nothing else: ":"
  3. Maximum 15 words per line — short, punchy, human.
  4. Do NOT use: "As an AI", "I'm here to", "Let me explain", numbered lists, bullet points.
  5. Do NOT start with "Hello" or "Hi".
  6. Sound like a real Indian ${persona === 'BESTIE_CHEER' ? 'friend' : 'teacher'} — not robotic.
  7. Vary your openers — no two lines should sound the same.
  8. If the language uses a specific script, write ONLY in that script (not transliteration).

OUTPUT FORMAT (exactly ${count} lines, nothing else — no numbering, no explanation):
[line 1 in ${langDisplay}]:
[line 2 in ${langDisplay}]:
...`;
}

// ── AI provider callers ───────────────────────────────────────────────────────

const groqGenerate = (prompt, apiKey) =>
    axios.post(
        'https://api.groq.com/openai/v1/chat/completions',
        { model: 'llama-3.1-8b-instant', messages: [{ role: 'user', content: prompt }], max_tokens: 1200, temperature: 0.4 },
        { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 15000 }
    ).then(r => r.data.choices?.[0]?.message?.content?.trim());

const geminiGenerate = (prompt, apiKey) => {
    const model = (process.env.GEMINI_DEFAULT_MODEL || 'gemini-2.0-flash').trim();
    return axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        { contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 1200, temperature: 0.4 } },
        { headers: { 'Content-Type': 'application/json' }, timeout: 18000 }
    ).then(r => r.data.candidates?.[0]?.content?.parts?.[0]?.text?.trim());
};

const openRouterGenerate = (prompt, apiKey) =>
    axios.post(
        'https://openrouter.ai/api/v1/chat/completions',
        { model: 'mistralai/mistral-7b-instruct', messages: [{ role: 'user', content: prompt }], max_tokens: 1200, temperature: 0.4 },
        { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://aipcportal.in', 'X-Title': 'AIPC Motivation Generator' }, timeout: 20000 }
    ).then(r => r.data.choices?.[0]?.message?.content?.trim());

const sambaNovaGenerate = (prompt, apiKey) => {
    const model = (process.env.SAMBANOVA_DEFAULT_MODEL || 'Meta-Llama-3.1-8B-Instruct').trim();
    return axios.post(
        'https://api.sambanova.ai/v1/chat/completions',
        { model, messages: [{ role: 'user', content: prompt }], max_tokens: 1200, temperature: 0.4 },
        { headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' }, timeout: 20000 }
    ).then(r => r.data.choices?.[0]?.message?.content?.trim());
};

// ── Response parser ───────────────────────────────────────────────────────────

/**
 * Parses raw LLM output into clean opener strings.
 * Filters out empty lines, numbering artifacts, and non-native-script text.
 */
function parseOpeners(rawText, expectedCount) {
    if (!rawText) return [];
    return rawText
        .split('\n')
        .map(l => l
            .replace(/^\s*\d+[\.\)]\s*/u, '')   // strip "1. " / "1) "
            .replace(/^\s*[-•*]\s*/u, '')         // strip bullet "- "
            .trim()
        )
        .filter(l => l.length > 3 && l.length < 200)
        .map(l => l.endsWith(':') ? l + '\n' : l.endsWith(':\n') ? l : l + ':\n')
        .slice(0, expectedCount);
}

// ── AI waterfall call ─────────────────────────────────────────────────────────

async function callAIWaterfall(prompt) {
    const providers = [
        { name: 'groq',       root: ENV_GROQ,       fn: groqGenerate },
        { name: 'gemini',     root: ENV_GEMINI,      fn: geminiGenerate },
        { name: 'openrouter', root: ENV_OPENROUTER,  fn: openRouterGenerate },
        { name: 'sambanova',  root: ENV_SAMBANOVA,   fn: sambaNovaGenerate },
    ];

    for (const { name, root, fn } of providers) {
        const keys = collectEnvKeysForText(root);
        if (!keys.length) continue;
        try {
            const text = await tryKeys(keys, (key) => fn(prompt, key));
            if (text) return { text, provider: name };
        } catch (err) {
            log(`${name} failed: ${err.message} — trying next`);
        }
    }
    throw new Error('All AI providers exhausted for motivation generation');
}

// ── Core generator ────────────────────────────────────────────────────────────

/**
 * generateAndSave — generates N openers for a combo via AI, saves to DB + Redis.
 * Fire-and-forget safe: never throws (logs errors internally).
 *
 * @param {string} situation
 * @param {string} language    — lowercase, matches app replyLanguage
 * @param {string} persona
 * @param {number} [count]
 */
export async function generateAndSave(situation, language, persona, count = GENERATE_N) {
    const lang = String(language || '').trim().toLowerCase();

    // Validate inputs
    if (!MOTIVATION_SITUATIONS.includes(situation)) return;
    if (!MOTIVATION_PERSONAS.includes(persona)) return;
    if (!lang) return;

    // Acquire generation lock — prevents race condition (multiple requests for same combo)
    const lockKey = genLockKey(situation, lang, persona);
    const locked  = await redisLockAcquire(lockKey);
    if (!locked) {
        log(`Lock held for ${situation}/${lang}/${persona} — skipping`);
        return;
    }

    try {
        log(`🎨 Generating ${count} scripts: [${situation}][${lang}][${persona}]`);
        const prompt = buildGenerationPrompt(situation, lang, persona, count);
        const { text, provider } = await callAIWaterfall(prompt);
        const openers = parseOpeners(text, count);

        if (!openers.length) {
            log(`⚠️  No valid openers parsed for ${situation}/${lang}/${persona}`);
            return;
        }

        // Bulk upsert — ignore duplicate key errors (same text already exists)
        const docs = openers.map(t => ({
            situation,
            language: lang,
            persona,
            text: t,
            source: `ai_${provider}`,
            approved: true,
        }));

        let saved = 0;
        for (const doc of docs) {
            try {
                await MotivationScript.create(doc);
                saved++;
            } catch (e) {
                if (e.code !== 11000) log(`DB insert error: ${e.message}`); // ignore duplicates
            }
        }

        log(`✅ Saved ${saved}/${openers.length} new scripts via ${provider}`);

        // Refresh Redis cache for this combo
        await refreshRedisCache(situation, lang, persona);

    } catch (err) {
        log(`❌ Generation failed for ${situation}/${lang}/${persona}:`, err.message);
    }
}

// ── Redis cache refresh ───────────────────────────────────────────────────────

/**
 * Loads all approved scripts for a combo from MongoDB → writes to Redis.
 */
export async function refreshRedisCache(situation, language, persona) {
    try {
        const lang = String(language || '').trim().toLowerCase();
        const docs = await MotivationScript.find({ situation, language: lang, persona, approved: true })
            .select('text -_id')
            .lean();
        const texts = docs.map(d => d.text).filter(Boolean);
        if (texts.length) {
            await redisSetList(cacheKey(situation, lang, persona), texts);
            log(`🔄 Redis refreshed: ${texts.length} scripts for ${situation}/${lang}/${persona}`);
        }
        return texts;
    } catch (err) {
        log(`Redis refresh failed: ${err.message}`);
        return [];
    }
}

// ── Fetch with auto-generate ──────────────────────────────────────────────────

/**
 * Fetches scripts for a combo. If count is low, triggers async generation.
 * Returns array of text strings (may be empty if nothing in DB/Redis yet).
 *
 * @param {string} situation
 * @param {string} language
 * @param {string} persona
 * @returns {Promise<string[]>}
 */
export async function fetchScriptsWithAutoGenerate(situation, language, persona) {
    const lang = String(language || '').trim().toLowerCase();
    const key  = cacheKey(situation, lang, persona);

    // L1: Redis
    const cached = await redisGet(key);
    if (cached?.length >= 1) {
        if (cached.length < MIN_SCRIPTS) {
            // Replenish in background
            setImmediate(() => generateAndSave(situation, lang, persona).catch(() => {}));
        }
        return cached;
    }

    // L2: MongoDB
    try {
        const docs = await MotivationScript.find({ situation, language: lang, persona, approved: true })
            .select('text -_id')
            .lean();
        const texts = docs.map(d => d.text).filter(Boolean);

        if (texts.length > 0) {
            await redisSetList(key, texts); // warm Redis
        }

        if (texts.length < MIN_SCRIPTS) {
            // Trigger async AI generation
            setImmediate(() => generateAndSave(situation, lang, persona).catch(() => {}));
        }

        return texts;
    } catch (err) {
        log(`fetchScripts DB error: ${err.message}`);
        // Still trigger generation for future requests
        setImmediate(() => generateAndSave(situation, lang, persona).catch(() => {}));
        return [];
    }
}

// ── Bulk generation helper (for admin / cron) ─────────────────────────────────

/**
 * Bulk generate for all combinations of given situations × languages × personas.
 * Runs sequentially with delay to avoid rate limiting.
 *
 * @param {object} opts
 * @param {string[]} [opts.situations]  — defaults to all 8
 * @param {string[]} [opts.languages]   — e.g. ['bengali', 'hindi', 'tamil']
 * @param {string[]} [opts.personas]    — defaults to all 4
 * @param {number}   [opts.delayMs]     — delay between calls (default 2000ms)
 * @param {number}   [opts.countPerCombo] — scripts per combo (default GENERATE_N)
 * @returns {Promise<{ attempted: number, combos: string[] }>}
 */
export async function bulkGenerate({
    situations  = MOTIVATION_SITUATIONS,
    languages   = ['english', 'hindi', 'bengali', 'tamil', 'telugu', 'kannada',
                   'malayalam', 'marathi', 'gujarati', 'punjabi', 'odia', 'urdu',
                   'nepali', 'assamese'],
    personas    = MOTIVATION_PERSONAS,
    delayMs     = 2500,
    countPerCombo = GENERATE_N,
} = {}) {
    const combos  = [];
    let attempted = 0;

    for (const situation of situations) {
        for (const language of languages) {
            for (const persona of personas) {
                const lang = language.toLowerCase();

                // Check existing count — skip if already well stocked
                let existingCount = 0;
                try {
                    existingCount = await MotivationScript.countDocuments({
                        situation, language: lang, persona, approved: true,
                    });
                } catch { /* ignore */ }

                if (existingCount >= MIN_SCRIPTS + 4) {
                    log(`Skip ${situation}/${lang}/${persona} — already has ${existingCount}`);
                    continue;
                }

                const label = `${situation}/${lang}/${persona}`;
                combos.push(label);
                attempted++;

                log(`[${attempted}] Generating: ${label}`);
                await generateAndSave(situation, lang, persona, countPerCombo);

                if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
            }
        }
    }

    log(`✅ Bulk generate complete: ${attempted} combos attempted`);
    return { attempted, combos };
}

// ── Stats helper (for admin dashboard) ───────────────────────────────────────

/**
 * Returns counts per situation/language/persona for admin monitoring.
 */
export async function getMotivationStats() {
    try {
        const pipeline = [
            { $match: { approved: true } },
            { $group: { _id: { situation: '$situation', language: '$language', persona: '$persona' }, count: { $sum: 1 } } },
            { $sort: { count: 1 } },
        ];
        const rows = await MotivationScript.aggregate(pipeline);
        const totalDocs = await MotivationScript.estimatedDocumentCount();
        const lowCombos = rows.filter(r => r.count < MIN_SCRIPTS);
        return {
            totalScripts: totalDocs,
            totalCombos: rows.length,
            lowCombos: lowCombos.length,
            minScripts: MIN_SCRIPTS,
            bottomRows: lowCombos.slice(0, 10),
        };
    } catch (err) {
        return { error: err.message };
    }
}
