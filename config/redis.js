/**
 * ============================================================
 * REDIS MULTI-NODE FAILOVER — CURSOR LOGIC (v4.0)
 * ============================================================
 * Author       : Nasim Bhay (System Architect)
 *
 * Failover Order (default — VPS production):
 *   1. REDIS_LOCAL_URL — Local Redis on 127.0.0.1 (fast, no Upstash quota)
 *   2. REDIS_URL_1/2/3 — Upstash cloud (fallback when local is down)
 *
 * Set REDIS_LOCAL_FIRST=0 to use cloud-first (legacy order).
 * Set REDIS_LOCAL_ONLY=1 to skip cloud nodes entirely (local must be up).
 *
 * Race-Condition Guard:
 *   Errors matching "Stream isn't writeable" or
 *   "enableOfflineQueue options is false" are silenced at
 *   startup (before the node reaches "ready") — they are TLS /
 *   offline-queue timing races, NOT real failures.
 *
 * Operational Failover (Upstash quotas, OOM, etc.):
 *   Connection-level failover is not enough — a node can stay "ready" while
 *   commands fail with ReplyError (e.g. ERR max requests limit exceeded).
 *   The default export proxy and getRedisClient() wrap Redis commands: on
 *   ReplyError or limit/OOM-style errors, the failing node is disconnected,
 *   the waterfall advances, and the command is retried on the next node.
 *
 * Connection Settings:
 *   enableOfflineQueue : false  → no RAM spike during downtime
 *   connectTimeout     : 5000   → fast node switching
 *
 * Exports:
 *   default            — Proxy → always routes to active node
 *   redisClient (let)  — the live active ioredis instance
 *   isRedisReady()     — boolean health helper
 *   getActiveLabel()   — name of the current active node
 *   getRedisDiagnostics() — full status object
 *   createBullMQConnection() — dedicated connection for BullMQ
 *   createLocalSubscriber()  — dedicated pub/sub subscriber
 *   REDIS_CONFIG       — shared config constants
 * ============================================================
 */

import Redis, { ReplyError } from "ioredis";
import dotenv from "dotenv";
import { EventEmitter } from "events";

dotenv.config();

// ============================================================
// CONSTANTS
// ============================================================

const CONNECT_TIMEOUT    = 5000;
const RACE_CONDITION_RE  = /Stream isn't writeable|enableOfflineQueue options is false/i;

/** Throttle identical Upstash `ERR max requests limit exceeded` lines in PM2 (failover still runs). */
const REDIS_QUOTA_LOG_COOLDOWN_MS = 120_000;
let _lastQuotaExceededLogMs = Number.NEGATIVE_INFINITY;

/** @returns {boolean} true = skip console.warn this time */
function suppressQuotaExceededLog(message) {
    const msg = String(message || "");
    if (!/max requests limit exceeded/i.test(msg)) return false;
    const now = Date.now();
    if (now - _lastQuotaExceededLogMs < REDIS_QUOTA_LOG_COOLDOWN_MS) return true;
    _lastQuotaExceededLogMs = now;
    return false;
}

/** Prevents duplicate disconnect / tryNode(index+1) for the same ioredis instance. */
const REDIS_FAILOVER_DONE = Symbol("redis.failover.done");

/** Maps each live ioredis instance → index in REDIS_NODES (for operational failover). */
const clientToNodeIndex = new WeakMap();

/**
 * True when the error should mark the current node bad and advance the waterfall.
 * Covers Upstash request caps, OOM, and any Redis ReplyError.
 */
function shouldTriggerOperationalFailover(err) {
    if (!err) return false;
    const msg = String(err.message || "");
    // Client-side command bugs — failing over every node makes things worse, not better.
    if (/syntax error/i.test(msg)) return false;
    if (/unknown command/i.test(msg)) return false;
    if (/wrong type/i.test(msg)) return false;
    if (err instanceof ReplyError) return true;
    if (/max requests limit exceeded/i.test(msg)) return true;
    if (/limit exceeded/i.test(msg)) return true;
    if (/OOM\b/i.test(msg) || /\bout of memory\b/i.test(msg)) return true;
    return false;
}

function waitForRedisReady(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const tick = () => {
            if (redisClient?.status === "ready") {
                resolve();
                return;
            }
            if (Date.now() >= deadline) {
                reject(new Error("[REDIS] Timeout waiting for active node after failover"));
                return;
            }
            setTimeout(tick, 25);
        };
        tick();
    });
}

