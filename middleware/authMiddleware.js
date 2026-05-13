/**
 * ========================================================================================================
 * 🛡️ TITAN AUTHENTICATION CORE (v2077.STABLE - MEMORY SAFE)
 * ========================================================================================================
 * * 👤 Author          : Nasim Bhay (System Architect)
 * * 🎯 Goal            : Bank-Grade Security with Zero Memory Leaks
 * * 🏗️ Architecture    : In-Memory Defense + Lean DB Queries + RSS Guard
 * * ------------------------------------------------------------------------------------------------------
 * * 🚀 FIXES:
 * * 1. ✅ Robust Token Extraction (Handles malformed headers).
 * * 2. 🔍 Explicit Logging for Missing Users (Fixes silent 401).
 * * 3. 🧠 Memory Watchdog & Fast-Path Logic Active.
 * ========================================================================================================
 */

import jwt from "jsonwebtoken";
import v8 from "v8"; // Native V8 engine access for memory stats
import User from "../models/userModel.js";
import { serror } from "../utils/structuredLog.js";

/** Normalize x-device-id the same way as social/token routes (max 128 alnum, underscore, hyphen). */
function sanitizeDeviceIdHeader(raw) {
    if (!raw) return "";
    return String(raw).trim().replace(/[^a-zA-Z0-9_\-]/g, "").substring(0, 128);
}

// ========================================================================================================
// 1. ⚙️ CORE CONFIGURATION & TUNING
// ========================================================================================================

const _authMaxRss = Number(process.env.AUTH_MAX_RSS_MB);
const CONFIG = {
    // 🧠 Memory Safety Limits (1GB VPS Optimization); raise AUTH_MAX_RSS_MB on larger VPS if legit spikes reject admins with 503
    MEMORY: {
        MAX_RSS_MB: Number.isFinite(_authMaxRss) && _authMaxRss > 0 ? _authMaxRss : 900,
        WARNING_MB: 800, // Warning limit (Log warning)
    },
    
    // 🛡️ Active Defense Settings
    DEFENSE: {
        MAX_FAILED_ATTEMPTS: 10,
        BAN_DURATION_MS: 15 * 60 * 1000 // 15 Minutes Temp Ban
    },

    // 🔧 Debug Flags
    DEBUG: process.env.NODE_ENV === 'development'
};

// ========================================================================================================
// 2. 🧠 IN-MEMORY SECURITY STORE (The Fortress)
// ========================================================================================================

const SecurityStore = {
    // Stores blocked User IDs (O(1) Access)
    bannedUsers: new Set(),
    
    // Stores Revoked Token Versions (userId -> minVersion)
    tokenVersions: new Map(),

    // IP Rate Tracking (IP -> Attempts)
    ipTracker: new Map(),

    // System Status
    panicMode: false,

    /**
     * Garbage Collector: Cleans up old IP records to prevent Memory Leaks
     */
    cleanup: () => {
        try {
            if (CONFIG.DEBUG) console.log("🧹 [AUTH GC] Cleaning security store...");
            SecurityStore.ipTracker.clear(); // Reset IP tracking every cycle
        } catch (e) {
            console.error("🧹 [AUTH GC] cleanup failed:", e?.message || e);
        }
    }
};

// Run GC every 1 hour
setInterval(SecurityStore.cleanup, 60 * 60 * 1000);

// ========================================================================================================
// 3. 🔍 TELEMETRY & LOGGING SYSTEM
// ========================================================================================================

const Logger = {
    info: (msg, meta) => {
        if (CONFIG.DEBUG) console.log(`ℹ️ [AUTH] ${msg}`, meta || "");
    },
    warn: (msg, meta) => console.warn(`⚠️ [AUTH WARNING] ${msg}`, meta || ""),
    error: (msg, err) => console.error(`🔥 [AUTH ERROR] ${msg}`, err.message || err),
    
    // Audit Log for Security Events
    audit: (action, userId, ip, status) => {
        if (status === 'DENIED') {
            console.warn(`🛡️ [SECURITY AUDIT] Action: ${action} | User: ${userId} | IP: ${ip} | Status: ${status}`);
        }
    }
};

// ========================================================================================================
// 4. 🏥 MEMORY GUARD (The Watchdog)
// ========================================================================================================

const checkMemoryHealth = () => {
    const memoryUsage = process.memoryUsage();
    const rssMB = Math.round(memoryUsage.rss / 1024 / 1024);

    if (rssMB > CONFIG.MEMORY.MAX_RSS_MB) {
        Logger.error(`CRITICAL MEMORY USAGE: ${rssMB}MB. Rejecting Auth Request.`);
        if (global.gc) global.gc();
        return false; // Server is unhealthy
    }

    if (rssMB > CONFIG.MEMORY.WARNING_MB) {
        Logger.warn(`High Memory Usage: ${rssMB}MB`);
    }

    return true; // Server is healthy
};

// ========================================================================================================
// 5. 🛡️ PROTECT MIDDLEWARE (THE CORE)
// ========================================================================================================

