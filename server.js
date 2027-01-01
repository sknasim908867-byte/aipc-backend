/**
 * ========================================================================================================
 * _______ _____ _______                   _             _           _____    ______ ______             ________ _____
 * |__   __|_   _|__   __|/\         | \ | |       / ____| |  ____|  ____|            |  ____|  __ \
 * | |    | |    | |  /  \        |  \| |       | (___   | |__    | |__ ______| |__  | |__) |
 * | |    | |    | | / /\ \       | . ` |        \___ \  |  __| |  __|______|  __| |  _  /
 * | |   _| |_   | |/ ____ \      | |\  |        ____) | | |____| |            | |____| | \ \
 * |_|  |_____|  |_/_/    \_\ |_| \_|       |_____/  |______|_|            |______|_|  \_\
 *
 * ========================================================================================================
 * 🛡️ AIPC BACKEND SERVER - TITAN NUCLEAR EDITION (v5000.STABLE_FINAL_PATCHED)
 * ========================================================================================================
 * * 👤 Author              : Nasim Bhay
 * * 🎯 Hardware            : 1GB RAM / 1 vCPU (Oracle Cloud Free Tier Optimized)
 * * 🚦 Capacity            : Many registered users; hot reads served from L1/L2 cache. One small VPS cannot hold 50k *concurrent* interactive users — scale horizontally when you outgrow CPU/RAM.
 * * 🏛️ Architecture        : Monolithic Async Event-Driven Architecture
 * * 🔧 Optimization        : Gzip, Aggressive GC, Connection Pooling, Buffer Logging
 * * 🐛 FIXED               : REMOVED 'hpp' & 'xss-clean'; Express 5–safe mongo sanitize (no req.query =).
 * * 🛡️ SECURITY            : Custom In-Place Sanitizer (Non-Destructive).
 * ========================================================================================================
 */

// ========================================================================================================
// 📦 PHASE 1: BOOTSTRAP & DEPENDENCY INJECTION
// ========================================================================================================

// 1.1 Environment Loading (CRITICAL: Must be first)
// Uses dotenv/config (process.cwd()-based) as primary loader.
// A second absolute-path load runs inside hybridDb.js → loadConfig() as safety net.
import 'dotenv/config';

// 1.2 Core Node Modules
import fs from "fs-extra";
import path from "path";
import { fileURLToPath } from 'url';
import {
    performance,
    monitorEventLoopDelay
} from 'perf_hooks';
import v8 from 'v8'; // For deep memory inspection
import crypto from 'crypto';
import http from 'http';
import os from 'os';
import { constants as zlibConstants } from 'zlib';
import { execSync } from 'child_process';

// 1.3 Third-Party Frameworks
import express from "express";
import cookieParser from "cookie-parser";
// EMERGENCY: global mongo-sanitize middleware disabled (see PHASE 9).
// import * as mongoSanitizeModule from "express-mongo-sanitize";
import cors from "cors";
import helmet from "helmet";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import net from "net"; 
import compression from "compression"; // 🔥 PERFORMANCE BOOSTER
import { mountWaterfallCache } from "./middleware/waterfallCacheMount.js";
import exploitDropMiddleware, { matchesExploitProbe, shouldSilence404Log } from "./middleware/exploitProbe.js";

// ❌ REMOVED CRASHING LIBS: hpp, xss-clean are GONE.

// ⚡ 1.4 HYBRID CACHE & DB IMPORT
import HybridCache from "./config/cacheConfig.js"; 
import './config/firebase.js'; // 🔥 Initialize Firebase Admin on Boot
import TitanDB, { SystemDiagnostics } from "./services/hybridDb.js"; // 🔥 HYBRID DB ENGINE
// TitanDB.shutdown() stops the WorkerService polling interval for clean PM2 exit
import redisClient, { createLocalSubscriber, REDIS_CONFIG } from "./config/redis.js"; // 🔑 Redis for rate limiting + Socket adapter

// ========================================================================================================
// 🔍 PHASE 2: PRE-FLIGHT DIAGNOSTICS & CONFIGURATION
// ========================================================================================================

// 🔧 FIX: __dirname definition for ES Modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 🛡️ Hard fail if critical secrets are missing or match known insecure defaults (audit / dev leaks).
const INSECURE_SECRET_VALUES = new Set(
    [
        '',
        'default',
        'secret',
        'changeme',
        'titan_super_secret_key_v1_mega',
        'titan_refresh_super_secret',
        'titan_secret_key_prod',
    ].map((s) => String(s).trim().toLowerCase())
);

const assertStrongSecret = (name, value) => {
    const v = value == null ? '' : String(value).trim();
    if (!v || INSECURE_SECRET_VALUES.has(v.toLowerCase())) {
        console.error(
            `\n❌ [FATAL] ${name} is missing or uses an insecure default. Set a strong unique secret in the environment.\n`
        );
        process.exit(1);
    }
};

['MONGO_URI', 'JWT_SECRET', 'REFRESH_SECRET'].forEach((key) => {
    if (key === 'MONGO_URI') {
        if (!process.env.MONGO_URI || !String(process.env.MONGO_URI).trim()) {
            console.error('\n❌ [FATAL] MONGO_URI is required.\n');
            process.exit(1);
        }
        return;
    }
    assertStrongSecret(key, process.env[key]);
});

// 2.2 System Constants
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const PRIMARY_PORT = Number(process.env.PORT) || 5000;
const FALLBACK_PORT =
    Number(process.env.PORT_FALLBACK) || 5004;
let ACTIVE_PORT = PRIMARY_PORT;
const ADMIN_SECRET = process.env.ADMIN_SECRET || "titan_admin_override";

// ⚠️ MEMORY TUNING FOR 1GB RAM SERVER
// OS takes ~200MB. Node overhead ~50MB. Safe Heap Limit = 750MB.
const MEMORY_LIMIT_MB = 750; 

// 2.3 Directory Scaffolding
const logDirectory = path.join(__dirname, 'logs');
const uploadDir = path.join(__dirname, "uploads");
const tempDir = path.join(__dirname, "temp");

try {
    fs.ensureDirSync(logDirectory);
    fs.ensureDirSync(uploadDir); // ✅ Ensures 'uploads' folder exists for Multer
    fs.ensureDirSync(tempDir);
} catch (e) {
    console.error("❌ [FS ERROR] Failed to create system directories:", e.message);
    process.exit(1);
}

// 2.4 Stream Initialization (Singletons)
const accessLogStream = fs.createWriteStream(path.join(logDirectory, 'access.log'), { flags: 'a' });
const errorLogStream = fs.createWriteStream(path.join(logDirectory, 'error.log'), { flags: 'a' });

// ========================================================================================================
// 📊 PHASE 3: GLOBAL STATE & TELEMETRY
// ========================================================================================================

global.SERVER_HEALTH = {
    status: 'BOOTING',        // BOOTING -> ONLINE -> OVERLOAD -> SHUTTING_DOWN
    dbConnection: false,
    redisConnection: false,   // Will be updated by HybridCache
    errorRate: 0,             // Errors per second rolling window
    droppedLogs: 0,           // Logs dropped due to backpressure
    activeRequests: 0,        // Current concurrency count
    uptimeStart: Date.now(),
    memoryUsage: 0,           // Last recorded heap usage in MB
    cachedLag: 0,             // Event Loop Lag (ms, p99)
    cpuUsage: 0,              // CPU utilisation % (0-100) averaged over watchdog interval
    totalRequests: 0,
    gcCount: 0,
    uncaughtExceptions: 0
};

// CPU measurement baseline — updated each watchdog tick
let _lastCpuUsage = process.cpuUsage();
let _lastCpuTime  = Date.now();

// ========================================================================================================
// 🧠 PHASE 4: INTELLIGENT LOGGING SYSTEM (Memory Safe)
// ========================================================================================================

let logBuffer = "";
let bufferSize = 0;
const MAX_BUFFER_BYTES = 256 * 1024; // ⬇️ Reduced buffer size for 1GB RAM
const FLUSH_INTERVAL = 5000; // ⬆️ Increased flush interval to save CPU

const flushLogs = () => {
    // 1. Flush Main Buffer
    if (bufferSize > 0 && accessLogStream.writable) {
        accessLogStream.write(logBuffer);
        logBuffer = "";
        bufferSize = 0;
    }

    // 2. Summarize dropped errors
    if (global.SERVER_HEALTH.errorRate > 100) {
        const warning = `[${new Date().toISOString()}] [WARN] [HIGH_LOAD] Suppressed ${global.SERVER_HEALTH.errorRate} errors to prevent disk flood.\n`;
        if (errorLogStream.writable) errorLogStream.write(warning);
    }

    // 3. Reset Error Rate Counter
    global.SERVER_HEALTH.errorRate = 0;
    global.SERVER_HEALTH.droppedLogs = 0;
};

const logInterval = setInterval(flushLogs, FLUSH_INTERVAL);
logInterval.unref();

/** Single-flight guard so nested throws during logging do not recurse. */
let uncaughtExceptionInFlight = false;
process.on("uncaughtException", (err) => {
    if (uncaughtExceptionInFlight) return;
    uncaughtExceptionInFlight = true;
    global.SERVER_HEALTH.uncaughtExceptions++;
    global.SERVER_HEALTH.status = "OVERLOAD";
    console.error("💥 UNCAUGHT EXCEPTION (process stays up for load shedding):", err);
    try {
        if (errorLogStream?.writable) {
            errorLogStream.write(`UNCAUGHT: ${err?.stack || String(err)}\n`);
        }
        flushLogs();
    } catch (_) {
        /* avoid secondary throw */
    }
    // On a 1GB VPS, exiting on every stray throw amplifies outages under concurrency; restart via PM2 if needed.
    setTimeout(() => {
        uncaughtExceptionInFlight = false;
    }, 250);
});

process.on("unhandledRejection", (reason) => {
    global.SERVER_HEALTH.errorRate++;
    console.error("💥 UNHANDLED REJECTION:", reason);
    try {
        if (errorLogStream?.writable) {
            errorLogStream.write(`UNHANDLED_REJECTION: ${reason}\n`);
        }
    } catch (_) {
        /* ignore */
    }
});

