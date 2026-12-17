/**
 * Collects up to 8 keys from env.
 * Preferred: PREFIX_1 … PREFIX_8 (e.g. GROQ_KEY_1…8) + legacy *_API_KEY backup.
 * Legacy: PREFIX, PREFIX_2, PREFIX_3, PREFIX_4 (e.g. GROQ_KEY + _2/_3/_4).
 * Fallback: GROQ_API_KEY / GEMINI_API_KEY / … when numbered slots are empty (admin panel).
 */
export function collectEnvKeys(primaryVarName) {
    const keys = [];
    const numbered1 = process.env[`${primaryVarName}_1`];
    if (numbered1 && String(numbered1).trim()) {
        keys.push(String(numbered1).trim());
        for (let i = 2; i <= 8; i += 1) {
            const k = process.env[`${primaryVarName}_${i}`];
            if (k && String(k).trim()) keys.push(String(k).trim());
        }
        // Legacy GROQ_API_KEY / GEMINI_API_KEY may hold an extra backup key not in _1…_8
        const legacyApiName = primaryVarName.endsWith('_KEY')
            ? `${primaryVarName.slice(0, -4)}_API_KEY`
            : `${primaryVarName}_API_KEY`;
        const legacy = process.env[legacyApiName];
        if (legacy && String(legacy).trim()) keys.push(String(legacy).trim());
        return dedupeKeys(keys);
    }
    const primary = process.env[primaryVarName];
    if (primary && String(primary).trim()) keys.push(String(primary).trim());
    for (let i = 2; i <= 8; i += 1) {
        const k = process.env[`${primaryVarName}_${i}`];
        if (k && String(k).trim()) keys.push(String(k).trim());
    }
    if (keys.length) return dedupeKeys(keys);

    // Admin panel legacy single-key slots (GROQ_API_KEY, GEMINI_API_KEY, …)
    const legacyApiName = primaryVarName.endsWith('_KEY')
        ? `${primaryVarName.slice(0, -4)}_API_KEY`
        : `${primaryVarName}_API_KEY`;
    const legacy = process.env[legacyApiName];
    if (legacy && String(legacy).trim()) keys.push(String(legacy).trim());
    return dedupeKeys(keys);
}

/** GEMINI_IMAGE_KEY / GEMINI_PAID_KEY — banner image gen only, never text LLM waterfalls. */
export function getGeminiImageOnlyKeys() {
    const out = [];
    for (const name of ['GEMINI_IMAGE_KEY', 'GEMINI_PAID_KEY']) {
        const v = String(process.env[name] || '').trim();
        if (v) out.push(v);
    }
    return dedupeKeys(out);
}

/** Free/text Gemini pool — excludes paid image keys even if duplicated in GEMINI_KEY_* slots. */
export function collectTextGeminiKeys() {
    const exclude = new Set(getGeminiImageOnlyKeys());
    return collectEnvKeys('GEMINI_KEY').filter((k) => !exclude.has(k));
}

/**
 * Text LLM waterfalls (tutor, MCQ, KBC, guide, embeddings).
 * Paid/image Gemini keys are excluded when envRoot is GEMINI_KEY.
 */
export function collectEnvKeysForText(envRoot) {
    const root = String(envRoot || '').trim();
    if (root === 'GEMINI_KEY') return collectTextGeminiKeys();
    return collectEnvKeys(root);
}

/** Remove duplicate API keys (e.g. GROQ_API_KEY same as GROQ_KEY_1). */
function dedupeKeys(keys) {
    const seen = new Set();
    const out = [];
    for (const k of keys || []) {
        const t = String(k || '').trim();
        if (!t || seen.has(t)) continue;
        seen.add(t);
        out.push(t);
    }
    return out.slice(0, 8);
}

export const ALL_KEYS_EXHAUSTED = 'ALL_KEYS_EXHAUSTED';

const MAX_RATE_LIMIT_RETRIES = 3;

/** Parse Groq/OpenRouter "try again in 11.64s" hints so we wait instead of burning the cascade. */
/** Account needs billing / credits — rotate to next key immediately. */
function isPaymentRequiredError(err) {
    const status = err.response?.status ?? err.status;
    const detail = String(
        err?.response?.data?.error?.message ||
        err?.error?.message ||
        err?.message ||
        '',
    );
    const msgLower = detail.toLowerCase();
    return (
        status === 402 ||
        /payment method is required|payment_required|insufficient credits|add credits/i.test(
            msgLower,
        )
    );
}

/** Dead / revoked keys — skip remaining keys in this tier immediately. */
function isInvalidApiKeyError(err) {
    const status = err.response?.status ?? err.status;
    const detail = String(
        err?.response?.data?.error?.message ||
        err?.error?.message ||
        err?.message ||
        '',
    );
    const msgLower = detail.toLowerCase();
    return (
        status === 401 ||
        (status === 400 &&
            (/api[_\s-]?key expired|api[_\s-]?key invalid|api[_\s-]?key not valid|api_key_invalid|invalid api key|incorrect api key/i.test(
                detail,
            ) ||
                /api[_\s-]?key expired|api[_\s-]?key invalid|api[_\s-]?key not valid|invalid api key/i.test(msgLower))) ||
        /api[_\s-]?key expired|api[_\s-]?key invalid|api[_\s-]?key not valid|invalid_api_key/i.test(msgLower)
    );
}

