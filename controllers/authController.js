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
 * 🛡️ TITAN NUCLEAR AUTH CONTROLLER (v2040.TITAN_OMNI - MEMORY SAFE)
 * ========================================================================================================
 * * 👤 Author              : Nasim Bhay
 * * 🏢 Architecture        : Monolithic Controller with Hybrid Database Sync
 * * 🛡️ Security            : ACID Transactions, Rate Limiting, IP Ban, Brute Force Protection
 * * 🔌 Database            : MongoDB (Primary) + Oracle Cloud (Replica/Analytics)
 * * 🐛 Fixed               : ERR_MODULE_NOT_FOUND, NJS-040, Memory Leaks, ORA-00904
 * * 📝 Logging             : Granular Audit Logging for Forensics
 * * 📉 Memory              : Auto-Release Pattern & GC Integration
 * ========================================================================================================
 */

import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import axios from "axios";
import { v4 as uuidv4 } from 'uuid';
import v8 from "v8";

// ======================================================
// 🏗️ 1. INTERNAL MODULE IMPORTS
// ======================================================

import User from "../models/userModel.js";
import { cleanupDeletedUserParticipation } from "../utils/softDeleteUserCleanup.js";
import UserActivity from "../models/UserActivity.js";
import AuditLog from "../models/AuditLog.js";
import { limiter, getClientIp } from "../utils/security.js";
import { SecurityController, isStaffAdmin } from "../middleware/authMiddleware.js";
import sendEmail from "../utils/sendEmail.js";
import admin from "../config/firebase.js"; 
import { queueUserSync } from "../services/hybridDb.js";
import redisClient, { getRedisClient, isRedisReady, isCloudRedisReady, REDIS_CONFIG, TitanCache } from "../config/redis.js";
import { invalidateAuthUserCache } from "../utils/authUserCache.js";
import { uploadAuditToR2 } from "../utils/storageService.js";
import { logActivity, cacheUserMeta, ACT, getCachedWallet } from "../services/activityTracker.js";
import { buildDeviceFingerprint } from "../utils/deviceParser.js";
import { applyLocationThreshold } from "../utils/locationGeo.js";
import { serror } from "../utils/structuredLog.js";
import { applyNewUserFollowsOfficialAccount } from "../services/officialAutoFollow.js";
import { healLegacyOnboardingDiagnostic, clientOnboardingDiagnosticComplete } from "../services/onboardingLegacyHeal.js";
import { applyReferralCode, ensureUserReferralCode } from "../services/referralRewardService.js";
import { grantWelcomeSignupGold, getSignupDeviceId } from "../services/welcomeGoldSignupService.js";

async function tryGrantWelcomeSignupGold(req, userId) {
    try {
        return await grantWelcomeSignupGold(userId, { deviceId: getSignupDeviceId(req) });
    } catch (e) {
        console.warn('[WELCOME-GOLD] grant failed:', e?.message || e);
        return { granted: false, reason: 'error' };
    }
}

/** Map fingerprint deviceType string → UserActivity.device.type enum */
function mapTelemetryDeviceCategory(deviceType) {
    const s = String(deviceType || "").toLowerCase();
    if (s.includes("tablet")) return "Tablet";
    if (s.includes("mobile") || s.includes("phone")) return "Mobile";
    if (s.includes("bot")) return "Bot";
    if (s.includes("desktop") || s === "pc") return "Desktop";
    return "Unknown";
}

/**
 * Login/register telemetry: deviceFingerprint + loginHistory + Redis activity + Mongo UserActivity.
 * Optional req.body.deviceInfo — clients send fingerprint at auth time (Play-disclosed metadata only).
 */
async function persistAuthSessionTelemetry(req, userId, opts) {
    const {
        loginVia,
        sessionLabel = "AUTH_SESSION",
        mongoAction = "AUTH_LOGIN",
        mongoDescription = "Sign-in",
        firebaseProvider = null,
    } = opts || {};

    if (!userId) return;

    const syncIp = getClientIp(req);
    let syncDevice;
    try {
        syncDevice = buildDeviceFingerprint(req, req.body.deviceInfo || {});
    } catch (fpErr) {
        console.warn("⚠️ [TITAN-AUTH-TELEMETRY] buildDeviceFingerprint failed:", fpErr.message);
        syncDevice = {
            lastIp: syncIp,
            deviceType: "unknown",
            os: "",
            osVersion: "",
            browser: "",
            browserVersion: "",
            screenResolution: "",
            model: "",
            brand: "",
            appVersion: "",
            city: "",
            isp: "",
            country: "IN",
            gpsLat: null,
            gpsLng: null,
            updatedAt: new Date(),
        };
    }

    try {
        const updateFields = {
            lastLogin: new Date(),
            lastActive: new Date(),
            deviceFingerprint: syncDevice,
        };

        const hasGps =
            Number.isFinite(syncDevice.gpsLat)
            && Number.isFinite(syncDevice.gpsLng);

        if (hasGps) {
            const existingUser = await User.findById(userId)
                .select("deviceFingerprint locationGeo")
                .lean();
            const locationGeo = applyLocationThreshold(existingUser, syncDevice);
            if (locationGeo) {
                updateFields.locationGeo = locationGeo;
            }
        }

        await User.updateOne(
            { _id: userId },
            {
                $set: updateFields,
                $inc: { loginCount: 1 },
                $push: {
                    loginHistory: {
                        $each: [
                            {
                                ip: syncDevice.lastIp,
                                device: syncDevice.deviceType,
                                os: syncDevice.os,
                                browser: syncDevice.browser,
                                city: syncDevice.city,
                                isp: syncDevice.isp,
                                loginVia: loginVia || "",
                                timestamp: new Date(),
                            },
                        ],
                        $slice: -50,
                    },
                },
            }
        ).exec();
    } catch (err) {
        console.warn("[TITAN-AUTH-TELEMETRY] User.updateOne failed:", err?.message);
    }

    logActivity(userId.toString(), ACT.LOGIN, {
        ip: syncIp,
        device: syncDevice.deviceType,
        os: syncDevice.os,
        browser: syncDevice.browser,
        city: syncDevice.city,
        via: loginVia || "",
    }).catch(() => {});

    UserActivity.create({
        userId,
        type: "AUTH",
        action: mongoAction,
        severity: "INFO",
        riskScore: 0,
        security: {
            ip: syncDevice.lastIp || syncIp || "0.0.0.0",
            sessionId: sessionLabel,
            fingerprint: [syncDevice.model, syncDevice.brand].filter(Boolean).join("|") || "",
        },
        geo: {
            country: syncDevice.country || "Unknown",
            city: syncDevice.city || "Unknown",
            region: "Unknown",
            isp: syncDevice.isp || undefined,
        },
        device: {
            userAgent: req.headers["user-agent"] || "",
            browser: syncDevice.browser || undefined,
            os: syncDevice.os || undefined,
            type: mapTelemetryDeviceCategory(syncDevice.deviceType),
        },
        meta: {
            description: mongoDescription,
            details: {
                firebaseProvider: firebaseProvider ?? null,
                appVersion: syncDevice.appVersion || null,
                loginVia: loginVia || null,
            },
        },
    }).catch(() => {});
}

// ======================================================
// ⚙️ 2. SYSTEM CONFIGURATION & CONSTANTS
// ======================================================

const AUTH_SOURCES = {
    LOCAL: 'local',
    GOOGLE: 'google',
    FACEBOOK: 'facebook',
    INSTAGRAM: 'instagram',
    HYBRID: 'hybrid',
};

const CONFIG = {
    // JWT Configuration
    JWT_SECRET: process.env.JWT_SECRET || "titan_super_secret_key_v1_mega",
    REFRESH_SECRET: process.env.REFRESH_SECRET || "titan_refresh_super_secret",
    JWT_EXPIRY: "365d",       // Access Token (Permanent — 1 Year)
    REFRESH_EXPIRY: "365d",   // Refresh Token (Permanent — 1 Year)
    
    // Security Parameters
    BCRYPT_ROUNDS: 10,        // 10 rounds = OWASP-compliant + ~130ms on 1GB VPS (12 = ~500ms, kills event loop)
    OTP_EXPIRY: 10 * 60 * 1000, // 10 Minutes
    MAX_LOGIN_ATTEMPTS: 5,
    LOCKOUT_TIME: 15 * 60 * 1000, // 15 Minutes Lockout
    
    // System Constants
    DEFAULT_AVATAR: "https://aipcportal.in/assets/default-avatar.png",
    COMPANY_EMAIL: "support@aipc.in",
    
    // Memory Limits — must stay below the 600MB V8 cap set in ecosystem.config.cjs
    MAX_HEAP_MB: 450 // Trigger GC at 450MB so it fires well before PM2 restarts at 600MB
};

/**
 * Extract a trimmed Firebase ID JWT string from common body shapes.
 * Rejects non-strings and non-JWT-shaped values before Firebase Admin (clearer than auth/argument-error).
 */
function normalizeFirebaseIdTokenFromBody(body) {
    if (!body || typeof body !== 'object') {
        return { ok: false, status: 400, message: 'Invalid request body.' };
    }
    let raw = body.firebaseToken ?? body.idToken ?? body.token;
    if (raw == null) {
        return { ok: false, status: 400, message: 'Firebase token required.' };
    }
    if (typeof raw !== 'string') {
        if (raw && typeof raw === 'object' && typeof raw.token === 'string') {
            raw = raw.token;
        } else {
            return { ok: false, status: 400, message: 'Firebase token must be a string.' };
        }
    }
    const token = raw.trim();
    if (!token) {
        return { ok: false, status: 400, message: 'Firebase token required.' };
    }
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => !p)) {
        return {
            ok: false,
            status: 400,
            message: 'Invalid session token format. Sign in again to obtain a fresh Firebase ID token.',
        };
    }
    return { ok: true, token };
}

const FACEBOOK_SYNTHETIC_EMAIL_DOMAIN = "oauth.aipcportal.in";

/**
 * Firebase Facebook tokens often omit email even when the user granted it.
 * Fall back to Graph API (client-supplied access token), then a stable synthetic email.
 */
async function resolveFacebookLoginIdentity(decodedToken, body) {
    const uid = decodedToken.uid;
    const fbUserId = decodedToken.firebase?.identities?.["facebook.com"]?.[0] ?? null;

    let email =
        typeof decodedToken.email === "string"
            ? decodedToken.email.toLowerCase().trim()
            : "";
    let name = decodedToken.name || "Facebook User";
    let picture = decodedToken.picture || CONFIG.DEFAULT_AVATAR;

    const accessToken = body?.facebookAccessToken ?? body?.accessToken;
    if (accessToken && typeof accessToken === "string") {
        try {
            const { data } = await axios.get("https://graph.facebook.com/me", {
                params: {
                    fields: "id,email,name,picture.type(large)",
                    access_token: accessToken.trim(),
                },
                timeout: 10_000,
            });
            if (data?.id && fbUserId && String(data.id) !== String(fbUserId)) {
                return { ok: false, status: 401, message: "Facebook token does not match signed-in user." };
            }
            if (data?.name) name = String(data.name).trim() || name;
            if (data?.picture?.data?.url) picture = data.picture.data.url;
            if (!email && data?.email) {
                email = String(data.email).toLowerCase().trim();
            }
        } catch (graphErr) {
            console.warn(
                "[TITAN-FACEBOOK] Graph API profile fetch failed:",
                graphErr?.response?.data?.error?.message || graphErr?.message
            );
        }
    }

    if (!email) {
        email = `fb_${uid}@${FACEBOOK_SYNTHETIC_EMAIL_DOMAIN}`;
    }

    return { ok: true, uid, email, name, picture, isSyntheticEmail: email.endsWith(`@${FACEBOOK_SYNTHETIC_EMAIL_DOMAIN}`) };
}

