/**
 * Redis dedupe for FCM token sync — skips Mongo writes when userId+token unchanged recently.
 * Key: fcm:sync:{userId}:{token}  TTL: 12h (43200s)
 */
import redis, { isRedisReady } from "../config/redis.js";

export const FCM_SYNC_TTL_SEC = 43200;

export function fcmSyncRedisKey(userId, token) {
    return `fcm:sync:${String(userId)}:${String(token).trim()}`;
}

/** @returns {Promise<boolean>} true if Redis says this sync was already persisted */
export async function isFcmTokenSyncCached(userId, token) {
    if (!isRedisReady()) return false;
    try {
        const hit = await redis.get(fcmSyncRedisKey(userId, token));
        return hit != null && hit !== "";
    } catch {
        return false;
    }
}

/** Call after a successful MongoDB token save */
export async function markFcmTokenSyncCached(userId, token) {
    if (!isRedisReady()) return;
    try {
        await redis.setex(fcmSyncRedisKey(userId, token), FCM_SYNC_TTL_SEC, "1");
    } catch {
        /* best-effort */
    }
}
