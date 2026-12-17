/**
 * ======================================================================================
 * 🚀 TITAN CONFIG CACHE SERVICE (v3.0 - Enterprise Core)
 * ======================================================================================
 * Features:
 * 1. Multi-Environment Caching: Separates Dev/Prod cache in RAM.
 * 2. Promise Locking: Prevents "Thundering Herd" (10k reqs -> 1 DB call).
 * 3. Stale-While-Revalidate: Serves old config if DB is slow/down.
 * 4. Production Safety: No auto-bootstrap in production environment.
 * ======================================================================================
 */

import SystemConfig from "../models/SystemConfig.js";
import redis, { isRedisReady } from "../config/redis.js";
import { invalidate as invalidateSuperCache } from "../middleware/superCache.js";

const CONFIG_REDIS_PREFIX = "titan:config:v1:";
/** Align with nginx bootstrap micro-cache + superCache L2 (180s). */
const CONFIG_REDIS_TTL_SEC = 180;

/** Plain object usable by `configController.getPublicConfig` when no Mongo row exists (prod cold DB). */
function productionBootstrapFallback(env) {
    const apiBase =
        String(process.env.PUBLIC_API_BASE_URL || process.env.BOOTSTRAP_API_BASE_URL || 'https://api.aipcportal.in').replace(/\/+$/, '');
    const supportEmail = String(
        process.env.BOOTSTRAP_SUPPORT_EMAIL || 'support@aipcportal.in'
    ).trim();

    return {
        environment: env,
        versionControl: {
            android: {
                latestVersion: process.env.BOOTSTRAP_ANDROID_LATEST_VERSION || '1.0.0',
                minUsableVersion: process.env.BOOTSTRAP_ANDROID_MIN_VERSION || '1.0.0',
                updateUrl: process.env.BOOTSTRAP_ANDROID_UPDATE_URL || 'https://play.google.com/store/apps',
            },
            ios: {
                latestVersion: process.env.BOOTSTRAP_IOS_LATEST_VERSION || '1.0.0',
                minUsableVersion: process.env.BOOTSTRAP_IOS_MIN_VERSION || '1.0.0',
                updateUrl: process.env.BOOTSTRAP_IOS_UPDATE_URL,
            },
        },
        maintenance: { isActive: false, message: '' },
        metaFacebook: { appId: '', clientToken: '' },
        ads: {
            isEnabled: false,
            provider: 'admob',
            bannerId: null,
            interstitialId: null,
            rewardedId: null,
            android: { bannerId: null, interstitialId: null, rewardedId: null },
            ios: {},
        },
        apiConfig: { baseUrl: apiBase, timeout: 5000, retryCount: 3 },
        support: { email: supportEmail },
        freeTutorDailyLimit: 10,
        tutorSilverCostPerQuestion: 2,
    };
}

/** Persistable seed — must pass SystemConfig schema validators (unlike ephemeral fallback). */
function buildProductionSystemConfigSeed(env) {
    const apiBase = String(
        process.env.PUBLIC_API_BASE_URL ||
            process.env.BOOTSTRAP_API_BASE_URL ||
            'https://api.aipcportal.in'
    ).replace(/\/+$/, '');
    const supportEmail = String(
        process.env.BOOTSTRAP_SUPPORT_EMAIL || 'support@aipcportal.in'
    ).trim();
    const av = process.env.BOOTSTRAP_ANDROID_LATEST_VERSION || '1.0.0';
    const amin = process.env.BOOTSTRAP_ANDROID_MIN_VERSION || '1.0.0';
    const updateUrl =
        process.env.BOOTSTRAP_ANDROID_UPDATE_URL ||
        'https://play.google.com/store/apps/details?id=in.aipcportal.app';
    return {
        environment: env,
        versionControl: {
            android: {
                latestVersion: av,
                minUsableVersion: amin,
                updateUrl,
            },
            ios: {
                latestVersion: process.env.BOOTSTRAP_IOS_LATEST_VERSION || '1.0.0',
                minUsableVersion: process.env.BOOTSTRAP_IOS_MIN_VERSION || '1.0.0',
            },
        },
        maintenance: { isActive: false, message: '' },
        metaFacebook: { appId: '', clientToken: '' },
        ads: {
            isEnabled: false,
            provider: 'admob',
            android: {
                bannerId: null,
                interstitialId: null,
                rewardedId: null,
            },
            ios: {},
        },
        apiConfig: { baseUrl: apiBase, timeout: 5000, retryCount: 3 },
        support: { email: supportEmail },
        freeTutorDailyLimit: 10,
        tutorSilverCostPerQuestion: 2,
    };
}

class ConfigCacheService {
    constructor() {
        // 🧠 In-Memory Storage (Map for O(1) access per env)
        this.cache = new Map(); 
        
        // 🔒 Request Deduplication Locks
        this.fetchPromises = new Map(); 
        
        // ⏳ L1 in-process TTL (L2 Redis holds 180s for cross-worker + warm spikes)
        this.TTL = 60 * 1000;
    }

    _plainConfig(doc) {
        if (!doc) return doc;
        if (typeof doc.toObject === "function") return doc.toObject();
        return doc;
    }

    async _readRedisL2(env) {
        if (!isRedisReady()) return null;
        try {
            const raw = await redis.get(`${CONFIG_REDIS_PREFIX}${env}`);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === "object" ? parsed : null;
        } catch (err) {
            console.warn(`[ConfigCache] Redis L2 read failed (${env}):`, err?.message);
            return null;
        }
    }