/** Verbose step logs for POST /auth/register (+ route guard rejects when used with authRoutes). */
const isAuthSignupDebug = () => process.env.AUTH_DEBUG_SIGNUP === 'true';

/** Server logs only — never include password. */
const redactRegisterContext = (body) => {
    const email = body?.email;
    const phone = body?.phone;
    const nameRaw = body?.fullName || body?.name;
    const domain =
        typeof email === 'string' && email.includes('@')
            ? email.split('@').slice(-1)[0]
            : undefined;
    return {
        hasEmail: typeof email === 'string' && email.trim().length > 0,
        emailDomain: domain,
        nameLen: typeof nameRaw === 'string' ? nameRaw.trim().length : 0,
        phoneDigits:
            typeof phone === 'string' ? phone.replace(/\D/g, '').length : 0,
        hasState: !!(body?.state && String(body.state).trim()),
        hasTargetExam:
            body?.targetExam != null && String(body.targetExam).trim() !== '',
    };
};

const summarizeRegisterError = (error) => {
    const base = {
        errName: error?.name,
        errMessage: error?.message,
        errCode: error?.code,
    };
    if (error?.name === 'ValidationError' && error.errors) {
        base.validation = Object.entries(error.errors).map(([path, e]) => ({
            path,
            kind: e.kind,
            message: e.message,
        }));
    }
    if (error?.code === 11000) {
        base.duplicateKey = error.keyPattern || error.keyValue;
    }
    return base;
};

// ======================================================
// 🛠️ 3. HELPER FUNCTIONS (UTILITIES)
// ======================================================

/**
 * 🧹 MEMORY GUARD
 * Checks heap usage and forces GC if critical.
 */
const checkMemoryHealth = () => {
    const mem = process.memoryUsage().heapUsed / 1024 / 1024;
    if (mem > CONFIG.MAX_HEAP_MB) {
        console.warn(`⚠️ [TITAN-MEM] High Usage: ${mem.toFixed(2)}MB. Forcing GC...`);
        if (global.gc) {
            global.gc();
            console.log("✅ [TITAN-MEM] GC Completed.");
        } else {
            console.warn("❌ [TITAN-MEM] GC not exposed. Run node with --expose-gc");
        }
    }
};

/**
 * 🔑 Token Generator
 * Generates both Access and Refresh tokens with versioning logic.
 */
const generateTokens = (user) => {
    const tokenVersion = Number(user?.tokenVersion) || 0;
    const payload = {
        id: user._id,
        role: user.role,
        v: tokenVersion,
    };

    const accessToken = jwt.sign(payload, CONFIG.JWT_SECRET, { expiresIn: CONFIG.JWT_EXPIRY });
    const refreshToken = jwt.sign({ id: user._id, v: tokenVersion }, CONFIG.REFRESH_SECRET, { expiresIn: CONFIG.REFRESH_EXPIRY });

    return { accessToken, refreshToken };
};

const REFRESH_COOKIE_OPTS = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: 365 * 24 * 60 * 60 * 1000,
};

/** Redis session index + L1 user cache warm — fire-and-forget after login/refresh. */
const cacheAuthSession = (user, accessToken) => {
    const uid = String(user._id || user.id || '');
    if (!uid || !accessToken) return;
    TitanCache.setSession(uid, accessToken, { role: user.role, v: 1 }).catch(() => {});
    invalidateAuthUserCache(uid);
};

/**
 * 📝 Advanced Audit Logger
 * Non-blocking, fire-and-forget logging mechanism.
 */
const logAudit = async (req, action, status, userId = null, meta = {}) => {
    try {
        const ip = getClientIp(req);
        const userAgent = req.headers['user-agent'] || 'Unknown';
        
        // Run in background, do not await
        AuditLog.create({
            userId,
            action,
            status,
            ip,
            device: userAgent,
            meta: { ...meta, method: req.method, path: req.originalUrl, timestamp: new Date() }
        }).catch(err => {
            if (process.env.NODE_ENV !== 'production') {
                console.error("❌ [TITAN-AUDIT] Log Failed:", err.message);
            }
        });
    } catch (e) {
        serror("authController", "logAudit", e, { action, path: req?.originalUrl });
    }
};

/**
 * 🔌 HYBRID SYNC ENGINE (MongoDB -> Oracle)
 * 🔥 Designed to prevent NJS-040 Connection Timeouts & ORA-00904 Errors
 */
// syncToOracle — now routes through the Outbox queue in hybridDb.js
// Oracle LIVE   → Worker processes immediately, JSON stored in CLOB
// Oracle MOCK   → Data stays in MongoDB Outbox, auto-retried when Oracle recovers
// Local dev     → Queue accumulates; zero noise, zero direct Oracle calls
const syncToOracle = (user) => {
    queueUserSync(user); // fire-and-forget; internal errors are caught inside queueUserSync
};

// ======================================================
// 🚀 4. CORE AUTH CONTROLLERS
// ======================================================

/**
 * 🔍 CHECK STATUS
 * Checks if a user exists before registration/login to guide UI flow.
 */
export const checkStatus = async (req, res) => {
    const ip = getClientIp(req);
    try {
        // Rate Limit Protection
        try { await limiter.consume(ip); } catch (rej) {
            return res.status(429).json({ success: false, message: "Too many requests. Please wait." });
        }

        const { type, value } = req.body;

        // Input Validation
        if (!type || !value) {
            return res.status(400).json({ success: false, message: "Invalid input parameters." });
        }

        // [RED-004] NoSQL Injection Guard — strict whitelist before dynamic key lookup
        const allowedTypes = ['email', 'phone'];
        if (!allowedTypes.includes(type)) {
            return res.status(400).json({ error: "Invalid login type" });
        }

        // ✅ FIXED: Model uses `name` not `fullName`
        const user = await User.findOne({ [type]: value }).select('_id isBanned authSource name role').lean();

        if (user) {
            if (user.isBanned) {
                console.warn(`🚫 [TITAN-SECURITY] Banned User Scan: ${user._id}`);
                await logAudit(req, 'CHECK_STATUS', 'BLOCKED_BANNED', user._id);
                return res.status(403).json({ success: false, message: "This account has been suspended." });
            }
            
            return res.status(200).json({ 
                success: true, 
                exists: true,
                authMethod: user.authSource,
                name: user.name,
                role: user.role
            });
        }

        // User does not exist
        res.status(200).json({ 
            success: true, 
            exists: false,
            authMethod: 'new' 
        });

    } catch (error) {
        console.error("❌ [TITAN-ERROR] Check Status:", error);
        res.status(500).json({ success: false, message: "System Busy" });
    }
};

/**
 * 🔐 LOGIN
 * Handles email/password login with strict security checks.
 */
export const login = async (req, res) => {
    const ip = getClientIp(req);
    console.log(`\n🔐 [TITAN-AUTH] Login Request from IP: ${ip}`);

    try {
        // 1. Rate Limiting
        try { await limiter.consume(ip); } catch (rej) {
            console.warn(`⏳ [TITAN-LIMIT] Login blocked for IP: ${ip}`);
            return res.status(429).json({ success: false, message: "Too many login attempts. Try later." });
        }

        const { email, password } = req.body;

        // 2. Input Validation — prevent bcrypt from throwing on missing fields
        if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
            return res.status(400).json({ success: false, message: "Email and password are required." });
        }

        // 3. Fetch User with Sensitive Fields
        const user = await User.findOne({ email: email.toLowerCase().trim() })
            .select('+password +isBanned +authSource +loginAttempts +lockoutTime +tokenVersion')
            .lean();

        // 3. User Not Found Handling
        if (!user) {
            console.warn(`⚠️ [TITAN-AUTH] User not found: ${email}`);
            await new Promise(r => setTimeout(r, Math.random() * 500 + 200)); 
            return res.status(401).json({ success: false, message: "Invalid email or password." });
        }

        // 4. [BRUTE-FORCE] 1-Hour ATM-style Lockout Check
        if (user.loginAttempts >= CONFIG.MAX_LOGIN_ATTEMPTS && user.lockoutTime > Date.now()) {
            return res.status(429).json({ message: "Too many failed attempts. Account temporarily locked for 1 hour. Please try again later." });
        }
        // Lockout window expired — reset counter so user gets a fresh set of attempts
        if (user.lockoutTime && user.lockoutTime <= Date.now()) {
            await User.updateOne({ _id: user._id }, { loginAttempts: 0, lockoutTime: null });
            user.loginAttempts = 0;
        }

        // Auth Source Guard — password login not used for OAuth-only accounts
        if (
            ['google', 'facebook', 'instagram'].includes(user.authSource) &&
            !user.password
        ) {
            const label =
                user.authSource === 'google'
                    ? 'Google'
                    : user.authSource === 'facebook'
                      ? 'Facebook'
                      : 'Instagram';
            return res.status(400).json({
                success: false,
                message: `This account uses ${label} Login.`,
            });
        }

        // 5. Password Verification — guard against missing hash to prevent bcrypt TypeError
        if (!user.password) {
            return res.status(400).json({ success: false, message: "Password login is not available for this account." });
        }

        // 🛡️ [DIRECT SECURE CHECK] — bypass instance method to guarantee bcrypt runs
        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            console.error(`❌ [AUTH] Password mismatch for: ${email}`);
            await logAudit(req, 'LOGIN', 'FAILURE_PASSWORD', user._id);

            // [BRUTE-FORCE] Increment failed attempt counter; lock if threshold reached
            const newAttempts = (user.loginAttempts || 0) + 1;
            const attemptUpdate = { loginAttempts: newAttempts };
            if (newAttempts >= CONFIG.MAX_LOGIN_ATTEMPTS) {
                attemptUpdate.lockoutTime = new Date(Date.now() + 60 * 60 * 1000); // 1-hour bank-style lockout
            }
            await User.updateOne({ _id: user._id }, attemptUpdate);

            return res.status(401).json({ success: false, message: "Invalid email or password." });
        }

        // [BRUTE-FORCE] Correct password — reset lockout state immediately
        await User.updateOne({ _id: user._id }, { loginAttempts: 0, lockoutTime: null });

        // 6. Ban Check
        if (user.isBanned) {
            return res.status(403).json({ success: false, message: "Your account is permanently suspended." });
        }

        // 7. Token Generation
        const { accessToken, refreshToken } = generateTokens(user);

        // 8. Telemetry — non-blocking (keeps login response fast on 1GB VPS)
        void persistAuthSessionTelemetry(req, user._id, {
            loginVia: "email_password",
            sessionLabel: "EMAIL_LOGIN",
            mongoAction: "PASSWORD_LOGIN",
            mongoDescription: "Email & password sign-in",
            firebaseProvider: null,
        }).catch((e) => console.warn("[TITAN-AUTH] telemetry:", e?.message));

        // 9. Audit Log + Redis user meta
        logAudit(req, 'LOGIN', 'SUCCESS', user._id);
        cacheUserMeta(user._id.toString(), user).catch(() => {});

        // 10. Set Cookie
        res.cookie('refreshToken', refreshToken, REFRESH_COOKIE_OPTS);
        cacheAuthSession(user, accessToken);

        void clientOnboardingDiagnosticComplete(user._id, user).catch(() => {});
        const diagnosticComplete = user.hasCompletedOnboardingDiagnostic === true;

        // 11. Final Response — explicit field mapping prevents stale spreads from toPublicProfile()
        const userPayload = {
            id: user._id,
            userId: user.userId,
            name: user.name,
            email: user.email,
            role: user.role,
            isProfileComplete: Boolean(user.isProfileComplete), // CRITICAL: Boolean cast prevents type mismatch
            hasCompletedOnboardingDiagnostic: diagnosticComplete,
            photo: user.photoUrl || user.profile?.photoUrl,
            discordId: user.discordId || null,
            phone: user.phone || null,
        };
        if ((user.role || '').toLowerCase() === 'subadmin') {
            userPayload.adminPermissions = user.adminPermissions || [];
        }

        res.status(200).json({
            success: true,
            message: "Login Successful",
            token: accessToken,
            user: userPayload,
        });

    } catch (error) {
        // Full error dump for PM2 logs — do not silence these
        console.error("❌ [TITAN-ERROR] Login Fatal:", error);
        console.log("[LOGIN-ERROR] Full error object:", error);
        console.log("[LOGIN-ERROR] Stack trace:", error.stack || "No stack available");
        res.status(500).json({ success: false, message: "Internal Server Error" });
    }
};

