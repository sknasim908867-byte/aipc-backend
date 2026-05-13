/**
 * ========================================================================================================
 * ⚙️ TITAN CORE ENGINE - NUCLEAR EDITION (v2026.ULTIMATE)
 * ========================================================================================================
 * * Author          : Nasim Bhay & Gemini AI
 * * Architecture    : Autonomous Defensive System (ADS)
 * * Environment     : Low Resource (1GB VPS) / High Traffic (50k+ Concurrent)
 * * Capabilities    :
 * 1. Adaptive Load Shedding (CPU/RAM Aware)
 * 2. Cost-Based Rate Limiting Economics
 * 3. Structural Payload Inspection (Anti-DoS)
 * 4. Cache Stampede Prevention (Jitter)
 * ========================================================================================================
 */

import { monitorEventLoopDelay } from 'perf_hooks';
import os from 'os';

// ==================================================================
// 📊 REAL-TIME TELEMETRY SYSTEM
// ==================================================================

// Monitor Event Loop Lag (Resolution: 10ms)
// Used to detect CPU saturation before the server freezes.
const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
loopMonitor.enable();

// ==================================================================
// 1️⃣ SYSTEM CONFIGURATION (THE BRAIN)
// ==================================================================

export const CONFIG = {
    // ---------------------------------------------------------
    // ⚡ PERFORMANCE TUNING (Pagination & Data Flow)
    // ---------------------------------------------------------
    PAGINATION: {
        MAX_PAGE_SIZE: 50,       // Absolute Hard Limit (Prevent RAM explosion)
        DEFAULT_PAGE_SIZE: 10,   // Safe Fallback
        MAX_DEEP_PAGE: 1000,     // Stop "skip(1000000)" CPU kills
        ALLOW_UNLIMITED: false   // Never allow limit=0 (Dumps entire DB)
    },

    // ---------------------------------------------------------
    // 💾 CACHING STRATEGY (Redis/Memory)
    // ---------------------------------------------------------
    CACHE: {
        // Base Time-To-Live (Seconds)
        TTL_LIST: 60,            // Hot Lists (1 min)
        TTL_DETAIL: 300,         // Static Details (5 mins)
        TTL_ANSWERS: 600,        // Answer Keys (10 mins)
        TTL_USER_SESSION: 3600,  // User Sessions (1 hour)
        
        // Anti-Stampede Logic
        JITTER_PCT: 0.15,        // 15% Random Variance
        
        // Circuit Breaker
        MAX_KEY_SIZE: 1024 * 10, // 10KB Max Key Size
        COMPRESSION_THRESHOLD: 1024 // Compress if > 1KB
    },

    // ---------------------------------------------------------
    // 🛡️ ADAPTIVE RATE LIMITING (Cost Economics)
    // ---------------------------------------------------------
    RATE_LIMIT: {
        WINDOW_MS: 60 * 1000, // 1 Minute Standard Window
        
        // Request Budgets (Tokens per IP per Window)
        BUDGETS: {
            GUEST: 50,           // Unknown IPs
            STUDENT: 300,        // Logged in Students
            ADMIN: 1000,         // Admins
            SYSTEM: 5000         // Internal Services
        },

        // ⚖️ ACTION COSTS (Token Consumption)
        // Heavier actions consume more budget.
        COSTS: {
            READ_LIGHT: 1,       // e.g., Get Exam List
            READ_HEAVY: 3,       // e.g., Search with Regex
            WRITE_LIGHT: 5,      // e.g., Save Progress
            WRITE_HEAVY: 10,     // e.g., Create Exam, Upload File
            AUTH_ACTION: 15,     // e.g., Login/Register (Brute Force Protect)
            COMPUTE_HEAVY: 20    // e.g., Generate Report, PDF
        }
    },

    // ---------------------------------------------------------
    // 🧠 SYSTEM SURVIVAL GUARDS (1GB VPS Optimized)
    // ---------------------------------------------------------
    SYSTEM: {
        // Memory Limits (Panic Thresholds) — tuned for 1GB VPS / PM2 max_memory_restart 512M
        MAX_HEAP_MB: 380,              // Shed load at 380MB heap — well before PM2 restarts at ~512MB RSS
        MAX_RSS_MB: 800,               // Total process memory cap (server has 952MB total RAM)
        
        // CPU Limits
        MAX_EVENT_LOOP_LAG_MS: 250,    // If Lag > 250ms -> Shed Load
        
        // Concurrency
        MAX_CONCURRENT_REQUESTS: 2000, // Global Hard Cap
        
        // Timeouts
        API_TIMEOUT_MS: 5000,          // 5s Hard Timeout for HTTP
        DB_QUERY_TIMEOUT_MS: 3000,     // 3s Timeout for Mongo
        REDIS_TIMEOUT_MS: 2000         // 2s Timeout for Cache
    },

    // ---------------------------------------------------------
    // 🔒 SECURITY HARDENING (Deep Inspection)
    // ---------------------------------------------------------
    SECURITY: {
        MAX_QUERY_DEPTH: 5,            // Prevent Deep Nesting DoS
        MAX_ARRAY_LENGTH: 100,         // Prevent Loop DoS
        MAX_BODY_SIZE_KB: 100,         // Strict Payload Size
        
        // Blocklist
        IP_BAN_THRESHOLD: 50,          // Ban after 50 violations
        IP_BAN_DURATION_SEC: 3600,     // 1 Hour Ban
        
        // Headers
        REQUIRED_HEADERS: ['user-agent']
    },

    // ---------------------------------------------------------
    // 🚦 FEATURE FLAGS (Instant Toggle)
    // ---------------------------------------------------------
    FEATURES: {
        CIRCUIT_BREAKER: true,    // Database Protection
        STRICT_MODE: true,        // Reject Unknown Query Params
        MAINTENANCE_MODE: false,  // Emergency Kill Switch
        READ_ONLY_MODE: false,    // Disable Writes (Migration)
        PRACTICE_ENABLED: true,   // Practice Engine Status
        COMPRESSION: true,        // Gzip Response
        DETAILED_LOGS: false      // Turn off in Production
    }
};


