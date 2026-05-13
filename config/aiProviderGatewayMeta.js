/**
 * Non-secret AI gateway metadata for admin UI (models & env key roots).
 * Actual API keys live in environment variables only — never returned by API.
 */

export function normProviderKey(name) {
    return String(name || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '');
}

const META = {
    groq: {
        model: 'llama-3.1-8b-instant',
        apiHost: 'api.groq.com',
        envKeyPrefix: 'GROQ_KEY',
        keyPattern: 'GROQ_KEY, GROQ_KEY_2, GROQ_KEY_3, … (numeric suffix rotation)',
    },
    gemini: {
        model: 'gemini-2.5-flash',
        apiHost: 'generativelanguage.googleapis.com',
        envKeyPrefix: 'GEMINI_KEY',
        keyPattern: 'GEMINI_KEY, GEMINI_KEY_2, …',
    },
    openrouter: {
        model: 'meta-llama/llama-3.1-8b-instruct',
        apiHost: 'openrouter.ai',
        envKeyPrefix: 'OPENROUTER_KEY',
        keyPattern: 'OPENROUTER_KEY, OPENROUTER_KEY_2, …',
    },
    sambanova: {
        model: 'Meta-Llama-3.3-70B-Instruct',
        apiHost: 'api.sambanova.ai',
        envKeyPrefix: 'SAMBANOVA_KEY',
        keyPattern: 'SAMBANOVA_KEY, SAMBANOVA_KEY_2, …',
    },
};

export function gatewayMetaForProviderName(providerName) {
    const k = normProviderKey(providerName);
    return (
        META[k] || {
            model: '—',
            apiHost: '—',
            envKeyPrefix: '—',
            keyPattern: 'Configure env keys via ApiKeyRotator root for this provider.',
        }
    );
}
