/**
 * ======================================================================================
 * 🛡️ WALLET MIDDLEWARE (ESM)
 * ======================================================================================
 */

import { Logger, Cache, IdempotencyService } from '../services/wallet.service.js';
import { serror } from '../utils/structuredLog.js';

export const secureHeaders = (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.removeHeader('X-Powered-By'); 
    next();
};

export const throttle = (limit = 60) => async (req, res, next) => {
    const key = req.user ? req.user.id : req.ip;
    const routeKey = String(req.path || req.url || '/').split('?')[0] || '/';
    const rlKey = `rl:w:${key}:${routeKey}`;
    const currentUsage = await Cache.increment(rlKey, 60); 

    const remaining = Math.max(0, limit - currentUsage);
    const allowed = currentUsage <= limit;

    res.setHeader('X-RateLimit-Limit', limit);
    res.setHeader('X-RateLimit-Remaining', remaining);

    if (!allowed) {
        if (Math.random() < 0.1) Logger.push('warn', 'Rate Limit Hit', { key: Logger.mask(key) });
        return res.status(429).json({
            success: false,
            error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests.' }
        });
    }
    next();
};

export const authGuard = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            throw new Error('NO_TOKEN');
        }
        const token = authHeader.split(' ')[1];
        
        if (token.length < 20) throw new Error('WEAK_TOKEN_DETECTED');

        req.user = {
            id: "u_" + Logger.mask(token), 
            role: "student",
            tier: "free"
        };
        next();
    } catch (err) {
        serror('wallet.middleware', 'authGuard', err, { ip: Logger.mask(req.ip) });
        Logger.push('warn', 'Auth Failed', { ip: Logger.mask(req.ip), error: err.message });
        return res.status(401).json({
            success: false,
            error: { code: 'UNAUTHORIZED', message: 'Access denied. Valid session required.' }
        });
    }
};

export const requireIdempotency = async (req, res, next) => {
    if (req.method !== 'POST' && req.method !== 'PUT') return next();
    const key = req.headers['idempotency-key'];
    const check = await IdempotencyService.validate(key);

    if (!check.valid) {
        if (check.error === 'MISSING_KEY') {
            return res.status(400).json({ success: false, error: { code: 'IDEMPOTENCY_REQUIRED' } });
        }
        if (check.error === 'CONFLICT_PROCESSING') {
            return res.status(409).json({ success: false, error: { code: 'TX_IN_PROGRESS' } });
        }
        return res.status(200).json(check.cachedResponse);
    }
    next();
};