// 🛡️ HELPER: Get Real IP (Priority: Cloudflare > Nginx > Socket)
const getRealIp = (req) => {
    const hdr = (name) => {
        const v = req.headers[name];
        if (v == null) return '';
        return Array.isArray(v) ? String(v[0]) : String(v);
    };
    const cfIp = hdr('cf-connecting-ip');
    const realIp = hdr('x-real-ip');
    const forwarded = hdr('x-forwarded-for');

    // 1. Cloudflare is the source of truth if present
    if (cfIp) return cfIp.trim();

    // 2. Nginx Real IP (set by set_real_ip_from)
    if (realIp) return realIp.trim();

    // 3. Forwarded Chain (Take the first/leftmost IP)
    if (forwarded) {
        const ips = forwarded.split(',').map((ip) => ip.trim());
        return ips[0];
    }

    // 4. Fallback to direct connection
    return req.ip || req.connection?.remoteAddress || '0.0.0.0';
};

/** Access-safe logging: method, originalUrl, IP, timing only — never reads or assigns req.query (Express 5). */
const safeLog = (req, res, type = 'INFO', error = null) => {
    
    // 🕵️‍♂️ DEBUG MODE: Force print errors to console
    if (type === 'ERROR' || type === 'FATAL') {
        global.SERVER_HEALTH.errorRate++;
    }

    // Drop INFO logs in production to save Disk I/O
    if (IS_PRODUCTION && type !== 'ERROR' && type !== 'FATAL') return;

    // Load Shedding for logs
    if (bufferSize > MAX_BUFFER_BYTES && type !== 'ERROR' && type !== 'FATAL') {
        global.SERVER_HEALTH.droppedLogs++;
        return;
    }

    const duration = (performance.now() - (req.startTime || performance.now())).toFixed(2);
    const timeISO = new Date().toISOString();
    const userIp = getRealIp(req);

    const logLine = `[${timeISO}] [${type}] ${req.method} ${req.originalUrl} | Status: ${res.statusCode} | IP: ${userIp} | Time: ${duration}ms ${error ? `| ERR: ${error.message}` : ''}\n`;

    if (type === 'ERROR' || type === 'FATAL') {
        if (errorLogStream.writable) errorLogStream.write(logLine);
        if (!IS_PRODUCTION) console.error(logLine.trim());
    } else {
        logBuffer += logLine;
        bufferSize += Buffer.byteLength(logLine);
        if (!IS_PRODUCTION) console.log(logLine.trim());
    }
};

// ── Health probes — registered before load shed / helmet / rate limits ───────
const HEALTH_PROBE_PATHS = new Set([
    "/health",
    "/api/health",
    "/api/v1/system/health",
    "/api/system/health",
]);
const isHealthProbe = (req) => {
    const p = String(req.originalUrl || req.url || "").split("?")[0];
    return HEALTH_PROBE_PATHS.has(p);
};

let healthDeepCache = null;
let healthDeepCacheAt = 0;
const HEALTH_DEEP_TTL_MS = Number(process.env.HEALTH_DEEP_CACHE_MS) || 5000;

const healthHandler = async (req, res) => {
    if (req.method === "HEAD") return res.status(200).end();

    const wantFull = req.query?.full === "1" || req.query?.full === "true";
    const q = req.query?.quick;
    const wantQuick =
        !wantFull &&
        (q === "1" ||
            q === "true" ||
            process.env.HEALTH_QUICK_DEFAULT === "1");

    if (wantQuick) {
        res.setHeader("Cache-Control", "no-store");
        return res.status(200).json({
            ok: true,
            quick: true,
            t: Date.now(),
            status: global.SERVER_HEALTH?.status || "UNKNOWN",
        });
    }

    const now = Date.now();
    if (healthDeepCache && now - healthDeepCacheAt < HEALTH_DEEP_TTL_MS) {
        res.setHeader("X-Health-Cache", "hit");
        return res.status(200).json(healthDeepCache);
    }

    try {
        const uptime = global.SERVER_HEALTH.uptimeStart
            ? Math.floor((Date.now() - global.SERVER_HEALTH.uptimeStart) / 1000)
            : 0;

        let hybridStats = { version: "Unknown", mongo: "Checking...", oracleMode: "Checking..." };

        try {
            hybridStats = await Promise.race([
                SystemDiagnostics.getHealth(),
                new Promise((_, reject) =>
                    setTimeout(() => reject(new Error("Timeout")), 2000),
                ),
            ]);
        } catch (e) {
            if (!IS_PRODUCTION) {
                console.warn("⚠️ DB Health Check Timeout/Error:", e.message);
            }
            hybridStats = { version: "Degraded", mongo: "Slow/Down", oracleMode: "Unknown" };
        }

        const cacheStats = HybridCache.stats ? HybridCache.stats() : { redis: { status: "unknown" } };

        const payload = {
            status: global.SERVER_HEALTH.status || "UNKNOWN",
            db: {
                engine: hybridStats.version || "v3000",
                mongo: hybridStats.mongo,
                oracle: hybridStats.oracleMode,
            },
            redis: cacheStats.redis && cacheStats.redis.status === "ready" ? "UP" : "DOWN",
            load: {
                lagP99: `${global.SERVER_HEALTH.cachedLag}ms`,
                activeReq: global.SERVER_HEALTH.activeRequests || 0,
            },
            memory: {
                heapUsed: `${global.SERVER_HEALTH.memoryUsage || 0} MB`,
                limit: `${MEMORY_LIMIT_MB} MB`,
            },
            uptime: `${uptime}s`,
        };

        healthDeepCache = payload;
        healthDeepCacheAt = now;
        res.setHeader("X-Health-Cache", "miss");
        res.json(payload);
    } catch (error) {
        console.error("🔥 HEALTH CHECK CRITICAL FAULT:", error);
        res.status(200).json({ status: "ONLINE (Degraded)", error: "Health Logic Failed" });
    }
};

const app = express();

// Trust proxy must be set before any middleware that reads forwarded headers.
app.set("trust proxy", 2);

// Honeypot: drop common exploit probes before CORS/static/SPA (no logging).
app.use(exploitDropMiddleware);

// Health before CORS/compression/load-shed — UptimeRobot / LB probes stay sub-ms when quick=1 or HEALTH_QUICK_DEFAULT.
app.all(
    ["/api/v1/system/health", "/api/system/health", "/health", "/api/health"],
    healthHandler,
);

// CORS — early so preflight (OPTIONS) completes before heavier middleware.
const DEFAULT_ORIGINS = "https://aipcportal.in,https://www.aipcportal.in,https://admin.aipcportal.in,https://creator.aipcportal.in,https://aipc-creator.aipcportal.in,https://aipc-admin.sknasim908867.workers.dev,https://aipc-creator.sknasim908867.workers.dev,http://localhost:5173,http://localhost:5175,http://localhost:4173,http://127.0.0.1:5173,http://127.0.0.1:5175,http://127.0.0.1:4173";
// Union env with defaults: if ALLOWED_ORIGINS is set on the VPS it used to *replace* the whole list,
// which dropped admin.aipcportal.in and broke CORS preflight for the admin SPA.
const CORS_ORIGINS_RAW = [DEFAULT_ORIGINS, process.env.ALLOWED_ORIGINS].filter(Boolean).join(",");
const CORS_WHITELIST = new Set(
    CORS_ORIGINS_RAW
        .split(",")
        .map(s => s.trim().replace(/\/+$/, ""))
        .filter(Boolean)
);

/** Same rules as Express CORS — reused for Socket.IO (static origin lists miss *.workers.dev patterns). */
function isBrowserOriginAllowed(origin) {
    if (!origin) return true;

    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
        return true;
    }

    if (/^https?:\/\/(144\.24\.105\.231|80\.225\.228\.188)(:\d+)?$/i.test(origin)) {
        return true;
    }

    if (/^https:\/\/[a-z0-9.-]+\.workers\.dev$/i.test(origin)) {
        return true;
    }

    const normalizedOrigin = origin.replace(/\/+$/, "");
    return CORS_WHITELIST.has(origin) || CORS_WHITELIST.has(normalizedOrigin);
}

/** Memoize CORS decisions — same mobile/web Origin header on every request; avoids repeat regex + Set work. */
const CORS_ALLOW_MEMO = new Map();
const CORS_MEMO_CAP = 512;
function isBrowserOriginAllowedCached(origin) {
    if (!origin) return true;
    const hit = CORS_ALLOW_MEMO.get(origin);
    if (hit !== undefined) return hit;
    const ok = isBrowserOriginAllowed(origin);
    if (CORS_ALLOW_MEMO.size >= CORS_MEMO_CAP) {
        const first = CORS_ALLOW_MEMO.keys().next().value;
        CORS_ALLOW_MEMO.delete(first);
    }
    CORS_ALLOW_MEMO.set(origin, ok);
    return ok;
}

const corsOptions = {
    origin: function (origin, callback) {
        if (!origin) return callback(null, true);

        if (isBrowserOriginAllowedCached(origin)) {
            return callback(null, true);
        }

        return callback(new Error(`CORS: Origin '${origin}' not allowed`), false);
    },
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Client-ID", "X-App-Version", "x-admin-key", "x-device-id", "x-no-cache", "idempotency-key", "x-swr-refresh", "x-aipc-client", "X-Client-Compressed", "X-Original-Mime", "X-Original-Name"],
    credentials: true,
    maxAge: 86400,
    preflightContinue: false,
    optionsSuccessStatus: 204
};
app.use(cors(corsOptions));

// 🔥 GZIP COMPRESSION — mount ABOVE superCache so L1/L2 hits are also compressed!
// Skip only when nginx already gzips (BEHIND_NGINX=1 saves ~15–30% CPU).
if (process.env.COMPRESSION_ENABLED === "true" || (process.env.BEHIND_NGINX !== "1" && process.env.NODE_ENV !== "production")) {
    app.use(compression({
        level: 4,
        threshold: 512,
        filter: (req, res) => {
            if (isHealthProbe(req)) return false;
            if (req.headers['x-no-compression']) return false;
            return compression.filter(req, res);
        }
    }));
}

