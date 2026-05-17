/**
 * ======================================================================================
 * 🛡️ TITAN AUTH ROUTE GATEWAY (v2030.BUGFIXED - STABLE)
 * ======================================================================================
 * * 👤 Author          : Nasim Bhay
 * * 🎯 Architecture    : Route-Level Firewall + Validation Layer
 * * 🐛 Fixed           : 404 on Update Profile, Phone Login Validation
 * ======================================================================================
 */

import express from "express";

// ======================================================
// 1. CONTROLLER IMPORTS
// ======================================================
import { 
    checkStatus, 
    login, 
    register, 
    googleLogin,
    facebookLogin,
    truecallerOAuthLogin,
    refreshToken, 
    logout, 
    forgotPassword, 
    resetPassword, 
    updateProfile, 
    getMe, 
    changePassword,
    syncEmailFromFirebase,
    syncPasswordWithFirebase,
    verifySession, 
    adminLogin, 
    testController,
    syncUser,
    completeProfile,
    deleteAccount,
    heartbeat,
} from "../controllers/authController.js";

// ======================================================
// 2. MIDDLEWARE IMPORTS
// ======================================================
import { protect, adminPanel, requireAdminPermission } from "../middleware/authMiddleware.js";
import { limiter, getClientIp } from "../utils/security.js";

const router = express.Router(); 

// ======================================================
// 3. SECURITY CONFIGURATION
// ======================================================
const ROUTE_CONFIG = {
    MAX_PAYLOAD: "50kb", 
    MAINTENANCE_MSG: "🚧 Auth System is in Maintenance Mode.",
    ALLOWED_METHODS: ["POST", "GET", "PUT", "DELETE", "OPTIONS"],
    REGEX: {
        EMAIL: /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    }
};

// ======================================================
// 4. SECURITY UTILITIES
// ======================================================

const logSecurityEvent = (type, req, reason) => {
    const ip = getClientIp(req);
    const timestamp = new Date().toISOString();
    if (process.env.NODE_ENV !== 'production') {
        console.warn(`[🛡️ ROUTE GUARD] ${timestamp} | Type: ${type} | IP: ${ip} | Reason: ${reason}`);
    }
};

const inputSanitizer = (req, res, next) => {
    if (req.body && typeof req.body === 'object') {
        for (const key in req.body) {
            if (typeof req.body[key] === 'string') {
                req.body[key] = req.body[key].trim();
                // Don't lowercase password or unknown fields blindly
                if (key === 'email') req.body[key] = req.body[key].toLowerCase();
            }
        }
    }
    next();
};

const validateAuthRequest = (req, res, next) => {
    if (req.method === 'GET' || req.method === 'OPTIONS') return next();
    if (req.method === 'DELETE') return next();

    // Skip validation for Google and Status Check
    const skipPaths = ['/google', '/facebook', '/check-status'];
    if (skipPaths.some(path => req.path.includes(path))) return next();

    const { email, phone, password } = req.body;
    const path = req.path;

    // Login/Register Validation
    // NOTE: Check /admin-login before /login because "admin-login" contains the substring "login".
    if (path.includes('/admin-login')) {
        if (!email || typeof password !== 'string' || password.trim() === '') {
            return res.status(400).json({ success: false, message: "Email and Password are required." });
        }
    } else if (path.includes('/register')) {
        // User schema requires email; phone-only would fail later with a confusing 500.
        const emailOk = email && typeof email === 'string' && email.trim() !== '';
        const passOk = password != null && String(password).length > 0;
        if (!emailOk || !passOk) {
            if (process.env.AUTH_DEBUG_SIGNUP === 'true') {
                console.warn('[AUTH-SIGNUP-DEBUG] /register guard reject', {
                    ip: getClientIp(req),
                    reason: !emailOk ? 'email' : 'password',
                    hasPhone: !!(phone && String(phone).trim()),
                });
            }
            return res.status(400).json({ success: false, message: "Email and Password are required." });
        }
    } else if (path.includes('/login')) {
        if (!(email || phone) || !password) {
            return res.status(400).json({ success: false, message: "Email/Phone and Password are required." });
        }
    }

    // Email Regex Check (Only if email is present)
    if (email && !ROUTE_CONFIG.REGEX.EMAIL.test(email)) {
        return res.status(400).json({ success: false, message: "Invalid Email Format." });
    }

    next();
};