/**
 * Disconnects a failing node and starts the next tryNode(index+1).
 * Idempotent per client via REDIS_FAILOVER_DONE (shared with connection error/end paths).
 *
 * @param {import("ioredis").Redis} failedClient
 * @param {string} reason
 */
function forceFailoverForClient(failedClient, reason) {
    if (!failedClient || failedClient[REDIS_FAILOVER_DONE]) return;
    const idx = clientToNodeIndex.get(failedClient);
    if (idx === undefined) {
        console.warn("[REDIS] Failover requested for unregistered client —", reason);
        return;
    }
    failedClient[REDIS_FAILOVER_DONE] = true;
    const label = REDIS_NODES[idx]?.label ?? `node ${idx}`;
    if (!suppressQuotaExceededLog(reason)) {
        console.warn(`[REDIS] ${label} Failed — ${reason}`);
    }
    if (redisClient === failedClient) {
        redisClient  = null;
        _activeLabel = "none";
        _activeUrl   = null;
    }
    try { failedClient.disconnect(); } catch (_) {}
    tryNode(idx + 1);
}

/**
 * Runs a Redis command with automatic operational failover and one retry pass per node.
 *
 * @param {string} methodName
 * @param {unknown[]} args
 */
async function runWithOperationalFailover(methodName, args) {
    if (REDIS_NODES.length === 0) {
        throw new Error("[REDIS] No Redis nodes configured");
    }
    const maxPasses = Math.max(REDIS_NODES.length, 1);
    let lastOpErr;
    for (let pass = 0; pass < maxPasses; pass++) {
        if (!redisClient || redisClient.status !== "ready") {
            try {
                await waitForRedisReady(15_000);
            } catch (e) {
                throw lastOpErr ?? e;
            }
        }
        const c = redisClient;
        if (!c || c.status !== "ready") {
            throw lastOpErr ?? new Error("[REDIS] No active connection");
        }
        try {
            const fn = c[methodName];
            if (typeof fn !== "function") {
                throw new TypeError(`[REDIS] Not a function: ${methodName}`);
            }
            const out = fn.apply(c, args);
            if (out && typeof out.then === "function") {
                return await out;
            }
            return out;
        } catch (err) {
            if (!shouldTriggerOperationalFailover(err)) {
                throw err;
            }
            lastOpErr = err;
            forceFailoverForClient(c, err.message);
            try {
                await waitForRedisReady(15_000);
            } catch {
                throw lastOpErr;
            }
        }
    }
    throw lastOpErr ?? new Error("[REDIS] Command failed after failover chain");
}

/** Methods that must not use the command wrapper (pub/sub, pipelines, streams, lifecycle). */
const RAW_PROXY_METHODS = new Set([
    "on", "once", "off", "removeListener", "removeAllListeners", "emit",
    "listeners", "listenerCount", "prependListener", "prependOnceListener",
    "rawListeners", "eventNames",
    "connect", "disconnect", "quit", "duplicate",
    "subscribe", "psubscribe", "unsubscribe", "punsubscribe",
    "monitor",
    "scanStream", "sscanStream", "hscanStream", "zscanStream",
    "pipeline", "multi",
]);

// ============================================================
// SHARED CONFIG (backward-compat export)
// ============================================================

export const REDIS_CONFIG = {
    URL_1:       process.env.REDIS_URL_1,
    URL_2:       process.env.REDIS_URL_2,
    URL_3:       process.env.REDIS_URL_3,
    LOCAL_URL:   process.env.REDIS_LOCAL_URL,
    CONNECT_TIMEOUT,
    TTL: {
        SHORT:   300,
        MEDIUM:  3600,
        LONG:    86400,
        EXAM:    10800,
        DEFAULT: 600,
    },
    KEY_PREFIX: "aipc:",
    PREFIXES: {
        AUTH:       "aipc:auth:",
        EXAM:       "aipc:exam:",
        USER:       "aipc:user:",
        SYSTEM:     "aipc:sys:",
        CACHE:      "aipc:cache:",
        RATE_LIMIT: "aipc:rl:",
    },
};

// ============================================================
// NODE PRIORITY LIST  (undefined URLs are skipped)
// ============================================================

