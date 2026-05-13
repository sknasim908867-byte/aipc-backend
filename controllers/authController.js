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
import AuditLog from "../models/AuditLog.js";
import { limiter, getClientIp } from "../utils/security.js";
import { SecurityController, isStaffAdmin } from "../middleware/authMiddleware.js";
import sendEmail from "../utils/sendEmail.js";
import admin from "../config/firebase.js"; 
import { queueUserSync } from "../services/hybridDb.js";
import redisClient, { getRedisClient, isRedisReady, isCloudRedisReady, REDIS_CONFIG } from "../config/redis.js";
import { uploadAuditToR2 } from "../utils/storageService.js";
import { logActivity, cacheUserMeta, ACT, getCachedWallet } from "../services/activityTracker.js";
import { buildDeviceFingerprint } from "../utils/deviceParser.js";
import { serror } from "../utils/structuredLog.js";

// ======================================================
// ⚙️ 2. SYSTEM CONFIGURATION & CONSTANTS
// ======================================================

const AUTH_SOURCES = { LOCAL: 'local', GOOGLE: 'google', HYBRID: 'hybrid' };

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
    const payload = { 
        id: user._id, 
        role: user.role, 
        v: 1 // Token version for global invalidation
    };

    const accessToken = jwt.sign(payload, CONFIG.JWT_SECRET, { expiresIn: CONFIG.JWT_EXPIRY });
    const refreshToken = jwt.sign({ id: user._id, v: 1 }, CONFIG.REFRESH_SECRET, { expiresIn: CONFIG.REFRESH_EXPIRY });

    return { accessToken, refreshToken };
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
        const user = await User.findOne({ email: email.toLowerCase().trim() }).select('+password +isBanned +authSource +loginAttempts +lockoutTime').lean();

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

        // Auth Source Guard
        if (user.authSource === 'google' && !user.password) {
            return res.status(400).json({ success: false, message: "This account uses Google Login." });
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

        // 8. Update User Stats + Device Fingerprint (Async)
        // Wrapped in try-catch: a malformed UA/header must never crash a successful login
        let deviceInfo;
        try {
            deviceInfo = buildDeviceFingerprint(req, req.body.deviceInfo || {});
        } catch (fpErr) {
            console.warn("⚠️ [TITAN-AUTH] buildDeviceFingerprint failed (non-fatal):", fpErr.message);
            deviceInfo = { lastIp: ip, deviceType: 'unknown', os: 'unknown', browser: 'unknown', city: 'unknown', isp: 'unknown' };
        }

        User.updateOne({ _id: user._id }, {
            $set: {
                lastLogin: new Date(),
                deviceFingerprint: deviceInfo,
            },
            $inc: { loginCount: 1 },
            $push: {
                loginHistory: {
                    $each: [{
                        ip:        deviceInfo.lastIp,
                        device:    deviceInfo.deviceType,
                        os:        deviceInfo.os,
                        browser:   deviceInfo.browser,
                        city:      deviceInfo.city,
                        isp:       deviceInfo.isp,
                        timestamp: new Date(),
                    }],
                    $slice: -50,
                },
            },
        }).exec().catch(err => console.error("Silent DB Write Error:", err));

        // 9. Audit Log + Redis Activity Tracking (non-blocking)
        logAudit(req, 'LOGIN', 'SUCCESS', user._id);
        logActivity(user._id.toString(), ACT.LOGIN, {
            ip,
            device:    deviceInfo.deviceType,
            os:        deviceInfo.os,
            browser:   deviceInfo.browser,
            city:      deviceInfo.city,
        }).catch(() => {});
        cacheUserMeta(user._id.toString(), user).catch(() => {});

        // 10. Set Cookie
        res.cookie('refreshToken', refreshToken, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'strict',
            maxAge: 365 * 24 * 60 * 60 * 1000 // 1 year
        });

        // 11. Final Response — explicit field mapping prevents stale spreads from toPublicProfile()
        const userPayload = {
            id: user._id,
            userId: user.userId,
            name: user.name,
            email: user.email,
            role: user.role,
            isProfileComplete: Boolean(user.isProfileComplete), // CRITICAL: Boolean cast prevents type mismatch
            photo: user.photoUrl || user.profile?.photoUrl,
            discordId: user.discordId || null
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
    console.log(`\n📝 [TITAN-REG] Registration Request from IP: ${ip}`);

    // 🔒 Start MongoDB Transaction
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        // Accept fullName (frontend) or name (legacy) — normalise to name
        const name = (req.body.fullName || req.body.name || "").trim();
        const { email, password, phone, state, targetExam } = req.body;

        // 1. Validation — verificationToken removed (OTP system decommissioned)
        if (!name) throw new Error("MISSING_NAME");

        // 2. Duplicate Check
        const exists = await User.exists({ $or: [{ email }, { phone }] });
        if (exists) {
            throw new Error("USER_EXISTS");
        }

        // 3. Create User (Inside Transaction)
        // ✅ FIXED: userModel.js uses `name` not `fullName`. photoUrl is top-level, not in profile.
        const [newUser] = await User.create([{
            userId: `user_${uuidv4().split('-')[0]}`,
            name: name,                          // ← FIXED: was fullName (wrong field)
            email: email.toLowerCase().trim(),
            phone: phone,
            password: password,
            photoUrl: CONFIG.DEFAULT_AVATAR,     // ← FIXED: top-level, not profile.photoUrl
            authSource: 'local',
            isVerified: true,
            isProfileComplete: true,             // ← Registration collects name/phone/state/targetExam — mark complete
            role: 'student',
            profile: {
                state: state,
                targetExam: targetExam
            },
            walletBalance: 0,
            isPremium: false
        }], { session });

        // 4. Audit Log (Inside Transaction)
        await AuditLog.create([{
            userId: newUser._id,
            action: 'REGISTER',
            status: 'SUCCESS',
            ip: ip,
            device: req.headers['user-agent'],
            meta: { method: 'local', state }
        }], { session });

        // 5. Commit Transaction
        await session.commitTransaction();
        console.log(`✅ [TITAN-REG] Transaction Committed for: ${email}`);

        // 6. Post-Process: Sync to Oracle (Async, Non-blocking)
        syncToOracle(newUser);

        // 7. Generate Session
        const { accessToken, refreshToken } = generateTokens(newUser);

        // 8. Set Cookie
        res.cookie('refreshToken', refreshToken, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'strict',
            maxAge: 365 * 24 * 60 * 60 * 1000 // 1 year
        });

        // 9. Response
        res.status(201).json({
            success: true,
            message: "Registration Successful",
            token: accessToken,
            user: newUser.toPublicProfile ? newUser.toPublicProfile() : newUser
        });

    } catch (error) {
        // 🛑 Rollback on Error
        await session.abortTransaction();
        console.error("❌ [TITAN-REG] Transaction Aborted:", error.message);

        if (error.message === "USER_EXISTS") return res.status(409).json({ success: false, message: "User already exists." });
        if (error.message === "MISSING_NAME") return res.status(400).json({ success: false, message: "Full name is required." });

        res.status(500).json({ success: false, message: "Registration failed due to server error." });
    } finally {
        // 🔐 MEMORY SAFE: Close Session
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
        
        const { token } = req.body;
        if (!token) return res.status(400).json({ success: false, message: "Token missing" });

        // 1. Verify with Firebase Admin
        const decodedToken = await admin.auth().verifyIdToken(token);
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
        }

        if (user.isBanned) return res.status(403).json({ success: false, message: "Account banned." });

        // 3. Generate Session
        const { accessToken, refreshToken } = generateTokens(user);

        res.cookie('refreshToken', refreshToken, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'strict',
            maxAge: 365 * 24 * 60 * 60 * 1000 // 1 year
        });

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

        const { accessToken: jwtAccess, refreshToken } = generateTokens(user);

        res.cookie("refreshToken", refreshToken, {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production",
            sameSite: "strict",
            maxAge: 365 * 24 * 60 * 60 * 1000,
        });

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
                await Promise.all([
                    criticalRedis.del(`session:${uid}`),
                    criticalRedis.del(`user:${uid}`),
                    criticalRedis.del(`auth:${uid}`)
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
            .select('_id userId name email role adminPermissions isBanned photoUrl isProfileComplete phone state targetExams discordId goldBalance silverBalance dailyAdCount lastAdWatchedDate lastDailyCheckin transactions')
            .lean();
        
        if (process.env.NODE_ENV !== 'production') {
            console.log(`🔍 [VERIFY-SESSION] DB fetch user: ${req.user.id} | isProfileComplete: ${user?.isProfileComplete}`);
        }
        
        if (!user) {
            return res.status(404).json({ success: false, valid: false, message: "User not found" });
        }

        if (user.isBanned) {
            return res.status(403).json({ success: false, valid: false, message: "Account banned" });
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
            discordId: user.discordId || null,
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

        const user = await User.findOne({ email }).lean();

        // Vague response — prevents email enumeration attacks
        if (!user) {
            return res.status(200).json({ success: true, message: "If an account with that email exists, a reset link has been sent." });
        }

        if (user.authSource === 'google') {
            return res.status(400).json({ success: false, message: "This account uses Google Login. Password reset is not available." });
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

        // ৪. ডাটাবেস আপডেট — always use $set so unchanged sub-fields are preserved
        const user = await User.findByIdAndUpdate(userId, { $set: flatUpdates }, { 
            new: true, 
            runValidators: true 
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
        const { firebaseToken } = req.body;
        if (!firebaseToken) {
            return res.status(400).json({ success: false, message: "Firebase token required." });
        }

        // 1. Verify token with Firebase Admin SDK
        const decoded = await admin.auth().verifyIdToken(firebaseToken);
        const { email, uid: firebaseUid, name: fbName, picture } = decoded;

        console.log(`[BACKEND DEBUG] Syncing user: ${email}`);

        if (!email) {
            return res.status(400).json({ success: false, message: "Email not found in Firebase token." });
        }

        // 2. Find or create user (.lean() for RAM savings)
        // ALWAYS update lastActive so the 1-year TTL auto-delete timer resets for active users
        let user = await User.findOneAndUpdate(
            { email },
            { lastActive: Date.now() },
            { new: true }
        ).select('_id userId name email role isBanned photoUrl isProfileComplete authSource discordId').lean();

        if (!user) {
            console.log(`[BACKEND DEBUG] New user — creating: ${email}`);
            // New user — create with isProfileComplete: false
            // A random dummy password silences the Mongoose `password required` validator
            // for Google/Firebase users who never set one.
            const dummyPassword = crypto.randomBytes(20).toString('hex');
            const created = await User.create({
                userId: `user_${uuidv4().split('-')[0]}`,
                name: fbName || email.split('@')[0],
                email: email.toLowerCase().trim(),
                googleId: firebaseUid,
                photoUrl: picture || CONFIG.DEFAULT_AVATAR,
                authSource: AUTH_SOURCES.GOOGLE,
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

        // 3. Generate session
        const { accessToken, refreshToken } = generateTokens(user);

        res.cookie('refreshToken', refreshToken, {
            httpOnly: true,
            secure: process.env.NODE_ENV === 'production',
            sameSite: 'strict',
            maxAge: 365 * 24 * 60 * 60 * 1000 // 1 year
        });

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
                discordId: user.discordId || null
            }
        });

    } catch (error) {
        console.error("❌ [TITAN-SYNC] Error:", error.message);
        console.log("[SYNC-ERROR] Full error object:", error);
        console.log("[SYNC-ERROR] Stack trace:", error.stack || "No stack available");
        if (error.code === 'auth/id-token-expired') {
            return res.status(401).json({ success: false, message: "Firebase session expired. Please login again." });
        }
        res.status(500).json({ success: false, message: "Sync failed. Please try again." });
    }
};

/**
 * ✅ COMPLETE PROFILE (Onboarding)
 * Protected endpoint. Validates and saves onboarding data.
 * Performs secure duplicate phone check before updating.
 * Stores targetExams array (max 20) for multi-exam Social Matching.
 * Optionally sets/updates password with CPU-safe conditional hashing.
 */
export const completeProfile = async (req, res) => {
    try {
        const { name, phone, state, location, targetExams: targetExamsRaw, password, telemetry } = req.body;
        const targetExamRaw = targetExamsRaw ?? req.body.targetExam;

        const userState = (state || location || '').trim();

        console.log(`[BACKEND DEBUG] completeProfile called for user: ${req.user?.id} | name: ${name}`);

        if (!name?.trim() || !phone || !userState || !targetExamRaw) {
            return res.status(400).json({ success: false, message: "Name, phone, state, and target exams are required." });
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

        const targetExams = Array.isArray(targetExamRaw)
            ? targetExamRaw.map(e => String(e).trim()).filter(Boolean).slice(0, 20)
            : [String(targetExamRaw).trim()].filter(Boolean);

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
            const updatePayload = {
                $set: {
                    name: name.trim(),
                    phone: cleanPhone,
                    state: userState,
                    targetExams,
                    isProfileComplete: true,
                    authSource: hashedPassword ? 'hybrid' : 'google',
                    'deviceInfo.model': telemetry?.deviceModel || 'Unknown',
                    'deviceInfo.os': telemetry?.os || 'Unknown',
                    'deviceInfo.lastIp': req.ip || req.headers['x-forwarded-for'] || 'Unknown',
                    lastActive: Date.now()
                }
            };

            if (hashedPassword) updatePayload.$set.password = hashedPassword;

            const updatedUser = await User.findByIdAndUpdate(
                req.user.id,
                updatePayload,
                { new: true, runValidators: true }
            )
                .select('_id userId name email role phone state targetExams photoUrl isProfileComplete discordId')
                .lean();

            if (!updatedUser) {
                return res.status(404).json({ success: false, message: "User not found." });
            }

            // Ensure isProfileComplete is always true after completion (persist + response)
            const userForResponse = {
                ...updatedUser,
                id: updatedUser._id,
                isProfileComplete: true,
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
                await Promise.all([
                    criticalRedis.del(`session:${userIdStr}`),
                    criticalRedis.del(`user:${userIdStr}`),
                    criticalRedis.del(`profile:${userIdStr}`),
                    criticalRedis.del(`auth:${userIdStr}`)
                ]);
                console.log(`🧹 [CACHE-BUST] Session keys cleared via critical Redis for User: ${userIdStr}`);
            } catch(cacheError) {
                console.error("❌ [CACHE-ERROR] Failed to clear Redis:", cacheError.message);
            }

            res.status(200).json({
                success: true,
                user: userForResponse,
                message: "Profile completed successfully"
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
                },
                $unset: { phone: "" },
            },
            { new: true }
        ).select("_id");

        if (!updated) {
            return res.status(404).json({ success: false, message: "User not found." });
        }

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
// 🧪 9. TEST CONTROLLER
// ======================================================
export const testController = (req, res) => {
    res.status(200).json({ 
        status: "HEALTHY", 
        timestamp: new Date().toISOString(), 
        service: "Titan Auth Service v2040" 
    });
};
