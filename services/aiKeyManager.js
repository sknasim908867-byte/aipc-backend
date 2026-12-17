/**
 * services/aiKeyManager.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Runtime AI key management for aipc-backend.
 * Keys stored in Redis → loaded into process.env at startup, updateable live.
 *
 * Redis hash:  aipc:admin:ai:keys   { "GROQ_KEY_1": "gsk_...", ... }
 */

import redis from "../config/redis.js";

const REDIS_HASH = "aipc:admin:ai:keys";

export const MANAGED_KEY_NAMES = [
    "GROQ_KEY_1", "GROQ_KEY_2", "GROQ_KEY_3", "GROQ_KEY_4", "GROQ_KEY_5",
    "GEMINI_KEY_1", "GEMINI_KEY_2", "GEMINI_KEY_3", "GEMINI_KEY_4",
    "OPENROUTER_KEY_1", "OPENROUTER_KEY_2", "OPENROUTER_KEY_3", "OPENROUTER_KEY_4",
    "SAMBANOVA_KEY_1", "SAMBANOVA_KEY_2", "SAMBANOVA_KEY_3", "SAMBANOVA_KEY_4", "SAMBANOVA_KEY_5",
    "GROQ_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "SAMBANOVA_API_KEY",
];

export async function loadAiKeysFromRedis() {
    try {
        const stored = await redis.hgetall(REDIS_HASH);
        if (!stored || !Object.keys(stored).length) return;
        let patched = 0;
        for (const [name, val] of Object.entries(stored)) {
            if (MANAGED_KEY_NAMES.includes(name) && val?.trim()) {
                process.env[name] = val.trim();
                patched++;
            }
        }
        if (patched > 0) console.log(`[AIKeyManager] Loaded ${patched} AI key(s) from Redis → process.env`);
    } catch (e) {
        console.warn("[AIKeyManager] Could not load AI keys from Redis:", e?.message);
    }
}

export async function saveAiKeys(updates) {
    const toSet = {};
    const toDelete = [];
    for (const [name, val] of Object.entries(updates)) {
        if (!MANAGED_KEY_NAMES.includes(name)) continue;
        // Only clear a slot when admin explicitly sends empty string for THAT slot.
        if (val === '' || val === null) {
            toDelete.push(name);
            delete process.env[name];
        } else if (String(val).trim()) {
            toSet[name] = String(val).trim();
            process.env[name] = String(val).trim();
        }
        // undefined / omitted keys: leave Redis + process.env unchanged
    }
    if (Object.keys(toSet).length)  await redis.hset(REDIS_HASH, toSet);
    if (toDelete.length)            await redis.hdel(REDIS_HASH, ...toDelete);
    return Object.keys(toSet).length + toDelete.length;
}

export function getAiKeyStatus() {
    const result = {};
    for (const name of MANAGED_KEY_NAMES) {
        const v = (process.env[name] || "").trim();
        result[name] = {
            configured: Boolean(v),
            masked: v.length > 8 ? `${v.slice(0, 6)}...${v.slice(-4)}` : (v ? "****" : ""),
        };
    }
    return result;
}

export function getAiKeysSummary() {
    const providers = {
        groq:       ["GROQ_KEY_1", "GROQ_KEY_2", "GROQ_KEY_3", "GROQ_KEY_4", "GROQ_KEY_5"],
        gemini:     ["GEMINI_KEY_1", "GEMINI_KEY_2", "GEMINI_KEY_3", "GEMINI_KEY_4"],
        openrouter: ["OPENROUTER_KEY_1", "OPENROUTER_KEY_2", "OPENROUTER_KEY_3", "OPENROUTER_KEY_4"],
        sambanova:  ["SAMBANOVA_KEY_1", "SAMBANOVA_KEY_2", "SAMBANOVA_KEY_3", "SAMBANOVA_KEY_4", "SAMBANOVA_KEY_5"],
    };
    const summary = {};
    for (const [provider, names] of Object.entries(providers)) {
        const active = names.filter((n) => process.env[n]?.trim());
        summary[provider] = {
            keyCount: active.length,
            slots: names.map((n) => {
                const v = (process.env[n] || "").trim();
                return {
                    envVar: n,
                    configured: Boolean(v),
                    masked: v.length > 8 ? `${v.slice(0, 6)}...${v.slice(-4)}` : (v ? "****" : ""),
                };
            }),
        };
    }
    return summary;
}