function buildRedisNodeList() {
    let localUrl = String(process.env.REDIS_LOCAL_URL || "").trim();
    if (!localUrl && String(process.env.REDIS_HOST || "").trim()) {
        const host = String(process.env.REDIS_HOST).trim();
        const port = String(process.env.REDIS_PORT || "6379").trim();
        const pw = String(process.env.REDIS_PASSWORD || "").trim();
        localUrl = pw
            ? `redis://:${encodeURIComponent(pw)}@${host}:${port}`
            : `redis://${host}:${port}`;
    }
    const local = localUrl ? { label: "Local Redis", url: localUrl } : null;

    const cloud = [
        { label: "Cloud ID 1 (Upstash aipc)", url: process.env.REDIS_URL_1 },
        { label: "Cloud ID 2 (Upstash aipc2)", url: process.env.REDIS_URL_2 },
        { label: "Cloud ID 3 (Upstash aipc3)", url: process.env.REDIS_URL_3 },
    ].filter((n) => Boolean(n.url));

    const localFirst = process.env.REDIS_LOCAL_FIRST !== "0";
    const localOnly = process.env.REDIS_LOCAL_ONLY === "1";

    if (localOnly && local) return [local];
    if (localFirst && local) return [local, ...cloud];
    if (local) return [...cloud, local];
    return cloud;
}

const REDIS_NODES = buildRedisNodeList();

if (REDIS_NODES.length === 0) {
    console.warn(
        "[REDIS] DEGRADED MODE: No Redis URLs configured — Redis skipped. " +
            "Set REDIS_URL_1, REDIS_URL_2, REDIS_URL_3, and/or REDIS_LOCAL_URL when ready."
    );
}

// ============================================================
// MUTABLE ACTIVE-CLIENT STATE
// (ES-module live bindings — importing modules always see the
//  current value of 'redisClient' on every access)
// ============================================================

/** @type {import("ioredis").Redis | null} */
export let redisClient = null;

let _activeLabel = "none";
let _activeUrl   = null;
let _shutdownInProgress = false;

// ============================================================
// FAILOVER ENGINE — recursive cursor
// ============================================================

/**
 * Tries to connect to REDIS_NODES[index].
 * On a genuine (non-race-condition) error, or on an unexpected
 * disconnect after "ready", disconnects the failing client and
 * immediately recurses to index + 1.
 *
 * @param {number} index
 */
function tryNode(index) {
    if (index >= REDIS_NODES.length) {
        console.error("[REDIS] FATAL: All Redis nodes exhausted — no connection available.");
        return;
    }

    const { label, url } = REDIS_NODES[index];
    console.log(`[REDIS] Trying ${label}...`);

    const isTls = url.startsWith("rediss://");

    const client = new Redis(url, {
        enableOfflineQueue:   false,           // prevent RAM spikes
        connectTimeout:       CONNECT_TIMEOUT, // 5 s for fast node switching
        commandTimeout:       3000,            // 3 s max per command — prevents hung await on slow/partitioned Upstash
        enableReadyCheck:     false,           // serverless / Upstash friendly
        maxRetriesPerRequest: 1,
        // retryStrategy = null  →  single attempt only; failover is managed here
        retryStrategy: () => null,
        tls: isTls
            ? { rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== "false" }
            : undefined,
        family: isTls ? 0 : 4,
    });

    clientToNodeIndex.set(client, index);

    let everReady = false;

    client.on("ready", () => {
        // A late "ready" can arrive after operational/connection failover already
        // advanced the waterfall — never resurrect a disconnected / failed client.
        if (client[REDIS_FAILOVER_DONE]) return;
        everReady    = true;
        redisClient  = client;
        _activeLabel = label;
        _activeUrl   = url;

        const isLocal = /local/i.test(label);
        const tag     = isLocal ? "LOCAL REDIS (127.0.0.1)" : label;
        console.log(`✅ [REDIS] Connected successfully to: ${tag}`);
    });

    client.on("error", (err) => {
        // Ignore startup race conditions (TLS handshake / offline-queue timing)
        // that fire before the connection ever reached "ready".
        if (!everReady && RACE_CONDITION_RE.test(err.message)) {
            return;
        }
        forceFailoverForClient(client, err.message);
    });

    client.on("end", () => {
        if (_shutdownInProgress) return;
        // Only failover if this node was previously healthy (reached "ready")
        // to avoid triggering on a normal pre-connect close.
        if (everReady) {
            forceFailoverForClient(client, "connection ended unexpectedly");
        }
    });
}

// Start the failover chain at index 0 (skip when no nodes — degraded mode)
if (REDIS_NODES.length > 0) {
    tryNode(0);
}

