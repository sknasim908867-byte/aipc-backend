/**
 * Redis cache helpers for GET /social/nearby
 */
import redis from "../config/redis.js";

export function nearbyCacheKey(userId, lat, lng, radiusKm) {
    const cell = `${Math.round(lat * 10)}_${Math.round(lng * 10)}_${Math.round(radiusKm)}`;
    return `aipc:nearby:${userId}:${cell}`;
}

/** Drop cached nearby payloads for one viewer (e.g. after map visibility toggle). */
export async function invalidateNearbyCacheForUser(userId) {
    if (!redis || !userId) return;
    const prefix = `aipc:nearby:${userId}:`;
    try {
        let cursor = "0";
        do {
            const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 100);
            cursor = next;
            if (keys?.length) await redis.del(...keys);
        } while (cursor !== "0");
    } catch { /* cache optional */ }
}
