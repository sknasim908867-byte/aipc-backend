/**
 * ========================================================================================================
 * _______ _____ _______                   _             _           _____  ____  
 * |__   __|_   _|__   __|/\         | \ | |       / ____| |  ____|  _ \|  _ \ 
 * | |    | |    | |  /  \        |  \| |       | (___   | |__    | |_) | |_) |
 * | |    | |    | | / /\ \       | . ` |        \___ \  |  __| |  _ <|  _ <  
 * | |   _| |_   | |/ ____ \      | |\  |        ____) | | |____| |_) | |_) | 
 * |_|  |_____|  |_/_/    \_\ |_| \_|       |_____/  |______|_|/____/|____/  
 *
 * ========================================================================================================
 * 🛡️ TITAN HYBRID CACHE LOGIC (v2050.FINAL - 1GB VPS SURVIVAL KIT)
 * ========================================================================================================
 * * 👤 Author              : Nasim Bhay (System Architect)
 * * 🎯 Role                : Intelligent Caching Layer (L1 + L2)
 * * 🏗️ Architecture        : L1 (Uncompressed RAM) + L2 (Compressed Redis)
 * * 🚀 Performance         : Zero-Copy Reads, Async Writes, TTL Jitter
 * * 🛡️ Safety              : Real-time RSS Monitoring, Panic Flush, Circuit Breaker
 * ========================================================================================================
 */

import v8 from "v8";
import zlib from "zlib";
import { promisify } from "util";
import { EventEmitter } from "events";

// 🔥 Import Core Connection (localRedis via routing proxy + helpers)
import redisClient, { REDIS_CONFIG, CircuitBreaker, RedisEvents, isRedisReady } from "../config/redis.js";

// Promisify Zlib for Non-Blocking Compression
const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

// Internal Event Bus for Cache Operations
export const CacheEvents = new EventEmitter();
CacheEvents.setMaxListeners(50);

// ========================================================================================================
// 1. ⚙️ INTELLIGENT CONFIGURATION
// ========================================================================================================

// Cloudflare KV is not an L3 here — edge mirror lives in sync-cron + Worker (`CLOUDFLARE_KV_URL`).
const CONFIG = {
    // Master Switch
    ENABLED: process.env.CACHE_ENABLED !== "false",
    DEBUG: process.env.CACHE_DEBUG === "true",
    
    // 🧠 L1 Memory (RAM) Settings - Tuned for 1GB VPS
    MEMORY: {
        MAX_ITEMS: 5000,          // Maximum number of objects in RAM
        MAX_BYTES: 60 * 1024 * 1024, // 60MB Hard Limit (PM2 restarts at 512MB RSS — 120MB was too large)
        TTL_MS: 60 * 1000,        // 1 Minute default life for RAM items
        GC_THRESHOLD_MB: 380,     // Flush L1 early (heap ~380MB) before PM2 512MB RSS restart kills us
    },

    // 🛡️ Protection & Optimization
    PROTECTION: {
        TTL_JITTER: 0.15,         // +/- 15% Randomness to prevent Cache Stampedes
        MAX_VALUE_SIZE: 2 * 1024 * 1024, // Reject objects > 2MB to save RAM
        COMPRESSION_THRESHOLD: 1024 // Only compress if larger than 1KB
    }
};

// ========================================================================================================
// 2. 📡 REAL-TIME TELEMETRY SYSTEM
// ========================================================================================================

class TelemetrySystem extends EventEmitter {
    constructor() {
        super();
        this.metrics = {
            hits_l1: 0,
            hits_l2: 0,
            misses: 0,
            sets: 0,
            flushes: 0,
            evictions: 0,
            saved_bytes: 0,
            redis_errors: 0
        };
    }

    /**
     * Increment a counter metric
     */
    increment(event) {
        if (this.metrics[event] !== undefined) this.metrics[event]++;
    }

