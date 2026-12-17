/**
 * Push AI usage — image gen + exam brief (Redis, visible in admin panel).
 */
import redis from "../config/redis.js";
import { todayIST } from "./studyJourney/studyJourneyUtils.js";

const TTL = 90 * 86400;
const PREFIX = "aipc:push_ai";

/** Approx cost in paise (1 INR = 100 paise). Override via env. */
const IMAGE_COST_PAISE = Math.round(Number(process.env.PUSH_IMAGE_COST_INR || "2.8") * 100);
const BRIEF_COST_PAISE = Math.round(Number(process.env.PUSH_BRIEF_COST_INR || "0.08") * 100);
const IMAGE_TOKEN_EST = 1300;
const BRIEF_TOKEN_EST = 520;

function dayKey(d) {
    return d || todayIST();
}

async function incr(key, by = 1) {
    try {
        const v = await redis.incrby(key, by);
        if (v === by) await redis.expire(key, TTL);
    } catch { /* ignore */ }
}

export function getPaidGeminiKey() {
    return getGeminiImageKey();
}

/** Paid Gemini — push banner images only (GEMINI_IMAGE_KEY preferred). */
export function getGeminiImageKey() {
    return (
        String(process.env.GEMINI_IMAGE_KEY || "").trim()
        || String(process.env.GEMINI_PAID_KEY || "").trim()
        || ""
    );
}

export function trackPushImageGen({
    model = "gemini-2.5-flash-image",
    success = true,
    cached = false,
    tokens = null,
    keyType = "paid",
} = {}) {
    const day = dayKey();
    const tk = tokens ?? (success && !cached ? IMAGE_TOKEN_EST : 0);
    void incr(`${PREFIX}:total:image_calls`);
    void incr(`${PREFIX}:day:${day}:image_calls`);
    if (cached) {
        void incr(`${PREFIX}:day:${day}:image_cache_hits`);
        return;
    }
    if (success) {
        void incr(`${PREFIX}:total:image_ok`);
        void incr(`${PREFIX}:day:${day}:image_ok`);
        void incr(`${PREFIX}:day:${day}:tokens`, tk);
        void incr(`${PREFIX}:day:${day}:cost_paise`, IMAGE_COST_PAISE);
        void incr(`${PREFIX}:model:${model}:images`);
    } else {
        void incr(`${PREFIX}:day:${day}:image_fail`);
    }
    void incr(`${PREFIX}:key:${keyType}:images`);
}

export function trackPushBriefCall({
    provider = "unknown",
    model = "",
    success = true,
    cached = false,
    tokens = null,
    free = false,
} = {}) {
    const day = dayKey();
    const tk = tokens ?? (success && !cached ? BRIEF_TOKEN_EST : 0);
    void incr(`${PREFIX}:total:brief_calls`);
    void incr(`${PREFIX}:day:${day}:brief_calls`);
    if (cached) {
        void incr(`${PREFIX}:day:${day}:brief_cache_hits`);
        return;
    }
    const p = String(provider).slice(0, 48);
    void incr(`${PREFIX}:provider:${p}:calls`);
    if (success) {
        if (!free) {
            void incr(`${PREFIX}:day:${day}:tokens`, tk);
            void incr(`${PREFIX}:day:${day}:cost_paise`, BRIEF_COST_PAISE);
        }
        void incr(`${PREFIX}:provider:${p}:ok`);
    }
}

export async function getPushAiUsageStats(days = 7) {
    const d = Math.min(Math.max(Number(days) || 7, 1), 30);
    const daily = [];
    let totals = {
        imageCalls: 0,
        imageOk: 0,
        imageCacheHits: 0,
        briefCalls: 0,
        briefCacheHits: 0,
        tokens: 0,
        costInr: 0,
    };

    for (let i = 0; i < d; i += 1) {
        const dt = new Date();
        dt.setDate(dt.getDate() - i);
        const day = dt.toISOString().slice(0, 10);
        const [imgCalls, imgOk, imgCache, briefCalls, briefCache, tokens, costPaise] = await Promise.all([
            redis.get(`${PREFIX}:day:${day}:image_calls`).catch(() => null),
            redis.get(`${PREFIX}:day:${day}:image_ok`).catch(() => null),
            redis.get(`${PREFIX}:day:${day}:image_cache_hits`).catch(() => null),
            redis.get(`${PREFIX}:day:${day}:brief_calls`).catch(() => null),
            redis.get(`${PREFIX}:day:${day}:brief_cache_hits`).catch(() => null),
            redis.get(`${PREFIX}:day:${day}:tokens`).catch(() => null),
            redis.get(`${PREFIX}:day:${day}:cost_paise`).catch(() => null),
        ]);
        const row = {
            date: day,
            imageCalls: parseInt(imgCalls || "0", 10),
            imageOk: parseInt(imgOk || "0", 10),
            imageCacheHits: parseInt(imgCache || "0", 10),
            briefCalls: parseInt(briefCalls || "0", 10),
            briefCacheHits: parseInt(briefCache || "0", 10),
            tokens: parseInt(tokens || "0", 10),
            costInr: Math.round(parseInt(costPaise || "0", 10)) / 100,
        };
        daily.push(row);
        totals.imageCalls += row.imageCalls;
        totals.imageOk += row.imageOk;
        totals.imageCacheHits += row.imageCacheHits;
        totals.briefCalls += row.briefCalls;
        totals.briefCacheHits += row.briefCacheHits;
        totals.tokens += row.tokens;
        totals.costInr += row.costInr;
    }

    totals.costInr = Math.round(totals.costInr * 100) / 100;
    totals.paidGeminiConfigured = Boolean(getGeminiImageKey());
    totals.estimatedDailyInr = d > 0 ? Math.round((totals.costInr / d) * 100) / 100 : 0;

    return { days: d, totals, daily, generatedAt: new Date().toISOString() };
}