// ============================================================
// COMMAND PROXY — shared client surface (default + getRedisClient + aliases)
// ============================================================

/**
 * Transparent proxy: reads route to the active ioredis instance; Redis commands
 * are wrapped so ReplyError / quota / OOM failures fail over and retry on the next node.
 */
const redisInterfaceProxy = new Proxy({}, {
    get(_, prop) {
        const key = String(prop);
        const c     = redisClient;

        if (c) {
            if (RAW_PROXY_METHODS.has(key)) {
                const val = c[prop];
                return typeof val === "function" ? val.bind(c) : val;
            }
            const val = c[prop];
            if (typeof val !== "function") return val;
            return function wrappedWithFailover(...args) {
                return runWithOperationalFailover(key, args);
            };
        }

        if (REDIS_NODES.length === 0) return undefined;
        if (RAW_PROXY_METHODS.has(key)) return undefined;
        if (typeof Redis.prototype[key] === "function") {
            return function wrappedWhileConnecting(...args) {
                return runWithOperationalFailover(key, args);
            };
        }
        return undefined;
    },
    set(_, prop, value) {
        if (redisClient) redisClient[prop] = value;
        return true;
    },
});

/** @type {typeof redisInterfaceProxy} */
export { redisInterfaceProxy as localRedis };
/** @type {typeof redisInterfaceProxy} */
export { redisInterfaceProxy as cloudRedis };

/** Same command-level operational failover as default export; tier arg ignored (single shared pool). */
export const getRedisClient = (_tier) =>
    REDIS_NODES.length === 0 ? null : redisInterfaceProxy;

export default redisInterfaceProxy;

// ============================================================
// TITAN CACHE HELPERS (session + rate limit — Upstash/local aware)
// ============================================================

export const TitanCache = {
    async get(prefix, key) {
        if (!isRedisReady()) return null;
        try {
            const val = await redisInterfaceProxy.get(`${prefix}${key}`);
            return val ? JSON.parse(val) : null;
        } catch {
            return null;
        }
    },

    async set(prefix, key, value, ttlSec = REDIS_CONFIG.TTL.DEFAULT) {
        if (!isRedisReady()) return;
        try {
            await redisInterfaceProxy.setex(`${prefix}${key}`, ttlSec, JSON.stringify(value));
        } catch {
            /* silent */
        }
    },

    async del(prefix, key) {
        if (!isRedisReady()) return;
        try {
            await redisInterfaceProxy.del(`${prefix}${key}`);
        } catch {
            /* silent */
        }
    },

    async setSession(userId, token, meta = {}) {
        await TitanCache.set(
            REDIS_CONFIG.PREFIXES.AUTH,
            `session:${userId}`,
            { token, ...meta, ts: Date.now() },
            REDIS_CONFIG.TTL.LONG,
        );
    },

    async checkRateLimit(key, max, windowSec) {
        if (!isRedisReady()) return true;
        const rlKey = `${REDIS_CONFIG.PREFIXES.RATE_LIMIT}${key}`;
        try {
            const count = await redisInterfaceProxy.incr(rlKey);
            if (count === 1) {
                await redisInterfaceProxy.expire(rlKey, windowSec);
            }
            return count <= max;
        } catch {
            return true;
        }
    },

    async blacklistToken(token) {
        if (!isRedisReady() || !token) return;
        const hash = Buffer.from(String(token).slice(-32)).toString("base64url");
        try {
            await redisInterfaceProxy.setex(
                `${REDIS_CONFIG.PREFIXES.AUTH}bl:${hash}`,
                REDIS_CONFIG.TTL.MEDIUM,
                "1",
            );
        } catch {
            /* silent */
        }
    },
};

// ============================================================
// PUBLIC HEALTH API
// ============================================================

/** Returns true when the active node is fully connected and ready. */
export const isRedisReady = () => redisClient?.status === "ready";

/** Returns the label of the currently active Redis node. */
export const getActiveLabel = () => _activeLabel;

/** Full diagnostics object for health-check endpoints / admin dashboards. */
export const getRedisDiagnostics = () => ({
    activeNode: _activeLabel,
    activeUrl:  _activeUrl ? _activeUrl.replace(/:\/\/[^@]+@/, "://<redacted>@") : null,
    status:     redisClient?.status ?? "offline",
    nodes:      REDIS_NODES.map((n, i) => ({
        index: i + 1,
        label: n.label,
        url:   n.url.replace(/:\/\/[^@]+@/, "://<redacted>@"),
    })),
});

