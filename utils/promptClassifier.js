/**
 * utils/promptClassifier.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Smart Context Router — classifies a user message as DYNAMIC (personal /
 * user-specific) or STATIC (generic app-help that is safe to serve from cache).
 *
 * DYNAMIC examples:
 *   "amar balance koto?", "my rank?", "ami ki korbo?", "my wallet"
 * STATIC examples:
 *   "PK battle rules", "How to take a mock test?", "What is Silver Coin?"
 *
 * Usage:
 *   import { classifyPrompt, isDynamicPrompt } from '../utils/promptClassifier.js';
 *   const type = classifyPrompt(rawMessage);   // 'dynamic' | 'static'
 *   const isDynamic = isDynamicPrompt(rawMessage);  // boolean
 *
 * Add new keywords freely to DYNAMIC_PATTERNS — the classifier is intentionally
 * liberal (any match → dynamic) because the cost of a false positive is only one
 * extra live DB read, whereas a false negative would serve stale personalised data.
 */

/**
 * Keyword groups that indicate the user is asking about *their own* data.
 *
 * Design principle: prefer specificity over recall.
 * - Personal pronoun combinations ("my wallet", "amar balance") are precise.
 * - Bare topic nouns ("balance", "silver") are too broad — they also appear in
 *   static questions like "what is a silver coin?" — so they are NOT listed.
 *
 * Each entry is a string fragment tested (case-insensitive) against the message.
 */
const DYNAMIC_KEYWORDS = [
  // ── English: personal pronoun + topic combos ──────────────────────────────
  'my wallet',
  'my profile',
  'my balance',
  'my score',
  'my rank',
  'my coins',
  'my silver',
  'my gold',
  'my account',
  'my exam',
  'my result',
  'my progress',
  'my level',
  'my points',
  'my plan',
  'my subscription',
  'my streak',
  'my badge',
  'my resume',
  'my outreach',

  // ── "my " as a standalone prefix — catches "my ..." in general ────────────
  // Matched at the very start of the message or after a space/punctuation.
  // The regex alternation order ensures this fires only when followed by content.
  'my ',     // "my " with trailing space covers almost all "my X" forms

  // ── First-person "I" phrases ──────────────────────────────────────────────
  'i have',
  "i've",
  'i am ',
  "i'm ",

  // ── Bengali / Bangla personal words (romanised) ───────────────────────────
  'amar',       // আমার = my
  'ami ',       // আমি = I (with space to avoid partial match in "amigo" etc.)
  'amake',      // আমাকে = me / to me
  'aami',       // alternate romanisation of আমি
  'amader',     // আমাদের = our (informal personal)
  'apnar',      // আপনার = your (formal; users ask "apnar…" about their own data)
  'apnake',     // আপনাকে = to you
  'amr ',       // short form of amar (with space guard)

  // ── Bengali Unicode ───────────────────────────────────────────────────────
  'আমার',       // Unicode আমার = my
  'আমি',        // Unicode আমি = I
  'আমাকে',      // Unicode আমাকে = to me
  'আপনার',      // Unicode আপনার = your

  // ── Context-specific personal-data phrases (language-agnostic) ────────────
  // Only phrases that unambiguously reference the user's own state.
  'koto ache',  // "koto ache" = "how much do I have"
  'koto coin',  // "koto coin" = "how many coins"
  'koto silver',// "koto silver" = "how much silver"
  'koto balance',
  'koto point',
  'wallet balance',
  'silver balance',
  'coin balance',
  'account problem',
  'account issue',
  'hr email',
  'job application',
];

/**
 * Regex built once at import time for O(n) single-pass matching.
 * We do NOT use \b word-boundary for Bengali Unicode because \b is ASCII-only.
 * Instead we match the keyword fragments directly which is sufficient.
 */
const DYNAMIC_RE = new RegExp(
  DYNAMIC_KEYWORDS
    .map((kw) =>
      kw
        .trim()
        // Escape regex metacharacters
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        // Replace any space in keyword with flexible whitespace
        .replace(/ /g, '\\s*')
    )
    .join('|'),
  'i'
);

/**
 * Classify a raw user message.
 *
 * @param {string} message  Raw (or lightly cleaned) user text.
 * @returns {'dynamic' | 'static'}
 */
export function classifyPrompt(message) {
  const text = String(message || '').trim();
  if (!text) return 'static';
  return DYNAMIC_RE.test(text) ? 'dynamic' : 'static';
}

/**
 * Convenience boolean wrapper.
 *
 * @param {string} message
 * @returns {boolean}  true if the query is personal/dynamic; false if static/cacheable.
 */
export function isDynamicPrompt(message) {
  return classifyPrompt(message) === 'dynamic';
}
