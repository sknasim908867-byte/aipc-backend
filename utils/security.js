/**
 * ==============================================================================
 * 🛡️ TITAN SECURITY CORE (v2028.1 - STABLE & COMPATIBLE)
 * ==============================================================================
 * 🎯 FEATURES:
 * 1. Token Bucket Rate Limiting (With Promise Adapter for Controllers)
 * 2. Async Garbage Collection (Non-Blocking)
 * 3. Proxy-Aware IP Sanitization
 * 4. Deep Email Validation
 * ==============================================================================
 */

import crypto from "crypto";
import net from "net";
import dns from "dns/promises";

/**
 * ==============================================================================
 * 🚀 CLASS: TOKEN BUCKET LIMITER
 * ==============================================================================
 */
class TokenBucketLimiter {
    constructor(capacity = 20, refillRateSec = 10) {
        this.capacity = capacity;
        this.refillRateMs = refillRateSec * 1000;
        this.buckets = new Map(); // Stores { tokens, lastRefill }
        
        // Safety: Max keys to prevent heap overflow during attacks
        this.MAX_KEYS = 100000; 
        
        // Static flag for Singleton Cleaner
        if (!TokenBucketLimiter.cleanerRunning) {
            this.startAsyncCleanup();
            TokenBucketLimiter.cleanerRunning = true;
        }
    }

    /**
     * 🔌 ADAPTER METHOD (Crucial for authController Compatibility)
     * The controller expects a Promise that resolves on success and rejects on fail.
     */
    async consume(key) {
        const allowed = this.check(key);
        if (allowed) {
            return true; // Promise Resolves
        } else {
            throw new Error("Too Many Requests"); // Promise Rejects (Controller catches this)
        }
    }

    /**
     * ⚡ Core Check Function (O(1) Complexity)
     */
    check(key) {
        if (!key) return false;
        
        const now = Date.now();
        let bucket = this.buckets.get(key);

        if (!bucket) {
            // New User: Full Capacity
            bucket = { tokens: this.capacity, lastRefill: now };
            this.buckets.set(key, bucket);
        } else {
            // Refill Logic: Add tokens based on elapsed time
            const elapsed = now - bucket.lastRefill;
            
            if (elapsed >= this.refillRateMs) {
                const newTokens = Math.floor(elapsed / this.refillRateMs);
                
                if (newTokens > 0) {
                    bucket.tokens = Math.min(this.capacity, bucket.tokens + newTokens);
                    // Update timestamp but keep the remainder to maintain precision
                    // (Simple version: just update to now to avoid clock drift complexity)
                    bucket.lastRefill = now; 
                }
            }
        }

        // Consume Token
        if (bucket.tokens >= 1) {
            bucket.tokens -= 1;
            return true; // ✅ Allowed
        }

        return false; // 🚫 Blocked
    }

    /**
     * 🧹 Async Chunked Garbage Collector
     * Non-blocking cleanup to prevent Event Loop lag.
     */
    startAsyncCleanup() {
        setInterval(() => {
            if (this.buckets.size === 0) return;

            const keys = this.buckets.keys();
            const CHUNK_SIZE = 1000; // Process 1k keys per tick
            
            const processChunk = () => {
                let i = 0;
                let keyResult = keys.next();
                const now = Date.now();

                while (!keyResult.done && i < CHUNK_SIZE) {
                    const key = keyResult.value;
                    const bucket = this.buckets.get(key);
                    
                    if (bucket) {
                        // Cleanup: If bucket is full and idle for > 1 hour, delete it
                        const elapsed = now - bucket.lastRefill;
                        if (bucket.tokens >= this.capacity && elapsed > 3600000) {
                            this.buckets.delete(key);
                        }
                    }

                    keyResult = keys.next();
                    i++;
                }

                // If more keys remain, schedule next chunk in next tick
                if (!keyResult.done) {
                    setImmediate(processChunk);
                }
            };

            processChunk();
            
            // 🛡️ Emergency Valve
            if (this.buckets.size > this.MAX_KEYS) {
                console.warn(`[TITAN SECURITY] ⚠️ Rate Limiter Overflow (${this.buckets.size} keys). Purging.`);
                this.buckets.clear();
            }

        }, 60000); // Run every 1 minute
    }
}

// ✅ EXPORT INSTANCE: 
// Capacity: 50 Request Burst
// Refill: 1 Token every 1 second (High throughput for Dev/Prod mix)
export const limiter = new TokenBucketLimiter(500, 1);


/**
 * ==============================================================================
 * 🌐 IP SANITIZER (Proxy Aware & IPv6 Ready)
 * ==============================================================================
 */
/** Normalize a header value — Node may use string | string[] for duplicates. */
const headerOne = (req, name) => {
    const v = req.headers[name];
    if (v == null) return "";
    return Array.isArray(v) ? String(v[0]) : String(v);
};

/**
 * Client IP for rate limits & auth audit — must match server.js getRealIp priority
 * (Cloudflare → Nginx → X-Forwarded-For → socket) so behaviour matches apiLimiter.
 * Never throw: duplicate headers can be string[]; .split must run on a coerced string only.
 */
export const getClientIp = (req) => {
    let rawIp = req.socket?.remoteAddress || req.ip || "";
    if (rawIp === "127.0.0.1" || rawIp === "::1" || rawIp === "::ffff:127.0.0.1") {
        return "127.0.0.1";
    }

    const cfIp = headerOne(req, "cf-connecting-ip");
    if (cfIp && net.isIP(cfIp.trim())) return cfIp.trim();

    const realIp = headerOne(req, "x-real-ip");
    if (realIp && net.isIP(realIp.trim())) return realIp.trim();

    const xff = headerOne(req, "x-forwarded-for");
    if (xff) {
        for (const candidate of xff.split(",")) {
            const trimmed = candidate.trim();
            if (net.isIP(trimmed)) return trimmed;
        }
    }

    let ip = req.socket?.remoteAddress || req.ip;

    if (ip && ip.startsWith("::ffff:")) {
        ip = ip.substring(7);
    }

    return ip || "0.0.0.0";
};


/**
 * ==============================================================================
 * 📧 DEEP EMAIL VALIDATOR (Disposable & Format Check)
 * ==============================================================================
 */
export const validateEmailSecurity = async (email) => {
    if (!email || typeof email !== 'string' || !email.includes('@')) {
        return { valid: false, reason: "Invalid Format" };
    }

    const domain = email.split('@').pop().toLowerCase().trim();
    
    // 1. Static Blocklist (Fast Fail)
    const riskyDomains = [
        "tempmail.com", "10minutemail.com", "guerrillamail.com", "yopmail.com",
        "mailinator.com", "throwawaymail.com", "getairmail.com", "sharklasers.com",
        "dispostable.com", "guerillamail.net", "trashmail.com"
    ];

    const isBlocked = riskyDomains.some(risky => 
        domain === risky || domain.endsWith('.' + risky)
    );

    if (isBlocked) return { valid: false, reason: "Disposable Provider" };

    return { valid: true };
};

/**
 * ==============================================================================
 * 🔐 EXPORT WRAPPERS
 * ==============================================================================
 */
// Wrapper to match controller expectation
export const isSafeEmail = async (email) => (await validateEmailSecurity(email)).valid;