// ⚡ WATERFALL L1+L2 — before helmet/rate-limit so hot GETs exit in ~1ms (still compressed + ETag 304)
mountWaterfallCache(app);

app.use(hlsSegmentCacheHeaders);

// ⚡ INJECT HYBRID CACHE GLOBALLY
app.set("cache", HybridCache);

// ========================================================================================================
// ⚡ PHASE 5: EVENT LOOP MONITORING (OPTIMIZED)
// ========================================================================================================

const histogram = monitorEventLoopDelay({ resolution: 20 });
histogram.enable();

// ========================================================================================================
// 🕵️ PHASE 6: DEEP MEMORY WATCHDOG & HEARTBEAT
// ========================================================================================================

const systemWatchdog = () => {
    // 1. Basic Memory Check
    const memUsage = process.memoryUsage();
    const heapUsedMB = Math.round(memUsage.heapUsed / 1024 / 1024);
    const rssMB = Math.round(memUsage.rss / 1024 / 1024);
    global.SERVER_HEALTH.memoryUsage = heapUsedMB;

    // 2. V8 Heap Statistics (Deep Inspection)
    const heapStats = v8.getHeapStatistics();
    const heapLimitMB = Math.round(heapStats.heap_size_limit / 1024 / 1024);

    // 3. Event Loop Lag Calculation
    const rawLag = histogram.percentile(99);
    global.SERVER_HEALTH.cachedLag = rawLag ? (rawLag / 1e6).toFixed(2) : 0;
    histogram.reset();

    // 3b. CPU Usage % (process-level, averaged over watchdog interval)
    const nowCpu      = Date.now();
    const cpuDelta    = process.cpuUsage(_lastCpuUsage);
    const elapsedUs   = (nowCpu - _lastCpuTime) * 1000; // ms → µs
    _lastCpuUsage     = process.cpuUsage();
    _lastCpuTime      = nowCpu;
    // (user + system µs) / elapsed µs → fraction → percent; cap at 100
    const cpuPercent  = Math.min(100, ((cpuDelta.user + cpuDelta.system) / elapsedUs) * 100);
    global.SERVER_HEALTH.cpuUsage = Math.round(cpuPercent);

    // 4. Redis/Cache Status Check
    const cacheStats = HybridCache.stats();
    global.SERVER_HEALTH.redisConnection = cacheStats.redis.status === 'ready' || cacheStats.redis.status === 'connect';

    // 4b. Overload State — ONLY the watchdog stamps lastOverloadTime.
    // This prevents incoming requests from resetting the stabilization countdown (deadlock fix).
    const lag = parseFloat(global.SERVER_HEALTH.cachedLag) || 0;
    const watchdogUnderStress = global.SERVER_HEALTH.cpuUsage > CPU_OVERLOAD_THRESHOLD || lag > LAG_OVERLOAD_THRESHOLD;
    if (watchdogUnderStress) {
        isOverloaded     = true;
        lastOverloadTime = Date.now();
    }

    // Recovery timer logs are expensive on a hot VPS — enable only when debugging overload flapping.
    if (isOverloaded && process.env.OVERLOAD_DEBUG === "1") {
        const secondsPassed = ((Date.now() - lastOverloadTime) / 1000).toFixed(1);
        console.log(`⏳ Recovery Timer: ${secondsPassed}s passed (need ${STABILIZATION_TIME_MS / 1000}s calm) | CPU: ${global.SERVER_HEALTH.cpuUsage}% | Lag: ${lag}ms`);
    }

    // 🛡️ MEMORY SAFETY GUARD (1GB Server Optimization)
    // Threshold set to 750MB (safe buffer for 1GB VPS)
    if (heapUsedMB > MEMORY_LIMIT_MB) {
        console.error(`🔥 [MEMORY CRITICAL] Heap: ${heapUsedMB}MB / Limit: ${MEMORY_LIMIT_MB}MB. Flushing caches...`);
        global.SERVER_HEALTH.status = 'OVERLOAD';
        global.SERVER_HEALTH.gcCount++;

        // Flush L1 cache to release object references — V8 will GC on its own schedule
        // without us forcing a stop-the-world pause on the main thread.
        // global.gc() was removed: a manual major GC blocks the event loop for 50-300ms,
        // which is the direct cause of the 200ms event-loop lag spike.
        HybridCache.flush();
    } else if (heapUsedMB > (MEMORY_LIMIT_MB * 0.8)) {
        // Soft Warning at 80% usage
        console.warn(`⚠️ [MEMORY WARN] High memory usage detected: ${heapUsedMB}MB`);
    } else {
        global.SERVER_HEALTH.status = 'ONLINE';
    }
};

// Run Watchdog every 5s to save CPU
setInterval(systemWatchdog, 5000).unref(); 

// ========================================================================================================
// ⚡ PHASE 7: PRIORITY TRAFFIC TRIAGE (HYSTERESIS LOAD SHEDDING)
// ========================================================================================================

