/**
 * Redis-backed rate limiters for social post creation & feed uploads.
 * Uses the shared redisClient pool — no per-request connections.
 */
import { RateLimiterRedis, RateLimiterMemory } from "rate-limiter-flexible";
import redisClient from "../config/redis.js";

const POST_HOURLY_MAX = Math.max(1, parseInt(process.env.SOCIAL_POST_RL_HOURLY_MAX || "10", 10));
const POST_BURST_MAX = Math.max(1, parseInt(process.env.SOCIAL_POST_RL_BURST_MAX || "3", 10));
const UPLOAD_DAILY_MAX = Math.max(1, parseInt(process.env.SOCIAL_UPLOAD_RL_DAILY_MAX || "20", 10));

const limiterCache = new Map();

function getLimiter(cacheKey, keyPrefix, points, durationSec) {
    const existing = limiterCache.get(cacheKey);
    if (existing) return existing;

    const limiter =
        redisClient?.status === "ready"
            ? new RateLimiterRedis({
                  storeClient: redisClient,
                  keyPrefix,
                  points,
                  duration: durationSec,
                  useRedisPackage: false,
              })
            : new RateLimiterMemory({ points, duration: durationSec });

    limiterCache.set(cacheKey, limiter);
    return limiter;
}

export function userIdFromReq(req) {
    if (req.user?._id != null) return String(req.user._id);
    if (req.user?.id != null) return String(req.user.id);
    return "";
}

export function logRateLimitBreach(userId, route, code, req) {
    const ip = req?.ip || req?.headers?.["x-forwarded-for"] || "unknown";
    console.warn(
        `[rateLimiter] BREACH code=${code} userId=${userId} route=${route} ip=${ip} at=${new Date().toISOString()}`,
    );
}

const postBurstLimiter = getLimiter("post_burst", "aipc:rl:social_post:burst:", POST_BURST_MAX, 60);
const postHourlyLimiter = getLimiter("post_hour", "aipc:rl:social_post:hour:", POST_HOURLY_MAX, 3600);
const feedUploadDailyLimiter = getLimiter(
    "feed_upload_day",
    "aipc:rl:feed_upload:day:",
    UPLOAD_DAILY_MAX,
    86_400,
);

/** POST /social/posts — before controller / DB. */
export async function socialPostRateLimit(req, res, next) {
    const uid = userIdFromReq(req);
    if (!uid) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    try {
        await postBurstLimiter.consume(uid);
        await postHourlyLimiter.consume(uid);
        next();
    } catch {
        logRateLimitBreach(uid, req.originalUrl || "/social/posts", "POST_RATE_LIMIT", req);
        return res.status(429).json({
            success: false,
            code: "POST_RATE_LIMIT",
            message: `Too many posts. Max ${POST_BURST_MAX}/minute and ${POST_HOURLY_MAX}/hour.`,
        });
    }
}

/** POST /feed/upload — before multer / heavy I/O. */
export async function feedUploadRateLimit(req, res, next) {
    const uid = userIdFromReq(req);
    if (!uid) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
    }
    try {
        await feedUploadDailyLimiter.consume(uid);
        next();
    } catch {
        logRateLimitBreach(uid, req.originalUrl || "/feed/upload", "UPLOAD_RATE_LIMIT", req);
        return res.status(429).json({
            success: false,
            code: "UPLOAD_RATE_LIMIT",
            message: `Too many uploads. Max ${UPLOAD_DAILY_MAX} per day.`,
        });
    }
}

export const socialUploadRateLimit = feedUploadRateLimit;
