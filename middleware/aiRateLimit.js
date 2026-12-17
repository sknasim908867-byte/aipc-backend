/**
 * Per-user rate limits for /api/v1/ai/* — protects LLM quota on writes only.
 * GET job status / quotes must NOT share the generate bucket (clients poll every 2–3s).
 */
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import redis from "../config/redis.js";

/** Paths that do not invoke the MCQ/provider waterfall (safe to exempt from generate limit). */
export function isAiRateLimitExempt(req) {
    if (req.method === "OPTIONS") return true;

    const path = String(req.originalUrl || req.url || req.path || "")
        .split("?")[0]
        .toLowerCase();

    if (req.method === "GET") {
        return (
            /\/ai\/status\/[^/]+$/.test(path)
            || /\/ai\/mcq-quote\/?$/.test(path)
            || /\/ai\/mcq-checkpoint\/?$/.test(path)
            || /\/ai\/exam-intelligence\/?$/.test(path)
        );
    }
    if (req.method === "DELETE" && /\/ai\/mcq-checkpoint\/?$/.test(path)) {
        return true;
    }
    return false;
}

const JWT_KEY_CACHE = new Map();
const JWT_KEY_CACHE_MAX = 2048;

function getRealIp(req) {
    const xf = req.headers["x-forwarded-for"];
    if (typeof xf === "string" && xf.length) {
        return xf.split(",")[0].trim();
    }
    return req.socket?.remoteAddress || "unknown";
}

function getAiRateLimitKey(req) {
    const ipKey = () => ipKeyGenerator(String(getRealIp(req)));
    const auth = req.headers.authorization;
    if (auth && auth.startsWith("Bearer ")) {
        try {
            const token = auth.split(" ")[1];
            if (!token || token.length > 2000) return ipKey();
            const cacheKey = token.length > 96 ? token.slice(0, 96) : token;
            const cached = JWT_KEY_CACHE.get(cacheKey);
            if (cached) return cached;
            const payload = JSON.parse(
                Buffer.from(token.split(".")[1], "base64").toString(),
            );
            const key = payload.id ? String(payload.id) : ipKey();
            JWT_KEY_CACHE.set(cacheKey, key);
            if (JWT_KEY_CACHE.size > JWT_KEY_CACHE_MAX) {
                JWT_KEY_CACHE.delete(JWT_KEY_CACHE.keys().next().value);
            }
            return key;
        } catch {
            return ipKey();
        }
    }
    return ipKey();
}

function makeRedisStore(prefix) {
    if (redis && redis.status === "ready") {
        return new RedisStore({
            sendCommand: (...args) => redis.call(...args),
            prefix,
        });
    }
    return undefined;
}

export const aiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: Number(process.env.AI_RATE_LIMIT_MAX_PER_MIN) || 12,
    keyGenerator: getAiRateLimitKey,
    skip: isAiRateLimitExempt,
    validate: { trustProxy: false },
    legacyHeaders: false,
    standardHeaders: true,
    passOnStoreError: true,
    store: makeRedisStore("rl:ai:"),
    message: {
        success: false,
        error: "AI rate limit exceeded. Please wait a minute before trying again.",
        code: "AI_RATE_LIMIT",
    },
});