/** Daily / per-day quota on this key — try next key immediately (do not wait & retry same key). */
function isDailyOrQuotaExhausted(err) {
    const status = err.response?.status ?? err.status;
    const detail = String(
        err?.response?.data?.error?.message ||
        err?.error?.message ||
        err?.message ||
        '',
    );
    const msgLower = detail.toLowerCase();
    if (status !== 429 && status !== 403) return false;
    // Groq/OpenRouter TPM/RPM bursts include "try again in Xs" — wait on same key, do not burn the cascade.
    if (
        /try again in [\d.]+s/i.test(detail) &&
        (/tpm|tokens per minute|rpm|requests per minute|tokens per min/i.test(msgLower) ||
            /rate_limit_exceeded/i.test(msgLower))
    ) {
        return false;
    }
    return (
        /daily|per day|quota|limit exceeded|rate limit reached|tokens per day|requests per day|usage limit|exceeded your current/i.test(
            msgLower,
        ) || /rate_limit_exceeded|insufficient_quota|resource_exhausted/i.test(msgLower)
    );
}

/** Wrong model id / endpoint — same failure on every key in the tier. */
function isModelOrEndpointError(err) {
    const status = err.response?.status ?? err.status;
    const msgLower = String(err?.message || '').toLowerCase();
    return (
        status === 404 ||
        /is not found for api version|not supported for embedcontent|not supported for generatecontent/i.test(
            msgLower,
        )
    );
}

/** JSON/shape errors are model/prompt issues — rotating keys wastes minutes and triggers CF 524. */
function isFormatOrParseFailure(err) {
    const msgLower = String(err?.message || '').toLowerCase();
    return /valid format|not valid json|must be an array|empty model response|empty chat completion|response is not json|model output is not valid json|model json must be an array/i.test(
        msgLower,
    );
}

function parseRateLimitWaitMs(err) {
    const detail = String(
        err?.response?.data?.error?.message ||
        err?.error?.message ||
        err?.message ||
        '',
    );
    const match = detail.match(/try again in ([\d.]+)\s*s/i);
    if (match) {
        return Math.min(65000, Math.ceil(parseFloat(match[1]) * 1000) + 900);
    }
    return 13000;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {string[]} keys
 * @param {(apiKey: string, index: number) => Promise<unknown>} attemptFn
 */
export async function tryKeys(keys, attemptFn) {
    if (!keys.length) {
        const e = new Error('No API keys configured for this provider');
        e.code = ALL_KEYS_EXHAUSTED;
        throw e;
    }
    let lastErr;
    for (let i = 0; i < keys.length; i += 1) {
        let rateRetries = 0;
        while (true) {
            try {
                return await attemptFn(keys[i], i);
            } catch (err) {
                lastErr = err;
                const status = err.response?.status ?? err.status;
                const detail = err.response?.data?.error?.message || err.message;
                const msgLower = String(detail || '').toLowerCase();

                if (isDailyOrQuotaExhausted(err)) {
                    console.warn(
                        `  ⏭️  [ApiKeyRotator] Key ${i + 1}/${keys.length} daily/quota limit — trying next key`,
                    );
                    break;
                }

                if (status === 429 && rateRetries < MAX_RATE_LIMIT_RETRIES) {
                    const waitMs = parseRateLimitWaitMs(err);
                    rateRetries += 1;
                    console.warn(
                        `  ⏳ [ApiKeyRotator] Key ${i + 1}/${keys.length} rate limited — retry ${rateRetries}/${MAX_RATE_LIMIT_RETRIES} in ${Math.round(waitMs / 1000)}s`,
                    );
                    await sleep(waitMs);
                    continue;
                }

                if (isInvalidApiKeyError(err)) {
                    console.warn(
                        `  ⚠️  [ApiKeyRotator] Key ${i + 1}/${keys.length} invalid/expired — trying next key`,
                    );
                    break;
                }

                if (isPaymentRequiredError(err)) {
                    console.warn(
                        `  ⚠️  [ApiKeyRotator] Key ${i + 1}/${keys.length} payment/credits required — trying next key`,
                    );
                    break;
                }

                if (isModelOrEndpointError(err)) {
                    console.warn(
                        `  ⚠️  [ApiKeyRotator] Key ${i + 1}/${keys.length} model/endpoint error — not rotating keys`,
                    );
                    const e = new Error(err?.message || 'AI model or endpoint unavailable');
                    e.code = ALL_KEYS_EXHAUSTED;
                    e.cause = err;
                    throw e;
                }

                if (isFormatOrParseFailure(err)) {
                    console.warn(
                        `  ⚠️  [ApiKeyRotator] Key ${i + 1}/${keys.length} format/parse failure — not rotating keys (model/prompt issue)`,
                    );
                    const e = new Error(err?.message || 'AI failed to generate a valid format.');
                    e.code = ALL_KEYS_EXHAUSTED;
                    e.cause = err;
                    throw e;
                }

                console.warn(
                    `  ⚠️  [ApiKeyRotator] Key ${i + 1}/${keys.length} failed — HTTP ${status || 'N/A'}: ${detail}`,
                );
                const rotate =
                    status === 413 ||
                    status === 429 ||
                    status === 403 ||
                    status === 500 ||
                    status === 502 ||
                    status === 503 ||
                    status === 504 ||
                    /request too large|payload too large|context length|token limit|maximum context/i.test(
                        msgLower,
                    ) ||
                    /returned an empty response|empty content|no choices|no content/i.test(msgLower);
                if (!rotate) throw err;
                break;
            }
        }
    }
    const e = new Error(lastErr?.message || 'All API keys exhausted for this provider');
    e.code = ALL_KEYS_EXHAUSTED;
    e.cause = lastErr;
    throw e;
}