const getPriority = (url) => {
    const pathOnly = String(url).split('?')[0];

    if (/^\/auth\/(login|admin-login)$/.test(pathOnly)) return 'CRITICAL';
    if (/^\/api\/v1\/(exam\/submit|auth\/(login|admin-login)|results\/create|wallet\/(transaction|unlock-exam|spend-silver|ad-fallback-spend|reward-ad|verify-purchase|verify-play-purchase|google-play\/verify|recover-purchases|admob\/ssv)|billing\/(verify|recover-purchases))/.test(pathOnly)) return 'CRITICAL';
    if (/^\/api\/wallet\/(transaction|unlock-exam|spend-silver|ad-fallback-spend|reward-ad|verify-purchase|verify-play-purchase|google-play\/verify|recover-purchases|admob\/ssv)/.test(pathOnly)) return 'CRITICAL';
    if (/^\/api\/billing\/(verify|recover-purchases)/.test(pathOnly)) return 'CRITICAL';
    // Lightweight static endpoints: zero DB cost, must never be shed
    if (/^\/api\/v1\/social\/notifications\/count/.test(pathOnly)) return 'CRITICAL';
    if (/^\/api\/v1\/(auth\/verify|auth\/refresh|system\/health|health)/.test(pathOnly)) return 'CRITICAL';
    // App cold-start / home dashboard — shedding these looks like "offline mode" in the mobile client
    if (/^\/api\/v1\/(ads\/|tutorials|exams\/upcoming|feed|system\/bootstrap)/.test(pathOnly)) return 'HIGH';
    if (/^\/api\/v1\/feed\/(log-action|engage\/|youtube-playback\/)/.test(pathOnly)) return 'HIGH';
    if (/^\/api\/(feed|system\/bootstrap)/.test(pathOnly)) return 'HIGH';
    if (/^\/api\/feed\/(log-action|engage\/|youtube-playback\/)/.test(pathOnly)) return 'HIGH';
    if (/^\/api\/(ads\/|tutorials|exams\/upcoming)/.test(pathOnly)) return 'HIGH';
    if (/^\/api\/v1\/profile(\/|$)/.test(pathOnly)) return 'HIGH';
    if (/^\/api\/profile(\/|$)/.test(pathOnly)) return 'HIGH';
    // Admin panel APIs — must not get 503 from load shedder (same class as HIGH traffic triage)
    if (/^\/api\/v1\/admin\//.test(pathOnly)) return 'HIGH';
    if (/^\/api\/admin\//.test(pathOnly)) return 'HIGH';
    if (/^\/api\/v1\/(exam\/questions|student\/profile|wallet\/status|wallet\/history|billing\/convert-gold|social\/notifications)/.test(pathOnly)) return 'HIGH';
    if (/^\/api\/(exam\/questions|student\/profile|wallet\/status|wallet\/history|billing\/convert-gold)/.test(pathOnly)) return 'HIGH';
    // Core student browsing, tests, games, analytics & profile APIs — never shed with 503 during brief CPU/lag spikes
    if (/^\/api\/v1\/(banks|exams|features|kbc|rapid-fire|study-journey|wallet|notifications|users\/(profile|companion|notification-settings|ai-settings)|challenges|pk-battles|battle|results|analytics|referrals|leaderboard|config|outreach)(\/|$)/.test(pathOnly)) return 'HIGH';
    if (/^\/api\/(banks|exams|features|kbc|rapid-fire|study-journey|wallet|notifications|users\/(profile|companion|notification-settings|ai-settings)|challenges|pk-battles|battle|results|analytics|referrals|leaderboard|config|outreach)(\/|$)/.test(pathOnly)) return 'HIGH';
    // Mobile/web auth — register, sync, OAuth, etc. must not be shed as LOW (503 looks like "offline")
    if (/^\/api\/v1\/creators\/auth\/(login|register|google|config|forgot-password|reset-password)$/.test(pathOnly)) return 'CRITICAL';
    if (/^\/api\/creators\/auth\/(login|register|google|config|forgot-password|reset-password)$/.test(pathOnly)) return 'CRITICAL';
    if (/^\/api\/v1\/creators(\/|$)/.test(pathOnly)) return 'HIGH';
    if (/^\/api\/creators(\/|$)/.test(pathOnly)) return 'HIGH';
    if (/^\/api\/v1\/auth\//.test(pathOnly)) return 'HIGH';
    if (/^\/api\/auth\//.test(pathOnly)) return 'HIGH';
    if (/^\/auth\//.test(pathOnly)) return 'HIGH';
    return 'LOW';
};

// CPU_OVERLOAD_THRESHOLD: shed LOW-priority traffic only when process CPU exceeds this %
const CPU_OVERLOAD_THRESHOLD  = Number(process.env.CPU_OVERLOAD_THRESHOLD) || 92;
// LAG_OVERLOAD_THRESHOLD: or when event-loop p99 lag exceeds this ms
const LAG_OVERLOAD_THRESHOLD  = Number(process.env.LAG_OVERLOAD_THRESHOLD) || 1200;
// Recovery: clear overload flag once both metrics fall below these calm thresholds
const CPU_CALM_THRESHOLD      = Number(process.env.CPU_CALM_THRESHOLD) || 70;
const LAG_CALM_THRESHOLD      = Number(process.env.LAG_CALM_THRESHOLD) || 250;
// Stabilization timer: server must stay calm for this long before exiting overload state
const STABILIZATION_TIME_MS   = Number(process.env.STABILIZATION_TIME_MS) || 5000;

let isOverloaded    = false;
let lastOverloadTime = 0; // Timestamp of the last moment the server was in the danger zone

app.use((req, res, next) => {
    // Bypass preflight — CORS headers already handled
    if (req.method === 'OPTIONS') return next();
    // Health already answered above — never shed or count toward overload metrics
    if (isHealthProbe(req)) return next();

    global.SERVER_HEALTH.activeRequests++;
    global.SERVER_HEALTH.totalRequests++;

    // Admin panel REST API — never load-shed (ops must work during CPU/lag spikes).
    // Not related to aipc-live-server; dashboard/users/mongo/redis all stay on this process.
    const pathOnlyEarly = req.originalUrl.split("?")[0];
    const bypassLoadShedAdmin =
        pathOnlyEarly === "/api/v1/admin" ||
        pathOnlyEarly.startsWith("/api/v1/admin/") ||
        pathOnlyEarly === "/api/admin" ||
        pathOnlyEarly.startsWith("/api/admin/");
    if (bypassLoadShedAdmin) {
        req.priority = "CRITICAL";
        return next();
    }

    const lag      = parseFloat(global.SERVER_HEALTH.cachedLag) || 0;
    const cpu      = global.SERVER_HEALTH.cpuUsage || 0;
    const now      = Date.now();
    const priority = getPriority(req.originalUrl);

    // Under CPU/lag stress, never shed auth traffic (login/signup/sync feel like "offline" / Play errors).
    const isAuthTraffic =
        /^\/auth\//.test(pathOnlyEarly) ||
        /^\/api\/v1\/auth\//.test(pathOnlyEarly) ||
        /^\/api\/auth\//.test(pathOnlyEarly) ||
        /^\/api\/v1\/creators\/auth\//.test(pathOnlyEarly) ||
        /^\/api\/creators\/auth\//.test(pathOnlyEarly);

    // Trigger: CPU > 80% OR event-loop lag > 100ms → shed the request.
    // NOTE: isOverloaded and lastOverloadTime are ONLY mutated by systemWatchdog (the 5s timer),
    // never here — so incoming requests cannot reset the stabilization countdown.
    const isUnderStress = cpu > CPU_OVERLOAD_THRESHOLD || lag > LAG_OVERLOAD_THRESHOLD;

    if (isUnderStress && !isAuthTraffic) {
        // Let HIGH/CRITICAL through under stress (admin panel, health, core flows); shed LOW only.
        if (priority === 'CRITICAL' || priority === 'HIGH') {
            req.priority = priority;
            return next();
        }
        const jitter = Math.floor(Math.random() * 6) + 2;
        res.setHeader('Retry-After', jitter);
        res.setHeader('X-Load-Shed', 'Active');
        res.setHeader('X-Shed-Reason', cpu > CPU_OVERLOAD_THRESHOLD ? `CPU:${cpu}%` : `Lag:${lag}ms`);
        global.SERVER_HEALTH.activeRequests--;
        return res.status(503).json({ success: false, error: "⚠️ High Traffic. Request queued." });
    }

    // Recovery with stabilization timer: only exit overloaded state when ALL three conditions hold:
    //   1. CPU < CPU_CALM_THRESHOLD
    //   2. Event-loop lag < LAG_CALM_THRESHOLD
    //   3. STABILIZATION_TIME_MS elapsed since watchdog last stamped danger
    if (isOverloaded) {
        const isFullyStabilized =
            cpu < CPU_CALM_THRESHOLD &&
            lag < LAG_CALM_THRESHOLD &&
            (now - lastOverloadTime) > STABILIZATION_TIME_MS;

        if (!isFullyStabilized) {
            // Still within the stabilization window — let critical/high traffic through
            if (priority === 'CRITICAL' || priority === 'HIGH') {
                req.priority = priority;
                return next();
            }
            res.setHeader('Retry-After', 2);
            res.setHeader('X-Server-Status', 'Stabilizing');
            global.SERVER_HEALTH.activeRequests--;
            return res.status(503).json({ success: false, error: "🔥 Server Recovering. Please wait..." });
        }

        isOverloaded = false; // All conditions met — server is truly stable again
    }

    req.priority = priority;
    next();
});

// ========================================================================================================
// 🛡️ PHASE 9: SECURITY & MIDDLEWARE (BOT ARMOR)
// ========================================================================================================

// 9.1 Network Hardening
app.disable("x-powered-by");

// 9.2 WAF: Anti-Bot & Scanner Blocker (optional; probe middleware currently disabled)

// 9.3 Header Security — skip CSP assembly on JSON API hot paths (saves CPU per request).
const helmetApi = helmet({
    crossOriginResourcePolicy: false,
    contentSecurityPolicy: false,
    crossOriginOpenerPolicy: false,
});
const helmetSpa = helmet({
    crossOriginResourcePolicy: false,
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: [
                "'self'",
                "'unsafe-inline'",
                "'unsafe-eval'",
                "blob:",
                "https://*.googlesyndication.com",
                "https://*.google.com",
                "https://*.gstatic.com",
                "https://*.adtrafficquality.google",
                "https://www.googletagmanager.com",
                "https://*.googletagmanager.com"
            ],
            styleSrc: [
                "'self'",
                "'unsafe-inline'",
                "https://*.google.com",
                "https://*.gstatic.com"
            ],
            imgSrc: [
                "'self'",
                "data:",
                "blob:",
                "https:",
                "https://*.google.com",
                "https://*.gstatic.com",
                "https://www.googletagmanager.com"
            ],
            connectSrc: [
                "'self'",
                "https://*.google.com",
                "https://*.gstatic.com",
                "https://www.googletagmanager.com",
                "https://www.google.com"
            ],
            fontSrc: [
                "'self'",
                "https://*.google.com",
                "https://*.gstatic.com"
            ],
            frameSrc: [
                "'self'",
                "https://*.google.com",
                "https://www.google.com"
            ]
        }
    },
    crossOriginOpenerPolicy: false,
});
app.use((req, res, next) => {
    const p = String(req.path || req.url || "").split("?")[0];
    if (
        p.startsWith("/api") ||
        p.startsWith("/auth") ||
        p === "/health" ||
        p.startsWith("/uploads")
    ) {
        return helmetApi(req, res, next);
    }
    return helmetSpa(req, res, next);
});

// ── PUBLIC: Razorpay Webhook (raw body required for HMAC-SHA256 verification)
app.post(
    ['/api/v1/billing/razorpay/webhook', '/api/billing/razorpay/webhook'],
    express.raw({ type: 'application/json', limit: '1mb' }),
    razorpayWebhookHandler
);

// 🚨 CRITICAL ORDERING: PARSERS MUST BE BEFORE SANITIZERS
// ✅ FIXED: Reduced from 50mb to 2mb to comply with memory budget (1GB VPS)
// Multipart/File uploads use Multer which bypasses this limit correctly.
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ limit: '2mb', extended: true }));
app.use(cookieParser());

// One-line inbound log for mutating auth calls — Play Store debugging (disable: AUTH_INBOUND_LOG=0)
app.use((req, res, next) => {
    const disabled = process.env.AUTH_INBOUND_LOG === '0' || process.env.AUTH_INBOUND_LOG === 'false';
    if (disabled) return next();
    const m = req.method;
    if (m === 'OPTIONS' || m === 'HEAD' || m === 'GET') return next();
    const pathOnly = String(req.originalUrl || req.url || '').split('?')[0];
    const isAuth =
        /^\/auth\//.test(pathOnly) ||
        /^\/api\/v1\/auth\//.test(pathOnly) ||
        /^\/api\/auth\//.test(pathOnly);
    if (!isAuth) return next();
    // Heartbeat fires every ~2 min per active user — skip to avoid PM2 log bloat on 1GB VPS.
    if (/\/heartbeat$/i.test(pathOnly)) return next();
    const ip = getRealIp(req);
    console.log(`[AUTH-IN] ${m} ${pathOnly} ip=${ip}`);
    next();
});
// EMERGENCY: commented out global express-mongo-sanitize-style in-place sanitizer (touched req.query).
// app.use((req, res, next) => { ... });

// 🔬 [ADMIN-XRAY] Debug logger — runs after body parsers, before API routes (mounted in PHASE 14).
const ADMIN_XRAY_SENSITIVE_KEY_HINTS = [
    'password',
    'newpassword',
    'oldpassword',
    'token',
    'accesstoken',
    'refreshtoken',
    'secret',
    'authorization',
    'apikey',
    'api_key',
    'jwt',
    'cookie',
    'creditcard',
    'cvv',
];

const adminXRayShouldMaskKey = (key) => {
    const k = String(key).toLowerCase();
    if (ADMIN_XRAY_SENSITIVE_KEY_HINTS.includes(k)) return true;
    if (k.includes('password')) return true;
    if (k === 'token' || k.endsWith('token')) return true;
    return false;
};

const adminXRayMaskSecrets = (value, depth = 0) => {
    if (depth > 10) return '[TruncatedDepth]';
    if (value === undefined || value === null) return value;
    if (typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        return value.map((item) => adminXRayMaskSecrets(item, depth + 1));
    }
    const out = {};
    for (const [key, val] of Object.entries(value)) {
        if (adminXRayShouldMaskKey(key)) {
            out[key] = '***';
        } else if (val !== null && typeof val === 'object') {
            out[key] = adminXRayMaskSecrets(val, depth + 1);
        } else {
            out[key] = val;
        }
    }
    return out;
};

const adminXRaySafeSnapshot = (label, raw) => {
    try {
        if (raw === undefined) return `${label}: <undefined>`;
        const masked = adminXRayMaskSecrets(raw);
        const s = JSON.stringify(masked);
        const max = 4096;
        if (s.length > max) return `${label}: ${s.slice(0, max)}… [truncated ${s.length - max} chars]`;
        return `${label}: ${s}`;
    } catch (e) {
        return `${label}: <unserializable>`;
    }
};

