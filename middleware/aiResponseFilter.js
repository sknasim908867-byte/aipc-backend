/**
 * ============================================================
 * AI RESPONSE SECURITY FILTER
 * ============================================================
 * Prevents accidental leakage of environment secrets into any
 * AI-generated reply before it is sent to the client or written
 * to the cache.
 *
 * Two defence layers:
 *   1. Structural patterns — detect JWT tokens, Bearer headers,
 *      MongoDB URIs, Stripe keys, etc. regardless of env config.
 *   2. Runtime env-value scan — at module load time every
 *      process.env entry whose KEY name implies it is a secret
 *      is compiled into a regex and applied to each response.
 *      Values shorter than 12 chars are skipped to avoid
 *      false-positives on common words like "true", "info", port
 *      numbers, etc.
 *
 * SECURITY NOTE: The actual secret values are never stored in
 * any log or variable after the initial regex compilation — they
 * exist only inside the compiled RegExp objects and are never
 * readable as plain strings at runtime.
 */

// ─── 1. STRUCTURAL PATTERNS ──────────────────────────────────────────────────
// These catch common credential shapes regardless of what is in .env.

const STRUCTURAL_PATTERNS = [
    // JWT (three base64url segments)
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    // Bearer tokens
    /\bBearer\s+[A-Za-z0-9._-]{20,}\b/gi,
    // MongoDB connection strings (includes credentials embedded in the URI)
    /mongodb(\+srv)?:\/\/[^\s"'<>]+/gi,
    // Generic password / token / secret / api-key assignments in text
    /\bpassword\s*[:=]\s*\S+/gi,
    /\btoken\s*[:=]\s*\S+/gi,
    /\bapi[_-]?key\s*[:=]\s*\S+/gi,
    /\bsecret\s*[:=]\s*\S+/gi,
    /\bsession[_-]?id\s*[:=]\s*\S+/gi,
    // Stripe-style keys
    /\bsk-(live|test)-[A-Za-z0-9]{20,}\b/gi,
    // Slack tokens
    /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
    // AWS-style access keys
    /\bAKIA[A-Z0-9]{16}\b/g,
    // Generic 40+ char hex strings (SHA-like secrets / OAuth tokens)
    /\b[a-f0-9]{40,}\b/gi,
    // Generic 32+ char base64url strings (API keys, refresh tokens)
    /\b[A-Za-z0-9_-]{32,}\b/g,
];

// ─── 2. RUNTIME ENV-VALUE PATTERNS ────────────────────────────────────────────
// Compile exactly once at module load (never per-request).

/**
 * Keys whose values are definitely sensitive regardless of shape.
 * We match the KEY name against this pattern to decide whether to
 * include that env value in the filter.
 */
const SENSITIVE_KEY_RE =
    /SECRET|PASSWORD|PASS|TOKEN|KEY|URI|MONGO|REDIS|SMTP_PASS|FIREBASE|ENCRYPTION|WALLET|ACCOUNT_ID|CREDENTIAL/i;

/**
 * Values matching these patterns are obviously not secrets
 * (file paths, plain URLs, booleans, numeric strings, short words).
 */
function isObviouslySafeValue(value) {
    if (value.length < 12) return true;
    if (/^\d+$/.test(value)) return true; // pure numbers (PORT, etc.)
    if (/^(true|false|development|production|test|info|warn|error|debug)$/i.test(value)) return true;
    if (/^\/[\w/.-]+$/.test(value)) return true;      // Unix paths
    if (/^[A-Z]:\\[\w\\.-]+$/i.test(value)) return true; // Windows paths
    return false;
}

const ENV_VALUE_PATTERNS = (() => {
    const regexes = [];
    for (const [envKey, envVal] of Object.entries(process.env)) {
        if (!envVal) continue;
        if (!SENSITIVE_KEY_RE.test(envKey)) continue;
        if (isObviouslySafeValue(envVal)) continue;
        try {
            // Escape every regex meta-character so the literal value is matched
            const escaped = envVal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            regexes.push(new RegExp(escaped, "g"));
        } catch {
            // Malformed value — skip silently
        }
    }
    return regexes;
})();

// ─── 3. COMBINED FILTER FUNCTION ─────────────────────────────────────────────

const REDACTED = "[REDACTED]";

/**
 * Apply both structural and runtime env-value filters to an AI reply string.
 *
 * @param {string} text — raw AI response
 * @returns {string}    — response with all sensitive fragments replaced
 */
export function filterAiResponse(text) {
    let safe = String(text || "");

    // Layer 1 — structural
    for (const re of STRUCTURAL_PATTERNS) {
        re.lastIndex = 0; // reset stateful /g flags
        safe = safe.replace(re, REDACTED);
    }

    // Layer 2 — runtime env values
    for (const re of ENV_VALUE_PATTERNS) {
        re.lastIndex = 0;
        safe = safe.replace(re, REDACTED);
    }

    return safe;
}

export default filterAiResponse;
