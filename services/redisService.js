/**
 * Redis cache for HLS playback metadata (24h TTL) — feed path can skip extra Mongo reads when warm.
 */
import { getRedisClient, REDIS_CONFIG } from "../config/redis.js";

export const HLS_STORY_CACHE_TTL_SEC = 86400; // 24 hours

function storyHlsKey(storyId) {
    const id = String(storyId || "").trim();
    return `${REDIS_CONFIG.PREFIXES.CACHE}hls:story:${id}`;
}

/**
 * @param {import("mongoose").Types.ObjectId|string} storyId
 * @param {{ hlsMasterUrl: string, durationSec: number, firstFrameBlurB64: string, hlsVideoId?: string }} payload
 */
export async function setHlsStoryCache(storyId, payload) {
    const client = getRedisClient("high_frequency");
    const key = storyHlsKey(storyId);
    await client.setex(key, HLS_STORY_CACHE_TTL_SEC, JSON.stringify(payload));
}

/**
 * @param {Array<import("mongoose").Types.ObjectId|string>} storyIds
 * @returns {Promise<Map<string, { hlsMasterUrl: string, durationSec: number, firstFrameBlurB64: string, hlsVideoId?: string }>>}
 */
export async function mgetHlsStoryCache(storyIds) {
    const map = new Map();
    const ids = (storyIds || []).map((id) => String(id)).filter(Boolean);
    if (!ids.length) return map;

    const client = getRedisClient("high_frequency");
    const keys = ids.map(storyHlsKey);
    const values =
        typeof client.mget === "function"
            ? await client.mget(...keys)
            : await Promise.all(keys.map((k) => client.get(k)));

    ids.forEach((id, i) => {
        const raw = values[i];
        if (!raw || typeof raw !== "string") return;
        try {
            const obj = JSON.parse(raw);
            if (obj && obj.hlsMasterUrl) {
                map.set(id, obj);
            }
        } catch {
            /* ignore corrupt */
        }
    });
    return map;
}

/**
 * @param {import("mongoose").Types.ObjectId|string} storyId
 */
export async function delHlsStoryCache(storyId) {
    const client = getRedisClient("high_frequency");
    await client.del(storyHlsKey(storyId));
}