const C_XRAY = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    line: '\x1b[1;35m',
    method: '\x1b[1;33m',
    url: '\x1b[1;36m',
    meta: '\x1b[1;90m',
    body: '\x1b[36m',
};

function adminDebugLogger(req, res, next) {
    if (process.env.ADMIN_XRAY !== "1") return next();
    if (!req.originalUrl || !req.originalUrl.includes('/admin')) {
        return next();
    }
    const line = `${C_XRAY.bold}${C_XRAY.line}[ADMIN-XRAY]${C_XRAY.reset} ${C_XRAY.method}${req.method}${C_XRAY.reset} ${C_XRAY.url}${req.originalUrl}${C_XRAY.reset} ${C_XRAY.meta}| IP:${C_XRAY.reset} ${req.ip}`;
    console.log(line);
    console.log(
        `${C_XRAY.dim}       ${adminXRaySafeSnapshot('Query', req.query)}${C_XRAY.reset}`
    );
    console.log(
        `${C_XRAY.dim}       ${adminXRaySafeSnapshot('Body', req.body)}${C_XRAY.reset}`
    );
    next();
}

app.use(adminDebugLogger);

// 🐛 DEV REQUEST LOGGER — only active when NODE_ENV !== "production"
// EMERGENCY: disabled alongside other request-spy middleware
// app.use(requestLogger);

// 🛡️ NOTE: Full sanitization (NoSQL injection, XSS, prototype pollution) is handled
// by securityMiddleware.js (sanitizeData) mounted on each route. No duplicate needed here.

// ========================================================================================================
// ⏳ PHASE 10: REQUEST CONTEXT & TRACKING
// ========================================================================================================

app.use((req, res, next) => {
    if (isHealthProbe(req)) return next();
    req.startTime = performance.now();
    req.id = crypto.randomUUID(); // Built-in, faster than uuid package
    res.setHeader('X-Request-ID', req.id);

    let finished = false;
    const onFinish = () => {
        if (!finished) {
            if (req.method !== 'OPTIONS') global.SERVER_HEALTH.activeRequests--;
            
            finished = true;
            const duration = performance.now() - req.startTime;
            // 404s from bot/scanner probes (e.g. /.git/config, /telescope/requests) must
            // not flood the ERROR log.  Only genuine server-side faults (5xx) and real
            // auth/permission failures (401, 403) are treated as errors.
            const type = res.statusCode >= 500
                ? 'ERROR'
                : res.statusCode === 404
                    ? 'WARN'
                    : res.statusCode >= 400
                        ? 'ERROR'
                        : (duration > 500 ? 'WARN' : 'INFO');

            // Scanner probes that still 404 should not touch access/error log streams.
            if (res.statusCode === 404 && matchesExploitProbe(req)) return;
            
            if (req.method !== 'OPTIONS') safeLog(req, res, type);
        }
    };

    res.on('finish', onFinish);
    res.on('close', onFinish);
    next();
});

// ========================================================================================================
// 🛡️ PHASE 10-B: GLOBAL APP VERSION GATE (CRIT-02)
// ========================================================================================================
// Rejects mobile clients on outdated versions with HTTP 426 before any route
// handler executes. Controlled via MIN_APP_VERSION env var.
import versionCheck from "./middleware/versionCheck.js";
app.use(versionCheck);

// ========================================================================================================
// 🚦 PHASE 11: SECURE USER-AWARE RATE LIMITING
// ========================================================================================================

const RATE_LIMIT_KEY_CACHE = new Map();
const RATE_LIMIT_KEY_CACHE_MAX = 2048;

const getUserKey = (req, res) => {
    const ipKey = () => ipKeyGenerator(String(getRealIp(req)));
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
        try {
            const token = req.headers.authorization.split(' ')[1];
            if (token.length > 2000) return ipKey();
            const cacheKey = token.length > 96 ? token.slice(0, 96) : token;
            const cached = RATE_LIMIT_KEY_CACHE.get(cacheKey);
            if (cached) return cached;
            const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString());
            const key = payload.id || ipKey();
            RATE_LIMIT_KEY_CACHE.set(cacheKey, key);
            if (RATE_LIMIT_KEY_CACHE.size > RATE_LIMIT_KEY_CACHE_MAX) {
                const oldest = RATE_LIMIT_KEY_CACHE.keys().next().value;
                RATE_LIMIT_KEY_CACHE.delete(oldest);
            }
            return key;
        } catch (e) {
            return ipKey();
        }
    }
    return ipKey();
};

// 🛡️ Build Redis store factory — falls back to memory if Redis is not ready.
// NOTE: We require status === 'ready' because enableOfflineQueue is false; any
// command sent before the TCP handshake completes would be rejected immediately
// and crash the process with an unhandled rejection.
const makeRedisStore = (prefix) => {
    if (redisClient && redisClient.status === 'ready') {
        return new RedisStore({
            sendCommand: (...args) => redisClient.call(...args),
            prefix,
        });
    }
    return undefined; // express-rate-limit uses memory store as default fallback
};

// Public auth surface: tight per-IP ceiling (JWT-based keys let attackers bypass with fresh tokens).
// 50 req / minute / IP aligns with brute-force mitigation on /auth/login, /auth/register, etc.
const authLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 50,
    keyGenerator: (req, res) => ipKeyGenerator(String(getRealIp(req))),
    skip: (req) => req.method === 'OPTIONS',
    validate: { trustProxy: false },
    legacyHeaders: false,
    standardHeaders: true,
    passOnStoreError: true,
    store: makeRedisStore('rl:auth:'),
    message: { success: false, error: "Too many login attempts." }
});

const apiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 3000, 
    keyGenerator: getUserKey,
    skip: (req) => req.method === 'OPTIONS' || isHealthProbe(req),
    validate: { trustProxy: false },
    legacyHeaders: false,
    standardHeaders: true,
    passOnStoreError: true,
    store: makeRedisStore('rl:api:'),
    message: { success: false, error: "System Busy. Slow down." }
});

// ========================================================================================================
// 🇮🇳 PHASE 12: TIME LOGIC
// ========================================================================================================
app.use((req, res, next) => {
    const date = new Date();
    const utcHours = date.getUTCHours();
    const istHours = (utcHours + 5 + (date.getUTCMinutes() + 30 >= 60 ? 1 : 0)) % 24;
    req.shubhMuhurat = (istHours >= 19 && istHours <= 22);
    if (req.shubhMuhurat) res.setHeader("X-Bonus-Mode", "ACTIVE");
    next();
});

// ========================================================================================================
// 📂 PHASE 13: STATIC ASSETS
// ========================================================================================================
app.use("/uploads", express.static(uploadDir, {
    maxAge: '7d',
    immutable: true,
    setHeaders: (res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    }
}));

// ========================================================================================================
// 🚀 PHASE 14: ROUTE MOUNTING (The Core - DUAL SUPPORT)
// ========================================================================================================

// 🚨 Ensure these files exist in ./routes/
import authRoutes from "./routes/authRoutes.js";
import examRoutes from "./routes/examRoutes.js";
import bankRoutes from "./routes/bankRoutes.js"; 
import walletRoutes from "./routes/wallet.routes.js";
import * as WalletController from "./controllers/wallet.controller.js";
import * as WalletMiddleware from "./middleware/wallet.middleware.js";
import billingRoutes from "./routes/billing.routes.js";
import { razorpayWebhookHandler } from "./controllers/billingController.js";
import featureRoutes from "./routes/featureRoutes.js";
import scrapRoutes from "./routes/scrapRoutes.js"; 

// ✅ NEWLY MOUNTED ROUTES (Critical Missing Links Fixed)
import studentRoutes, { putStudentProfile } from "./routes/studentRoutes.js";
import { protect } from "./middleware/authMiddleware.js";
import resultRoutes from "./routes/resultRoutes.js";
import spgRoutes from "./routes/spgRoutes.js";
import systemRoutes from "./routes/systemRoutes.js";
import adRoutes from "./routes/adRoutes.js";
import userRoutes from "./routes/userRoutes.js";
import adminRoutes from "./routes/adminRoutes.js";

// 🔥 RAPID FIRE MULTIPLAYER GAME
import rapidFireRoutes from "./routes/rapidFireRoutes.js";

// 🌐 SOCIAL ENGINE (Follow, Feed, Notifications, Posts)
import socialRoutes from "./routes/socialRoutes.js";
import groupRoutes from "./routes/groupRoutes.js";

// ⚔️ CHALLENGE ENGINE (Share, Compete, Earn)
import challengeRoutes from "./routes/challengeRoutes.js";

// 🧑‍🏫 AI TUTOR ENGINE (Cache-First Explanation System)
import tutorRoutes from "./routes/tutorRoutes.js";

// 🔔 USER RETENTION ENGINE (FCM Push Notifications)
import notificationRoutes from "./routes/notificationRoutes.js";
import { startRetentionEngine, stopRetentionEngine } from "./services/retentionEngine.js";
import { startNotificationWorker, stopNotificationWorker } from "./services/notificationBuffer.js";
import {
    startDirectMessageQueueWorker,
    stopDirectMessageQueueWorker,
} from "./services/directMessageQueue.js";

// 🎙️ DISCORD AUDIO ENGINE LINKER
import discordRoutes from "./routes/discord.js";

// ⚔️ PK BATTLE ENGINE (1-v-1 student duels)
import pkBattleRoutes from "./routes/pkBattleRoutes.js";
import appErrorLogRoutes from "./routes/appErrorLogRoutes.js";

