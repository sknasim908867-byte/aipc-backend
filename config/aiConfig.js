/**
 * ============================================================
 * AI Config — Central Key Manager & Model Resolver
 * ============================================================
 * Author  : Nasim Bhay
 * Purpose : Single source of truth for all AI provider keys
 *           and support-chat model names. Import from here
 *           instead of scattering process.env reads across
 *           every service.
 *
 * Key naming conventions (both backends must mirror this):
 *   • Multi-key rotation : GROQ_KEY_1 … _4 → groqKeys[]
 *   • Single-key aliases : GROQ_API_KEY    → groqApiKey
 *     (used by outreachCoverLetterService / Placement Officer)
 *
 * Note: ApiKeyRotator.collectEnvKeys('GROQ_KEY') reads the
 *       GROQ_KEY_1 … _4 vars via the same naming pattern, so
 *       groqKeys[] here and collectEnvKeys() stay in sync
 *       automatically — no duplication.
 * ============================================================
 */

// ── Multi-Key Arrays (AI Tutor & Support Chat — rotated on 429) ──────────────

export const groqKeys = [
    process.env.GROQ_KEY_1,
    process.env.GROQ_KEY_2,
    process.env.GROQ_KEY_3,
    process.env.GROQ_KEY_4,
].filter(Boolean);

export const geminiKeys = [
    process.env.GEMINI_KEY_1,
    process.env.GEMINI_KEY_2,
    process.env.GEMINI_KEY_3,
    process.env.GEMINI_KEY_4,
].filter(Boolean);

export const openRouterKeys = [
    process.env.OPENROUTER_KEY_1,
    process.env.OPENROUTER_KEY_2,
    process.env.OPENROUTER_KEY_3,
    process.env.OPENROUTER_KEY_4,
].filter(Boolean);

export const sambaNovaKeys = [
    process.env.SAMBANOVA_KEY_1,
    process.env.SAMBANOVA_KEY_2,
    process.env.SAMBANOVA_KEY_3,
    process.env.SAMBANOVA_KEY_4,
].filter(Boolean);

/** OpenRouter slug for paid/default routing. The old `…-8b-instruct:free` ID often has no live endpoints. */
export const openRouterDefaultModel =
    (process.env.OPENROUTER_DEFAULT_MODEL || '').trim() ||
    'meta-llama/llama-3.1-8b-instruct';

/** SambaNova Cloud model id (see https://api.sambanova.ai/v1/models). Legacy Meta-Llama-3.1-* IDs return 410. */
export const sambaNovaDefaultModel =
    (process.env.SAMBANOVA_DEFAULT_MODEL || '').trim() ||
    'Meta-Llama-3.3-70B-Instruct';

/**
 * Default Gemini model id for REST/SDK calls (tutor, guide waterfall, cron, examiner).
 * Use gemini-2.0-flash as the default so Support tier “1” and “2” and the admin AI Engine
 * card stay aligned; billing still applies once free quota is exhausted — override via env.
 */
export const geminiDefaultModel =
    (process.env.GEMINI_DEFAULT_MODEL || 'gemini-2.0-flash').trim();

/**
 * Default tutor cascade model per provider when Mongo `tutorModel` override is empty.
 * @param {string} normKey normalized via normProviderKey (groq, gemini, …)
 */
export function defaultTutorModelForProviderKey(normKey) {
    const k = String(normKey || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '');
    if (k === 'groq') return (process.env.GROQ_TUTOR_MODEL || 'llama-3.1-8b-instant').trim();
    if (k === 'gemini') return (process.env.GEMINI_TUTOR_MODEL || geminiDefaultModel).trim();
    if (k === 'openrouter')
        return (process.env.OPENROUTER_TUTOR_MODEL || openRouterDefaultModel).trim();
    if (k === 'sambanova')
        return (process.env.SAMBANOVA_TUTOR_MODEL || sambaNovaDefaultModel).trim();
    return '';
}