/**
 * 📝 REGISTER
 * ACID compliant registration with Oracle Sync.
 */
export const register = async (req, res) => {
    const ip = getClientIp(req);
    const reqId = crypto.randomBytes(8).toString('hex');
    console.log(`\n📝 [TITAN-REG] Registration Request from IP: ${ip} reqId=${reqId}`);

    if (isAuthSignupDebug()) {
        console.log(`[AUTH-SIGNUP-DEBUG ${reqId}] request`, redactRegisterContext(req.body));
    }

    let session;
    try {
        session = await mongoose.startSession();
    } catch (e) {
        serror('authController', 'register.startSession', e, { reqId, ip });
        return res.status(500).json({
            success: false,
            message: 'Registration failed due to server error.',
        });
    }

    try {
        session.startTransaction();
    } catch (e) {
        session.endSession();
        serror('authController', 'register.startTransaction', e, { reqId, ip });
        return res.status(500).json({
            success: false,
            message: 'Registration failed due to server error.',
        });
    }

    try {
        // Accept fullName (frontend) or name (legacy) — normalise to name
        const name = (req.body.fullName || req.body.name || '').trim();
        const { email, password, phone, state, targetExam } = req.body;

        if (!email || typeof email !== 'string' || !email.trim()) {
            await session.abortTransaction().catch(() => {});
            console.warn(`[AUTH-SIGNUP-DEBUG ${reqId}] reject: missing email`);
            return res.status(400).json({ success: false, message: 'Email is required.' });
        }

        if (!name) {
            await session.abortTransaction().catch(() => {});
            return res.status(400).json({ success: false, message: 'Full name is required.' });
        }

        const emailNorm = email.toLowerCase().trim();
        const phoneNorm =
            phone != null && String(phone).trim() !== ''
                ? String(phone).trim()
                : undefined;

        const dupQuery = [{ email: emailNorm }];
        if (phoneNorm) dupQuery.push({ phone: phoneNorm });
        const exists = await User.exists({ $or: dupQuery });
        if (exists) {
            await session.abortTransaction().catch(() => {});
            if (isAuthSignupDebug()) {
                console.warn(`[AUTH-SIGNUP-DEBUG ${reqId}] duplicate precheck`, {
                    emailDomain: emailNorm.split('@')[1],
                    hadPhone: Boolean(phoneNorm),
                });
            }
            return res.status(409).json({ success: false, message: 'User already exists.' });
        }

        let regDeviceInfo;
        try {
            regDeviceInfo = buildDeviceFingerprint(req, req.body.deviceInfo || {});
        } catch (fpErr) {
            console.warn(`⚠️ [TITAN-REG] buildDeviceFingerprint failed reqId=${reqId}:`, fpErr.message);
            regDeviceInfo = {
                lastIp: ip,
                deviceType: 'unknown',
                os: '',
                osVersion: '',
                browser: '',
                browserVersion: '',
                screenResolution: '',
                model: '',
                brand: '',
                appVersion: '',
                city: '',
                isp: '',
                country: 'IN',
                gpsLat: null,
                gpsLng: null,
                updatedAt: new Date(),
            };
        }
        const regNow = new Date();

        let regLocationGeo = null;
        if (
            Number.isFinite(regDeviceInfo.gpsLat)
            && Number.isFinite(regDeviceInfo.gpsLng)
        ) {
            regLocationGeo = applyLocationThreshold(null, regDeviceInfo);
        }

        const regUserPayload = {
                    userId: `user_${uuidv4().split('-')[0]}`,
                    name,
                    email: emailNorm,
                    phone: phoneNorm,
                    password,
                    photoUrl: CONFIG.DEFAULT_AVATAR,
                    authSource: 'local',
                    isVerified: true,
                    isProfileComplete: false,
                    role: 'student',
                    profile: {
                        state,
                        targetExam,
                    },
                    walletBalance: 0,
                    isPremium: false,
                    deviceFingerprint: regDeviceInfo,
                    lastLogin: regNow,
                    lastActive: regNow,
                    loginHistory: [{
                        ip: regDeviceInfo.lastIp,
                        device: regDeviceInfo.deviceType,
                        os: regDeviceInfo.os,
                        browser: regDeviceInfo.browser,
                        city: regDeviceInfo.city,
                        isp: regDeviceInfo.isp,
                        loginVia: 'email_register',
                        timestamp: regNow,
                    }],
        };
        if (regLocationGeo) {
            regUserPayload.locationGeo = regLocationGeo;
        }

        const [newUser] = await User.create(
            [regUserPayload],
            { session }
        );

        await AuditLog.create(
            [
                {
                    userId: newUser._id,
                    action: 'REGISTER',
                    status: 'SUCCESS',
                    ip,
                    device: req.headers['user-agent'],
                    meta: { method: 'local', state },
                },
            ],
            { session }
        );

        await session.commitTransaction();
        console.log(
            `✅ [TITAN-REG] Transaction Committed for: ${emailNorm} reqId=${reqId}`
        );

        syncToOracle(newUser);

        await applyNewUserFollowsOfficialAccount(newUser._id);

        const welcomeGold = await tryGrantWelcomeSignupGold(req, newUser._id);

        const { accessToken, refreshToken } = generateTokens(newUser);

        res.cookie('refreshToken', refreshToken, REFRESH_COOKIE_OPTS);
        cacheAuthSession(newUser, accessToken);

        res.status(201).json({
            success: true,
            message: 'Registration Successful',
            token: accessToken,
            user: newUser.toPublicProfile ? newUser.toPublicProfile() : newUser,
            welcomeGold,
        });
    } catch (error) {
        await session.abortTransaction().catch(() => {});

        const errInfo = summarizeRegisterError(error);
        console.error(`❌ [TITAN-REG] reqId=${reqId} aborted`, errInfo);
        serror('authController', 'register', error, {
            reqId,
            ip,
            context: redactRegisterContext(req.body),
            errInfo,
        });

        if (error?.name === 'ValidationError') {
            const msgs = Object.values(error.errors || {}).map((e) => e.message);
            return res.status(400).json({
                success: false,
                message: msgs[0] || 'Invalid registration data.',
            });
        }

        if (error?.code === 11000) {
            return res.status(409).json({ success: false, message: 'User already exists.' });
        }

        res.status(500).json({
            success: false,
            message: 'Registration failed due to server error.',
        });
    } finally {
        session.endSession();
    }
};

/**
 * 🔥 GOOGLE LOGIN
 * Handles Firebase Token verification and User Creation/Login.
 */
export const googleLogin = async (req, res) => {
    try {
        await limiter.consume(req.ip);
    } catch (rej) {
        return res.status(429).json({ success: false, message: "Too many login attempts. Please try again later." });
    }

    try {
        console.log("\n🔥 [TITAN-GOOGLE] Processing Google Login...");
        
        const idNorm = normalizeFirebaseIdTokenFromBody(req.body);
        if (!idNorm.ok) {
            return res.status(idNorm.status).json({ success: false, message: idNorm.message });
        }

        // 1. Verify with Firebase Admin
        const decodedToken = await admin.auth().verifyIdToken(idNorm.token);
        const { email, name, picture, uid } = decodedToken;

        // 2. Find User
        let user = await User.findOne({ email });

        if (user) {
            console.log(`👤 [TITAN-GOOGLE] Existing User Found: ${user._id}`);
            // Link Google if needed
            if (user.authSource !== 'google') {
                user.authSource = 'google';
                user.googleId = uid;
                await user.save({ validateBeforeSave: false }); // Bypass Validation
                logAudit(req, 'LINK_GOOGLE', 'SUCCESS', user._id);
            }
        } else {
            console.log(`🆕 [TITAN-GOOGLE] Creating New User`);
            
            // 🔥 FIX: Use 'validateBeforeSave: false' to bypass password requirement safely
            // ✅ FIXED: Use `name` (matches userModel.js), `photoUrl` is top-level not in profile
            user = new User({
                userId: `user_${uuidv4().split('-')[0]}`,
                name: name || "Google User",
                email: email,
                googleId: uid,
                photoUrl: picture || CONFIG.DEFAULT_AVATAR,
                authSource: 'google',
                isVerified: true,
                role: 'student'
            });
            
            await user.save({ validateBeforeSave: false }); // Saves without validation errors
            
            // Sync to Oracle
            syncToOracle(user);
            logAudit(req, 'REGISTER_GOOGLE', 'SUCCESS', user._id);
            await applyNewUserFollowsOfficialAccount(user._id);
        }

        if (user.isBanned) return res.status(403).json({ success: false, message: "Account banned." });

        const firebaseProvGoogle = decodedToken.firebase?.sign_in_provider || null;
        void persistAuthSessionTelemetry(req, user._id, {
            loginVia: firebaseProvGoogle ? `firebase:${firebaseProvGoogle}` : "firebase:google.com",
            sessionLabel: "GOOGLE_AUTH",
            mongoAction: "FIREBASE_LOGIN",
            mongoDescription: "Google sign-in (/auth/google)",
            firebaseProvider: firebaseProvGoogle,
        }).catch((e) => console.warn("[TITAN-AUTH] telemetry:", e?.message));

        // 3. Generate Session
        const { accessToken, refreshToken } = generateTokens(user);

        res.cookie('refreshToken', refreshToken, REFRESH_COOKIE_OPTS);
        cacheAuthSession(user, accessToken);

        // ✅ FIXED: name from user.name, photo from user.photoUrl (top-level)
        res.status(200).json({
            success: true,
            message: "Login Successful",
            token: accessToken,
            user: { 
                id: user._id, 
                userId: user.userId,
                name: user.name,
                email: user.email, 
                role: user.role, 
                photo: user.photoUrl || user.profile?.photoUrl,
                isProfileComplete: user.isProfileComplete ?? false,
                discordId: user.discordId || null
            }
        });

    } catch (error) {
        const fbCode = error?.errorInfo?.code || error?.code;
        const msg = String(error?.message || "");
        console.error("❌ [TITAN-GOOGLE] Firebase/Google login error:", fbCode || "(no code)", msg);
        if (/restricted_client|unverified|oauth client|invalid_grant/i.test(msg)) {
            console.error(
                "❌ [TITAN-GOOGLE] Hint: If this is not a Firebase token issue, check GCP OAuth consent " +
                    "screen verification for the client used by this app."
            );
        }
        if (fbCode === "auth/id-token-expired") {
            return res.status(401).json({
                success: false,
                message: "Google session expired. Please sign in again.",
            });
        }
        if (fbCode === "auth/argument-error" || fbCode === "auth/invalid-id-token") {
            return res.status(401).json({
                success: false,
                message: "Invalid Google credentials. Please sign in again.",
            });
        }
        res.status(500).json({ success: false, message: "Google Auth Failed", error: error.message });
    }
};