// 🛡️ UGC moderation — reports + block (JWT required)
import moderationRoutes from "./routes/moderationRoutes.js";
import storyRoutes from "./routes/storyRoutes.js";
import hlsSegmentCacheHeaders from "./middleware/cacheHeaders.js";
import feedRoutes from "./routes/feedRoutes.js";
import analyticsRoutes from "./routes/analyticsRoutes.js";
import pollRoutes from "./routes/pollRoutes.js";
import appGuideRoutes from "./routes/appGuideRoutes.js";
import guideRoutes from "./routes/guideRoutes.js";
import onboardingRoutes from "./routes/onboardingRoutes.js";
import aiRoutes from "./routes/aiRoutes.js";
import { aiLimiter } from "./middleware/aiRateLimit.js";
import jinnRoutes from "./routes/jinnRoutes.js";
import reportRoutes from "./routes/reportRoutes.js";
import supportRoutes from "./routes/support.js";
import placementRoutes from "./routes/placementRoutes.js";
import kbcRoutes from "./routes/kbc.routes.js";
import tutorialRoutes from "./routes/tutorialRoutes.js";
import studyJourneyRoutes from "./routes/studyJourneyRoutes.js";
import referralRoutes from "./routes/referralRoutes.js";
import mediaRoutes from "./routes/mediaRoutes.js";
import cameraRoutes from "./routes/cameraRoutes.js";
import creatorRoutes from "./routes/creatorRoutes.js";
import { startPlacementNudgeScheduler } from "./services/placementNudgeService.js";
import { startStoryCleanupCron, stopStoryCleanupCron } from "./cron/cleanupCron.js";
import { startEngagementSyncCron, stopEngagementSyncCron } from "./cron/syncEngagement.js";
import { startMotivationCron, stopMotivationCron } from "./cron/generateMotivation.js";
import { startMotivationCron as startMotivScriptCron, stopMotivationCron as stopMotivScriptCron } from "./cron/motivationScriptCron.js";
import { startAutoLearnCron, stopAutoLearnCron } from "./cron/autoLearnEngine.js";
import { startExamPyqWeightageCron, stopExamPyqWeightageCron } from "./cron/examPyqWeightageCron.js";
import { startPyqEmbeddingCron, stopPyqEmbeddingCron } from "./cron/examPyqEmbeddingCron.js";
import { startGroupMessageArchiveCron, stopGroupMessageArchiveCron } from "./cron/groupMessageArchiveCron.js";
import { startDmMediaCleanupCron, stopDmMediaCleanupCron } from "./cron/dmMediaCleanupCron.js";
import { startAutoPilotFomoCron, stopAutoPilotFomoCron } from "./cron/autoPilotFomoCron.js";
import { startExamCountdownReminderCron, stopExamCountdownReminderCron } from "./cron/examCountdownReminderCron.js";
import { startDailyExamPushCron, stopDailyExamPushCron } from "./cron/dailyExamPushCron.js";
import { startScheduledPushCron, stopScheduledPushCron } from "./cron/scheduledPushCron.js";
import { startWeeklyTopperResetCron, stopWeeklyTopperResetCron } from "./cron/weeklyTopperResetCron.js";
import { startKbcDailyCaResetCron, stopKbcDailyCaResetCron } from "./cron/kbcDailyCaResetCron.js";
import { startCreatorAutomationCron, stopCreatorAutomationCron } from "./cron/creatorAutomationCron.js";
import { startPracticeArchiveCleanupCron, stopPracticeArchiveCleanupCron } from "./cron/practiceArchiveCleanupCron.js";

// ========================================================================================================
// ⚡ PHASE 14-A: ROUTES (superCache mounted early — see mountWaterfallCache after CORS)
// ========================================================================================================
// ── PUBLIC: AdMob SSV (Google server-to-server — no JWT). Registered on `app` BEFORE
// the wallet router so requests never pass through router.use(protect) in wallet.routes.js.
app.get(
    ["/api/v1/wallet/admob/ssv", "/api/wallet/admob/ssv"],
    WalletMiddleware.secureHeaders,
    apiLimiter,
    WalletController.admobSsvWebhook
);

// ⚠️ MOUNT ROUTES ON BOTH /api AND /api/v1
const routes = [
    { path: '/auth', route: authRoutes, limiter: authLimiter },
    { path: '/exams', route: examRoutes, limiter: apiLimiter },
    { path: '/banks', route: bankRoutes, limiter: apiLimiter },
    { path: '/wallet', route: walletRoutes, limiter: apiLimiter },
    { path: '/billing', route: billingRoutes, limiter: apiLimiter },
    { path: '/features', route: featureRoutes, limiter: apiLimiter },
    { path: '/scrap', route: scrapRoutes, limiter: apiLimiter },
    // ✅ NEW: Previously missing routes now mounted
    { path: '/student', route: studentRoutes, limiter: apiLimiter },
    { path: '/results', route: resultRoutes,  limiter: apiLimiter },
    { path: '/spg',     route: spgRoutes,     limiter: apiLimiter },
    { path: '/system', route: systemRoutes, limiter: apiLimiter },
    // ✅ ADDED: adRoutes and userRoutes were orphaned (existed but never mounted)
    { path: '/ads',   route: adRoutes,   limiter: apiLimiter },
    { path: '/users', route: userRoutes, limiter: apiLimiter },
    { path: '/admin', route: adminRoutes, limiter: apiLimiter },
    // 🔥 RAPID FIRE GAME
    { path: '/rapid-fire', route: rapidFireRoutes, limiter: apiLimiter },
    // 🌐 SOCIAL ENGINE
    { path: '/social', route: socialRoutes, limiter: apiLimiter },
    { path: '/groups', route: groupRoutes, limiter: apiLimiter },
    // 🏆 CHALLENGE ENGINE
    { path: '/challenges', route: challengeRoutes, limiter: apiLimiter },
    // 🧑‍🏫 AI TUTOR ENGINE
    { path: '/tutor', route: tutorRoutes, limiter: apiLimiter },
    // 🔔 RETENTION ENGINE — FCM token save + admin push endpoints
    { path: '/notifications', route: notificationRoutes, limiter: apiLimiter },
    // 🎙️ DISCORD AUDIO ENGINE — OAuth2 account linking
    { path: '/discord', route: discordRoutes, limiter: apiLimiter },
    // ⚔️ PK BATTLE ENGINE — 1-v-1 student duels
    { path: '/pk-battles', route: pkBattleRoutes, limiter: apiLimiter },
    { path: '/logs', route: appErrorLogRoutes, limiter: apiLimiter },
    { path: '/moderation', route: moderationRoutes, limiter: apiLimiter },
    { path: '/stories', route: storyRoutes, limiter: apiLimiter },
    { path: '/feed', route: feedRoutes, limiter: apiLimiter },
    { path: '/analytics', route: analyticsRoutes, limiter: apiLimiter },
    { path: '/polls', route: pollRoutes, limiter: apiLimiter },
    { path: '/app-guide', route: appGuideRoutes, limiter: apiLimiter },
    { path: '/guide', route: guideRoutes, limiter: apiLimiter },
    { path: '/ai', route: aiRoutes, limiter: aiLimiter },
    { path: '/onboarding', route: onboardingRoutes, limiter: apiLimiter },
    { path: '/jinn', route: jinnRoutes, limiter: apiLimiter },
    { path: '/reports', route: reportRoutes, limiter: apiLimiter },
    // 🛡️ SUPPORT CHAT — Gzip-Mongo cache + env-leak security filter
    { path: '/support', route: supportRoutes, limiter: apiLimiter },
    // 🎯 AI PLACEMENT OFFICE — CRM, jobs, missions, dropout recovery
    { path: '/placement', route: placementRoutes, limiter: apiLimiter },
    { path: '/kbc', route: kbcRoutes, limiter: apiLimiter },
    { path: '/tutorials', route: tutorialRoutes, limiter: apiLimiter },
    { path: '/study-journey', route: studyJourneyRoutes, limiter: apiLimiter },
    { path: '/referrals', route: referralRoutes, limiter: apiLimiter },
    { path: '/media', route: mediaRoutes, limiter: apiLimiter },
    { path: '/camera', route: cameraRoutes, limiter: apiLimiter },
    { path: '/creators', route: creatorRoutes, limiter: apiLimiter },
];
console.log("\n🛤️  [ROUTE MAP] Registering Endpoints:");
routes.forEach(({ path, route, limiter }) => {
    app.use(`/api/v1${path}`, limiter, route); // Primary — canonical path
    app.use(`/api${path}`, limiter, route);    // Legacy fallback for older clients
    console.log(`   ✅ Mounted: /api/v1${path} & /api${path}`);
});

// Mobile / legacy clients sometimes POST to /ai/* (base URL without /api/v1 prefix).
app.use("/ai", aiLimiter, aiRoutes);
console.log("   ✅ Mounted: /ai/* (legacy mobile alias → aiRoutes)");

// Some older clients call PUT /api/v1/profile — canonical route is PUT /api/v1/student/profile
app.put(["/api/v1/profile", "/api/profile"], apiLimiter, protect, putStudentProfile);

/* Misconfigured admin SPA uses base=https://api… (no /api/v1) + path /auth/admin-login → /auth/admin-login */
app.use("/auth", authLimiter, authRoutes);

// 🧪 MOCK ENDPOINT - Dev only; disabled in production to prevent info disclosure
if (!IS_PRODUCTION) {
    app.get(["/api/mock", "/api/v1/mock"], (req, res) => {
        res.json({ success: true, message: "Backend OK", timestamp: new Date().toISOString(), port: ACTIVE_PORT });
    });
}

// 📰 FEED ENDPOINT — returns published question banks as the homepage content feed.
app.get(["/api/v1/feed", "/api/feed"], async (req, res) => {
    try {
        const { default: QuestionBank } = await import("./models/QuestionBank.js");
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(20, parseInt(req.query.limit) || 10);
        const skip = (page - 1) * limit;

        const [banks, total] = await Promise.all([
            QuestionBank.find({ isPublished: true })
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .select("_id title subject difficulty totalQuestions coverImage slug")
                .lean(),
            QuestionBank.countDocuments({ isPublished: true }),
        ]);

        res.json({
            success: true,
            feed: banks,
            pagination: { page, limit, total, pages: Math.ceil(total / limit) },
        });
    } catch (err) {
        console.error("🔥 Feed Error:", err.message);
        res.status(500).json({ success: false, message: "Feed unavailable" });
    }
});

// ========================================================================================================
// 🛑 PHASE 15: FRONTEND SERVING & ERROR HANDLERS (CRITICAL FIX)
// ========================================================================================================