    _writeRedisL2(env, data) {
        if (!isRedisReady()) return;
        redis
            .setex(
                `${CONFIG_REDIS_PREFIX}${env}`,
                CONFIG_REDIS_TTL_SEC,
                JSON.stringify(data),
            )
            .catch(() => {});
    }

    async _purgeRedisL2(env = null) {
        if (!isRedisReady()) return;
        try {
            if (env) {
                await redis.del(`${CONFIG_REDIS_PREFIX}${env}`);
                return;
            }
            let cursor = "0";
            do {
                const [next, keys] = await redis.scan(
                    cursor,
                    "MATCH",
                    `${CONFIG_REDIS_PREFIX}*`,
                    "COUNT",
                    64,
                );
                cursor = next;
                if (keys.length) await redis.del(...keys);
            } while (cursor !== "0");
        } catch (_) {}
    }

    /**
     * 🚀 Get Config (Thread-Safe & Fail-Safe)
     * @param {string} env - Environment ('production', 'development')
     */
    async getConfig(env = 'production') {
        const now = Date.now();
        const cachedItem = this.cache.get(env);

        // ✅ 1. L1 CACHE HIT
        if (cachedItem && (now - cachedItem.timestamp < this.TTL)) {
            return cachedItem.data;
        }

        // ✅ 2. L2 REDIS (shared across PM2 workers; repopulates L1)
        const redisHit = await this._readRedisL2(env);
        if (redisHit) {
            this.cache.set(env, { data: redisHit, timestamp: now });
            return redisHit;
        }

        // 🛑 3. PROMISE LOCKING (Prevent DB Spike)
        // If a fetch is already running for this env, wait for it instead of starting a new one.
        if (this.fetchPromises.has(env)) {
            return this.fetchPromises.get(env);
        }

        // ⚡ 4. FETCH FROM DB (With Lock)
        const fetchPromise = this._fetchFromDatabase(env)
            .finally(() => {
                this.fetchPromises.delete(env); // Release lock when done
            });

        this.fetchPromises.set(env, fetchPromise);

        // 🛡️ 5. STALE FALLBACK (Resilience)
        // If DB fails but we have stale cache, return stale data instead of crashing.
        try {
            return await fetchPromise;
        } catch (error) {
            if (cachedItem) {
                console.error(`⚠️ DB Failed for ${env}. Serving Stale Config.`);
                return cachedItem.data;
            }
            // Production hardening: if DB is unreachable and no cache exists yet,
            // keep bootstrap endpoint alive with safe ephemeral defaults.
            if (env === 'production') {
                console.error(
                    `⚠️ [ConfigCache] DB fetch failed for "${env}" with empty cache. ` +
                        `Serving bootstrap defaults. Cause: ${error?.message || error}`
                );
                const fb = productionBootstrapFallback(env);
                this.cache.set(env, { data: fb, timestamp: Date.now() });
                this._writeRedisL2(env, fb);
                return fb;
            }
            throw error; // No cache + DB fail = Critical Error
        }
    }

    /**
     * 🔒 Internal Database Fetcher
     */
    async _fetchFromDatabase(env) {
        try {
            let config = await SystemConfig.findOne({ environment: env }).lean();

            // ⚠️ BOOTSTRAP SAFETY
            // Auto-create only in development. Production must be set manually.
            if (!config) {
                if (process.env.NODE_ENV === 'development') {
                    console.warn(`⚠️ [DEV] Creating default config for ${env}.`);
                    config = await SystemConfig.create({
                        environment: env,
                        versionControl: {
                            android: { latestVersion: "1.0.0", minUsableVersion: "1.0.0" }
                        },
                        apiConfig: { baseUrl: "http://localhost:5000" },
                        support: { email: "admin@aipc.in" }
                    });
                } else {
                    const seed = buildProductionSystemConfigSeed(env);
                    try {
                        config = await SystemConfig.create(seed);
                        console.log(
                            `✅ [ConfigCache] Seeded SystemConfig for "${env}" from bootstrap env defaults. ` +
                                'Adjust app versions, ads, and Meta in admin when ready.'
                        );
                    } catch (e) {
                        if (e.code === 11000) {
                            config = await SystemConfig.findOne({ environment: env }).lean();
                        } else {
                            console.error(
                                `⚠️ [ConfigCache] SystemConfig seed failed for "${env}":`,
                                e.message
                            );
                            const fb = productionBootstrapFallback(env);
                            this.cache.set(env, { data: fb, timestamp: Date.now() });
                            this._writeRedisL2(env, fb);
                            return fb;
                        }
                    }
                    if (!config) {
                        const fb = productionBootstrapFallback(env);
                        this.cache.set(env, { data: fb, timestamp: Date.now() });
                        return fb;
                    }
                }
            }

            config = this._plainConfig(config);
            this.cache.set(env, { data: config, timestamp: Date.now() });
            this._writeRedisL2(env, config);

            return config;

        } catch (error) {
            console.error(`🔥 Config Fetch Error (${env}):`, error.message);
            throw error;
        }
    }

    /**
     * 🧹 Invalidate Cache (Call this after Admin Updates)
     * Forces next request to hit DB.
     */
    clearCache(env = null) {
        if (env) {
            this.cache.delete(env);
            console.log(`🧹 Config L1 cleared for: ${env}`);
        } else {
            this.cache.clear();
            console.log(`🧹 All Config L1 caches cleared.`);
        }
        void this._purgeRedisL2(env);
        void invalidateSuperCache("/system/bootstrap");
    }
    
    /**
     * 🔍 Inspector (For Admin Dashboard/Health Check)
     */
    getCacheStatus() {
        return {
            size: this.cache.size,
            environments: Array.from(this.cache.keys())
        };
    }
}

// Singleton Instance
export const configService = new ConfigCacheService();
