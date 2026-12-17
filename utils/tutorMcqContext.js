/**
 * Resolve MCQ fields for AI tutor — prefer option IDs over stale/wrong text labels.
 */

/**
 * Coerce API/DB values to clean prompt text (never inject "[object Object]").
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {string}
 */
export function coerceTutorText(value, fallback = '') {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'string') {
        const s = value.trim();
        return s || fallback;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    if (typeof value === 'object') {
        const o = /** @type {Record<string, unknown>} */ (value);
        for (const key of ['text', 'label', 'value', 'answer', 'title', 'name']) {
            const inner = o[key];
            if (typeof inner === 'string' && inner.trim()) return inner.trim();
        }
    }
    const s = String(value).trim();
    if (!s || s === '[object Object]') return fallback;
    return s;
}

export function normalizeTutorOptions(options) {
    if (!Array.isArray(options)) return [];
    return options
        .map((o, i) => {
            if (typeof o === 'string') {
                const t = o.trim();
                return t ? { id: String(i), text: t } : null;
            }
            const id = String(o?.id ?? o?._id ?? o?.key ?? i).trim();
            const text = String(o?.text ?? o?.label ?? o?.value ?? '').trim();
            return text ? { id, text } : null;
        })
        .filter(Boolean)
        .slice(0, 12);
}

/**
 * @param {object} body - tutor/explain request body
 * @returns {{ options: {id:string,text:string}[], correctOption: string, userOption: string }}
 */
export function resolveTutorMcqFields(body = {}) {
    const options = normalizeTutorOptions(body.options);
    const correctOptionId = String(body.correctOptionId ?? '').trim();
    const selectedOptionId = String(body.selectedOptionId ?? '').trim();

    let correctOption = coerceTutorText(body.correctOption);
    let userOption = coerceTutorText(body.userOption);

    if (options.length) {
        const byCorrectId = correctOptionId
            ? options.find((o) => o.id === correctOptionId)
            : null;
        const bySelectedId = selectedOptionId
            ? options.find((o) => o.id === selectedOptionId)
            : null;

        if (byCorrectId?.text) {
            correctOption = byCorrectId.text;
        } else if (correctOption) {
            const corrLower = correctOption.toLowerCase();
            const matchByText = options.find(
                (o) => o.text.toLowerCase() === corrLower || o.id.toLowerCase() === corrLower,
            );
            if (!matchByText) {
                const letter = correctOption.match(/^[A-D]$/i);
                if (letter) {
                    const idx = letter[0].toUpperCase().charCodeAt(0) - 65;
                    if (options[idx]?.text) correctOption = options[idx].text;
                }
            }
        }

        if (bySelectedId?.text) {
            const skipNeedles = ['skipped', 'nothing (student'];
            const uLow = userOption.toLowerCase();
            if (!userOption || skipNeedles.some((n) => uLow.includes(n))) {
                userOption = bySelectedId.text;
            }
        }
    }

    return {
        options,
        correctOption: correctOption || 'the correct option',
        userOption,
    };
}

/** Lettered options block for the LLM prompt. */
export function formatTutorOptionsBlock(options) {
    if (!options?.length) return '';
    return options
        .map((o, i) => `${String.fromCharCode(65 + i)}) ${o.text}`)
        .join('\n');
}

/**
 * Heuristic: explanation should mention the correct answer or a question keyword.
 */
/**
 * Heuristic: Latin keyboard-smash / unreadable token runs (e.g. "Hlza Mnx, cowra lefthl").
 * @param {string} text
 * @returns {boolean}
 */
export function isTutorGibberish(text) {
    const t = String(text || '').trim();
    if (t.length < 10) return false;

    // Long, punctuated tutor answers are almost never keyboard smash.
    const last = t[t.length - 1];
    if (t.length >= 120 && /[.!?।॥]/.test(last)) return false;

    const words = t.split(/\s+/).filter((w) => w.length > 0);
    if (!words.length) return true;

    let smashWords = 0;
    let zeroVowelWords = 0;
    for (const w of words) {
        const latin = w.replace(/[^a-zA-Z]/g, '');
        if (latin.length < 4) continue;
        const vowels = (latin.match(/[aeiouAEIOU]/gi) || []).length;
        if (vowels === 0) {
            zeroVowelWords += 1;
            smashWords += 1;
        } else if (latin.length >= 8 && vowels / latin.length < 0.08) {
            smashWords += 1;
        }
    }

    if (zeroVowelWords >= 2 && words.length <= 12) return true;
    if (smashWords >= 3) return true;
    if (smashWords >= 2 && words.length <= 6) return true;

    const letters = (t.match(/[a-zA-Z]/g) || []).length;
    const vowels = (t.match(/[aeiouAEIOU]/gi) || []).length;
    if (letters >= 40 && vowels / letters < 0.08) return true;

    return false;
}

/** Extract numeric anchors ($60,000 → 60000, 40% → 40). */
function extractNumericAnchors(text) {
    const raw = String(text || '').replace(/,/g, '');
    const out = new Set();
    for (const m of raw.matchAll(/(\d+(?:\.\d+)?)/g)) {
        const digits = m[1].replace(/^0+/, '') || m[1];
        if (digits.length >= 2) out.add(digits);
        else if (digits.length === 1 && /%\s*$/.test(String(text || '').slice(m.index))) out.add(digits);
    }
    return [...out];
}

function questionKeywordHits(questionText, explanationLower, minHits = 2) {
    const q = String(questionText || '');
    const minWordLen = q.length < 100 ? 3 : 5;
    const qWords = q
        .toLowerCase()
        .replace(/[^\w\s\u0980-\u09FF\u0900-\u097F]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= minWordLen);
    const unique = [...new Set(qWords)].slice(0, 12);
    const hits = unique.filter((w) => explanationLower.includes(w)).length;
    return hits >= minHits;
}

/**
 * Heuristic: explanation must tie to the official correct answer (not random topic).
 */
export function isTutorExplanationGrounded(questionText, correctOption, explanationText) {
    const exp = String(explanationText || '').toLowerCase().replace(/,/g, '');
    const corrRaw = String(correctOption || '').trim();
    const corr = corrRaw.toLowerCase();
    const qText = String(questionText || '');

    if (!exp || exp.length < 12) return false;

    // Short answers (4, A, 42%, $60,000) — direct mention is enough
    if (corr && corr.length <= 24 && exp.includes(corr)) return true;

    if (!corr || corr === 'the correct option') {
        const qNums = extractNumericAnchors(qText);
        if (qNums.some((n) => exp.includes(n))) return true;
        return questionKeywordHits(qText, exp, 2);
    }

    // Numeric MCQ (e.g. $60,000): explanation must mention the key number
    const corrNums = extractNumericAnchors(corrRaw);
    if (corrNums.length > 0) {
        const hasNum = corrNums.some((n) => n.length >= 2 && exp.includes(n));
        if (hasNum) return true;
        const corrMostlyNumeric = corr.replace(/[^\d]/g, '').length >= 2;
        if (corrMostlyNumeric) return false;
    }

    const corrWords = corr
        .split(/\s+/)
        .map((w) => w.replace(/[^\w\u0980-\u09FF\u0900-\u097F]/gu, ''))
        .filter((w) => w.length >= 3);
    if (corrWords.some((w) => exp.includes(w))) return true;

    const qNums = extractNumericAnchors(qText);
    if (qNums.some((n) => exp.includes(n))) return true;

    return questionKeywordHits(qText, exp, 2);
}