const frontendDistPath = path.join(__dirname, "../aipc-frontend/dist");
app.use(express.static(frontendDistPath));

// Cache existsSync result at startup — avoids filesystem call on every SPA request
const INDEX_HTML_PATH = path.join(frontendDistPath, "index.html");
const INDEX_HTML_EXISTS = fs.existsSync(INDEX_HTML_PATH);

// SPA fallback — serves index.html for all non-API GET requests
app.use((req, res, next) => {
    const apiPrefixes = ['/api', '/uploads', '/socket.io', '/ai'];
    if (apiPrefixes.some(prefix => req.originalUrl.startsWith(prefix))) {
        return next(); 
    }
    
    if (req.method === 'GET') {
        if (INDEX_HTML_EXISTS) {
            return res.sendFile(INDEX_HTML_PATH);
        }
        return res.status(404).send("Frontend not deployed.");
    }
    next();
});

// API 404 — log real misses; skip noisy bot/scanner fingerprints (see exploitProbe middleware).
app.use((req, res) => {
    if (!shouldSilence404Log(req)) {
        console.warn(`⚠️ [404 MISSING ROUTE] Method: ${req.method} | URL: ${req.originalUrl}`);
    }
    res.status(404).json({ success: false, message: "Endpoint not found." });
});

app.use((err, req, res, next) => {
    const status = Number(err?.status ?? err?.statusCode) || 500;
    const safeBody = adminXRayMaskSecrets(req.body ?? {});

    // If the `cors` package rejected the origin it calls next(err) without setting ACAO — browsers show a misleading
    // "no Access-Control-Allow-Origin" message. Mirror successful CORS for allowed origins on error responses.
    const origin = req.headers.origin;
    if (origin && isBrowserOriginAllowedCached(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.append('Vary', 'Origin');
    }

    if (status >= 500) {
        const payload = {
            requestId: req.id,
            method: req.method,
            url: req.originalUrl,
            body: safeBody,
            errorName: err?.name,
            errorMessage: err?.message,
            stack: err?.stack || String(err),
        };
        console.error('[GLOBAL-500] Express error handler', JSON.stringify(payload));
        console.error('[GLOBAL-500] Stack:\n', err?.stack || err);
        try {
            if (errorLogStream?.writable) {
                errorLogStream.write(
                    `[${new Date().toISOString()}] [GLOBAL-500] ${req.method} ${req.originalUrl} | ${err?.name}: ${err?.message}\n${err?.stack || ''}\nBody: ${JSON.stringify(safeBody)}\n`
                );
            }
        } catch (_) {
            /* avoid secondary throw from logging */
        }
    } else {
        console.error('[ExpressError]', req.method, req.originalUrl, err?.message || err);
    }

    const clientMessage =
        status >= 500 && IS_PRODUCTION ? 'Server Error' : (err?.message || 'Server Error');
    res.status(status).json({ success: false, message: clientMessage });
});

// ========================================================================================================
// 🏁 PHASE 16: SERVER IGNITION & LIFECYCLE MANAGEMENT
// ========================================================================================================

const startServer = async () => {
    console.log("⚙️  Igniting Titan Core (Audit Fixes Applied)...");

    try {
        // 🔥 1. START HYBRID DB ENGINE
        // This connects Mongo, Sets up Oracle Pool, and Starts Sync Workers
        await TitanDB.init();
        global.SERVER_HEALTH.dbConnection = true;

        try {
            const { seedAiProvidersIfEmpty } = await import("./config/seedAiProviders.js");
            await seedAiProvidersIfEmpty();
        } catch (seedErr) {
            console.warn("⚠️  [seedAiProviders] Non-fatal:", seedErr.message);
        }

        try {
            const { loadAiKeysFromRedis } = await import("./services/aiKeyManager.js");
            await loadAiKeysFromRedis();
        } catch (keyErr) {
            console.warn("⚠️  [AIKeyManager] Non-fatal:", keyErr.message);
        }

    } catch (err) {
        console.error("💥 CRITICAL FAILURE: Database Engine Refused to Start.");
        console.error("   👉 Reason:", err.message);
        process.exit(1);
    }

    // 🔥 Create HTTP server so Socket.io can attach
    const httpServer = http.createServer(app);
    // Keep connections warm for repeat API clients (reduces TCP/TLS handshakes behind proxies)
    httpServer.keepAliveTimeout = 65_000;
    httpServer.headersTimeout = 66_000;
    const server = httpServer;

    const manualKillHint = (port) =>
        process.platform === "win32"
            ? `netstat -ano | findstr :${port}`
            : `sudo lsof -i :${port}`;

    const listPidsByPort = (port) => {
        if (process.platform === "win32") {
            try {
                const out = execSync(`netstat -ano | findstr :${port}`, { encoding: "utf8" });
                return Array.from(
                    new Set(
                        out
                            .split("\n")
                            .map((line) => line.trim())
                            .filter(Boolean)
                            .map((line) => line.split(/\s+/).pop())
                            .filter((pid) => /^\d+$/.test(pid) && pid !== "0")
                    )
                );
            } catch (_) {
                return [];
            }
        }

        try {
            const out = execSync(`lsof -ti :${port}`, { encoding: "utf8" });
            return Array.from(new Set(out.split("\n").map((s) => s.trim()).filter(Boolean)));
        } catch (_) {
            return [];
        }
    };

    const tryFreePort = (port) => {
        const pids = listPidsByPort(port);
        if (!pids.length) return false;

        let killed = 0;
        for (const pid of pids) {
            try {
                if (process.platform === "win32") {
                    execSync(`taskkill /PID ${pid} /F`, { stdio: "ignore" });
                } else {
                    execSync(`kill -9 ${pid}`, { stdio: "ignore" });
                }
                killed += 1;
            } catch (_) {}
        }

        if (killed > 0) {
            console.log(`✅ Freed port ${port} by stopping ${killed} process(es).`);
            return true;
        }
        return false;
    };

    const listenOnPort = (port) =>
        new Promise((resolve, reject) => {
            const onError = (err) => {
                server.off("listening", onListening);
                reject(err);
            };
            const onListening = () => {
                server.off("error", onError);
                resolve(port);
            };

            server.once("error", onError);
            server.once("listening", onListening);
            server.listen(port, "0.0.0.0");
        });

    const startListeningWithFallback = async () => {
        const portsToTry = Array.from(new Set([PRIMARY_PORT, FALLBACK_PORT]));

        for (let i = 0; i < portsToTry.length; i += 1) {
            const port = portsToTry[i];

            try {
                return await listenOnPort(port);
            } catch (err) {
                if (err?.code !== "EADDRINUSE") throw err;

                console.warn(`\n⚠️  Port ${port} is already in use. Attempting to free it...`);
                const freed = tryFreePort(port);

                if (freed) {
                    try {
                        await new Promise((r) => setTimeout(r, 1200));
                        return await listenOnPort(port);
                    } catch (retryErr) {
                        if (retryErr?.code !== "EADDRINUSE") throw retryErr;
                    }
                }

                const hasNext = i < portsToTry.length - 1;
                if (hasNext) {
                    console.warn(`🔄 Retrying on fallback port ${portsToTry[i + 1]}...`);
                    continue;
                }

                console.error(`❌ Could not auto-free port ${port}.`);
                console.error(`💡 Kill manually: ${manualKillHint(port)}`);
                throw err;
            }
        }

        throw new Error("No available port found");
    };

    // ⚡ Listen FIRST — API + health accept traffic before Socket.io / crons finish booting
    ACTIVE_PORT = await startListeningWithFallback();
    global.SERVER_HEALTH.status = "ONLINE";
    console.log(`⚡ [BOOT] HTTP listening on :${ACTIVE_PORT} — deferring sockets/workers`);

    const startDeferredServices = async () => {
    // 🔥 RAPID FIRE: Initialize Socket.io (memory-safe config for 1GB VPS)
    const { Server: SocketIOServer } = await import("socket.io");
    const io = new SocketIOServer(httpServer, {
        cors: {
            origin: (origin, callback) => {
                if (!origin) return callback(null, true);
                if (isBrowserOriginAllowedCached(origin)) return callback(null, true);
                return callback(null, false);
            },
            credentials: true,
        },
        transports: ["websocket", "polling"],
        pingTimeout: 20000,
        pingInterval: 25000,
        maxHttpBufferSize: 1e4,
        connectTimeout: 15000,
        perMessageDeflate: false,
    });

    // ⚡ STEP 1: WhatsApp Architecture — Redis Adapter for Socket.io
    // Offloads room membership and socket state from the Node.js heap into Redis.
    // Offloads room membership and socket state from the Node.js heap into Redis.
    // Helps horizontal scale and keeps RAM predictable; pair with multiple app instances + sticky sessions when you outgrow one VM.
    try {
        const { createAdapter } = await import("@socket.io/redis-adapter");
        // Dedicated pub/sub connections (a subscribed connection cannot run normal commands).
        // createAdapter() issues SUBSCRIBE immediately; with enableOfflineQueue:false that throws
        // "Stream isn't writeable" before TCP is up (see createBullMQConnection + liveBridgeSubscriber).
        const pubClient = createLocalSubscriber({ enableOfflineQueue: true });
        const subClient = createLocalSubscriber({ enableOfflineQueue: true });
        if (pubClient && subClient) {
            io.adapter(createAdapter(pubClient, subClient));
            console.log("⚡ [SOCKET.IO] Redis Adapter ACTIVE — room/socket state offloaded to Redis (OOM protection ON).");
        } else {
            console.warn("⚠️ [SOCKET.IO] Redis adapter skipped — no Redis nodes (degraded mode, in-memory fallback).");
        }
    } catch (adapterErr) {
        console.warn("⚠️ [SOCKET.IO] Redis adapter init failed (non-fatal — falling back to in-memory):", adapterErr.message);
    }

    // Mount Rapid Fire namespace
    const { initRapidFireSocket } = await import("./socket/rapidFireSocket.js");
    initRapidFireSocket(io);

    const { initPollSocket } = await import("./socket/pollSocket.js");
    initPollSocket(io);

    const { initSocialMessagingSocket } = await import("./socket/socialMessagingSocket.js");
    initSocialMessagingSocket(io);

    // 🌉 Start the live-server → backend event subscriber (deferred — avoids startup CPU storm).
    setTimeout(async () => {
        try {
            const { startLiveBridgeSubscriber } = await import("./services/liveBridgeSubscriber.js");
            await startLiveBridgeSubscriber();
        } catch (bridgeErr) {
            console.warn("⚠️ [Server] liveBridgeSubscriber failed to start (non-fatal):", bridgeErr.message);
        }
    }, 45000).unref();

    // ⚡ STEP 2: WhatsApp Architecture — Notification Buffer Worker
    // Flushes Redis-buffered SocialNotifications to MongoDB every 30s using insertMany().
    // Eliminates N+1 write-lock bombs from per-event SocialNotification.create() calls.
    try {
        startNotificationWorker();
    } catch (notifWorkerErr) {
        console.warn("⚠️ [Server] NotificationWorker failed to start (non-fatal):", notifWorkerErr.message);
    }

    try {
        startDirectMessageQueueWorker();
    } catch (dmQueueErr) {
        console.warn("⚠️ [Server] DirectMessageQueue worker failed to start (non-fatal):", dmQueueErr.message);
    }

    // 🧠 Start the User Retention Engine (FCM cron jobs).
    // Schedules: inactivity check (every 2h) + daily reward reminder (8 AM IST).
    try {
        startRetentionEngine();
    } catch (retentionErr) {
        console.warn("⚠️ [Server] RetentionEngine failed to start (non-fatal):", retentionErr.message);
    }

    try {
        startAutoPilotFomoCron();
    } catch (fomoErr) {
        console.warn("⚠️ [Server] AutoPilot FOMO cron failed to start (non-fatal):", fomoErr.message);
    }

    // 🎯 Start the AI Placement Nudge Scheduler (placement-specific push notifications).
    try {
        startPlacementNudgeScheduler();
    } catch (nudgeErr) {
        console.warn("⚠️ [Server] PlacementNudgeScheduler failed to start (non-fatal):", nudgeErr.message);
    }

    try {
        startScheduledPushCron();
    } catch (schedPushErr) {
        console.warn("⚠️ [Server] Scheduled push cron failed to start (non-fatal):", schedPushErr.message);
    }

    try {
        const { startCompetitorSuggestPushCron } = await import("./services/competitorSuggestPushService.js");
        startCompetitorSuggestPushCron();
    } catch (compSuggestErr) {
        console.warn("⚠️ [Server] CompetitorSuggestPush cron failed to start (non-fatal):", compSuggestErr.message);
    }

    // Defer cron jobs 45s after boot to avoid CPU starvation during startup storm
    setTimeout(() => {
        console.log("⏰ [Server] Starting deferred cron jobs (45s post-boot)...");
        try {
            startStoryCleanupCron();
        } catch (storyCronErr) {
            console.warn("⚠️ [Server] Story cleanup cron failed to start (non-fatal):", storyCronErr.message);
        }

        try {
            startEngagementSyncCron();
        } catch (engageCronErr) {
            console.warn("⚠️ [Server] Engagement sync cron failed to start (non-fatal):", engageCronErr.message);
        }

        try {
            startMotivationCron();
        } catch (motivationCronErr) {
            console.warn("⚠️ [Server] AI motivation cron failed to start (non-fatal):", motivationCronErr.message);
        }

        try {
            startMotivScriptCron();
        } catch (motivScriptErr) {
            console.warn("⚠️ [Server] Motivation script grow cron failed to start (non-fatal):", motivScriptErr.message);
        }

        try {
            startAutoLearnCron();
        } catch (autoLearnCronErr) {
            console.warn("⚠️ [Server] Auto-learn cron failed to start (non-fatal):", autoLearnCronErr.message);
        }

        try {
            startExamPyqWeightageCron();
        } catch (pyqWeightageErr) {
            console.warn("⚠️ [Server] PYQ weightage cron failed to start (non-fatal):", pyqWeightageErr.message);
        }

        try {
            startPyqEmbeddingCron();
        } catch (pyqEmbedErr) {
            console.warn("⚠️ [Server] PYQ embedding cron failed to start (non-fatal):", pyqEmbedErr.message);
        }

        try {
            startGroupMessageArchiveCron();
        } catch (groupArchiveCronErr) {
            console.warn("⚠️ [Server] Group archive cron failed to start (non-fatal):", groupArchiveCronErr.message);
        }

        try {
            startDmMediaCleanupCron();
        } catch (dmMediaCronErr) {
            console.warn("⚠️ [Server] DM media cleanup cron failed to start (non-fatal):", dmMediaCronErr.message);
        }

        try {
            startExamCountdownReminderCron();
        } catch (examCdCronErr) {
            console.warn("⚠️ [Server] Exam countdown reminder cron failed (non-fatal):", examCdCronErr.message);
        }

        try {
            startDailyExamPushCron();
        } catch (dailyExamPushErr) {
            console.warn("⚠️ [Server] Daily exam push cron failed (non-fatal):", dailyExamPushErr.message);
        }

        try {
            startWeeklyTopperResetCron();
        } catch (weeklyTopperErr) {
            console.warn("⚠️ [Server] Weekly topper reset cron failed (non-fatal):", weeklyTopperErr.message);
        }

        try {
            startKbcDailyCaResetCron();
        } catch (kbcCaErr) {
            console.warn("⚠️ [Server] KBC Daily CA cron failed (non-fatal):", kbcCaErr.message);
        }

        try {
            startCreatorAutomationCron();
        } catch (creatorAutoErr) {
            console.warn("⚠️ [Server] Creator automation cron failed (non-fatal):", creatorAutoErr.message);
        }

        try {
            startPracticeArchiveCleanupCron();
        } catch (paErr) {
            console.warn("⚠️ [Server] Practice archive cleanup cron failed (non-fatal):", paErr.message);
        }
    }, 45_000);

    console.log("⚡ [BOOT] Deferred services online (sockets, workers, crons)");
    };

    void startDeferredServices().catch((deferErr) => {
        console.warn("⚠️ [Server] Deferred services partial failure:", deferErr?.message || deferErr);
    });

    // Post-boot spike warm — L1+L2 hot paths (~1ms) within seconds of PM2 reload
    setTimeout(() => {
        import("./services/spikeCacheWarm.js")
            .then((m) => m.warmSpikeCaches({ passes: 2 }))
            .catch((e) => console.warn("⚠️ [SPIKE WARM] post-boot skipped:", e?.message));
    }, 4000).unref();

    console.log(`
        =======================================================
        🚀 TITAN SERVER LIVE (v5000.STABLE_FINAL_PATCHED)
        🌍 PORT: ${ACTIVE_PORT}
        🌐 ENV : ${process.env.NODE_ENV}
        💾 MEM : Limit ${MEMORY_LIMIT_MB}MB
        🔥 DB  : HYBRID (Mongo + Oracle Sync Active)
        ⚡ WORKER: Active (Polling mode)
        🎮 GAME: Rapid Fire Socket.io /rapid-fire
        =======================================================
        `);

    // 🔥 FIX: Nginx 502 Bad Gateway Optimizations
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;

    // 🧹 Periodic minor GC — runs every 10 min during low-traffic windows
    // Only active when --expose-gc flag is set (production ecosystem.config.cjs).
    // Uses minor (scavenge) GC to avoid blocking the event loop.
    if (typeof global.gc === 'function') {
        const _gcInterval = setInterval(() => {
            try {
                const rss = process.memoryUsage().rss / 1024 / 1024;
                if (rss > 280) {
                    global.gc(true); // true = minor/incremental GC (non-blocking scavenge)
                    const after = process.memoryUsage().rss / 1024 / 1024;
                    if (rss - after > 5) console.log(`🧹 [GC] Freed ${(rss - after).toFixed(0)}MB (${after.toFixed(0)}MB → ${rss.toFixed(0)}MB)`);
                }
            } catch (_) { /* ignore */ }
        }, 10 * 60 * 1000).unref(); // .unref() so GC timer doesn't prevent process exit
    }

    const shutdown = (signal) => {
        global.SERVER_HEALTH.status = 'SHUTTING_DOWN';
        console.log(`\n🛑 ${signal} RECEIVED. Draining connections...`);

        try {
            clearInterval(logInterval);
        } catch (_) {
            /* ignore */
        }
        try {
            // Stop WorkerService polling interval FIRST so the event loop can drain cleanly.
            // Without this, the discarded setInterval keeps Node alive past kill_timeout,
            // forcing PM2 to use SIGKILL instead of graceful SIGTERM.
            TitanDB.shutdown();
            stopStoryCleanupCron();
            stopEngagementSyncCron();
            stopMotivationCron();
            stopAutoLearnCron();
            stopExamPyqWeightageCron();
            stopPyqEmbeddingCron();
            stopGroupMessageArchiveCron();
            stopDmMediaCleanupCron();
            stopExamCountdownReminderCron();
            stopWeeklyTopperResetCron();
            stopKbcDailyCaResetCron();
            stopCreatorAutomationCron();
            stopPracticeArchiveCleanupCron();
            stopScheduledPushCron();
            stopRetentionEngine();
            stopAutoPilotFomoCron();
            stopNotificationWorker().catch(() => {}); // Final drain of notif buffer
            stopDirectMessageQueueWorker().catch(() => {}); // Final drain of DM write queue
        } catch (cronStopErr) {
            console.warn("⚠️ [Server] Cron stop (non-fatal):", cronStopErr?.message || cronStopErr);
        }

        server.close(async () => {
            console.log("⚡ HTTP Server Closed.");
            flushLogs();
            try {
                console.log("✅ Titan Shutdown Complete.");
                process.exit(0);
            } catch (e) {
                console.error("Error during shutdown:", e);
                process.exit(1);
            }
        });

        setTimeout(() => {
            console.error("🔥 Forced Shutdown (Timeout)");
            process.exit(1);
        }, 10000);
    };

    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
};

startServer().catch((err) => {
    console.error("💥 [FATAL] Startup failed:", err);
    process.exit(1);
});

export default app;