    /**
     * Record a specific value (e.g., bytes saved)
     */
    recordValue(event, val) {
        if (this.metrics[event] !== undefined && typeof val === 'number') {
            this.metrics[event] += val;
        }
    }

    getStats() {
        return { ...this.metrics };
    }
}

const Telemetry = new TelemetrySystem();

const Logger = {
    info: (msg, meta = {}) => CONFIG.DEBUG && console.log(`ℹ️ [CACHE] ${msg}`, meta),
    warn: (msg, meta = {}) => console.warn(`⚠️ [CACHE:WARN] ${msg}`, meta),
    error: (msg, err) => console.error(`🔥 [CACHE:ERROR] ${msg}`, err?.message || err)
};

// ========================================================================================================
// 3. 📦 CPU-SAFE COMPRESSION ENGINE
// ========================================================================================================

const Compression = {
    /**
     * Compress Data for L2 (Redis)
     * Handles JSON stringify and Gzip
     */
    async pack(value) {
        try {
            const str = JSON.stringify(value);
            const size = Buffer.byteLength(str);

            // Optimization: Don't compress small items (CPU overhead > RAM savings)
            if (size < CONFIG.PROTECTION.COMPRESSION_THRESHOLD) {
                return { data: str, compressed: false };
            }

            const buffer = await gzip(str);
            Telemetry.recordValue('saved_bytes', size - buffer.length);
            return { data: buffer.toString('base64'), compressed: true };

        } catch (e) {
            Logger.warn("Compression Failed, falling back to raw JSON", e);
            return { data: JSON.stringify(value), compressed: false };
        }
    },

    /**
     * Decompress Data from L2 (Redis)
     * Handles Gzip unzip and JSON parse
     */
    async unpack(packedObj) {
        if (!packedObj) return null;
        
        try {
            // Case 1: Compressed Data (Base64 -> Buffer -> Gunzip -> JSON)
            if (packedObj.compressed && typeof packedObj.data === 'string') {
                const buffer = Buffer.from(packedObj.data, 'base64');
                const str = await gunzip(buffer);
                return JSON.parse(str.toString());
            } 
            
            // Case 2: Uncompressed String (String -> JSON)
            if (!packedObj.compressed && typeof packedObj.data === 'string') {
                return JSON.parse(packedObj.data);
            }
            
            return packedObj; // Return raw if format unknown
        } catch (e) {
            Logger.error("Decompression Failed", e);
            return null;
        }
    }
};

// ========================================================================================================
// 4. 🧠 ROBUST LRU CACHE (DOUBLY LINKED LIST)
// ========================================================================================================

/**
 * Node for Doubly Linked List
 */
class Node {
    constructor(key, value, size, expiresAt) {
        this.key = key;
        this.value = value; // Stored UNCOMPRESSED in RAM for zero-latency access
        this.size = size;
        this.expiresAt = expiresAt;
        this.prev = null;
        this.next = null;
    }
}

/**
 * Custom LRU Implementation for Precise Memory Control
 */
class LRUCache {
    constructor() {
        this.cache = new Map();
        this.head = null;
        this.tail = null;
        this.currentSize = 0;
        this.currentBytes = 0;
    }

    /**
     * Retrieve item and move to head (Recently Used)
     */
    get(key) {
        if (!this.cache.has(key)) return null;

        const node = this.cache.get(key);

        // Check Expiry
        if (Date.now() > node.expiresAt) {
            this.delete(key);
            return null;
        }

        // Refresh LRU Position
        this.detach(node);
        this.attach(node);
        return node.value;
    }

