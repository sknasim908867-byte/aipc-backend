import SupportCache from "../models/SupportCache.js";
import { compressText } from "../utils/compression.js";

/** Minimum Sørensen–Dice coefficient on word sets to treat as ~80%+ intent match. */
export const SUPPORT_CACHE_SIMILARITY_MIN = 0.8;

const SUPPORT_CACHE_LANGUAGES = new Set([
    "English",
    "Hindi",
    "Bengali",
    "Tamil",
    "Telugu",
    "Marathi",
]);

/**
 * @param {string | undefined | null} raw
 * @returns {'English'|'Hindi'|'Bengali'|'Tamil'|'Telugu'|'Marathi'}
 */
export function normalizeSupportPreferredLanguage(raw) {
    const s = String(raw || "English").trim();
    if (SUPPORT_CACHE_LANGUAGES.has(s)) return s;
    const lower = s.toLowerCase();
    if (lower.startsWith("bn") || lower.includes("bengali") || lower.includes("bangla")) return "Bengali";
    if (lower.startsWith("hi") || lower.includes("hindi")) return "Hindi";
    if (lower.startsWith("ta") || lower.includes("tamil")) return "Tamil";
    if (lower.startsWith("te") || lower.includes("telugu")) return "Telugu";
    if (lower.startsWith("mr") || lower.includes("marathi")) return "Marathi";
    if (lower.startsWith("en") || lower.includes("english")) return "English";
    return "English";
}

/**
 * @param {{ language?: string } | null | undefined} v
 * @returns {'English'|'Hindi'|'Bengali'|'Tamil'|'Telugu'|'Marathi'}
 */
function variationEffectiveLanguage(v) {
    const t = v && typeof v.language === "string" ? v.language.trim() : "";
    return normalizeSupportPreferredLanguage(t || "English");
}

/** Variations at or below this score are excluded from selection and removed after feedback */
export const VARIATION_SCORE_PRUNE_AT = -3;

/**
 * @param {string} a
 * @param {string} b
 * @returns {number} 0..1
 */
export function tokenDiceSimilarity(a, b) {
    const ta = new Set(
        String(a || "")
            .toLowerCase()
            .split(/\s+/)
            .filter((w) => w.length > 1)
    );
    const tb = new Set(
        String(b || "")
            .toLowerCase()
            .split(/\s+/)
            .filter((w) => w.length > 1)
    );
    if (ta.size === 0 && tb.size === 0) return 1;
    if (ta.size === 0 || tb.size === 0) return 0;
    let inter = 0;
    for (const w of ta) {
        if (tb.has(w)) inter += 1;
    }
    return (2 * inter) / (ta.size + tb.size);
}

/**
 * Escape user text for MongoDB $text (keep alphanumerics and spaces).
 * @param {string} q
 */
export function toTextSearchString(q) {
    const t = String(q || "")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200);
    return t || "";
}

/**
 * @param {object} doc — lean SupportCache doc
 * @returns {{ compressedText: Buffer, variationScore: number }[]}
 */
export function expandVariationsFromDoc(doc) {
    if (!doc) return [];
    if (Array.isArray(doc.variations) && doc.variations.length > 0) {
        return doc.variations.map((v) => ({
            compressedText: v.compressedText,
            variationScore: typeof v.variationScore === "number" ? v.variationScore : 0,
            language:
                typeof v.language === "string" && v.language.trim() ? v.language.trim() : undefined,
        }));
    }
    if (doc.compressedAnswer) {
        return [
            {
                compressedText: doc.compressedAnswer,
                variationScore: typeof doc.feedbackScore === "number" ? doc.feedbackScore : 0,
            },
        ];
    }
    return [];
}

/**
 * Random pick among the top 3 highest-scoring eligible variations for the user's language.
 * @param {{ variationScore?: number, language?: string }[]} variations
 * @param {string} [preferredLanguage]
 * @returns {number | null} index into `variations`
 */