/**
 * 🔵 FACEBOOK LOGIN (Firebase Auth + Facebook provider)
 * Same contract as Google: mobile exchanges a Firebase ID token after FacebookAuthProvider.
 */
export const facebookLogin = async (req, res) => {
    try {
        await limiter.consume(req.ip);
    } catch (rej) {
        return res.status(429).json({ success: false, message: "Too many login attempts. Please try again later." });
    }

    try {
        const idNorm = normalizeFirebaseIdTokenFromBody(req.body);
        if (!idNorm.ok) {
            return res.status(idNorm.status).json({ success: false, message: idNorm.message });
        }

        const decodedToken = await admin.auth().verifyIdToken(idNorm.token);
        const provider = decodedToken.firebase?.sign_in_provider;
        if (provider !== "facebook.com") {
            return res.status(401).json({ success: false, message: "Invalid Facebook credentials." });
        }

        const identity = await resolveFacebookLoginIdentity(decodedToken, req.body);
        if (!identity.ok) {
            return res.status(identity.status).json({ success: false, message: identity.message });
        }

        const { email, name, picture, uid } = identity;

        let user =
            (await User.findOne({ email })) ||
            (await User.findOne({ facebookId: uid }).select("+facebookId"));

        if (user) {
            if (user.authSource !== AUTH_SOURCES.FACEBOOK) {
                user.authSource = AUTH_SOURCES.FACEBOOK;
                user.facebookId = uid;
                await user.save({ validateBeforeSave: false });
                logAudit(req, "LINK_FACEBOOK", "SUCCESS", user._id);
            }
        } else {
            user = new User({
                userId: `user_${uuidv4().split("-")[0]}`,
                name: name || "Facebook User",
                email: email.toLowerCase().trim(),
                facebookId: uid,
                photoUrl: picture || CONFIG.DEFAULT_AVATAR,
                authSource: AUTH_SOURCES.FACEBOOK,
                isVerified: true,
                role: "student",
            });
            await user.save({ validateBeforeSave: false });
            syncToOracle(user);
            logAudit(req, "REGISTER_FACEBOOK", "SUCCESS", user._id);
            await applyNewUserFollowsOfficialAccount(user._id);
        }

        if (user.isBanned) return res.status(403).json({ success: false, message: "Account banned." });

        void persistAuthSessionTelemetry(req, user._id, {
            loginVia: "firebase:facebook.com",
            sessionLabel: "FACEBOOK_AUTH",
            mongoAction: "FIREBASE_LOGIN",
            mongoDescription: "Firebase sign-in (Facebook)",
            firebaseProvider: "facebook.com",
        }).catch((e) => console.warn("[TITAN-AUTH] telemetry:", e?.message));

        const { accessToken, refreshToken } = generateTokens(user);

        res.cookie("refreshToken", refreshToken, REFRESH_COOKIE_OPTS);
        cacheAuthSession(user, accessToken);

        res.status(200).json({
            success: true,
            message: "Login Successful",
            token: accessToken,
            user: {
                id: user._id,
                userId: user.userId,
                name: user.name,
                email: user.email,
                role: user.role,
                photo: user.photoUrl || user.profile?.photoUrl,
                isProfileComplete: user.isProfileComplete ?? false,
                discordId: user.discordId || null,
                phone: user.phone || null,
            },
        });
    } catch (error) {
        const fbCode = error?.errorInfo?.code || error?.code;
        console.error("❌ [TITAN-FACEBOOK] Error:", fbCode || "(no code)", error?.message);
        if (fbCode === "auth/id-token-expired") {
            return res.status(401).json({ success: false, message: "Facebook session expired. Please sign in again." });
        }
        if (fbCode === "auth/argument-error" || fbCode === "auth/invalid-id-token") {
            return res.status(401).json({ success: false, message: "Invalid Facebook credentials. Please sign in again." });
        }
        res.status(500).json({ success: false, message: "Facebook Auth Failed", error: error.message });
    }
};

/**
 * Truecaller OAuth (Android SDK 3.x): exchange server-side userinfo using the access_token
 * issued by Truecaller’s token endpoint (PKCE public client). Phone is taken only from
 * Truecaller’s userinfo response — not from the client alone.
 */
export const truecallerOAuthLogin = async (req, res) => {
    try {
        await limiter.consume(req.ip);
    } catch (rej) {
        return res.status(429).json({ success: false, message: "Too many login attempts. Please try again later." });
    }

    try {
        const { accessToken } = req.body || {};
        if (!accessToken || typeof accessToken !== "string") {
            return res.status(400).json({ success: false, message: "accessToken is required." });
        }

        const { data } = await axios.get(
            "https://oauth-account-noneu.truecaller.com/v1/userinfo",
            {
                headers: { Authorization: `Bearer ${accessToken.trim()}` },
                timeout: 15_000,
            }
        );

        const givenName = data.given_name ? String(data.given_name).trim() : "";
        const familyName = data.family_name ? String(data.family_name).trim() : "";
        const rawPhone =
            data.phone_number != null ? String(data.phone_number).replace(/\D/g, "") : "";

        let tenDigit = "";
        if (rawPhone.length >= 10) {
            if (rawPhone.length === 12 && rawPhone.startsWith("91")) {
                tenDigit = rawPhone.slice(-10);
            } else {
                tenDigit = rawPhone.slice(-10);
            }
        }

        if (!/^[6-9]\d{9}$/.test(tenDigit)) {
            return res.status(400).json({
                success: false,
                message: "Truecaller did not return a valid Indian mobile number.",
            });
        }

        let user = await User.findOne({ phone: tenDigit }).select(
            "+password +isBanned +authSource +loginAttempts"
        ).lean();

        if (!user) {
            return res.status(200).json({
                success: false,
                needsSignup: true,
                profile: {
                    phone: tenDigit,
                    firstName: givenName || null,
                    lastName: familyName || null,
                    email: data.email ? String(data.email).toLowerCase().trim() : null,
                },
            });
        }

        if (user.isBanned) {
            return res.status(403).json({ success: false, message: "Account banned." });
        }

        void persistAuthSessionTelemetry(req, user._id, {
            loginVia: "truecaller",
            sessionLabel: "TRUECALLER_AUTH",
            mongoAction: "TRUECALLER_LOGIN",
            mongoDescription: "Truecaller verified phone sign-in",
            firebaseProvider: null,
        }).catch((e) => console.warn("[TITAN-AUTH] telemetry:", e?.message));

        const { accessToken: jwtAccess, refreshToken } = generateTokens(user);

        res.cookie("refreshToken", refreshToken, REFRESH_COOKIE_OPTS);
        cacheAuthSession(user, jwtAccess);

        res.status(200).json({
            success: true,
            message: "Login Successful",
            token: jwtAccess,
            user: {
                id: user._id,
                userId: user.userId,
                name: user.name,
                email: user.email,
                phone: user.phone || null,
                role: user.role,
                photo: user.photoUrl || user.profile?.photoUrl,
                isProfileComplete: user.isProfileComplete ?? false,
                discordId: user.discordId || null,
            },
        });
    } catch (error) {
        const status = error?.response?.status;
        console.error("❌ [TITAN-TRUECALLER] Error:", error?.message, status ? `HTTP ${status}` : "");
        res.status(401).json({
            success: false,
            message: "Truecaller session could not be verified. Please try again.",
        });
    }
};

// ======================================================
// 🔄 5. SESSION MANAGEMENT CONTROLLERS
// ======================================================

/**
 * 🔄 REFRESH TOKEN
 * Rotates Access Token using HTTP-Only Cookie.
 */
export const refreshToken = async (req, res) => {
    try {
        const refreshToken = req.cookies.refreshToken;
        if (!refreshToken) {
            return res.status(401).json({ success: false, message: "No refresh token found" });
        }

        // Verify Token
        const decoded = jwt.verify(refreshToken, CONFIG.REFRESH_SECRET);
        
        // Find User
        const user = await User.findById(decoded.id);
        if (!user) return res.status(403).json({ success: false, message: "User identity invalid" });

        // Rotate Tokens
        const tokens = generateTokens(user);

        res.cookie('refreshToken', tokens.refreshToken, REFRESH_COOKIE_OPTS);
        cacheAuthSession(user, tokens.accessToken);

        res.status(200).json({ 
            success: true, 
            token: tokens.accessToken 
        });

    } catch (error) {
        return res.status(403).json({ success: false, message: "Invalid or expired session" });
    }
};

/**
 * 🚪 LOGOUT
 * Clears session cookies and wipes the FCM token to stop ghost push notifications.
 */
export const logout = async (req, res) => {
    try {
        // Clear Cookie
        res.clearCookie('refreshToken', {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'strict'
        });

        if (req.user) {
            // [CRIT-01] Wipe FCM token so the device no longer receives push notifications
            // after the session ends. Prevents ghost notifications for signed-out users.
            await User.findByIdAndUpdate(req.user.id, { $unset: { fcmToken: 1 } });

            // Purge Redis session cache so stale auth data cannot outlive the logout
            try {
                const criticalRedis = getRedisClient("critical");
                const uid = req.user.id.toString();
                invalidateAuthUserCache(uid);
                await Promise.all([
                    criticalRedis.del(`session:${uid}`),
                    criticalRedis.del(`user:${uid}`),
                    criticalRedis.del(`auth:${uid}`),
                    criticalRedis.del(`${REDIS_CONFIG.PREFIXES.AUTH}user:${uid}`),
                ]);
            } catch (_) {
                // Redis is optional — logout must never fail because of cache
            }

            logAudit(req, 'LOGOUT', 'SUCCESS', req.user.id);
        }

        res.status(200).json({ success: true, message: "Logged out successfully" });
    } catch (error) {
        res.status(500).json({ success: false, message: "Logout failed" });
    }
};

/** Same calendar day in local TZ — aligned with wallet.controller ad / check-in logic. */
function sessionVerifySameDay(date1, date2) {
    const a = new Date(date1);
    const b = new Date(date2);
    return (
        a.getFullYear() === b.getFullYear() &&
        a.getMonth() === b.getMonth() &&
        a.getDate() === b.getDate()
    );
}

const VERIFY_SESSION_MAX_ADS = 10;

/**
 * 🔍 VERIFY SESSION
 * Checks if the current Access Token is valid.
 */
