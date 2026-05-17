/**
 * Collects up to 4 keys from env.
 * Preferred: PREFIX_1 … PREFIX_4 (e.g. GROQ_KEY_1…4, GEMINI_KEY_1…4, OPENROUTER_KEY_1…4, SAMBANOVA_KEY_1…4).
 * Legacy: PREFIX, PREFIX_2, PREFIX_3, PREFIX_4 (e.g. GROQ_KEY + _2/_3/_4, or GROQ_API_KEY + _2/_3/_4).
 */
export function collectEnvKeys(primaryVarName) {
    const keys = [];
    const numbered1 = process.env[`${primaryVarName}_1`];
    if (numbered1 && String(numbered1).trim()) {
        keys.push(String(numbered1).trim());
        for (let i = 2; i <= 4; i += 1) {
            const k = process.env[`${primaryVarName}_${i}`];
            if (k && String(k).trim()) keys.push(String(k).trim());
        }
        return keys;
    }
    const primary = process.env[primaryVarName];
    if (primary && String(primary).trim()) keys.push(String(primary).trim());
    for (let i = 2; i <= 4; i += 1) {
        const k = process.env[`${primaryVarName}_${i}`];
        if (k && String(k).trim()) keys.push(String(k).trim());
    }
    return keys;
}

export const ALL_KEYS_EXHAUSTED = 'ALL_KEYS_EXHAUSTED';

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
        try {
            return await attemptFn(keys[i], i);
        } catch (err) {
            lastErr = err;
            const status = err.response?.status ?? err.status;
            const detail = err.response?.data?.error?.message || err.message;
            console.warn(
                `  ⚠️  [ApiKeyRotator] Key ${i + 1}/${keys.length} failed — HTTP ${status || 'N/A'}: ${detail}`
            );
            // 401 = bad/expired key — try next slot; network/timeouts have no status → try next key too
            const rotate =
                status === 401 ||
                status === 429 ||
                status === 403 ||
                status === 500 ||
                status === 502 ||
                status === 503 ||
                status === 504 ||
                status === undefined ||
                status === null;
            if (!rotate) throw err;
        }
    }
    const e = new Error(lastErr?.message || 'All API keys exhausted for this provider');
    e.code = ALL_KEYS_EXHAUSTED;
    e.cause = lastErr;
    throw e;
}