export function pickVariationIndexFromTopThreeForLanguage(variations, preferredLanguage) {
    const lang = normalizeSupportPreferredLanguage(preferredLanguage);
    const indexed = variations
        .map((v, i) => ({
            i,
            score: v.variationScore ?? 0,
            effLang: variationEffectiveLanguage(v),
        }))
        .filter((x) => x.score > VARIATION_SCORE_PRUNE_AT);
    const langPool = indexed.filter((x) => x.effLang === lang);
    if (langPool.length === 0) return null;
    langPool.sort((a, b) => b.score - a.score);
    const top3 = langPool.slice(0, 3);
    return top3[Math.floor(Math.random() * top3.length)].i;
}

/**
 * @param {object} doc — lean doc with _id
 */
async function migrateLegacyVariationsIfNeeded(doc) {
    if (!doc?._id) return doc;
    if (Array.isArray(doc.variations) && doc.variations.length > 0) return doc;
    if (!doc.compressedAnswer) return doc;
    const score = typeof doc.feedbackScore === "number" ? doc.feedbackScore : 0;
    try {
        const updated = await SupportCache.findByIdAndUpdate(
            doc._id,
            {
                $set: {
                    variations: [{ compressedText: doc.compressedAnswer, variationScore: score }],
                },
                $unset: { compressedAnswer: "" },
            },
            { new: true }
        ).lean();
        return updated || doc;
    } catch (e) {
        console.warn("[supportCacheDb] legacy migration failed:", e?.message || e);
        return doc;
    }
}

/**
 * Locate cache row by normalized key or fuzzy text (no variation pick).
 * Skips rows that are flagged as `reported: true`.
 * @returns {Promise<object | null>} lean doc
 */
async function resolveSupportCacheDoc(normalizedQuestion, displayQuestion) {
    const qKey = SupportCache.hashQuestionKey(normalizedQuestion);
    const exact = await SupportCache.findOne({ questionKey: qKey, reported: { $ne: true } }).lean();
    if (exact) return exact;

    const search = toTextSearchString(displayQuestion || normalizedQuestion);
    if (!search || search.length < 2) return null;

    let rows = [];
    try {
        rows = await SupportCache.find(
            { $text: { $search: search }, reported: { $ne: true } },
            { score: { $meta: "textScore" } }
        )
            .sort({ score: { $meta: "textScore" } })
            .limit(5)
            .lean();
    } catch (e) {
        console.warn("[supportCacheDb] $text search failed:", e?.message || e);
        return null;
    }

    const ref = String(displayQuestion || normalizedQuestion).trim();
    for (const row of rows) {
        const sim = tokenDiceSimilarity(ref, row.question || "");
        if (sim >= SUPPORT_CACHE_SIMILARITY_MIN) {
            return row;
        }
    }
    return null;
}

/**
 * Mark a SupportCache entry as reported so it is never served again.
 * @param {string} cacheId — MongoDB _id of the SupportCache doc
 * @returns {Promise<{ ok: boolean, deleted?: boolean, error?: string }>}
 */
export async function reportSupportCacheEntry(cacheId) {
    const id = String(cacheId || "").trim();
    if (!id) return { ok: false, error: "cacheId required" };
    try {
        const result = await SupportCache.updateOne(
            { _id: id },
            { $set: { reported: true } }
        );
        if (result.matchedCount === 0) return { ok: false, error: "cache entry not found" };
        return { ok: true };
    } catch (e) {
        console.warn("[supportCacheDb] reportSupportCacheEntry failed:", e?.message || e);
        return { ok: false, error: e?.message || "DB error" };
    }
}

function docIsUsable(doc) {
    const vars = expandVariationsFromDoc(doc);
    return vars.some((v) => (v.variationScore ?? 0) > VARIATION_SCORE_PRUNE_AT);
}