    /**
     * Store item with eviction logic
     */
    set(key, value, ttlMs) {
        // Fast size heuristic — avoids a synchronous JSON.stringify on every write.
        // JSON.stringify of large objects (bank lists, exam data) can block the main
        // thread for 5-20ms per call, which directly inflates the event-loop lag p99.
        // The heuristic intentionally over-estimates (safe: we only reject objects
        // whose true size is >> MAX_VALUE_SIZE, not borderline ones).
        let size = 100;
        try {
            if (typeof value === 'string') {
                size = value.length * 2;                   // UTF-16 byte cost
            } else if (Buffer.isBuffer(value)) {
                size = value.length;
            } else if (Array.isArray(value)) {
                size = value.length * 256;                 // ~256 B per array element
            } else if (value && typeof value === 'object') {
                size = Object.keys(value).length * 512;    // ~512 B per top-level key
            }
        } catch (e) { size = 100; }

        // Reject Massive Objects to protect Heap
        if (size > CONFIG.PROTECTION.MAX_VALUE_SIZE) {
            Logger.warn("L1 Reject: Object too large", { key, size });
            return false;
        }

        if (this.cache.has(key)) this.delete(key);

        // Eviction Logic: Remove old items if Memory Limit Exceeded
        while (this.currentBytes + size > CONFIG.MEMORY.MAX_BYTES || this.currentSize >= CONFIG.MEMORY.MAX_ITEMS) {
            if (!this.tail) break;
            this.delete(this.tail.key); // Drop LRU (Coldest Item)
            Telemetry.increment('evictions');
        }

        const node = new Node(key, value, size, Date.now() + ttlMs);
        this.cache.set(key, node);
        this.attach(node);
        this.currentSize++;
        this.currentBytes += size;
        return true;
    }

    delete(key) {
        if (!this.cache.has(key)) return;
        const node = this.cache.get(key);
        this.detach(node);
        this.cache.delete(key);
        this.currentSize--;
        this.currentBytes -= node.size;
    }

    detach(node) {
        if (node.prev) node.prev.next = node.next;
        else this.head = node.next;
        if (node.next) node.next.prev = node.prev;
        else this.tail = node.prev;
    }

    attach(node) {
        node.next = this.head;
        node.prev = null;
        if (this.head) this.head.prev = node;
        this.head = node;
        if (!this.tail) this.tail = node;
    }

    flush() {
        this.cache.clear();
        this.head = null;
        this.tail = null;
        this.currentSize = 0;
        this.currentBytes = 0;
        Telemetry.increment('flushes');
    }

    stats() {
        return {
            items: this.currentSize,
            bytes: (this.currentBytes / 1024 / 1024).toFixed(2) + " MB",
            fullness: ((this.currentBytes / CONFIG.MEMORY.MAX_BYTES) * 100).toFixed(1) + "%"
        };
    }
}

const memoryCache = new LRUCache();

// ========================================================================================================
// 5. 🏥 MEMORY WATCHDOG (THE GUARDIAN)
// ========================================================================================================

const Watchdog = setInterval(() => {
    const stats = v8.getHeapStatistics();
    const usedMB = stats.used_heap_size / 1024 / 1024;

    // 🚨 PANIC CONDITION: If RAM usage > 800MB
    if (usedMB > CONFIG.MEMORY.GC_THRESHOLD_MB) {
        Logger.error(`🚨 MEMORY PANIC: ${usedMB.toFixed(0)}MB used. Flushing L1 Cache!`);

        // Flush L1 to drop object references; V8 will reclaim on its own GC cycle.
        // global.gc() removed: calling it synchronously is a stop-the-world pause
        // that blocks the event loop for 50-300ms — the root cause of the 200ms lag.
        memoryCache.flush();
        CacheEvents.emit('panic_flush');
    }
}, 15000); // Check every 15s
// unref() so this interval alone does not keep the process alive after SIGTERM
Watchdog.unref();

// ========================================================================================================
// 6. 🚀 HYBRID CACHE INTERFACE (PUBLIC API)
// ========================================================================================================

