/**
 * ====================================================================
 * WATERFALL CACHE — single source of truth (20k spike / ~1ms hot path)
 * ====================================================================
 * L0  nginx SSD proxy_cache     ~1–5 ms   (HIT — no Node)
 * L1  superCache process Map    ~0.5–2 ms
 * L2  Redis sc:g:* + config      ~3–8 ms
 * L3  Mongo / handlers          50–800 ms (cold only; warm before spike)
 *
 * Only list endpoints that are truly public (no JWT) OR explicitly per-user.
 * Never use scope:"global" on auth-only list routes (banks/exams) — data leak.
 * ====================================================================
 */

/** Paths warmed before a spike (app cold-start + home tab). */
export const SPIKE_PUBLIC_PATHS = [
    "/api/v1/system/bootstrap",
    "/api/v1/ads/settings",
    "/api/v1/feed",
    "/api/v1/tutorials",
    "/api/v1/kbc/daily-bank",
    "/health?quick=1",
];

/** Node superCache — injected immediately after CORS (before helmet/rate-limit). */
export const NODE_SUPER_CACHE_PATHS = [
    // ── Public spike (global L1+L2 + nginx L0) ─────────────────────────────
    {
        path: "/api/v1/ads/settings",
        ttl: 120,
        scope: "global",
        cacheControl: "public, max-age=30, s-maxage=120, stale-while-revalidate=60",
        onlyRoot: false,
    },
    {
        path: "/api/ads/settings",
        ttl: 120,
        scope: "global",
        cacheControl: "public, max-age=30, s-maxage=120, stale-while-revalidate=60",
        onlyRoot: false,
    },
    {
        path: "/api/v1/system/bootstrap",
        ttl: 180,
        scope: "global",
        cacheControl: "public, max-age=30, s-maxage=180, stale-while-revalidate=90",
        onlyRoot: false,
    },
    {
        path: "/api/system/bootstrap",
        ttl: 180,
        scope: "global",
        cacheControl: "public, max-age=30, s-maxage=180, stale-while-revalidate=90",
        onlyRoot: false,
    },
    {
        path: "/api/v1/feed",
        ttl: 120,
        scope: "global",
        cacheControl: "public, max-age=30, s-maxage=120, stale-while-revalidate=60",
        onlyRoot: true,
    },
    {
        path: "/api/feed",
        ttl: 120,
        scope: "global",
        cacheControl: "public, max-age=30, s-maxage=120, stale-while-revalidate=60",
        onlyRoot: true,
    },
    {
        path: "/api/v1/tutorials",
        ttl: 300,
        scope: "global",
        cacheControl: "public, max-age=60, s-maxage=300, stale-while-revalidate=180",
        onlyRoot: true,
    },
    {
        path: "/api/tutorials",
        ttl: 300,
        scope: "global",
        cacheControl: "public, max-age=60, s-maxage=300, stale-while-revalidate=180",
        onlyRoot: true,
    },
    {
        path: "/api/v1/kbc/daily-bank",
        ttl: 300,
        scope: "global",
        cacheControl: "public, max-age=60, s-maxage=300, stale-while-revalidate=180",
        onlyRoot: false,
    },
    {
        path: "/api/kbc/daily-bank",
        ttl: 300,
        scope: "global",
        cacheControl: "public, max-age=60, s-maxage=300, stale-while-revalidate=180",
        onlyRoot: false,
    },
    {
        path: "/api/v1/study-journey/config",
        ttl: 120,
        scope: "global",
        cacheControl: "public, max-age=60, s-maxage=120, stale-while-revalidate=90",
        onlyRoot: false,
    },
    {
        path: "/api/study-journey/config",
        ttl: 120,
        scope: "global",
        cacheControl: "public, max-age=60, s-maxage=120, stale-while-revalidate=90",
        onlyRoot: false,
    },
    {
        path: "/api/v1/kbc/daily-rank/leaderboard",
        ttl: 30,
        scope: "global",
        cacheControl: "public, max-age=15, s-maxage=30, stale-while-revalidate=30",
        onlyRoot: false,
    },
    {
        path: "/api/v1/billing/offers",
        ttl: 30,
        scope: "global",
        cacheControl: "public, max-age=15, s-maxage=30, stale-while-revalidate=30",
        onlyRoot: false,
    },
    {
        path: "/api/billing/offers",
        ttl: 30,
        scope: "global",
        cacheControl: "public, max-age=15, s-maxage=30, stale-while-revalidate=30",
        onlyRoot: false,
    },
    {
        path: "/api/kbc/daily-rank/leaderboard",
        ttl: 30,
        scope: "global",
        cacheControl: "public, max-age=15, s-maxage=30, stale-while-revalidate=30",
        onlyRoot: false,
    },

    // ── Non-ad subpaths only (settings/promotion excluded — admin freshness) ─
    {
        path: "/api/v1/ads",
        ttl: 120,
        scope: "global",
        cacheControl: "public, max-age=30, s-maxage=120, stale-while-revalidate=120",
        skipCache: (req) => {
            const p = String(req.originalUrl || "").split("?")[0];
            return /\/ads\/settings\/?$/i.test(p) || /\/ads\/promotion/i.test(p);
        },
    },
    {
        path: "/api/ads",
        ttl: 120,
        scope: "global",
        cacheControl: "public, max-age=30, s-maxage=120, stale-while-revalidate=120",
        skipCache: (req) => {
            const p = String(req.originalUrl || "").split("?")[0];
            return /\/ads\/settings\/?$/i.test(p) || /\/ads\/promotion/i.test(p);
        },
    },

    // ── Public Teacher Studio config (L0/L1/L2 ~1ms) ─────────────────────────
    {
        path: "/api/v1/creators/auth/config",
        ttl: 300,
        scope: "global",
        cacheControl: "public, max-age=120, s-maxage=300, stale-while-revalidate=120",
        onlyRoot: false,
    },
    {
        path: "/api/creators/auth/config",
        ttl: 300,
        scope: "global",
        cacheControl: "public, max-age=120, s-maxage=300, stale-while-revalidate=120",
        onlyRoot: false,
    },

    // ── Per-user hot polls (L2 + short L1; nginx bypasses when Authorization set) ─
    { path: "/api/v1/creators/app/discover", ttl: 20, scope: "user", cacheControl: "private, max-age=10, stale-while-revalidate=30" },
    { path: "/api/creators/app/discover", ttl: 20, scope: "user", cacheControl: "private, max-age=10, stale-while-revalidate=30" },
    { path: "/api/v1/auth/verify-session", ttl: 45, scope: "user", cacheControl: "private, max-age=20, stale-while-revalidate=60" },
    { path: "/api/auth/verify-session", ttl: 45, scope: "user", cacheControl: "private, max-age=20, stale-while-revalidate=60" },
    { path: "/api/v1/social/notifications/count", ttl: 30, scope: "user", cacheControl: "private, max-age=15, stale-while-revalidate=45" },
    { path: "/api/social/notifications/count", ttl: 30, scope: "user", cacheControl: "private, max-age=15, stale-while-revalidate=45" },
    { path: "/api/v1/wallet/status", ttl: 45, scope: "user", cacheControl: "private, max-age=20, stale-while-revalidate=60" },
    { path: "/api/wallet/status", ttl: 45, scope: "user", cacheControl: "private, max-age=20, stale-while-revalidate=60" },
    { path: "/api/v1/kbc/daily-rank/status", ttl: 20, scope: "user", cacheControl: "private, max-age=10, stale-while-revalidate=30" },
    { path: "/api/kbc/daily-rank/status", ttl: 20, scope: "user", cacheControl: "private, max-age=10, stale-while-revalidate=30" },
];

/** Target latency ms for bench script (informational). */
export const WATERFALL_LATENCY_TARGETS = {
    nginxHit: 5,
    nodeL1: 3,
    redisL2: 10,
};
