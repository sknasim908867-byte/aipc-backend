/**
 * tokenUtils.js — Language-aware token budget & truncation detection
 * ─────────────────────────────────────────────────────────────────
 * Problem: LLMs count in sub-word tokens, not characters.
 * Non-Latin scripts (Bengali, Tamil, Telugu, Devanagari, etc.) are
 * 2–3× more token-dense than English — low caps truncate mid-sentence.
 *
 * Solution: Language-aware max_tokens with room for full explanations.
 *
 * Design:
 *   • Concise mode: ~2–4 sentences (~280–420 completion tokens by script)
 *   • Deep mode: ~5 sentences (~640–960 completion tokens by script)
 *   • English & Latin: smallest budget (lowest cost, fine quality)
 *   • South Indian + Meitei: largest budget (most token-dense scripts)
 *   • Cache hit = 0 tokens, so cost impact is only on first generation
 */

// ── Script family token multipliers ───────────────────────────────────────────
// Multiplier vs English. Empirically measured from Groq/Gemini token counts.

const SCRIPT_FAMILIES = {
    // Latin-based — 1.0× (baseline)
    latin: [
        'english', 'mizo', 'khasi', 'garo',
    ],
    // Devanagari — ~1.8× more token-dense
    devanagari: [
        'hindi', 'marathi', 'nepali', 'sanskrit', 'bhojpuri',
        'awadhi', 'maithili', 'dogri', 'konkani', 'bodo',
    ],
    // Bengali script — ~1.8×
    bengali_script: [
        'bengali', 'assamese', 'kokborok',
    ],
    // Gujarati — ~1.8×
    gujarati_script: [
        'gujarati',
    ],
    // Punjabi / Gurmukhi — ~1.8×
    gurmukhi: [
        'punjabi',
    ],
    // Arabic-derived — ~1.8×
    arabic_script: [
        'urdu', 'kashmiri', 'sindhi',
    ],
    // South Indian scripts — ~2.2× (most token-dense)
    dravidian: [
        'tamil', 'telugu', 'kannada', 'malayalam', 'tulu',
    ],
    // Odia — ~2.0×
    odia_script: [
        'odia',
    ],
    // Manipuri / Meitei Mayek — ~2.2×
    meitei: [
        'manipuri (meitei)', 'manipuri',
    ],
    // Santali / Ol Chiki — ~2.0×
    ol_chiki: [
        'santali',
    ],
};

// Build reverse lookup: language → family
const LANG_TO_FAMILY = {};
for (const [family, langs] of Object.entries(SCRIPT_FAMILIES)) {
    for (const l of langs) LANG_TO_FAMILY[l] = family;
}

// Token budget per family per detail level (tutor explain — production headroom)
const TOKEN_BUDGET = {
    latin:          { concise: 560, deep: 1100 },
    devanagari:     { concise: 800, deep: 1500 },
    bengali_script: { concise: 800, deep: 1500 },
    gujarati_script:{ concise: 800, deep: 1500 },
    gurmukhi:       { concise: 800, deep: 1500 },
    arabic_script:  { concise: 800, deep: 1500 },
    dravidian:      { concise: 920, deep: 1650 },
    odia_script:    { concise: 860, deep: 1550 },
    meitei:         { concise: 920, deep: 1650 },
    ol_chiki:       { concise: 860, deep: 1550 },
};

const DEFAULTS = { concise: 800, deep: 1500 }; // unknown / auto-detected regional

/**
 * Returns the silver cost multiplier for a given replyLanguage.
 *
 * Rationale:
 *   Non-Latin scripts (Bengali, Hindi, Tamil, etc.) require 2–3× more
 *   LLM output tokens to produce the same number of words, consuming more
 *   API quota and compute. The 2× multiplier reflects this real cost difference.
 *
 * Rules:
 *   • English / Latin-script / Auto-detect ('') → 1× (base cost)
 *   • Any other explicit Indian/regional language  → 2× (double silver)
 *
 * @param {string} replyLanguage - e.g. 'Bengali', 'Hindi', '' (auto)
 * @returns {1|2}
 */
export function getLanguageSilverMultiplier(replyLanguage) {
    const lang = String(replyLanguage || '').trim().toLowerCase();
    if (!lang || lang === 'english') return 1;
    const family = LANG_TO_FAMILY[lang];
    // Latin-based = same cost as English
    if (family === 'latin') return 1;
    // All other scripts = 2× cost
    return 2;
}

