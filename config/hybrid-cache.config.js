// ======================================================
//  AIPC Hybrid Cache Config (Redis + In-Memory + KV Ready)
//  Author: Nasim Bhay
//  Version: 2025.10 (Stable Build)
// ======================================================

import dotenv from "dotenv";
import Redis from "ioredis";
dotenv.config();

// ======================================================
//  Base Configuration
// ======================================================
const hybridCacheConfig = {
  enabled: true, // global on/off switch

  // Redis (Upstash direct rediss connection)
  redis: {
    url:
      process.env.REDIS_URL?.trim() ||
      "rediss://normal-krill-20639.upstash.io:6379",
    token:
      process.env.REDIS_TOKEN?.trim() ||
      "AVCfAAIncDI3Y2JmNGQ0MTM4NTY0ZWJmYTJiZDM5OGY1YmVhNjBlN3AyMjA2Mzk",
  },

  // Behaviour
  cacheTTL: Number(process.env.CACHE_TTL || 60), // seconds
  autoFlush: process.env.CACHE_AUTO_FLUSH !== "false",
  fallbackToMemory: process.env.CACHE_FALLBACK !== "false",

  // Cloudflare KV — config only: get/set below do NOT call KV. Edge sync is
  // `sync-cron.js` (Worker mirror + Redis). Live server uses cacheConfig.js (Redis+RAM).
  kv: {
    enabled: process.env.ENABLE_KV_EDGE_CACHE === "true",
    url: process.env.CLOUDFLARE_KV_URL || "",
    token: process.env.CF_API_TOKEN || "",
  },
};

// ======================================================
//  Initialize Redis (ioredis)
// ======================================================
let redisClient = null;
try {
  if (hybridCacheConfig.enabled && hybridCacheConfig.redis.url) {
    redisClient = new Redis(hybridCacheConfig.redis.url, {
      username: "default",
      password: hybridCacheConfig.redis.token,
      tls: {},
      connectTimeout: 8000,
      retryStrategy(times) {
        const delay = Math.min(times * 100, 3000);
        console.warn(` Redis reconnecting in ${delay}ms...`);
        return delay;
      },
    });

    redisClient.on("connect", () =>
      console.log("  Redis Connected (Upstash Secure TLS)")
    );
    redisClient.on("error", (err) =>
      console.error("  Redis Connection Error:", err.message)
    );
  }
} catch (err) {
  console.error(" Redis init failed:", err.message);
}

// ======================================================
//  Hybrid Cache Engine (Redis + Memory)
// ======================================================
const memoryCache = new Map();

export const HybridCache = {
  config: hybridCacheConfig,

  //  Get value
  async get(key) {
    try {
      if (this.config.enabled && redisClient) {
        const raw = await redisClient.get(key);
        if (raw !== null) return raw;
      }

      // Fallback to in-memory cache
      if (this.config.fallbackToMemory) {
        const c = memoryCache.get(key);
        if (c && c.expire > Date.now()) return c.value;
        memoryCache.delete(key);
      }

      return null;
    } catch (e) {
      console.error("HybridCache.get error:", e.message);
      return null;
    }
  },

  //  Set value
  async set(key, value, ttl = this.config.cacheTTL) {
    try {
      if (this.config.enabled && redisClient) {
        await redisClient.set(key, value, "EX", ttl);
        return true;
      }

      // Fallback to memory if Redis fails
      if (this.config.fallbackToMemory) {
        memoryCache.set(key, {
          value,
          expire: Date.now() + ttl * 1000,
        });
      }

      return true;
    } catch (e) {
      console.error("HybridCache.set error:", e.message);
      return false;
    }
  },

  //  Delete key
  async del(key) {
    try {
      if (this.config.enabled && redisClient) {
        await redisClient.del(key);
      }
      memoryCache.delete(key);
      return true;
    } catch (e) {
      console.error("HybridCache.del error:", e.message);
      return false;
    }
  },

  //  Flush in-memory cache
  flush() {
    memoryCache.clear();
    console.log("  In-memory cache cleared.");
  },

  //  Health check
  async health() {
    try {
      const testKey = `ping_${Date.now()}`;
      const ok = await this.set(testKey, "pong", 5);
      const val = await this.get(testKey);
      return {
        enabled: this.config.enabled,
        redisConnected: !!val && val === "pong",
        memorySize: memoryCache.size,
      };
    } catch (e) {
      console.error("HybridCache.health error:", e.message);
      return {
        enabled: this.config.enabled,
        redisConnected: false,
        memorySize: memoryCache.size,
      };
    }
  },

  //  Info utility
  info() {
    return {
      enabled: this.config.enabled,
      redisURL: hybridCacheConfig.redis.url,
      ttl: `${this.config.cacheTTL}s`,
      flushEnabled: this.config.autoFlush,
      mode: this.config.fallbackToMemory
        ? "Hybrid (Redis + Memory)"
        : "Redis Only",
      kvEnabled: this.config.kv.enabled,
    };
  },
};

// ======================================================
//  Export Configuration (Default)
// ======================================================
export default hybridCacheConfig;