export const verifySession = async (req, res) => {
    try {
        // Middleware should populate req.user
        if (!req.user || !req.user.id) {
            return res.status(401).json({ success: false, valid: false, message: "No active session" });
        }

        // Always fetch the LATEST user record directly from MongoDB — never rely on
        // the JWT payload for profile state, as it may be stale after onboarding.
        // Wallet fields + recent transactions are included so mobile can sync balances on session poll.
        const user = await User.findById(req.user.id)
            .select('_id userId name email role adminPermissions isBanned photoUrl isProfileComplete hasCompletedOnboardingDiagnostic onboardingDiagnosticResultId phone state targetExams discordId goldBalance silverBalance dailyAdCount lastAdWatchedDate lastDailyCheckin transactions feedStreak feedStreakLastDate feedXp feedLevel lastActive appLanguage preferredLanguage')
            .lean();
        
        if (process.env.NODE_ENV !== 'production') {
            console.log(`🔍 [VERIFY-SESSION] DB fetch user: ${req.user.id} | isProfileComplete: ${user?.isProfileComplete}`);
        }
        
        if (!user) {
            return res.status(404).json({ success: false, valid: false, message: "User not found" });
        }

        if (user.isBanned) {
            return res.status(403).json({
                success: false,
                valid: false,
                code: "ACCOUNT_SUSPENDED",
                message: "Your account has been suspended. Contact support if you believe this is a mistake.",
            });
        }

        // Always send isProfileComplete as boolean so frontend never receives undefined
        const isProfileComplete = user?.isProfileComplete === true;

        const now = new Date();
        const adsWatched =
            user.lastAdWatchedDate && sessionVerifySameDay(user.lastAdWatchedDate, now)
                ? user.dailyAdCount || 0
                : 0;
        const todayCheckedIn = !!(user.lastDailyCheckin && sessionVerifySameDay(user.lastDailyCheckin, now));

        let gold = Number(user.goldBalance) || 0;
        let silver = Number(user.silverBalance) || 0;
        try {
            const cached = await getCachedWallet(req.user.id);
            if (cached && Number.isFinite(cached.gold) && Number.isFinite(cached.silver)) {
                gold = cached.gold;
                silver = cached.silver;
            }
        } catch (_) {
            /* Redis optional — DB balances already set */
        }

        const wallet = {
            gold,
            silver,
            adsWatched,
            maxAds: VERIFY_SESSION_MAX_ADS,
            history: (user.transactions || []).slice(0, 10),
            todayCheckedIn,
        };

        const todayIst = (() => {
            const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
            return ist.toISOString().slice(0, 10);
        })();
        const yesterdayIst = (() => {
            const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000 - 86400000);
            return ist.toISOString().slice(0, 10);
        })();
        const feedStreak = Number(user.feedStreak) || 0;
        const feedXp = Number(user.feedXp) || 0;
        const feedLevel = Number(user.feedLevel) || 1;
        const streakCheckedInToday = user.feedStreakLastDate === todayIst;
        const streakAtRisk =
            !streakCheckedInToday &&
            user.feedStreakLastDate === yesterdayIst &&
            feedStreak > 0;

        const diagnosticComplete = await healLegacyOnboardingDiagnostic(req.user.id, user);

        const sessionUser = {
            id: user._id,
            userId: user.userId,
            name: user.name,
            email: user.email,
            role: user.role,
            phone: user.phone || null,
            state: user.state || '',
            targetExams: user.targetExams || [],
            photo: user.photoUrl || user.profile?.photoUrl,
            isProfileComplete,
            hasCompletedOnboardingDiagnostic:
                diagnosticComplete || user.hasCompletedOnboardingDiagnostic === true,
            appLanguage: user.appLanguage || 'en',
            preferredLanguage: user.preferredLanguage || '',
            discordId: user.discordId || null,
            // Feed engagement — surfaced on mobile home + analytics cards
            streak: feedStreak,
            feedStreak,
            xp: feedXp,
            feedXp,
            feedLevel,
            streakCheckedInToday,
            streakAtRisk,
            lastActive: user.lastActive || null,
        };
        if ((user.role || '').toLowerCase() === 'subadmin') {
            sessionUser.adminPermissions = user.adminPermissions || [];
        }

        return res.status(200).json({
            success: true,
            valid: true,
            user: sessionUser,
            wallet,
        });

    } catch (error) {
        console.error("❌ [TITAN-SESSION] Verify Error:", error);
        res.status(401).json({ success: false, valid: false });
    }
};

// ======================================================
// 🛡️ 6. SECURITY & RECOVERY CONTROLLERS
// ======================================================

/**
 * 🔑 FORGOT PASSWORD
 * Initiates the password reset flow.
 * Flow: Find User → Generate Token → Save Hashed Token → Send Email → IF SUCCESS send 200.
 * If email delivery fails: clear the token from DB and return 500 (never lie to the client).
 */
export const forgotPassword = async (req, res) => {
    try {
        const { email } = req.body;

        const user = await User.findOne({ email }).select('+password').lean();

        // Vague response — prevents email enumeration attacks
        if (!user) {
            return res.status(200).json({ success: true, message: "If an account with that email exists, a reset link has been sent." });
        }

        if (['google', 'facebook', 'instagram'].includes(user.authSource) && !user.password) {
            return res.status(400).json({
                success: false,
                message: "This account uses social login. Password reset is not available.",
            });
        }

        // --- STEP 1: Generate & atomically write hashed token (bypasses pre-save hooks) ---
        const resetToken = crypto.randomBytes(32).toString("hex");
        const hashedToken = crypto.createHash("sha256").update(resetToken).digest("hex");
        const tokenExpiry = Date.now() + 10 * 60 * 1000; // 10 minutes

        await User.findByIdAndUpdate(user._id, {
            resetPasswordToken: hashedToken,
            resetPasswordExpire: tokenExpiry
        }, { new: true, runValidators: false });

        // --- STEP 2: Build reset URL ---
        const resetUrl = `${process.env.FRONTEND_URL}/reset-password/${resetToken}`;

        // --- STEP 3: Send Email — MUST succeed before returning 200 ---
        try {
            await sendEmail({
                email: user.email,
                subject: "AIPC Password Reset Request",
                message: `You requested a password reset. Click the link below to reset your password (valid for 10 minutes):\n\n${resetUrl}\n\nIf you did not request this, please ignore this email.`,
                html: `
  <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #ddd; border-radius: 10px;">
    <h2 style="color: #2b6cb0; text-align: center;">Titan AIPC Portal</h2>
    <p style="font-size: 16px; color: #333;">Hello,</p>
    <p style="font-size: 16px; color: #333;">You requested to reset your password. Click the button below to set a new one:</p>
    <div style="text-align: center; margin: 30px 0;">
      <a href="${resetUrl}" style="background-color: #2b6cb0; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold; font-size: 16px;">Reset Password</a>
    </div>
    <p style="font-size: 14px; color: #777;">This link is valid for <strong>10 minutes</strong>. If you did not request this, please ignore this email.</p>
    <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;">
    <p style="font-size: 12px; color: #aaa; text-align: center;">&copy; ${new Date().getFullYear()} AIPC Exam Portal. All rights reserved.</p>
  </div>
`,
            });
            // [RED-003] No token, URL, or email is logged in production
            console.log("[AUTH] Password reset email dispatched securely.");
        } catch (emailErr) {
            console.error("❌ [TITAN-PWD] Email delivery FAILED. SMTP error:", emailErr.message);
            return res.status(500).json({
                success: false,
                message: "Email could not be sent. Please check your SMTP configuration and try again.",
            });
        }

        // --- STEP 4: Only reach here if email was delivered ---
        logAudit(req, 'FORGOT_PASSWORD_REQ', 'SUCCESS', user._id);
        res.status(200).json({ success: true, message: "Password reset link sent to your email." });

    } catch (error) {
        console.error("❌ [TITAN-PWD] Forgot Password Fatal Error:", error);
        res.status(500).json({ success: false, message: "Server error. Please try again." });
    }
};

/**
 * ♻️ RESET PASSWORD
 * Completes the password reset flow using token.
 */
export const resetPassword = async (req, res) => {
    // 🛣️ ROUTE-HIT: confirms the request reached the controller
    console.log("🛣️ [ROUTE-HIT] PUT /auth/reset-password/:token");

    try {
        // --- TOKEN TRACE ---
        const incomingToken = req.params.token;
        console.log("\n============================================================");
        console.log("🔍 [TOKEN-TRACE] Incoming raw token (from URL) :", incomingToken);

        const hashedToken = crypto.createHash("sha256").update(incomingToken).digest("hex");
        console.log("🔍 [TOKEN-TRACE] Hashed incoming token          :", hashedToken);

        // Find user by token hash only — intentionally WITHOUT the expiry filter
        // so we can log the comparison before rejecting.
        const user = await User.findOne({ resetPasswordToken: hashedToken })
            .select('+resetPasswordToken +resetPasswordExpire +password');

        console.log("🔍 [TOKEN-TRACE] Token from DB                  :", user ? user.resetPasswordToken : "❌ NO USER FOUND FOR THIS HASH");
        console.log("🔍 [TOKEN-TRACE] Hash match (incoming === DB)   :", user ? (hashedToken === user.resetPasswordToken) : false);
        console.log("🔍 [TOKEN-TRACE] Date.now()                     :", Date.now(), `(${new Date().toISOString()})`);
        console.log("🔍 [TOKEN-TRACE] DB resetPasswordExpire         :", user ? user.resetPasswordExpire : "N/A", user ? `(${new Date(user.resetPasswordExpire).toISOString()})` : "");
        console.log("🔍 [TOKEN-TRACE] Is token EXPIRED?              :", user ? (Date.now() > user.resetPasswordExpire) : "N/A (no user)");
        console.log("============================================================\n");

        // 🕵️ BROAD SEARCH DEBUG — if the specific token lookup returned nothing,
        // check whether ANY user currently holds a reset token in the DB.
        // Helps distinguish "token was never written" from "token hash mismatch".
        if (!user) {
            const anyUser = await User.findOne({ resetPasswordToken: { $exists: true } }).select("_id").lean();
            console.log("🕵️ [DEBUG] Is there ANY user with a reset token in DB?", anyUser ? "YES" : "NO");
        }

        // Reject if no user found OR token genuinely expired
        if (!user || Date.now() > user.resetPasswordExpire) {
            return res.status(400).json({ success: false, message: "Token is invalid or has expired." });
        }

        // Update Password
        user.password = req.body.password; // Model hashes this automatically
        user.resetPasswordToken = undefined;
        user.resetPasswordExpire = undefined;
        await user.save();

        logAudit(req, 'RESET_PASSWORD', 'SUCCESS', user._id);
        res.status(200).json({ success: true, message: "Password updated successfully." });

    } catch (error) {
        console.error("❌ [TITAN-PWD] Reset Error:", error);
        res.status(500).json({ success: false, message: "Reset failed." });
    }
};

/**
 * 🔐 CHANGE PASSWORD
 * Authenticated user password change.
 */
export const changePassword = async (req, res) => {
    try {
        const { oldPassword, newPassword } = req.body;
        
        // Need to select password explicitly
        const user = await User.findById(req.user.id).select('+password');

        if (!user.password) {
            return res.status(400).json({ success: false, message: "Social login users cannot change password." });
        }

        const isMatch = await user.matchPassword(oldPassword);
        if (!isMatch) {
            return res.status(401).json({ success: false, message: "Incorrect current password." });
        }

        user.password = newPassword;
        await user.save();

        logAudit(req, 'CHANGE_PASSWORD', 'SUCCESS', user._id);
        res.status(200).json({ success: true, message: "Password changed successfully." });

    } catch (error) {
        res.status(500).json({ success: false, message: "Server error" });
    }
};

