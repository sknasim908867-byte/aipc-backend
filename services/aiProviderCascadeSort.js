/**
 * AiProviderConfig.order is the source of truth for cascade (admin reorder).
 * Tie-break preserves the historical default when two rows share the same order.
 */

export function normalizeProviderKey(name) {
    return String(name || '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, '');
}

const ORDER_TIE_BREAK = ['groq', 'gemini', 'openrouter', 'sambanova'];

/**
 * @param {Array<{ providerName?: string, order?: number }>} rows
 */
export function sortAiProvidersByDbOrder(rows) {
    const tie = new Map(ORDER_TIE_BREAK.map((id, idx) => [id, idx]));
    return [...(rows || [])].sort((a, b) => {
        const oa = Number(a.order) || 0;
        const ob = Number(b.order) || 0;
        if (oa !== ob) return oa - ob;
        const na = normalizeProviderKey(a.providerName);
        const nb = normalizeProviderKey(b.providerName);
        const va = tie.has(na) ? tie.get(na) : 100;
        const vb = tie.has(nb) ? tie.get(nb) : 100;
        if (va !== vb) return va - vb;
        return String(a.providerName || '').localeCompare(String(b.providerName || ''));
    });
}
