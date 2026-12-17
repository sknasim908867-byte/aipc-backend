/**
 * ============================================================
 * ⚡ SUPER CACHE — L1 Memory + L2 Redis (3-tier read path)
 * ============================================================
 *
 * Tier   Storage        Latency     Best for
 * ─────────────────────────────────────────────
 * L1     Process Map    < 0.5 ms    Global/shared data (banks, exams)
 * L2     Redis          3–10 ms     Per-user data (session, wallet)
 * L3     DB / R2        50–800 ms   Cold miss (populates L1+L2)
 *
 * User-scoped routes (verify-session, wallet) also use L1 for sub-ms hot hits.
 *
 * Usage (inject BEFORE route in server.js):
 *   app.use('/api/v1/banks',                 cache(300));          // 5-min, global
 *   app.use('/api/v1/auth/verify-session',   cache(15, 'user'));   // 15-s, per-user
 *
 * Rules:
 *  • Only GET requests are cached (POST/PUT/DELETE pass through instantly).
 *  • Only success responses (2xx, success:true) are stored.
 *  • X-Cache: L1 | L2 | MISS header added to every response.
 *  • Zero changes required to existing route handlers.
 * ============================================================
 */

import redis, { createLocalSubscriber } from "../config/redis.js";

/** Tell every PM2 / cluster worker to drop matching L1 keys (L1 is not shared across processes). */
const SUPER_CACHE_L1_PUB_CHANNEL = "aipc:supercache:l1:bust";

// ─── L1: Process-level Map (ultra-fast, evicted on restart) ─────────────────
const L1 = new Map();       // key → { body: Buffer, exp: ms-timestamp }
// Higher cap for shared banks/exams keys; bounded for ~1GB VPS (~2–8 MB worst case).
// L1 cap — spike keys only (~2–12 MB on 1GB VPS)
const L1_MAX = 1200;
const L1_USER_TTL_CAP_MS = 20_000; // per-user L1 never exceeds 20s (fresh wallet/session)

// Sweep expired L1 entries every 30 seconds (non-blocking)
setInterval(() => {
    const now = Date.now();
    for (const [k, v] of L1) if (v.exp <= now) L1.delete(k);
}, 30_000).unref();

// Evict oldest 25% when cap is reached (simple FIFO)
const l1Evict = () => {
    const target = Math.ceil(L1_MAX * 0.25);
    let n = 0;
    for (const k of L1.keys()) {
        L1.delete(k);
        if (++n >= target) break;
    }
};

// ─── L1 helpers ──────────────────────────────────────────────────────────────
const fromL1 = (key) => {
    const e = L1.get(key);
    if (!e) return null;
    if (e.exp <= Date.now()) { L1.delete(key); return null; }
    return e.body;
};

const toL1 = (key, serialized, ttlMs) => {
    if (L1.size >= L1_MAX) l1Evict();
    L1.set(key, { body: serialized, exp: Date.now() + ttlMs });
};

// ─── L2: Redis helpers (fail-silent) ─────────────────────────────────────────
const isRedisLive = () =>
    redis && redis.status === "ready";

const fromL2 = async (key) => {
    if (!isRedisLive()) return null;
    try {
        return await redis.get(key);    // returns string or null
    } catch { return null; }
};

const toL2 = (key, serialized, ttlSec) => {
    if (!isRedisLive()) return;
    redis.setex(key, ttlSec, serialized).catch(() => {});
};

// ─── Cache key builder ────────────────────────────────────────────────────────
// Global:   sc:g:/api/v1/banks/all
// Per-user: sc:u:/api/v1/auth/verify-session:AbCd1234...xYz (last 20 chars of JWT)
const buildKey = (req, scope) => {
    const urlPath = String(req.originalUrl || req.url || "").split("?")[0];
    const base = `sc:${scope === "user" ? "u" : "g"}:${urlPath}`;
    if (scope !== "user") return base;
    const token = req.headers.authorization || "";
    return `${base}:${token.slice(-20) || "anon"}`;
};

// ─── Main factory ─────────────────────────────────────────────────────────────
/**
 * @param {number}           ttl   - Cache TTL in seconds
 * @param {'global'|'user'}  scope - 'global' = L1+L2 (same response for everyone)
 *                                   'user'   = L2 only  (per-user response)
 */