// ============================================================
// CIRCUIT BREAKER (lightweight stub for cacheConfig.js)
// ============================================================

export const CircuitBreaker = {
    _failures: 0,
    _state: "CLOSED",

    recordFailure() {
        this._failures++;
        if (this._failures >= 5) this._state = "OPEN";
    },

    recordSuccess() {
        this._failures = 0;
        this._state = "CLOSED";
    },

    get failures() { return this._failures; },
    get state()    { return this._state; },
};

// ============================================================
// REDIS EVENTS (EventEmitter for cache / subscriber hooks)
// ============================================================

export const RedisEvents = new EventEmitter();
RedisEvents.setMaxListeners(30);

// ============================================================
// BACKWARD-COMPAT
// ============================================================

/** @returns {import("ioredis").Redis | null} */
export const getRedis       = () => redisClient;
export const isCloudDown    = () => redisClient === null || redisClient.status !== "ready";

export const isCloudRedisReady = () => redisClient?.status === "ready";
export const isLocalRedisReady = () => redisClient?.status === "ready";

// ============================================================
// BULLMQ CONNECTION FACTORY
// ============================================================

/**
 * Creates a dedicated ioredis connection for BullMQ Queues / Workers.
 *
 * BullMQ requires:
 *   • enableOfflineQueue : true  (buffers INFO/HELLO until connected)
 *   • maxRetriesPerRequest: null (must not be 0 or 1)
 *
 * Routes to the active node's URL; falls back to the first configured
 * node when no active connection exists yet.
 */
export const createBullMQConnection = () => {
    // BullMQ workers block on BZPOPMIN — commandTimeout breaks job pickup (constant "Command timed out").
    const localUrl = String(process.env.REDIS_LOCAL_URL || "").trim();
    const url = localUrl || _activeUrl || REDIS_NODES[0]?.url;
    if (!url) {
        console.warn("[REDIS] createBullMQConnection: no Redis configured (degraded mode)");
        return null;
    }
    const isTls = url.startsWith("rediss://");

    return new Redis(url, {
        enableOfflineQueue:   true,
        enableReadyCheck:     false,
        maxRetriesPerRequest: null,
        connectTimeout:       CONNECT_TIMEOUT,
        family:               isTls ? 0 : 4,
        tls: isTls
            ? { rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== "false" }
            : undefined,
        retryStrategy(times) {
            if (_shutdownInProgress) return null;
            if (times > 20) return null;
            return Math.min(times * 500, 5000);
        },
    });
};

// ============================================================
// PUB/SUB SUBSCRIBER FACTORY
// ============================================================

/**
 * Creates a dedicated ioredis subscriber connection.
 * A subscribed client cannot run regular commands — it must be
 * a separate connection from the shared redisClient.
 *
 * Uses the active node's URL (or first available).
 *
 * @param {object} [overrideOptions]
 * @returns {import("ioredis").Redis}
 */
export const createLocalSubscriber = (overrideOptions = {}) => {
    const url = _activeUrl || REDIS_NODES[0]?.url;
    if (!url) {
        console.warn("[REDIS] createLocalSubscriber: no Redis configured (degraded mode)");
        return null;
    }
    const isTls = url.startsWith("rediss://");

    return new Redis(url, {
        enableOfflineQueue:   false,
        enableReadyCheck:     false,
        maxRetriesPerRequest: 1,
        connectTimeout:       CONNECT_TIMEOUT,
        commandTimeout:       3000,
        family:               isTls ? 0 : 4,
        tls: isTls
            ? { rejectUnauthorized: process.env.REDIS_TLS_REJECT_UNAUTHORIZED !== "false" }
            : undefined,
        retryStrategy(times) {
            if (times > 15) return null;
            return Math.min(times * 200, 5000);
        },
        ...overrideOptions,
    });
};

// ============================================================
// GRACEFUL SHUTDOWN
// ============================================================

const shutdown = async () => {
    if (_shutdownInProgress) return;
    _shutdownInProgress = true;
    console.log("[REDIS] Graceful shutdown initiated...");

    if (redisClient?.status === "ready") {
        await redisClient.quit().catch(() => {});
    }
    try { redisClient?.disconnect(); } catch (_) {}

    console.log("[REDIS] Shutdown complete.");
};

process.on("SIGTERM", shutdown);
process.on("SIGINT",  shutdown);
