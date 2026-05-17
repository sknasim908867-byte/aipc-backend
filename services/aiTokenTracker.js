/**
 * services/aiTokenTracker.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Tracks AI API usage (prompt tokens, completion tokens, requests, errors)
 * per provider — stored in Redis so stats survive server restarts.
 *
 * Redis key schema (all EXPIRE 90 days):
 *   aipc:ai:total:<provider>:requests
 *   aipc:ai:total:<provider>:prompt_tokens
 *   aipc:ai:total:<provider>:completion_tokens
 *   aipc:ai:total:<provider>:errors
 *   aipc:ai:day:<YYYY-MM-DD>:<provider>:requests   (daily buckets)
 *   ...
 *
 * Providers: groq | gemini | openrouter | sambanova | ai_tutor | kbc
 */

import redis from "../config/redis.js";

const TTL_90_DAYS = 90 * 24 * 60 * 60;
const KEY_PREFIX  = "aipc:ai";

function todayUTC() {
    return new Date().toISOString().slice(0, 10);
}

export function estimateTokens(text = "") {
    return Math.ceil(String(text).length / 4);
}

async function incr(key, by = 1) {
    try {
        const newVal = await redis.incrby(key, by);
        if (newVal === by) await redis.expire(key, TTL_90_DAYS);
    } catch (e) {
        console.warn("[AITokenTracker] Redis incr failed:", key, e?.message);
    }
}

export async function trackAiCall({
    provider,
    model = "unknown",
    promptTokens,
    completionTokens,
    promptText = "",
    completionText = "",
}) {
    const p   = String(provider).toLowerCase().replace(/[^a-z0-9_]/g, "_");
    const day = todayUTC();
    const pt  = typeof promptTokens     === "number" ? promptTokens     : estimateTokens(promptText);
    const ct  = typeof completionTokens === "number" ? completionTokens : estimateTokens(completionText);

    await Promise.all([
        incr(`${KEY_PREFIX}:total:${p}:requests`),
        incr(`${KEY_PREFIX}:total:${p}:prompt_tokens`,     pt),
        incr(`${KEY_PREFIX}:total:${p}:completion_tokens`, ct),
        incr(`${KEY_PREFIX}:day:${day}:${p}:requests`),
        incr(`${KEY_PREFIX}:day:${day}:${p}:prompt_tokens`,     pt),
        incr(`${KEY_PREFIX}:day:${day}:${p}:completion_tokens`, ct),
        incr(`${KEY_PREFIX}:model:${p}:${model}:requests`),
        incr(`${KEY_PREFIX}:model:${p}:${model}:tokens`, pt + ct),
    ]);
}

export async function trackAiError(provider) {
    const p   = String(provider).toLowerCase().replace(/[^a-z0-9_]/g, "_");
    const day = todayUTC();
    await Promise.all([
        incr(`${KEY_PREFIX}:total:${p}:errors`),
        incr(`${KEY_PREFIX}:day:${day}:${p}:errors`),
    ]);
}

const KNOWN_PROVIDERS = ["groq", "gemini", "openrouter", "sambanova", "ai_tutor", "kbc"];

export async function getAiTokenStats(days = 7) {
    const totals = {};
    for (const p of KNOWN_PROVIDERS) {
        const [req, pt, ct, err] = await Promise.all([
            redis.get(`${KEY_PREFIX}:total:${p}:requests`),
            redis.get(`${KEY_PREFIX}:total:${p}:prompt_tokens`),
            redis.get(`${KEY_PREFIX}:total:${p}:completion_tokens`),
            redis.get(`${KEY_PREFIX}:total:${p}:errors`),
        ]);
        totals[p] = {
            requests:         parseInt(req || "0", 10),
            promptTokens:     parseInt(pt  || "0", 10),
            completionTokens: parseInt(ct  || "0", 10),
            totalTokens:      parseInt(pt  || "0", 10) + parseInt(ct || "0", 10),
            errors:           parseInt(err || "0", 10),
        };
    }

    const daily = [];
    for (let i = 0; i < days; i++) {
        const d = new Date();
        d.setUTCDate(d.getUTCDate() - i);
        const day = d.toISOString().slice(0, 10);
        const dayRow = { date: day };
        for (const p of KNOWN_PROVIDERS) {
            const [req, pt, ct, err] = await Promise.all([
                redis.get(`${KEY_PREFIX}:day:${day}:${p}:requests`),
                redis.get(`${KEY_PREFIX}:day:${day}:${p}:prompt_tokens`),
                redis.get(`${KEY_PREFIX}:day:${day}:${p}:completion_tokens`),
                redis.get(`${KEY_PREFIX}:day:${day}:${p}:errors`),
            ]);
            if (req || pt || ct || err) {
                dayRow[p] = {
                    requests:         parseInt(req || "0", 10),
                    promptTokens:     parseInt(pt  || "0", 10),
                    completionTokens: parseInt(ct  || "0", 10),
                    totalTokens:      parseInt(pt  || "0", 10) + parseInt(ct || "0", 10),
                    errors:           parseInt(err || "0", 10),
                };
            }
        }
        daily.push(dayRow);
    }

    const grand = Object.values(totals).reduce(
        (acc, v) => {
            acc.requests         += v.requests;
            acc.promptTokens     += v.promptTokens;
            acc.completionTokens += v.completionTokens;
            acc.totalTokens      += v.totalTokens;
            acc.errors           += v.errors;
            return acc;
        },
        { requests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, errors: 0 }
    );

    return { grand, byProvider: totals, daily, generatedAt: new Date().toISOString() };
}

export async function resetAiTokenStats(provider) {
    const targets = provider ? [String(provider).toLowerCase()] : KNOWN_PROVIDERS;
    for (const p of targets) {
        for (const pattern of [
            `${KEY_PREFIX}:total:${p}:*`,
            `${KEY_PREFIX}:day:*:${p}:*`,
            `${KEY_PREFIX}:model:${p}:*`,
        ]) {
            const keys = await redis.keys(pattern).catch(() => []);
            if (keys.length) await redis.del(...keys).catch(() => {});
        }
    }
}