export const cache = (ttl, scope = "global") => async (req, res, next) => {
    // Only cache GET — pass everything else straight through
    if (req.method !== "GET") return next();

    const key   = buildKey(req, scope);
    const ttlMs = ttl * 1000;

    // ── Tier 1: L1 Map check (global + per-user hot paths) ───────────────────
    if (scope === "global" || scope === "user") {
        const hit = fromL1(key);
        if (hit) {
            res.setHeader("X-Cache", "L1");
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            return res.send(hit);
        }
    }

    // ── Tier 2: L2 Redis check ────────────────────────────────────────────────
    const l2Hit = await fromL2(key);
    if (l2Hit) {
        const l1TtlMs = scope === "user"
            ? Math.min(ttlMs * 0.9, L1_USER_TTL_CAP_MS)
            : ttlMs * 0.9;
        toL1(key, l2Hit, l1TtlMs);
        res.setHeader("X-Cache", "L2");
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        return res.send(l2Hit);
    }

    // ── Tier 3: Cache miss — let route handler run, intercept response ────────
    const origJson = res.json.bind(res);
    let _stored = false;

    res.json = function (body) {
        // Store only on 2xx success, once
        if (!_stored && res.statusCode >= 200 && res.statusCode < 300) {
            // Reject error-shaped payloads
            if (body && body.success !== false) {
                _stored = true;
                const serialized = JSON.stringify(body);
                const l1TtlMs = scope === "user"
                    ? Math.min(ttlMs, L1_USER_TTL_CAP_MS)
                    : ttlMs;
                toL1(key, serialized, l1TtlMs);
                toL2(key, serialized, ttl);
            }
        }
        res.setHeader("X-Cache", "MISS");
        return origJson(body);
    };

    next();
};

/**
 * Strip L1 entries on this worker only.
 * Redis L2 bust + cross-worker fan-out handled in invalidate().
 */
const clearLocalL1Pattern = (pattern) => {
    for (const k of L1.keys()) {
        if (k.includes(pattern)) L1.delete(k);
    }
};

let _subscriberReady = false;
let _subscriberInitPromise = null;

/**
 * One dedicated Redis subscriber per process; receives bust messages from invalidate().
 */
async function ensureCrossWorkerL1Subscriber() {
    if (process.env.SUPERCACHE_DISABLE_L1_FANOUT === "1") return;
    if (_subscriberReady) return;
    if (_subscriberInitPromise) return _subscriberInitPromise;

    _subscriberInitPromise = (async () => {
        try {
            const sub = createLocalSubscriber({ connectionName: "supercache-l1-invalid" });
            if (!sub) return;
            sub.on("message", (channel, payload) => {
                if (channel !== SUPER_CACHE_L1_PUB_CHANNEL) return;
                try {
                    const { p } = JSON.parse(payload);
                    if (typeof p === "string" && p) clearLocalL1Pattern(p);
                } catch (_) { /* silent */ }
            });
            sub.on("error", (err) =>
                console.warn(
                    "[SUPER CACHE] L1 subscriber error:",
                    err?.message || err,
                ),
            );
            await sub.subscribe(SUPER_CACHE_L1_PUB_CHANNEL);
            _subscriberReady = true;
            console.log("⚡ [SUPER CACHE] L1 invalidate fan-out (Redis Pub/Sub ready)");
        } catch (e) {
            console.warn("[SUPER CACHE] L1 fan-out subscriber init failed:", e?.message || e);
        }
    })().finally(() => {
        _subscriberInitPromise = null;
    });

    return _subscriberInitPromise;
}

// ─── Manual invalidation helper (exported for write routes) ──────────────────
/**
 * Bust all cache entries whose key contains `pattern`.
 * Call after mutations (e.g., after a bank is updated).
 *
 * Example:  await invalidate('/banks');
 *
 * Uses Redis DEL + Pub/Sub so every Node worker drops its L1 — required under PM2 `instances > 1`.
 */
export const invalidate = async (pattern) => {
    clearLocalL1Pattern(pattern);

    await ensureCrossWorkerL1Subscriber();

    if (!isRedisLive()) return;
    try {
        let cursor = "0";
        do {
            const [next, keys] = await redis.scan(cursor, "MATCH", `sc:*${pattern}*`, "COUNT", 128);
            cursor = next;
            if (keys.length) await redis.del(...keys);
        } while (cursor !== "0");

        await redis.publish(
            SUPER_CACHE_L1_PUB_CHANNEL,
            JSON.stringify({ p: pattern }),
        );
    } catch {}
};