// ======================================================
// 5. SECURITY LAYERS
// ======================================================

const rateLimiterMiddleware = async (req, res, next) => {
    if (req.method === 'OPTIONS') return next();

    let ip;
    try {
        ip = getClientIp(req);
    } catch (e) {
        return next(e);
    }
    try {
        await limiter.consume(ip);
        next();
    } catch (rej) {
        logSecurityEvent("RATE_LIMIT_BLOCK", req, "Too many requests");
        return res.status(429).json({ 
            success: false, 
            message: "Too many attempts. Please wait a moment." 
        });
    }
};

const methodGuard = (req, res, next) => {
    if (!ROUTE_CONFIG.ALLOWED_METHODS.includes(req.method)) {
        return res.status(405).json({ success: false, message: "🚫 Method Not Allowed" });
    }
    next();
};

const maintenanceGuard = (req, res, next) => {
    if (process.env.AUTH_MAINTENANCE_MODE === "true") {
        if (req.path.includes('/test')) return next();
        return res.status(503).json({ success: false, message: ROUTE_CONFIG.MAINTENANCE_MSG });
    }
    next();
};

// ======================================================
// 6. APPLYING GUARDS
// ======================================================
router.use(methodGuard);        
router.use(maintenanceGuard);   
router.use(inputSanitizer);       

// ======================================================
// 7. PUBLIC ROUTES
// ======================================================

router.post("/check-status", rateLimiterMiddleware, checkStatus);
router.post("/register", rateLimiterMiddleware, validateAuthRequest, register);
router.post("/login", rateLimiterMiddleware, validateAuthRequest, login);
router.post("/google", googleLogin);
router.post("/facebook", facebookLogin);
router.post("/truecaller", rateLimiterMiddleware, truecallerOAuthLogin);
router.post("/admin-login", rateLimiterMiddleware, validateAuthRequest, adminLogin);
router.post("/refresh-token", refreshToken);
router.post("/logout", logout);

// 🔥 FIREBASE SYNC & ONBOARDING
// POST /sync  — public, verifies Firebase ID token, finds-or-creates user, returns JWT + isProfileComplete
router.post("/sync", rateLimiterMiddleware, syncUser);
// POST /complete-profile — protected, saves onboarding data, sets isProfileComplete=true
router.post("/complete-profile", protect, completeProfile);

// ======================================================
// 8. RECOVERY ROUTES (OTP system removed — Email/Truecaller auth only)
// ======================================================

router.post("/forgot-password", rateLimiterMiddleware, forgotPassword);
router.post("/reset-password/:token", rateLimiterMiddleware, resetPassword);
router.put("/reset-password/:token", rateLimiterMiddleware, resetPassword);

// ======================================================
// 9. PROTECTED ROUTES
// ======================================================

router.get("/verify-session", protect, verifySession);
router.get("/me", protect, getMe);

// 🔥 FIX: Changed from '/profile' to '/update-profile' to match Frontend
router.put("/update-profile", protect, updateProfile);

router.post("/change-password", protect, changePassword);
router.post("/sync-email-from-firebase", protect, syncEmailFromFirebase);
router.post("/sync-password-with-firebase", protect, syncPasswordWithFirebase);

router.delete("/account", rateLimiterMiddleware, protect, deleteAccount);

// Presence heartbeat — called every ~2 min by the mobile app while foregrounded
router.post("/heartbeat", protect, heartbeat);

// ======================================================
// 10. SYSTEM & ADMIN ROUTES
// ======================================================

router.get("/test", testController);

router.get("/admin-dashboard", protect, adminPanel, requireAdminPermission("analytics"), (req, res) => {
    res.status(200).json({ success: true, message: "Welcome Admin" });
});

export default router;