/**
 * Returns the appropriate max_tokens for a given language and detail level.
 * Keeps English cost minimal while giving Indian scripts enough room.
 *
 * @param {string} replyLanguage - e.g. 'Bengali', 'Hindi', 'Tamil', or ''
 * @param {'concise'|'deep'} detailLevel
 * @returns {number}
 */
export function getMaxTokensForLanguage(replyLanguage, detailLevel = 'concise') {
    const lang   = String(replyLanguage || '').trim().toLowerCase();
    const family = LANG_TO_FAMILY[lang] ?? null;
    const level  = detailLevel === 'deep' ? 'deep' : 'concise';

    if (!family) {
        // Unknown language → use safe default
        return lang ? DEFAULTS[level] : TOKEN_BUDGET.latin[level];
    }
    return TOKEN_BUDGET[family]?.[level] ?? DEFAULTS[level];
}

// ── Truncation detector ────────────────────────────────────────────────────────

/**
 * Terminal punctuation marks across all 30 supported languages.
 * A response ending with one of these is "complete".
 */
const TERMINAL_CHARS = new Set([
    // Latin / common
    '.', '!', '?', ':', ';',
    // Hindi/Sanskrit danda
    '।', '॥',
    // Bengali danda
    '।', '॥',
    // Urdu/Arabic
    '۔', '؟', '!',
    // Tamil
    '.',
    // Telugu, Kannada, Malayalam — same as Latin
    // Chinese/Japanese (not our target but safe)
    '。', '！', '？',
    // Closing brackets/quotes (acceptable ending)
    ')', ']', '}', '\u201d', '\u2019', '\u00bb',
    // Emoji as ending (rare but valid)
    '😊', '👍', '✅',
]);

/**
 * Unicode virama characters — consonant-killer diacritics in Indian scripts.
 * A word ending with virama = truncated mid-word.
 *   U+094D Devanagari, U+09CD Bengali, U+0A4D Punjabi, U+0ACD Gujarati,
 *   U+0B4D Odia, U+0BCD Tamil, U+0C4D Telugu, U+0CCD Kannada,
 *   U+0D4D Malayalam, U+0DCA Sinhala, U+1039 Myanmar
 */
const VIRAMA_RE = /[\u094D\u09CD\u0A4D\u0ACD\u0B4D\u0BCD\u0C4D\u0CCD\u0D4D\u0DCA\u1039]$/u;

/**
 * Detects whether an AI response was cut off before completion.
 * Heuristic: a complete answer ends with terminal punctuation.
 *
 * @param {string} text - AI response text
 * @returns {boolean} true if the response appears truncated
 */
export function isResponseTruncated(text) {
    if (!text || text.trim().length < 8) return true;
    const trimmed = text.trim();
    const lastChar = trimmed[trimmed.length - 1];

    // Virama = definitely truncated mid-syllable
    if (VIRAMA_RE.test(trimmed)) return true;

    // Terminal punctuation = complete
    if (TERMINAL_CHARS.has(lastChar)) return false;

    // Any letter or digit as last char = truncated
    return /\p{L}|\p{N}|\p{M}/u.test(lastChar);
}

/**
 * Given a truncated response, attempts a minimal completion by
 * adding "..." to signal to the user that more was intended,
 * without causing a silent bad experience.
 *
 * Note: callers should RETRY with a higher token limit rather than
 * using this. This is the last-resort fallback.
 *
 * @param {string} text
 * @returns {string}
 */
export function signalTruncated(text) {
    const t = String(text || '').trimEnd();
    if (!t) return t;
    // Remove partial last word (word ending without punctuation)
    const lastSpace = t.lastIndexOf(' ');
    if (lastSpace > t.length - 25 && lastSpace > 0) {
        return t.slice(0, lastSpace).trimEnd() + '…';
    }
    return t + '…';
}

/**
 * Retry token budget: adds a fixed boost for a single retry attempt.
 * Keeps cost controlled by capping the retry increase.
 *
 * @param {number} originalMax
 * @returns {number}
 */
export function getRetryTokenBudget(originalMax) {
    const base = Math.max(0, Number(originalMax) || 0);
    return Math.min(Math.max(base + 250, base), 2048);
}