/**
 * @param {string} normalizedQuestion — already normalized (lowercase, stripped)
 * @param {string} displayQuestion — sanitized original for similarity compare
 * @param {string} [preferredLanguage] — English | Hindi (legacy Bengali answers treated as English for matching)
 * @returns {Promise<{ doc: object, base64: string, variationIndex: number, matchType: string, similarity?: number } | null>}
 */
export async function findSupportCacheMatch(
    normalizedQuestion,
    displayQuestion,
    preferredLanguage = "English"
) {
    let raw = await resolveSupportCacheDoc(normalizedQuestion, displayQuestion);
    if (!raw?._id) return null;

    const qKey = SupportCache.hashQuestionKey(normalizedQuestion);
    const matchType = raw.questionKey === qKey ? "exact" : "text";
    const sim =
        matchType === "text"
            ? tokenDiceSimilarity(
                  String(displayQuestion || normalizedQuestion).trim(),
                  raw.question || ""
              )
            : undefined;

    const doc = await migrateLegacyVariationsIfNeeded(raw);
    if (!docIsUsable(doc)) return null;

    const variations = expandVariationsFromDoc(doc);
    const idx = pickVariationIndexFromTopThreeForLanguage(variations, preferredLanguage);
    if (idx == null) return null;

    const chosen = variations[idx];
    if (!chosen?.compressedText) return null;

    return {
        doc,
        base64: Buffer.from(chosen.compressedText).toString("base64"),
        variationIndex: idx,
        matchType,
        similarity: sim,
    };
}

/**
 * @param {string} id
 */
export async function incrementSupportCacheFrequency(id) {
    if (!id) return;
    try {
        await SupportCache.updateOne({ _id: id }, { $inc: { frequency: 1 } });
    } catch (e) {
        console.warn("[supportCacheDb] frequency inc failed:", e?.message || e);
    }
}

const PROFIT_HINT =
    /\b(premium|pro\s+plan|upgrade|subscription|paid|test\s+series|gold|wallet\s+bonus|unlock)\b/i;

function syncDocFeedbackScoreFromVariations(variations) {
    if (!variations.length) return -5;
    return Math.max(...variations.map((v) => v.variationScore ?? 0));
}

/**
 * Push a new gzip-compressed answer variation (score 0). Does not reset existing variations.
 * @param {{ question: string, questionKey: string, plainAnswer: string }} opts
 * @returns {Promise<{ id: string | null, variationIndex: number }>}
 */
export async function upsertSupportCacheEntry(opts) {
    const plain = String(opts.plainAnswer || "");
    const compressed = await compressText(plain);
    const isProfitDriven = PROFIT_HINT.test(plain);
    const question = String(opts.question || "").slice(0, 4000);
    const questionKey = opts.questionKey;

    const pre = await SupportCache.findOne({ questionKey }).lean();
    if (pre?._id) {
        await migrateLegacyVariationsIfNeeded(pre);
    }

    const updated = await SupportCache.findOneAndUpdate(
        { questionKey },
        {
            $set: {
                question,
                questionKey,
                isProfitDriven,
            },
            $push: {
                variations: {
                    compressedText: compressed,
                    variationScore: 0,
                    language: String(opts.language || "English").trim() || "English",
                },
            },
            $inc: { frequency: 1 },
        },
        { upsert: true, new: true }
    );

    if (!updated?._id) return { id: null, variationIndex: 0 };

    const n = Array.isArray(updated.variations) ? updated.variations.length : 1;
    const variationIndex = Math.max(0, n - 1);

    try {
        await SupportCache.updateOne(
            { _id: updated._id },
            { $set: { feedbackScore: syncDocFeedbackScoreFromVariations(updated.variations || []) } }
        );
    } catch {
        /* non-fatal */
    }

    return { id: String(updated._id), variationIndex };
}

/**
 * @param {string} displayQuestion
 * @param {number} vote — +1 or -1
 * @param {number} [variationIndex=0]
 */