const HybridCache = {
    
    /**
     * 🔍 GET Data
     * Strategy: L1 (RAM) -> L2 (Redis) -> Null
     */
    async get(key) {
        if (!CONFIG.ENABLED) return null;

        // 1. Try L1 (Memory) - Fastest, No CPU Decompression overhead
        const localData = memoryCache.get(key);
        if (localData) {
            Telemetry.increment('hits_l1');
            return localData; 
        }

        // 2. Check L2 health via hybrid router
        if (!isRedisReady()) {
            Telemetry.increment('misses');
            return null;
        }

        // 3. Try L2 (Redis)
        try {
            const remoteRaw = await redisClient.get(REDIS_CONFIG.KEY_PREFIX + key);
            
            if (remoteRaw) {
                let parsed;
                try {
                    parsed = JSON.parse(remoteRaw);
                } catch (e) { return null; }

                // Decompress data from Redis
                const finalData = await Compression.unpack(parsed);

                if (finalData) {
                    // Backfill L1: Store UNCOMPRESSED to save CPU for next hit
                    memoryCache.set(key, finalData, CONFIG.MEMORY.TTL_MS);
                    Telemetry.increment('hits_l2');
                    return finalData;
                }
            }
        } catch (e) {
            CircuitBreaker.recordFailure();
        }

        Telemetry.increment('misses');
        return null;
    },

    /**
     * 📝 SET Data
     * Strategy: L1 (Sync) -> L2 (Async with Jitter)
     */
    async set(key, value, ttl = CONFIG.MEMORY.TTL_MS / 1000) {
        if (!CONFIG.ENABLED) return;

        // 1. Write to L1 (RAM) - Store Raw Object
        memoryCache.set(key, value, ttl * 1000);
        Telemetry.increment('sets');

        // 2. Write to L2 (Redis) - Async & Compressed
        if (isRedisReady()) {
            
            // Add Jitter to prevent Thundering Herd (expiry synchronization)
            const jitter = Math.floor(ttl * CONFIG.PROTECTION.TTL_JITTER * Math.random());
            const finalTTL = Math.floor(ttl + jitter);

            // Compress in background promise (non-blocking)
            Compression.pack(value).then(packed => {
                const redisString = JSON.stringify(packed);
                // Fire and forget, don't await to keep API fast
                redisClient.set(REDIS_CONFIG.KEY_PREFIX + key, redisString, "EX", finalTTL)
                    .catch(() => CircuitBreaker.recordFailure());
            }).catch(e => {
                Logger.warn("L2 Write Failed", e);
            });
        }
    },

    /**
     * 🗑️ DELETE Key
     */
    async del(key) {
        memoryCache.delete(key);
        if (isRedisReady()) {
            redisClient.del(REDIS_CONFIG.KEY_PREFIX + key).catch(() => {});
        }
    },

    /**
     * 🧹 FLUSH All
     */
    async flush() {
        memoryCache.flush();
        Telemetry.increment('flushes');
        // Note: We avoid flushdb() on Redis in production to prevent accidents
    },

    /**
     * 🔒 ATOMIC LOCK
     */
    async lock(resource, ttlMs = 5000) {
        if (!isRedisReady()) return true; // Fail open — allow traffic if Redis is down
        try {
            const res = await redisClient.set(
                `${REDIS_CONFIG.KEY_PREFIX}lock:${resource}`, "1", "PX", ttlMs, "NX"
            );
            return res === "OK";
        } catch (e) { return true; }
    },

    /**
     * 📊 SYSTEM DIAGNOSTICS
     */
    stats() {
        const redisStatus = redisClient?.status ?? 'offline';
        return {
            status: "HEALTHY",
            memory: memoryCache.stats(),
            redis: {
                status:    redisStatus,       // ← server.js health check reads this
                connected: redisStatus === 'ready',
                breaker:   CircuitBreaker.state,
                failures:  CircuitBreaker.failures,
                routing:   isRedisReady() ? "active" : "degraded",
            },
            telemetry: Telemetry.getStats()
        };
    }
};

// Graceful Exit
process.on("SIGTERM", () => clearInterval(Watchdog));

// Export
export default HybridCache;
export { CONFIG, LRUCache, Telemetry };