/**
 * After Firebase `updateEmail`, sync verified email (+ optional Firebase UID) onto MongoDB.
 * Protected by JWT; email is taken only from a verified Firebase ID token.
 */
export const syncEmailFromFirebase = async (req, res) => {
    try {
        const { idToken } = req.body || {};
        if (!idToken || typeof idToken !== "string") {
            return res.status(400).json({ success: false, message: "idToken is required." });
        }

        const decoded = await admin.auth().verifyIdToken(idToken);
        const newEmail = decoded.email ? String(decoded.email).toLowerCase().trim() : "";
        if (!newEmail) {
            return res.status(400).json({ success: false, message: "No email on this Firebase account." });
        }

        const uid = decoded.uid;
        const userId = req.user?._id || req.user?.id;

        const duplicate = await User.findOne({
            email: newEmail,
            _id: { $ne: userId },
        })
            .select("_id")
            .lean();

        if (duplicate) {
            return res.status(400).json({
                success: false,
                message: "This email is already registered to another account.",
            });
        }

        const user = await User.findById(userId).select("googleId email").lean();
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found." });
        }

        if (user.googleId && user.googleId !== uid) {
            return res.status(403).json({
                success: false,
                message: "Firebase account does not match this profile.",
            });
        }

        const setDoc = { email: newEmail, lastActive: Date.now() };
        if (!user.googleId) {
            setDoc.googleId = uid;
        }

        const updated = await User.findByIdAndUpdate(
            userId,
            { $set: setDoc },
            { new: true, runValidators: true }
        ).lean();

        if (!updated) {
            return res.status(404).json({ success: false, message: "User not found." });
        }

        logAudit(req, "SYNC_EMAIL_FIREBASE", "SUCCESS", userId);
        syncToOracle(updated);

        return res.status(200).json({
            success: true,
            message: "Email synced successfully.",
            user: { email: updated.email },
        });
    } catch (error) {
        if (error.code === "auth/id-token-expired") {
            return res.status(401).json({ success: false, message: "Firebase session expired. Try again." });
        }
        console.error("❌ [SYNC-EMAIL-FB]", error.message);
        return res.status(500).json({ success: false, message: "Could not sync email." });
    }
};

/**
 * Mirror Firebase password into MongoDB (bcrypt via User model) after client-side Firebase success.
 * Optional idToken: when user.googleId is set, UID must match token.
 */
export const syncPasswordWithFirebase = async (req, res) => {
    try {
        const { password, idToken } = req.body || {};
        if (!password || typeof password !== "string" || password.length < 6) {
            return res.status(400).json({
                success: false,
                message: "Password must be at least 6 characters.",
            });
        }

        const userId = req.user?._id || req.user?.id;
        const user = await User.findById(userId).select("+password googleId");
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found." });
        }

        if (user.googleId) {
            if (!idToken || typeof idToken !== "string") {
                return res.status(400).json({
                    success: false,
                    message: "Firebase token required to confirm password change.",
                });
            }
            const decoded = await admin.auth().verifyIdToken(idToken);
            if (decoded.uid !== user.googleId) {
                return res.status(403).json({ success: false, message: "Firebase account mismatch." });
            }
        }

        user.password = password;
        user.authSource = AUTH_SOURCES.HYBRID;
        await user.save();

        logAudit(req, "SYNC_PASSWORD_FIREBASE", "SUCCESS", userId);
        return res.status(200).json({ success: true, message: "Password saved to your account." });
    } catch (error) {
        if (error.code === "auth/id-token-expired") {
            return res.status(401).json({ success: false, message: "Firebase session expired. Try again." });
        }
        console.error("❌ [SYNC-PW-FB]", error.message);
        return res.status(500).json({ success: false, message: "Could not save password." });
    }
};

// ======================================================
// 👤 7. PROFILE & ADMIN CONTROLLERS
// ======================================================

/**
 * 👤 GET CURRENT USER
 * Returns profile info for the logged-in user.
 */
