/**
 * Shared hashtag matching for feed search, trending tag filter, and social search.
 */

export function escapeRegex(s) {
    return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Strip leading # and whitespace. */
export function normalizeHashtagTag(raw) {
    return String(raw || "")
        .trim()
        .replace(/^#+/, "")
        .trim();
}

/**
 * Mongo filter clause: posts matching a hashtag across text, keywords, exams, category.
 * @param {string} rawTag
 * @returns {{ $or: object[] } | null}
 */
export function buildHashtagPostMatcher(rawTag) {
    const tag = normalizeHashtagTag(rawTag);
    if (!tag) return null;

    const rx = new RegExp(escapeRegex(tag), "i");
    const hashInText = new RegExp(`#${escapeRegex(tag)}\\b`, "i");

    return {
        $or: [
            { categoryTag: rx },
            { keywords: rx },
            { text: rx },
            { text: hashInText },
            { targetExams: rx },
            { targetExams: tag },
        ],
    };
}

/** Extract #tags from post text for search suggestions. */
export function extractHashtagsFromText(text) {
    const out = [];
    const seen = new Set();
    const rx = /#([A-Za-z0-9_\u0980-\u09FF]{2,40})/g;
    let m;
    const s = String(text || "");
    while ((m = rx.exec(s)) !== null) {
        const t = m[1].trim();
        const key = t.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            out.push(t);
        }
    }
    return out;
}