export async function applySupportCacheFeedbackByQuestion(displayQuestion, vote, variationIndex = 0) {
    let v = Number(vote);
    if (vote === "+1" || vote === 1 || vote === "1") v = 1;
    else if (vote === "-1") v = -1;
    if (v !== 1 && v !== -1) {
        return { ok: false, error: "vote must be +1 or -1" };
    }
    const disp = String(displayQuestion || "").trim();
    const normalized = disp.toLowerCase().replace(/\s+/g, " ").trim();
    if (!disp) return { ok: false, error: "question required" };

    const raw = await resolveSupportCacheDoc(normalized, disp);
    if (!raw?._id) {
        return { ok: false, error: "No matching cache entry for question" };
    }

    const id = String(raw._id);
    return applyVariationFeedbackToDocId(id, variationIndex, v);
}

/**
 * @param {string} cacheId
 * @param {{ helpful?: boolean, comment?: string, variationIndex?: number }} opts
 */
export async function applySupportCacheFeedback(cacheId, opts) {
    const id = String(cacheId || "").trim();
    if (!id) return { ok: false, error: "cacheId required" };

    const viRaw = opts.variationIndex;
    const vi =
        viRaw !== undefined && viRaw !== null && Number.isFinite(Number(viRaw)) && Number(viRaw) >= 0
            ? Number(viRaw)
            : 0;

    const comment = String(opts.comment || "");
    const negativePhrase =
        /didn'?t\s+help|not\s+helpful|no\s+help|this\s+didn'?t\s+help|thumbs?\s*down|খুব\s*কাজ\s*হয়\s*নি|সাহায্য\s*হয়\s*নি|मदद\s+नहीं\s+मिली|काम\s+नहीं\s+आया|सहायता\s+नहीं\s+मिली/i.test(
            comment
        );
    const explicitDown = opts.helpful === false || opts.helpful === "false";
    const explicitUp = opts.helpful === true || opts.helpful === "true";

    let delta = 0;
    if (explicitDown || negativePhrase) delta = -1;
    else if (explicitUp) delta = 1;
    else {
        return {
            ok: false,
            error: "Provide helpful: true or helpful: false (or unhelpful comment).",
        };
    }

    return applyVariationFeedbackToDocId(id, vi, delta);
}

/**
 * @param {string} id
 * @param {number} variationIndex
 * @param {number} delta — +1 or -1
 */
async function applyVariationFeedbackToDocId(id, variationIndex, delta) {
    const doc = await SupportCache.findById(id);
    if (!doc) return { ok: false, error: "cache entry not found" };

    if ((!doc.variations || doc.variations.length === 0) && doc.compressedAnswer) {
        doc.variations = [
            {
                compressedText: doc.compressedAnswer,
                variationScore: typeof doc.feedbackScore === "number" ? doc.feedbackScore : 0,
            },
        ];
        doc.compressedAnswer = undefined;
    }

    const variations = doc.variations || [];
    if (variationIndex < 0 || variationIndex >= variations.length) {
        return { ok: false, error: "invalid variation index", cacheId: id };
    }

    const sub = variations[variationIndex];
    const prev = typeof sub.variationScore === "number" ? sub.variationScore : 0;
    sub.variationScore = prev + delta;
    const scoreAfter = sub.variationScore;

    if (sub.variationScore <= VARIATION_SCORE_PRUNE_AT) {
        variations.splice(variationIndex, 1);
    }

    doc.variations = variations;
    doc.markModified("variations");

    if (variations.length === 0) {
        await SupportCache.findByIdAndDelete(id);
        return {
            ok: true,
            feedbackScore: -5,
            variationScore: scoreAfter,
            deleted: true,
            cacheId: id,
        };
    }

    doc.feedbackScore = syncDocFeedbackScoreFromVariations(
        variations.map((v) => ({
            variationScore: v.variationScore,
        }))
    );
    await doc.save();

    return {
        ok: true,
        feedbackScore: doc.feedbackScore,
        variationScore: scoreAfter,
        deleted: false,
        cacheId: id,
    };
}