export const getMe = async (req, res) => {
    try {
        const user = await User.findById(req.user.id).select('-password -loginHistory');
        if (!user) return res.status(404).json({ success: false, message: "User not found" });
        
        res.status(200).json({ success: true, user });
    } catch (error) {
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

/**
 * 🛠️ UPDATE PROFILE (FIXED & DEBUGGED)
 * Updates user profile and syncs changes to Oracle.
 */
export const updateProfile = async (req, res) => {
    try {
        console.log("🔄 Update Profile Triggered");

        // ১. আইডি ডিটেকশন (সবচেয়ে গুরুত্বপূর্ণ ফিক্স)
        // মিডলওয়্যার টোকেন বা ইউজার অবজেক্ট যা-ই দিক, আমরা সঠিক আইডি ধরবো
        const userId = req.user?._id || req.user?.id;

        if (!userId) {
            console.error("❌ Authorization Error: No User ID found in Request");
            return res.status(401).json({ success: false, message: "Unauthorized: Invalid Session" });
        }

        console.log(`🔍 Searching User ID: ${userId}`);

        // ২. সিকিউরিটি স্যানিটাইজেশন (Sensitive Fields বাদ দেওয়া)
        const rawUpdates = { ...req.body };
        const forbiddenFields = ['password', 'email', 'role', 'walletBalance', 'isBanned', '_id', 'userId', 'googleId'];
        forbiddenFields.forEach(field => delete rawUpdates[field]);

        // ৩. Flatten nested objects to dot-notation so MongoDB $set merges
        //    sub-documents instead of replacing them entirely.
        //    e.g. { profile: { state: "UP" } } → { "profile.state": "UP" }
        const flatUpdates = {};
        for (const [key, value] of Object.entries(rawUpdates)) {
            if (
                value !== null &&
                typeof value === 'object' &&
                !Array.isArray(value) &&
                !(value instanceof Date)
            ) {
                for (const [nestedKey, nestedValue] of Object.entries(value)) {
                    flatUpdates[`${key}.${nestedKey}`] = nestedValue;
                }
            } else {
                flatUpdates[key] = value;
            }
        }

        // Phone: sparse unique indexes still treat "" as a value → E11000 if many users clear phone.
        // Omit field from $set and $unset instead (same pattern as deleteAccount).
        const unsetFields = {};
        if (Object.prototype.hasOwnProperty.call(flatUpdates, "phone")) {
            const pv = flatUpdates.phone;
            const empty =
                pv === null ||
                pv === undefined ||
                (typeof pv === "string" && pv.trim() === "");
            if (empty) {
                delete flatUpdates.phone;
                unsetFields.phone = "";
            } else if (typeof pv === "string") {
                flatUpdates.phone = pv.trim();
            }
        }

        // Sanitize & sync targetExams <-> profile.targetExam (supports custom "Others: ..." cleanly)
        const sanitizeExamArray = (list) => {
            if (!Array.isArray(list)) return null;
            const out = [];
            const seen = new Set();
            for (const raw of list) {
                const cleaned = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 120);
                if (!cleaned || /^others:\s*$/i.test(cleaned)) continue;
                const key = cleaned.toLowerCase();
                if (seen.has(key)) continue;
                seen.add(key);
                out.push(cleaned);
                if (out.length >= 20) break;
            }
            return out;
        };

        if (Array.isArray(flatUpdates.targetExams)) {
            const cleanList = sanitizeExamArray(flatUpdates.targetExams) || [];
            flatUpdates.targetExams = cleanList;
            const csv = cleanList.map((e) => e.replace(/^others:\s*/i, '')).join(', ').slice(0, 200);
            flatUpdates['profile.targetExam'] = csv;
        } else if (typeof flatUpdates['profile.targetExam'] === 'string') {
            const rawCsv = flatUpdates['profile.targetExam'].trim();
            if (/^others:\s*$/i.test(rawCsv)) {
                flatUpdates['profile.targetExam'] = '';
            } else {
                const safeCsv = rawCsv.slice(0, 200);
                flatUpdates['profile.targetExam'] = safeCsv;
                const parsed = sanitizeExamArray(rawCsv.split(',')) || [];
                if (parsed.length) flatUpdates.targetExams = parsed;
            }
        }

        const updateDoc = {};
        if (Object.keys(flatUpdates).length) updateDoc.$set = flatUpdates;
        if (Object.keys(unsetFields).length) updateDoc.$unset = unsetFields;

        // Mongoose rejects a completely empty update object — keep prior no-op-ish behavior via empty $set
        if (!updateDoc.$set) updateDoc.$set = {};

        // ৪. ডাটাবেস আপডেট — $set merges sub-fields; optional $unset for cleared optional unique fields
        const user = await User.findByIdAndUpdate(userId, updateDoc, {
            new: true,
            runValidators: true,
        });

        // ৪. ইউজার না পাওয়া গেলে
        if (!user) {
            console.error(`❌ User Not Found in DB with ID: ${userId}`);
            return res.status(404).json({ success: false, message: "User record missing in database." });
        }

        // ৫. ওরাকল সিঙ্ক (ব্যাকগ্রাউন্ডে)
        syncToOracle(user);
        
        // ৬. অডিট লগ
        logAudit(req, 'UPDATE_PROFILE', 'SUCCESS', userId);

        console.log(`✅ Profile Updated for: ${user.email}`);

        // ৭. সাকসেস রেসপন্স
        // ✅ FIXED: name from user.name, photo from user.photoUrl (top-level)
        res.status(200).json({
            success: true,
            message: "Profile Updated Successfully",
            user: {
                id: user._id,
                userId: user.userId,
                name: user.name,
                email: user.email,
                role: user.role,
                phone: user.phone,
                targetExams: user.targetExams || [],
                targetExam: user.profile?.targetExam || '',
                bio: user.profile?.bio,
                address: user.profile?.address,
                photo: user.photoUrl || user.profile?.photoUrl
            }
        });

    } catch (error) {
        console.error("❌ [TITAN-PROFILE] Update Fatal Error:", error);
        res.status(500).json({ success: false, message: "Update failed due to server error." });
    }
};
/**
 * 🛡️ ADMIN LOGIN
 * Separate login flow for Admins (Higher Security).
 */
export const adminLogin = async (req, res) => {
    try {
        const { email, password } = req.body;
        const normalizedEmail = typeof email === 'string' ? email.toLowerCase().trim() : '';
        console.log('[DEBUG-LOGIN] step=start', { email: normalizedEmail || '(empty)' });

        if (typeof password !== 'string' || password.trim() === '') {
            console.log('[DEBUG-LOGIN] step=reject missing or empty password string');
            return res.status(400).json({ success: false, message: "Email and Password are required." });
        }

        console.log('[DEBUG-LOGIN] step=db_find_by_email', { email: normalizedEmail });
        const user = await User.findOne({ email: normalizedEmail }).select('+password +isBanned');

        const invalidCredsMsg = "Invalid email or password.";

        if (!user) {
            console.log('[DEBUG-LOGIN] step=no_user');
            logAudit(req, 'ADMIN_LOGIN', 'FAILURE', null, { email: normalizedEmail });
            return res.status(401).json({ success: false, message: invalidCredsMsg });
        }

        console.log('[DEBUG-LOGIN] step=user_found', {
            userId: String(user._id),
            role: user.role,
            hasPasswordField: typeof user.password === 'string' && user.password.length > 0,
        });

        console.log('[DEBUG-LOGIN] step=bcrypt_compare_start');
        const passwordOk = await user.matchPassword(password);
        console.log('[DEBUG-LOGIN] step=bcrypt_compare_done', { passwordOk });

        if (!passwordOk) {
            logAudit(req, 'ADMIN_LOGIN', 'FAILURE', null, { email: normalizedEmail });
            return res.status(401).json({ success: false, message: invalidCredsMsg });
        }

        const roleLower = (user.role || '').toLowerCase();
        const panelRoles = ['admin', 'superadmin', 'subadmin'];
        if (!panelRoles.includes(roleLower)) {
            logAudit(req, 'ADMIN_LOGIN', 'FAILURE_NO_PANEL_ROLE', user._id, { role: user.role });
            return res.status(403).json({
                success: false,
                code: 'PANEL_ACCESS_REVOKED',
                message:
                    'Your admin panel access has been removed. Contact the site owner or a main administrator.',
            });
        }

        if (user.isBanned) {
            logAudit(req, 'ADMIN_LOGIN', 'FAILURE_BANNED', user._id);
            return res.status(403).json({
                success: false,
                message: "Your account is suspended. Contact the site owner or main administrator.",
            });
        }

        console.log('[DEBUG-LOGIN] step=generate_tokens');
        const { accessToken } = generateTokens(user);
        console.log('[DEBUG-LOGIN] step=tokens_ok');
        logAudit(req, 'ADMIN_LOGIN', 'SUCCESS', user._id);

        const adminIp = getClientIp(req);
        User.updateOne(
            { _id: user._id },
            {
                $set: { lastLogin: new Date() },
                $inc: { loginCount: 1 },
                $push: {
                    loginHistory: {
                        $each: [{
                            ip: adminIp,
                            device: 'admin_panel',
                            os: 'unknown',
                            browser: 'unknown',
                            city: 'unknown',
                            isp: 'unknown',
                            timestamp: new Date(),
                        }],
                        $slice: -50,
                    },
                },
            },
        ).exec().catch(() => {});

        const payloadUser = {
            id: user._id,
            userId: user.userId,
            name: user.name,
            email: user.email,
            role: user.role,
        };
        if (roleLower === 'subadmin') {
            payloadUser.adminPermissions = user.adminPermissions || [];
        }

        res.status(200).json({
            success: true,
            token: accessToken,
            user: payloadUser,
        });

    } catch (error) {
        console.error('[DEBUG-LOGIN] catch error.name:', error?.name);
        console.error('[DEBUG-LOGIN] catch error.message:', error?.message);
        console.error('[DEBUG-LOGIN] catch error.stack:', error?.stack || '(no stack)');
        res.status(500).json({ success: false, message: "Admin Auth Error" });
    }
};

// ======================================================
// 🔥 8. FIREBASE SYNC & ONBOARDING CONTROLLERS
// ======================================================

/**
 * 🔄 SYNC USER (Firebase → Backend)
 * Verifies a Firebase ID token, then finds-or-creates the user.
 * Returns backend JWT + isProfileComplete so the frontend can decide
 * whether to redirect to /onboarding or /dashboard.
 */
export const syncUser = async (req, res) => {
    try {
        // Web uses `firebaseToken`; some clients historically sent `idToken` or `token`.
        const idNorm = normalizeFirebaseIdTokenFromBody(req.body);
        if (!idNorm.ok) {
            return res.status(idNorm.status).json({ success: false, message: idNorm.message });
        }
        const firebaseToken = idNorm.token;

        // 1. Verify token with Firebase Admin SDK
        const decoded = await admin.auth().verifyIdToken(firebaseToken);
        const { email, uid: firebaseUid, name: fbName, picture } = decoded;
        const provider = decoded.firebase?.sign_in_provider || '';
        const emailNorm = typeof email === 'string' ? email.toLowerCase().trim() : '';

        console.log(`[BACKEND DEBUG] Syncing user: ${emailNorm}`);

        if (!emailNorm) {
            return res.status(400).json({ success: false, message: "Email not found in Firebase token." });
        }

        const isFacebook = provider === 'facebook.com';
        const socialAuthSource = isFacebook ? AUTH_SOURCES.FACEBOOK : AUTH_SOURCES.GOOGLE;
        const providerIdField = isFacebook ? { facebookId: firebaseUid } : { googleId: firebaseUid };

        // 2. Find or create user (.lean() for RAM savings)
        // ALWAYS update lastActive so the 1-year TTL auto-delete timer resets for active users
        let user = await User.findOneAndUpdate(
            { email: emailNorm },
            { lastActive: Date.now() },
            { new: true }
        ).select('_id userId name email role isBanned photoUrl isProfileComplete hasCompletedOnboardingDiagnostic authSource discordId tokenVersion phone createdAt feedXp feedStreak onboardingDiagnosticBankId onboardingDiagnosticResultId welcomeSignupGoldGrantedAt').lean();

        let isNewUser = false;
        if (!user) {
            isNewUser = true;
            console.log(`[BACKEND DEBUG] New user — creating: ${emailNorm}`);
            // New user — create with isProfileComplete: false
            // A random dummy password silences the Mongoose `password required` validator
            // for Google/Firebase users who never set one.
            const dummyPassword = crypto.randomBytes(20).toString('hex');
            const created = await User.create({
                userId: `user_${uuidv4().split('-')[0]}`,
                name: fbName || emailNorm.split('@')[0],
                email: emailNorm,
                ...providerIdField,
                photoUrl: picture || CONFIG.DEFAULT_AVATAR,
                authSource: socialAuthSource,
                authProvider: 'firebase',
                isVerified: true,
                isProfileComplete: false,
                lastActive: Date.now(),
                role: 'student',
                password: dummyPassword
            });
            user = created.toObject();
            logAudit(req, 'SYNC_REGISTER', 'SUCCESS', user._id);
            syncToOracle(user);
            await applyNewUserFollowsOfficialAccount(created._id);
        } else {
            console.log(`[BACKEND DEBUG] Existing user synced — lastActive reset: ${email}`);
            logAudit(req, 'SYNC_LOGIN', 'SUCCESS', user._id);

            // Auto-heal: if user has all required onboarding fields but flag is still false,
            // flip it now so they are never incorrectly re-routed to /onboarding.
            if (
                !user.isProfileComplete &&
                user.phone && user.age && user.gender &&
                user.location && user.targetExams?.length > 0
            ) {
                await User.updateOne({ _id: user._id }, { $set: { isProfileComplete: true } });
                user = { ...user, isProfileComplete: true };
                console.log(`[BACKEND DEBUG] Auto-healed isProfileComplete for: ${email}`);
            }
        }

        if (user.isBanned) {
            return res.status(403).json({ success: false, message: "Account suspended." });
        }

        const loginViaFirebase = provider ? `firebase:${provider}` : "firebase";

        void persistAuthSessionTelemetry(req, user._id, {
            loginVia: loginViaFirebase,
            sessionLabel: "FIREBASE_SYNC",
            mongoAction: "FIREBASE_LOGIN",
            mongoDescription: "Firebase sign-in (token sync)",
            firebaseProvider: provider || null,
        }).catch((e) => console.warn("[TITAN-AUTH] telemetry:", e?.message));

        cacheUserMeta(user._id.toString(), user).catch(() => {});

        // 3. Generate session
        const { accessToken, refreshToken } = generateTokens(user);

        res.cookie('refreshToken', refreshToken, REFRESH_COOKIE_OPTS);
        cacheAuthSession(user, accessToken);

        void clientOnboardingDiagnosticComplete(user._id, user).catch(() => {});
        const diagnosticComplete = user.hasCompletedOnboardingDiagnostic === true;
        const welcomeGold = isNewUser
            ? await tryGrantWelcomeSignupGold(req, user._id)
            : { granted: false, reason: 'existing_user' };

        // 4. Response — include isProfileComplete so frontend can route correctly
        return res.status(200).json({
            success: true,
            token: accessToken,
            user: {
                id: user._id,
                userId: user.userId,
                name: user.name,
                email: user.email,
                role: user.role,
                photo: user.photoUrl,
                isProfileComplete: Boolean(user.isProfileComplete),
                hasCompletedOnboardingDiagnostic: diagnosticComplete,
                discordId: user.discordId || null,
                phone: user.phone || null,
            },
            welcomeGold,
        });

    } catch (error) {
        const fbCode = error?.errorInfo?.code || error?.code;
        const reqId = crypto.randomBytes(6).toString('hex');
        console.error(
            `❌ [TITAN-SYNC] reqId=${reqId} sync failed`,
            fbCode || error?.name || '(no code)',
            error?.message
        );
        serror('authController', 'syncUser', error, {
            reqId,
            fbCode: fbCode || undefined,
        });
        if (fbCode === 'auth/id-token-expired') {
            return res.status(401).json({
                success: false,
                message: 'Firebase session expired. Please login again.',
            });
        }
        if (
            fbCode === 'auth/argument-error' ||
            fbCode === 'auth/invalid-id-token'
        ) {
            return res.status(401).json({
                success: false,
                message: 'Invalid session. Please sign in again.',
            });
        }
        res.status(500).json({ success: false, message: 'Sync failed. Please try again.' });
    }
};

/**
 * ✅ COMPLETE PROFILE (Onboarding)
 * Protected endpoint. Validates and saves onboarding data.
 * Performs secure duplicate phone check before updating.
 * Stores targetExams array (max 20) for multi-exam Social Matching.
 * Optionally sets/updates password with CPU-safe conditional hashing.
 */
const parseDateOfBirthInput = (raw) => {
    if (!raw) return null;
    if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw;
    const s = String(raw).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const d = new Date(`${s}T12:00:00.000Z`);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    const m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
    if (!m) return null;
    const day = Number(m[1]);
    const month = Number(m[2]) - 1;
    const year = Number(m[3]);
    const d = new Date(Date.UTC(year, month, day, 12, 0, 0));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month || d.getUTCDate() !== day) return null;
    return d;
};

const ageFromDateOfBirth = (dob) => {
    const today = new Date();
    let age = today.getUTCFullYear() - dob.getUTCFullYear();
    const md = today.getUTCMonth() - dob.getUTCMonth();
    if (md < 0 || (md === 0 && today.getUTCDate() < dob.getUTCDate())) age -= 1;
    return age;
};