// ==================================================================
// 2️⃣ INTELLIGENT ENFORCEMENT ENGINE
// ==================================================================

/**
 * 📊 SYSTEM HEALTH CHECKER
 * Analyzes CPU Lag and Memory Pressure to determine Server Health.
 * @returns {Object} Health Status { isOverloaded, reason, metrics }
 */
export const getSystemHealth = () => {
    if (typeof process === 'undefined') return { isOverloaded: false };

    const memUsage = process.memoryUsage();
    const heapUsedMB = Math.round(memUsage.heapUsed / 1024 / 1024);
    const loopLagMS = loopMonitor.mean / 1e6; // nanoseconds to milliseconds

    let isOverloaded = false;
    let reason = 'OK';

    // Check Memory
    if (heapUsedMB > CONFIG.SYSTEM.MAX_HEAP_MB) {
        isOverloaded = true;
        reason = `Memory Critical: ${heapUsedMB}MB`;
    } 
    // Check CPU Lag
    else if (loopLagMS > CONFIG.SYSTEM.MAX_EVENT_LOOP_LAG_MS) {
        isOverloaded = true;
        reason = `CPU Saturation: ${loopLagMS.toFixed(2)}ms Lag`;
    }

    return {
        isOverloaded,
        reason,
        metrics: {
            heap: heapUsedMB,
            lag: loopLagMS.toFixed(2)
        }
    };
};

/**
 * ⚖️ COST CALCULATOR
 * Determines the 'Weight' of a request based on user role and action.
 * @param {string} role - USER, ADMIN, SYSTEM
 * @param {string} action - READ_LIGHT, WRITE_HEAVY etc.
 */
export const calculateRequestCost = (role = 'GUEST', action = 'READ_LIGHT') => {
    const budget = CONFIG.RATE_LIMIT.BUDGETS[role] || CONFIG.RATE_LIMIT.BUDGETS.GUEST;
    const cost = CONFIG.RATE_LIMIT.COSTS[action] || 1;
    
    return {
        cost,
        remainingBudget: (budget - cost), // Logic handled by RateLimiter middleware
        isAllowed: cost <= budget
    };
};

/**
 * 🎲 JITTER GENERATOR
 * Adds randomness to Cache TTL to prevent Thundering Herd Problem.
 * @param {number} baseTTL - Base seconds
 * @returns {number} Jittered seconds
 */
export const getJitterTTL = (baseTTL) => {
    if (!baseTTL) return 60;
    const variance = Math.floor(baseTTL * CONFIG.CACHE.JITTER_PCT);
    // Random between (Base) and (Base + Variance)
    return baseTTL + Math.floor(Math.random() * variance);
};

/**
 * 📏 PAGINATION POLICE
 * Strictly enforces limits to prevent database scans.
 * @param {any} pageInput 
 * @param {any} limitInput 
 */
