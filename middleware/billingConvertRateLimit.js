/**
 * Dedicated rate limit for POST /billing/convert-gold (separate bucket from generic apiLimiter).
 * Uses Redis when available; otherwise in-memory per process.
 */
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import redisClient from '../config/redis.js';

function getRealIp(req) {
    const cfIp = req.headers['cf-connecting-ip'];
    const realIp = req.headers['x-real-ip'];
    const forwarded = req.headers['x-forwarded-for'];
    if (cfIp) return cfIp;
    if (realIp) return realIp;
    if (forwarded) {
        const ips = String(forwarded).split(',').map((ip) => ip.trim());
        return ips[0];
    }
    return req.ip || req.socket?.remoteAddress || '0.0.0.0';
}

function billingConvertKey(req, res) {
    const ipKey = () => ipKeyGenerator(String(getRealIp(req)));
    const auth = req.headers.authorization;
    if (auth && auth.startsWith('Bearer ')) {
        try {
            const token = auth.split(' ')[1];
            if (token.length > 2000) return ipKey();
            const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
            return payload.id || ipKey();
        } catch {
            return ipKey();
        }
    }
    return ipKey();
}

const makeRedisStore = (prefix) => {
    if (redisClient && redisClient.status === 'ready') {
        return new RedisStore({
            sendCommand: (...args) => redisClient.call(...args),
            prefix,
        });
    }
    return undefined;
};

/** Max 20 Gold→Silver conversion POSTs per user per minute (per-instance memory fallback if Redis down). */
export const billingConvertGoldLimiter = rateLimit({
    windowMs: 60 * 1000,
    max:      20,
    keyGenerator: billingConvertKey,
    skip:     (req) => req.method === 'OPTIONS',
    validate: { trustProxy: false },
    legacyHeaders: false,
    standardHeaders: true,
    store:    makeRedisStore('rl:billing:convert:'),
    message:  {
        success: false,
        message: 'Too many conversion requests. Please wait a moment.',
    },
});