export const completeProfile = async (req, res) => {
    try {
        const {
            name, phone, state, location, targetExams: targetExamsRaw, password, telemetry,
            gender, age: ageRaw, dateOfBirth, dob: dobRaw,
            appLanguage, preferredLanguage, referralCode,
        } = req.body;
        const targetExamRaw = targetExamsRaw ?? req.body.targetExam;

        const userState = (state || location || '').trim();

        console.log(`[BACKEND DEBUG] completeProfile called for user: ${req.user?.id} | name: ${name}`);

        if (!name?.trim() || !phone || !userState || !targetExamRaw) {
            return res.status(400).json({ success: false, message: "Name, phone, state, and target exams are required." });
        }

        const cleanGenderRaw = String(gender || '').trim();
        const cleanGender = ['Male', 'Female', 'Other'].includes(cleanGenderRaw)
            ? cleanGenderRaw
            : '';
        if (cleanGenderRaw && !cleanGender) {
            return res.status(400).json({ success: false, message: "Please select a valid gender." });
        }

        const hasDobInput = Boolean(String(dateOfBirth || dobRaw || '').trim());
        const parsedDob = hasDobInput ? parseDateOfBirthInput(dateOfBirth || dobRaw) : null;
        let resolvedAge = null;
        if (hasDobInput) {
            if (!parsedDob) {
                return res.status(400).json({ success: false, message: "Valid date of birth is required (DD/MM/YYYY or YYYY-MM-DD)." });
            }
            if (parsedDob.getTime() > Date.now()) {
                return res.status(400).json({ success: false, message: "Date of birth cannot be in the future." });
            }
            resolvedAge = ageFromDateOfBirth(parsedDob);
        } else if (ageRaw !== undefined && ageRaw !== null && String(ageRaw).trim() !== '') {
            resolvedAge = Number(ageRaw);
        }

        if (resolvedAge !== null && (!Number.isFinite(resolvedAge) || resolvedAge < 10 || resolvedAge > 100)) {
            return res.status(400).json({ success: false, message: "Age must be between 10 and 100 years." });
        }

        const cleanPhone = String(phone).trim();
        if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
            return res.status(400).json({ success: false, message: "Enter a valid 10-digit Indian mobile number." });
        }

        if (password !== undefined && password !== null && password !== '') {
            if (typeof password !== 'string' || password.length < 6) {
                return res.status(400).json({ success: false, message: "Password must be at least 6 characters long." });
            }
        }

        const cleanExamList = (arr) =>
            arr
                .map(e => String(e || '').replace(/\s+/g, ' ').trim().slice(0, 120))
                .filter(e => e && !/^others:\s*$/i.test(e))
                .slice(0, 20);

        const targetExams = Array.isArray(targetExamRaw)
            ? cleanExamList(targetExamRaw)
            : cleanExamList([targetExamRaw]);

        if (targetExams.length === 0) {
            return res.status(400).json({ success: false, message: "Please select at least one target exam." });
        }
        if (targetExams.length > 20) {
            return res.status(400).json({ success: false, message: "Maximum 20 exams allowed." });
        }

        const phoneConflict = await User.findOne({
            phone: cleanPhone,
            _id: { $ne: req.user.id }
        }).select('_id').lean();

        if (phoneConflict) {
            return res.status(400).json({ success: false, message: "This Phone Number is already registered by another user." });
        }

        let hashedPassword = null;
        if (password && typeof password === 'string' && password.length >= 6) {
            hashedPassword = await bcrypt.hash(password, 10);
        }

        console.log(`[BACKEND DEBUG] Saving complete profile for user: ${req.user.id} | targetExams: ${targetExams}`);
        try {
            const setFields = {
                name: name.trim(),
                phone: cleanPhone,
                state: userState,
                location: userState,
                targetExams,
                isProfileComplete: true,
                authSource: hashedPassword ? AUTH_SOURCES.HYBRID : (req.user.authSource || AUTH_SOURCES.GOOGLE),
                'deviceInfo.model': telemetry?.deviceModel || 'Unknown',
                'deviceInfo.os': telemetry?.os || 'Unknown',
                'deviceInfo.networkSpeed': telemetry?.speed || telemetry?.tier || 'Unknown',
                'deviceInfo.lastIp': req.ip || req.headers['x-forwarded-for'] || 'Unknown',
                lastActive: Date.now(),
            };
            if (cleanGender) {
                setFields.gender = cleanGender;
                setFields['profile.gender'] = cleanGender;
            }
            if (resolvedAge !== null) {
                setFields.age = resolvedAge;
            }
            if (parsedDob) {
                setFields['profile.dob'] = parsedDob;
            }
            const updatePayload = { $set: setFields };

            if (hashedPassword) updatePayload.$set.password = hashedPassword;

            const cleanAppLang = String(appLanguage || 'en').trim().slice(0, 8) || 'en';
            if (cleanAppLang) updatePayload.$set.appLanguage = cleanAppLang;

            const cleanPrefLang = String(preferredLanguage || '').trim().slice(0, 32);
            if (cleanPrefLang) updatePayload.$set.preferredLanguage = cleanPrefLang;

            const updatedUser = await User.findByIdAndUpdate(
                req.user.id,
                updatePayload,
                { new: true, runValidators: true }
            )
                .select('_id userId name email role phone state targetExams photoUrl isProfileComplete discordId age gender profile.dob appLanguage preferredLanguage hasCompletedOnboardingDiagnostic')
                .lean();

            if (!updatedUser) {
                return res.status(404).json({ success: false, message: "User not found." });
            }

            await ensureUserReferralCode(req.user.id);
            if (referralCode) {
                applyReferralCode(req.user.id, referralCode).catch((e) => {
                    console.warn('[REFERRAL] completeProfile apply failed:', e?.message);
                });
            }

            // Ensure isProfileComplete is always true after completion (persist + response)
            const userForResponse = {
                ...updatedUser,
                id: updatedUser._id,
                isProfileComplete: true,
                hasCompletedOnboardingDiagnostic: updatedUser.hasCompletedOnboardingDiagnostic === true,
                appLanguage: updatedUser.appLanguage || 'en',
                preferredLanguage: updatedUser.preferredLanguage || '',
                discordId: updatedUser.discordId || null
            };

            logAudit(req, 'COMPLETE_PROFILE', 'SUCCESS', req.user.id);
            console.log(`✅ [TITAN-DB] Profile updated for: ${updatedUser.email} | isProfileComplete: ${userForResponse.isProfileComplete}`);

            // 🧹 TITAN CACHE BUSTER: Annihilate stale data across all potential auth keys.
            // Uses getRedisClient('critical') so it targets cloudRedis normally, but automatically
            // falls back to localRedis if Upstash is rate-limited or down (CloudFallback active).
            try {
                const criticalRedis = getRedisClient("critical");
                const userIdStr = req.user.id.toString();
                invalidateAuthUserCache(userIdStr);
                await Promise.all([
                    criticalRedis.del(`session:${userIdStr}`),
                    criticalRedis.del(`user:${userIdStr}`),
                    criticalRedis.del(`profile:${userIdStr}`),
                    criticalRedis.del(`auth:${userIdStr}`),
                    criticalRedis.del(`${REDIS_CONFIG.PREFIXES.AUTH}user:${userIdStr}`),
                ]);
                console.log(`🧹 [CACHE-BUST] Session keys cleared via critical Redis for User: ${userIdStr}`);
            } catch(cacheError) {
                console.error("❌ [CACHE-ERROR] Failed to clear Redis:", cacheError.message);
            }

            res.status(200).json({
                success: true,
                user: userForResponse,
                message: "Profile completed successfully",
                telemetry: {
                    networkSpeed: telemetry?.speed || telemetry?.tier || 'Unknown',
                    tier: telemetry?.tier || null,
                    networkType: telemetry?.networkType || null,
                    effectiveType: telemetry?.effectiveType || null,
                },
            });

            // FIRE-AND-FORGET: R2 Audit (placed AFTER response — never blocks client)
            const heavyAuditLog = {
                userId: updatedUser._id,
                email: updatedUser.email,
                ip: req.ip || req.headers['x-forwarded-for'],
                userAgent: req.headers['user-agent']?.replace(/<[^>]*>?/gm, ''),
                networkSpeed: telemetry?.speed || 'Unknown',
                timestamp: new Date().toISOString(),
                action: 'PROFILE_COMPLETION'
            };

            uploadAuditToR2(updatedUser._id, heavyAuditLog)
                .then(path => {
                    if (path) User.findByIdAndUpdate(updatedUser._id, { $set: { latestAuditRef: path } }).exec();
                    console.log(`☁️ [R2-VAULT] IT Act Audit archived at: ${path}`);
                })
                .catch(e => console.error("R2 Upload Async Failed:", e));

        } catch (error) {
            if (error.code === 11000) {
                return res.status(400).json({ success: false, message: "This Phone Number or Email is already registered by another user." });
            }
            throw error;
        }

    } catch (error) {
        console.error("❌ [TITAN-ONBOARD] Error:", error.message);
        res.status(500).json({ success: false, message: "Failed to complete profile. Please try again." });
    }
};

/**
 * DELETE /auth/account — Deactivate and anonymize the authenticated user (soft delete).
 */
export const deleteAccount = async (req, res) => {
    try {
        const uid = req.user._id || req.user.id;
        if (isStaffAdmin(req.user)) {
            return res.status(403).json({
                success: false,
                message: "Staff accounts cannot be deleted through this endpoint.",
            });
        }

        const random = crypto.randomBytes(32).toString("hex");
        const hashed = await bcrypt.hash(random, 10);
        const idPart = String(uid).replace(/[^a-f0-9]/gi, "");
        const deletedEmail = `del_${idPart}_${Date.now()}@invalid.co`;

        const updated = await User.findByIdAndUpdate(
            uid,
            {
                $set: {
                    isBanned: true,
                    accountDeletedAt: new Date(),
                    email: deletedEmail,
                    name: "Deleted User",
                    password: hashed,
                    followers: [],
                    following: [],
                    blockedUsers: [],
                },
                $unset: { phone: "" },
            },
            { new: true }
        ).select("_id");

        if (!updated) {
            return res.status(404).json({ success: false, message: "User not found." });
        }

        await cleanupDeletedUserParticipation(uid, { slug: req.user.userId }).catch((e) => {
            console.warn("[deleteAccount] participation cleanup failed:", e?.message || e);
        });

        SecurityController.banUser(uid);
        SecurityController.revokeUserTokens(uid.toString(), 999);

        logAudit(req, "ACCOUNT_DELETE", "SUCCESS", uid);

        return res.status(200).json({
            success: true,
            message: "Account has been deleted.",
        });
    } catch (error) {
        console.error("❌ [TITAN-DELETE-ACCOUNT]", error?.message || error);
        return res.status(500).json({
            success: false,
            message: "Could not delete account. Please try again later.",
        });
    }
};

// ======================================================
// 🟢 9. HEARTBEAT — keeps "Online Right Now" in admin panel accurate
// POST /auth/heartbeat  (protected)
// Called by the mobile app every ~2 minutes while the app is in foreground.
// Updates the Redis admin:online sorted set and user.lastActive in MongoDB.
// Rate-limited in-process: one Redis write per user per 60 seconds.
// ======================================================
const _hbLastFlush = new Map(); // userId → epochMs of last Redis write

export const heartbeat = async (req, res) => {
    try {
        const userId = String(req.user._id || req.user.id);
        const now    = Date.now();

        // In-process rate-limit: skip Redis if we already wrote within 60 s
        const last = _hbLastFlush.get(userId) || 0;
        if (now - last > 60_000) {
            _hbLastFlush.set(userId, now);

            if (isRedisReady()) {
                const redis = redisClient;
                const pipe  = redis.pipeline ? redis.pipeline() : null;
                if (pipe) {
                    pipe.zadd('admin:online', now, userId);
                    pipe.zremrangebyscore('admin:online', '-inf', now - 300_000); // prune >5 min
                    await pipe.exec().catch(() => {});
                } else {
                    await redis.zadd('admin:online', now, userId).catch(() => {});
                    await redis.zremrangebyscore('admin:online', '-inf', now - 300_000).catch(() => {});
                }
            }

            // Persist lastActive to MongoDB (non-blocking — fire and forget)
            User.findByIdAndUpdate(userId, { lastActive: new Date(now) }).catch(() => {});
        }

        res.json({ success: true });
    } catch (err) {
        // Never fail the client — heartbeat is best-effort
        res.json({ success: false });
    }
};

// ======================================================
// 🧪 10. TEST CONTROLLER
// ======================================================
export const testController = (req, res) => {
    res.status(200).json({ 
        status: "HEALTHY", 
        timestamp: new Date().toISOString(), 
        service: "Titan Auth Service v2040" 
    });
};