const protect = async (req, res, next) => {
    const start = Date.now();
    let token;

    try {
        // --------------------------------------------------------
        // STEP 1: INFRASTRUCTURE CHECKS
        // --------------------------------------------------------
        if (SecurityStore.panicMode) {
            return res.status(503).json({ message: "🔒 System in lockdown. Try again later." });
        }

        if (!checkMemoryHealth()) {
            return res.status(503).json({ message: "Server busy. Please wait a moment." });
        }

        // --------------------------------------------------------
        // STEP 2: TOKEN EXTRACTION (ROBUST FIX)
        // --------------------------------------------------------
        if (req.headers.authorization && req.headers.authorization.startsWith("Bearer")) {
            try {
                token = req.headers.authorization.split(" ")[1];
            } catch (e) {
                return res.status(401).json({ message: "Malformed token header" });
            }
        }

        if (!token) {
            // Logger.warn("No token provided", { ip: req.ip });
            return res.status(401).json({ message: "Not authorized, no token" });
        }

        // --------------------------------------------------------
        // STEP 3: TOKEN VERIFICATION (CPU Intensive)
        // --------------------------------------------------------
        if (!process.env.JWT_SECRET) {
            throw new Error("JWT_SECRET is missing in server config!");
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        // --------------------------------------------------------
        // STEP 4: FAST-PATH SECURITY CHECKS (In-Memory)
        // --------------------------------------------------------
        
        // 4.1 Check Ban List (O(1) Lookup)
        if (SecurityStore.bannedUsers.has(decoded.id)) {
            Logger.audit("LOGIN_ATTEMPT", decoded.id, req.ip, "DENIED (BANNED)");
            return res.status(403).json({ message: "Account suspended." });
        }

        // 4.2 Check Token Version (Instant Revocation)
        const minVersion = SecurityStore.tokenVersions.get(decoded.id) || 0;
        if (decoded.v && decoded.v < minVersion) {
            Logger.audit("TOKEN_USE", decoded.id, req.ip, "DENIED (REVOKED)");
            return res.status(401).json({ message: "Session expired. Please login again." });
        }

        // --------------------------------------------------------
        // STEP 5: DATABASE LOOKUP (Optimized)
        // --------------------------------------------------------
        
        // Use .lean() to return Plain JS Object. Saves memory.
        const user = await User.findById(decoded.id)
            .select("-password -__v") 
            .lean();

        if (!user) {
            console.error(`❌ [AUTH] User not found for ID: ${decoded.id}`); // Explicit Log
            return res.status(401).json({ message: "User no longer exists" });
        }

        // --------------------------------------------------------
        // STEP 6: DATA NORMALIZATION (Fixing the .lean() issue)
        // --------------------------------------------------------
        
        // 🔥 CRITICAL FIX: .lean() removes virtuals. Manually restore 'id'.
        user.id = user._id.toString();
        // user._id remains Object(id), user.id becomes String(id)

        // --------------------------------------------------------
        // STEP 7: FINAL VALIDATION
        // --------------------------------------------------------

        if (user.isBanned) {
            SecurityStore.bannedUsers.add(user.id); // Sync to memory
            return res.status(403).json({ message: "Account is banned" });
        }

        if (user.accountDeletedAt) {
            return res.status(401).json({ message: "User no longer exists" });
        }

        const reqDevice = sanitizeDeviceIdHeader(req.headers["x-device-id"]);
        if (
            reqDevice &&
            Array.isArray(user.blockedDeviceIds) &&
            user.blockedDeviceIds.includes(reqDevice)
        ) {
            Logger.audit("DEVICE_BLOCKED", decoded.id, req.ip, "DENIED");
            return res.status(403).json({ message: "This device is not allowed to access this account." });
        }

        req.user = user;
        
        // Debug Log Performance
        if (CONFIG.DEBUG) {
            const duration = Date.now() - start;
            if (duration > 100) Logger.warn(`Slow Auth: ${duration}ms`, { user: user.id });
        }

        next();

    } catch (error) {
        // --------------------------------------------------------
        // STEP 8: ERROR HANDLING
        // --------------------------------------------------------
        
        if (error.name === "TokenExpiredError") {
            return res.status(401).json({ message: "Session expired. Login again." });
        }
        
        if (error.name === "JsonWebTokenError") {
            Logger.audit("INVALID_TOKEN", "unknown", req.ip, "DENIED");
            return res.status(401).json({ message: "Invalid token." });
        }

        serror("authMiddleware", "protect", error, { method: req.method, path: req.originalUrl?.slice(0, 200) });
        Logger.error("Auth Exception", error);
        res.status(401).json({ message: "Not authorized." });
    }
};

// ========================================================================================================
// 6. 👑 ROLE BASED ACCESS CONTROL (RBAC)
// ========================================================================================================

/** True for admin or superadmin (case-insensitive). Use in controllers instead of hardcoding `role === 'admin'`. Subadmins are NOT staff admins. */
export const isStaffAdmin = (user) => {
    const role = user?.role?.toLowerCase?.() || "";
    return role === "admin" || role === "superadmin";
};

/**
 * Full admin, or subadmin with `analytics` — may view another user's stored exam result / report (admin panel ops).
 * Same JWT pool as {@link canAccessAdminPanel}; do not use for public routes.
 */
export const canViewAnyStudentResult = (user) => {
    if (isStaffAdmin(user)) return true;
    const role = user?.role?.toLowerCase?.() || "";
    if (role !== "subadmin") return false;
    const perms = user?.adminPermissions || [];
    return Array.isArray(perms) && perms.includes("analytics");
};

/** Admin panel JWT users: full admins + subadmins (permission-gated per route). */
export const canAccessAdminPanel = (user) => {
    const role = user?.role?.toLowerCase?.() || "";
    return role === "admin" || role === "superadmin" || role === "subadmin";
};

/**
 * Admin Guard — full admins only (student app + legacy routes that must exclude subadmins).
 * Alias {@link isAdmin} is the explicit name for `/admin/*` god-mode API routes.
 */
const admin = (req, res, next) => {
    if (isStaffAdmin(req.user)) {
        next();
    } else {
        Logger.audit("ADMIN_ACCESS", req.user?.id, req.ip, "DENIED");
        res.status(403).json({ message: "Admin privileges required." });
    }
};

/** Strict staff admin only (`admin` | `superadmin`). Same as `admin` middleware; use for god-mode routes. */
const isAdmin = admin;

/**
 * Admin panel guard — allows `subadmin` (then use requireAdminPermission on each route).
 */
const adminPanel = (req, res, next) => {
    if (canAccessAdminPanel(req.user)) {
        next();
    } else {
        Logger.audit("ADMIN_PANEL_ACCESS", req.user?.id, req.ip, "DENIED");
        res.status(403).json({ message: "Admin panel access required." });
    }
};

/**
 * Subadmins need at least one of the given permission keys. Full admins bypass.
 */
const requireAdminPermission =
    (...perms) =>
    (req, res, next) => {
        const role = req.user?.role?.toLowerCase?.() || "";
        if (role === "admin" || role === "superadmin") return next();
        if (role !== "subadmin") {
            return res.status(403).json({ message: "Insufficient permissions." });
        }
        const granted = req.user?.adminPermissions || [];
        const ok = perms.some((p) => granted.includes(p));
        if (!ok) {
            return res.status(403).json({ message: "Insufficient permissions for this area." });
        }
        next();
    };

/** Create/manage subadmins + read staff audit log — main admins only. */
const requireStaffManager = (req, res, next) => {
    const role = req.user?.role?.toLowerCase?.() || "";
    if (role === "admin" || role === "superadmin") return next();
    return res.status(403).json({ message: "Only main admins can manage staff or view this log." });
};

/** Moderation permission (e.g. POST /banks/:id/admin-action) — full admin or subadmin with `moderation`. */
export const canStaffModerate = (user) => {
    if (isStaffAdmin(user)) return true;
    const role = user?.role?.toLowerCase?.() || "";
    if (role !== "subadmin") return false;
    return (user?.adminPermissions || []).includes("moderation");
};

/**
 * Dynamic Role Guard
 */
const restrictTo = (...roles) => {
    return (req, res, next) => {
        const userRole = req.user?.role?.toLowerCase() || "";
        const allowedRoles = roles.map(r => r.toLowerCase());

        if (!allowedRoles.includes(userRole)) {
            return res.status(403).json({ message: "Permission denied." });
        }
        next();
    };
};

// ========================================================================================================
// 7. 🔌 SECURITY CONTROL API (For Admin Dashboard)
// ========================================================================================================

const SecurityController = {
    banUser: (id) => SecurityStore.bannedUsers.add(id.toString()),
    unbanUser: (id) => SecurityStore.bannedUsers.delete(id.toString()),
    revokeUserTokens: (id, version) => SecurityStore.tokenVersions.set(id.toString(), version),
    getMetrics: () => ({
        bannedCount: SecurityStore.bannedUsers.size,
        activeRevocations: SecurityStore.tokenVersions.size,
        memoryHealth: Math.round(process.memoryUsage().rss / 1024 / 1024) + " MB"
    })
};

// ========================================================================================================
// 8. EXPORTS
// ========================================================================================================

// ========================================================================================================
// 9. OPTIONAL AUTH (for public endpoints that benefit from user context if logged in)
// ========================================================================================================

/**
 * Like protect, but doesn't block if no token is provided.
 * Sets req.user if token is valid, otherwise continues without user context.
 */
const optionalAuth = async (req, res, next) => {
    try {
        if (!req.headers.authorization || !req.headers.authorization.startsWith("Bearer")) {
            return next();
        }
        const token = req.headers.authorization.split(" ")[1];
        if (!token || !process.env.JWT_SECRET) return next();

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const user = await User.findById(decoded.id).select("-password -__v").lean();
        if (user && !user.accountDeletedAt) {
            user.id = user._id.toString();
            req.user = user;
        }
    } catch (_) {
        // Silently continue without user
    }
    next();
};

export { 
    protect, 
    admin,
    isAdmin,
    adminPanel,
    requireAdminPermission,
    requireStaffManager,
    restrictTo,
    optionalAuth,
    SecurityController, 
    SecurityStore,
};