export const sanitizePagination = (pageInput, limitInput) => {
    let page = parseInt(pageInput, 10);
    let limit = parseInt(limitInput, 10);

    // Validate Page
    if (isNaN(page) || page < 1) page = 1;
    if (page > CONFIG.PAGINATION.MAX_DEEP_PAGE) page = CONFIG.PAGINATION.MAX_DEEP_PAGE;

    // Validate Limit
    if (isNaN(limit) || limit < 1) limit = CONFIG.PAGINATION.DEFAULT_PAGE_SIZE;
    if (limit > CONFIG.PAGINATION.MAX_PAGE_SIZE) limit = CONFIG.PAGINATION.MAX_PAGE_SIZE;

    return {
        page,
        limit,
        skip: (page - 1) * limit
    };
};

/**
 * 🕵️ STRUCTURAL INSPECTOR (Recursive)
 * Validates Object Depth and Array Length to prevent parsing attacks.
 * @param {Object} obj - The payload
 * @param {number} depth - Current depth
 */
export const validateStructure = (obj, depth = 0) => {
    // 1. Check Depth
    if (depth > CONFIG.SECURITY.MAX_QUERY_DEPTH) return false;

    // 2. Check Array Length
    if (Array.isArray(obj)) {
        if (obj.length > CONFIG.SECURITY.MAX_ARRAY_LENGTH) return false;
        // Recurse arrays
        for (const item of obj) {
            if (typeof item === 'object' && item !== null) {
                if (!validateStructure(item, depth + 1)) return false;
            }
        }
        return true;
    }

    // 3. Recurse Objects
    if (typeof obj === 'object' && obj !== null) {
        // Check key count (CPU Guard)
        if (Object.keys(obj).length > CONFIG.SECURITY.MAX_ARRAY_LENGTH) return false;

        for (const key in obj) {
            if (!validateStructure(obj[key], depth + 1)) return false;
        }
    }

    return true;
};


// ==================================================================
// 3️⃣ GLOBAL PROTECTION MIDDLEWARE (Plug & Play)
// ==================================================================

/**
 * 🔥 OVERLOAD GUARD
 * Drops requests immediately if server is dying.
 * Attach FIRST in app.js
 */
export const overloadGuard = (req, res, next) => {
    // Bypass for Admins (So they can fix things)
    // Assuming req.user is populated by Auth middleware later, 
    // but overload guard usually runs before auth body parsing.
    // So we strictly check system health.
    
    const health = getSystemHealth();

    if (health.isOverloaded) {
        // Log the incident (Throttle logs in prod)
        if (Math.random() < 0.05) { // Log only 5% of dropped requests to save I/O
            console.warn(`🔥 [LOAD SHEDDING] Dropped req: ${health.reason}`);
        }

        res.setHeader('Retry-After', 30); // Tell client to wait 30s
        res.setHeader('X-System-Status', 'Overloaded');
        
        return res.status(503).json({
            success: false,
            error: "Server is under extreme load. Automatic protection active. Please wait 30 seconds."
        });
    }

    // Pass Health Metrics to Request for logging later
    req.systemHealth = health.metrics;
    next();
};

/**
 * 🧱 STRUCTURE GUARD
 * Validates Body Structure before Controller processing.
 */
export const structureGuard = (req, res, next) => {
    // Skip for GET requests (usually no body)
    if (req.method === 'GET' || !req.body) return next();

    if (!validateStructure(req.body)) {
        console.warn(`⚠️ [SECURITY] Structural Violation from IP: ${req.ip}`);
        return res.status(400).json({
            success: false,
            error: "Payload complexity limits exceeded (Depth/Length). Request rejected."
        });
    }
    next();
};

/**
 * 🚧 MAINTENANCE MODE GUARD
 * Instantly rejects traffic if Maintenance Flag is ON.
 */
export const maintenanceGuard = (req, res, next) => {
    if (CONFIG.FEATURES.MAINTENANCE_MODE) {
        // Allow Admins via special header if needed
        if (req.headers['x-admin-secret'] === process.env.ADMIN_SECRET) return next();

        return res.status(503).json({
            success: false,
            message: "System is currently undergoing scheduled maintenance. We will be back shortly."
        });
    }
    next();
};

// ==================================================================
// 4️⃣ EXPORT WRAPPER
// ==================================================================

export default {
    ...CONFIG,
    // Utilities
    getSystemHealth,
    calculateRequestCost,
    getJitterTTL,
    sanitizePagination,
    validateStructure,
    // Middleware
    overloadGuard,
    structureGuard,
    maintenanceGuard
};
