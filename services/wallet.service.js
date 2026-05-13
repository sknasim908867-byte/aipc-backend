/**
 * ======================================================================================
 * 🧠 AIPC FINANCIAL CORE SERVICE (v5.0 - ESM TITAN KERNEL)
 * ======================================================================================
 */

import crypto from 'crypto';
import os from 'os';

// ======================================================================================
// 1. LOG BUFFER
// ======================================================================================
class LogBuffer {
    constructor(flushIntervalMs = 5000, maxBatchSize = 500) {
        this.buffer = [];
        this.flushIntervalMs = flushIntervalMs;
        this.maxBatchSize = maxBatchSize;
        this.timer = null;
        this.droppedLogs = 0;
        this.startScheduler();
    }

    startScheduler() {
        if (this.timer) clearInterval(this.timer);
        this.timer = setInterval(() => this.flush(), this.flushIntervalMs);
        if (this.timer?.unref) this.timer.unref();
    }

    push(level, message, meta = {}) {
        if (this.buffer.length >= this.maxBatchSize) {
            this.droppedLogs++;
            return; 
        }
        const entry = {
            ts: new Date().toISOString(),
            lvl: level,
            msg: message,
            ...meta,
            pid: process.pid,
            mem: (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2) + 'MB'
        };
        this.buffer.push(entry);
    }

    flush() {
        if (this.buffer.length === 0 && this.droppedLogs === 0) return;
        const chunk = this.buffer;
        this.buffer = [];

        if (this.droppedLogs > 0) {
            chunk.push({ 
                ts: new Date().toISOString(), lvl: 'warn', 
                msg: `⚠️ LOG PRESSURE: Dropped ${this.droppedLogs} logs.` 
            });
            this.droppedLogs = 0;
        }

        if (process.env.NODE_ENV !== 'production' && chunk.length > 0) {
            try {
                const summary = chunk.map(l => 
                    `[${l.ts}] ${l.lvl.toUpperCase()}: ${l.msg} ${Object.keys(l).filter(k=>!['ts','lvl','msg','pid','mem'].includes(k)).length > 0 ? JSON.stringify(l) : ''}`
                ).join('\n');
                process.stdout.write(summary + '\n');
            } catch (e) {}
        }
    }

    mask(data) {
        if (!data) return 'null';
        return crypto.createHash('sha256').update(String(data)).digest('hex').substring(0, 12);
    }
}

export const Logger = new LogBuffer();

// ======================================================================================
// 2. LRU CACHE
// ======================================================================================
class LRUCacheLayer {
    constructor(maxSize = 5000) {
        this.isRedis = false;
        this.cache = new Map();
        this.maxSize = maxSize;
    }

    async get(key) {
        if (this.isRedis) return null;
        const item = this.cache.get(key);
        if (!item) return null;
        if (Date.now() > item.expiry) {
            this.cache.delete(key);
            return null;
        }
        this.cache.delete(key);
        this.cache.set(key, item);
        return item.value;
    }

    async set(key, value, ttlSeconds) {
        if (this.isRedis) return;
        if (this.cache.size >= this.maxSize) {
            const oldestKey = this.cache.keys().next().value;
            this.cache.delete(oldestKey);
        }
        this.cache.set(key, { value, expiry: Date.now() + (ttlSeconds * 1000) });
    }

    async increment(key, ttlSeconds) {
        const current = await this.get(key) || 0;
        const next = Number(current) + 1;
        await this.set(key, next, ttlSeconds);
        return next;
    }
}

export const Cache = new LRUCacheLayer(5000);

// ======================================================================================
// 3. IDEMPOTENCY
// ======================================================================================
export const IdempotencyService = {
    validate: async (key) => {
        if (!key) return { valid: false, error: 'MISSING_KEY' };
        const cacheKey = `idemp:${key}`;
        const cached = await Cache.get(cacheKey);
        
        if (cached) {
            if (cached.status === 'PROCESSING') return { valid: false, error: 'CONFLICT_PROCESSING' };
            return { valid: false, error: 'REPLAY_DETECTED', cachedResponse: cached.data };
        }
        
        await Cache.set(cacheKey, { status: 'PROCESSING' }, 60); 
        return { valid: true };
    },

    finalize: async (key, response) => {
        const cacheKey = `idemp:${key}`;
        await Cache.set(cacheKey, { status: 'COMPLETED', data: response }, 86400); 
    }
};