// ── Single-Key Aliases (Placement Officer / outreachCoverLetterService) ───────
// Cascade order: Groq → Gemini → OpenRouter → SambaNova
// These alias the first key of each pool for a lightweight 4-tier fallback.

export const groqApiKey       = (process.env.GROQ_API_KEY       || '').trim();
export const geminiApiKey     = (process.env.GEMINI_API_KEY     || '').trim();
export const openRouterApiKey = (process.env.OPENROUTER_API_KEY || '').trim();
export const sambaNovaApiKey  = (process.env.SAMBANOVA_API_KEY  || '').trim();

// ── Support Chat Model Overrides ───────────────────────────────────────────────
// Cascade order: Gemini (1st) → Groq (2nd) → SambaNova (3rd) → OpenRouter (4th)
// Env vars are all commented-out in .env by default — this falls back gracefully.
// Uncomment and set a value to override the model for any tier.

export const supportChatModels = {
    gemini: [
        process.env.SUPPORT_CHAT_GEMINI_MODEL_1 || geminiDefaultModel,
        process.env.SUPPORT_CHAT_GEMINI_MODEL_2 || geminiDefaultModel,
    ],
    groq: [
        process.env.SUPPORT_CHAT_GROQ_MODEL_1 || 'llama-3.1-8b-instant',
        process.env.SUPPORT_CHAT_GROQ_MODEL_2 || 'llama-3.3-70b-versatile',
    ],
    sambanova: [
        process.env.SUPPORT_CHAT_SAMBANOVA_MODEL_1 || 'Llama-4-Maverick-17B-128E-Instruct',
        process.env.SUPPORT_CHAT_SAMBANOVA_MODEL_2 || sambaNovaDefaultModel,
    ],
    openrouter: [
        process.env.SUPPORT_CHAT_OPENROUTER_MODEL_1 || openRouterDefaultModel,
        process.env.SUPPORT_CHAT_OPENROUTER_MODEL_2 || 'google/gemma-2-9b-it:free',
    ],
};

// Max tokens for support-chat responses (capped 128–1024).
export const supportChatMaxTokens = Math.min(
    1024,
    Math.max(128, Number(process.env.SUPPORT_CHAT_MAX_TOKENS) || 512),
);

// ── Shared OpenRouter extra headers ───────────────────────────────────────────
export const openRouterHttpReferer = process.env.OPENROUTER_HTTP_REFERER || 'https://aipcportal.in';
export const openRouterXTitle      = process.env.OPENROUTER_X_TITLE      || 'AIPC Support Chat';

// ── Startup Diagnostics (logs once on first import) ───────────────────────────
function keyLine(keys, label) {
    const status = keys.length
        ? `✅ ${keys.length} key(s) (${String(keys[0]).slice(0, 8)}…)`
        : '❌ MISSING';
    return `│  ${label}: ${status}`.padEnd(62) + '│';
}
function flagLine(val, label) {
    return `│  ${label}: ${val ? '✅ set' : '❌ missing'}`.padEnd(62) + '│';
}

console.log('┌──────────────────────────────────────────────────────────────┐');
console.log('│  🔑 aiConfig — AI Key Manager (loaded)                       │');
console.log(keyLine(groqKeys,       'GROQ_KEY_*      '));
console.log(keyLine(geminiKeys,     'GEMINI_KEY_*    '));
console.log(keyLine(openRouterKeys, 'OPENROUTER_KEY_*'));
console.log(keyLine(sambaNovaKeys,  'SAMBANOVA_KEY_* '));
console.log(flagLine(groqApiKey,       'GROQ_API_KEY      '));
console.log(flagLine(geminiApiKey,     'GEMINI_API_KEY    '));
console.log(flagLine(openRouterApiKey, 'OPENROUTER_API_KEY'));
console.log(flagLine(sambaNovaApiKey,  'SAMBANOVA_API_KEY '));
console.log('└──────────────────────────────────────────────────────────────┘');
