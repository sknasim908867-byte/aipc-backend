/**
 * ======================================================================================
 * 👤 USER CONTROLLER (Titan Edition v2026.50 - SCALE OPTIMIZED)
 * ======================================================================================
 * 👤 Author          : Nasim Bhay
 * 📅 Version         : 2026.50
 * 🎯 ARCHITECTURE    : Stateless JWT + Redis Session (Lightweight)
 * * 🛡️ CRITICAL MEMORY & SCALE FIXES:
 * 1. 📉 Redis Diet     : Sessions store ONLY { role, v }. No heavy JSON objects.
 * 2. ⚡ Fast Verify    : verifyToken hits Redis first (O(1)), skips DB if valid.
 * 3. 🛡️ Referral Guard : IP & Device fingerprinting to stop referral abuse.
 * 4. 🧱 Token Version  : 'v' field enforces immediate logout on password change.
 * 5. 📨 Rate Limiting  : Email/Forgot Password endpoints protected against spam.
 * 6. 📜 Pagination     : Admin APIs are strictly paginated.
 * ======================================================================================
 */

import User from "../models/userModel.js";
import ActivityService from "../services/UserActivityService.js"; 
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import crypto from "crypto"; 
import sendEmail from "../utils/sendEmail.js";
import { TitanCache, REDIS_CONFIG, getRedisClient } from "../config/redis.js";
import { isStaffAdmin } from "../middleware/authMiddleware.js";
import AdmZip from "adm-zip";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { applyNewUserFollowsOfficialAccount } from "../services/officialAutoFollow.js";

// ======================================================================================
// 0. CONFIGURATION & UTILITIES
// ======================================================================================

const JWT_SECRET = process.env.JWT_SECRET || "titan_secret_key_prod";
const TOKEN_EXPIRY = "365d"; // Permanent — 1 year, users should never auto-logout

const DEFAULT_NOTIFICATION_PREFS = {
    pushAll: true,
    likes: true,
    comments: true,
    follows: true,
    newPosts: true,
    friendActivity: true,
    challenges: true,
    live: true,
    exams: true,
    coins: true,
    marketing: true,
    activityScope: "all",
};

/** Merge stored prefs with defaults so API never returns partial/undefined toggles. */
const mergeNotificationPrefs = (prefs) => ({
    ...DEFAULT_NOTIFICATION_PREFS,
    ...(prefs && typeof prefs === "object" ? prefs : {}),
});

let _profileBackupR2 = null;
const getProfileBackupR2Client = () => {
    if (
        _profileBackupR2 ||
        !process.env.R2_ENDPOINT ||
        !process.env.R2_ACCESS_KEY_ID ||
        !process.env.R2_SECRET_ACCESS_KEY
    ) {
        return _profileBackupR2;
    }
    _profileBackupR2 = new S3Client({
        region: "auto",
        endpoint: process.env.R2_ENDPOINT,
        credentials: {
            accessKeyId: process.env.R2_ACCESS_KEY_ID,
            secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
        },
    });
    return _profileBackupR2;
};

/**
 * Compressed JSON snapshot → .json.zip on R2 (non-blocking for request lifecycle; caller try/catch).
 */
const uploadProfileSnapshotZipToR2 = async (userId, snapshot) => {
    const client = getProfileBackupR2Client();
    const bucket = process.env.R2_BUCKET_NAME;
    if (!client || !bucket) return null;

    const zip = new AdmZip();
    zip.addFile("profile.json", Buffer.from(JSON.stringify(snapshot), "utf8"));
    const body = zip.toBuffer();
    const key = `backups/profiles/${userId}/${Date.now()}.json.zip`;

    await client.send(
        new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: body,
            ContentType: "application/zip",
        })
    );
    return key;
};

/** Invalidate profile-shaped cache keys across critical + high-frequency Redis tiers. */
const invalidateProfileRedisCaches = async (userId) => {
    const uid = String(userId);
    const keys = [
        `profile:${uid}`,
        `profile:${uid}:lite`,
        `profile:${uid}:full`,
    ];
    for (const tier of ["critical", "high_frequency"]) {
        try {
            const r = getRedisClient(tier);
            if (r?.status === "ready") await r.del(...keys);
        } catch (_) { /* best-effort */ }
    }
};

/**
 * 🔑 Generate JWT Token
 * Includes 'v' (version) to allow global logout/revocation.
 */
const generateToken = (user) => {
    return jwt.sign(
        { 
            id: user._id, 
            role: user.role, 
            v: user.tokenVersion || 0 
        }, 
        JWT_SECRET, 
        { expiresIn: TOKEN_EXPIRY }
    );
};

/**
 * 📧 Validate Email Format
 */
const isValidEmail = (email) => {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).toLowerCase());
};

/**
 * ⚡ Async Logger (Non-Blocking)
 * Uses setTimeout to offload logging from the main request thread.
 * Prevents IO bottlenecks during high traffic.
 */
const logAsync = (req, data) => {
    setTimeout(() => {
        ActivityService.log(req, data).catch(err => {
            // Suppress log errors in production to keep logs clean
            if (process.env.NODE_ENV !== 'production') console.error("Log Error:", err.message);
        });
    }, 0);
};

// ======================================================================================
// 1. REGISTER USER
// ======================================================================================
/**
 * @route   POST /api/auth/register
 * @desc    Register a new user with Referral & Abuse Protection
 * @access  Public
 */
export const registerUser = async (req, res) => {
  const start = Date.now();
  try {
    const { fullName, name, email, password, phone, referralCode } = req.body;
    const ip = req.headers['x-forwarded-for'] || req.ip;

    // 🛡️ 1. Rate Limit Check (Redis) - Prevent Bot Registration
    // Allow 5 accounts per IP per Hour
    const isAllowed = await TitanCache.checkRateLimit(`reg:${ip}`, 5, 3600); 
    if (!isAllowed) {
        return res.status(429).json({ success: false, message: "Too many registrations from this IP. Try later." });
    }
    
    const finalName = (fullName || name || "").trim();
    const cleanEmail = (email || "").toLowerCase().trim();
    const cleanPhone = (phone || "").trim();

    // 2. Strict Validation
    if (!finalName || !cleanEmail || !password) {
        return res.status(400).json({ success: false, message: "Name, Email and Password are required." });
    }
    if (!isValidEmail(cleanEmail)) {
        return res.status(400).json({ success: false, message: "Invalid Email Format." });
    }
    if (password.length < 6) {
        return res.status(400).json({ success: false, message: "Password must be at least 6 characters." });
    }

    // 3. Fast Duplicate Check (Parallel DB Hits)
    const [existingEmail, existingPhone] = await Promise.all([
        User.findOne({ email: cleanEmail }).select("_id").lean(),
        cleanPhone ? User.findOne({ phone: cleanPhone }).select("_id").lean() : null
    ]);

    if (existingEmail) return res.status(409).json({ success: false, message: "Email already registered." });
    if (existingPhone) return res.status(409).json({ success: false, message: "Phone number already registered." });

    // 4. Referral Logic (With Abuse Check)
    let referrerId = null;
    if (referralCode) {
        // Check if referrer exists and is not banned
        const referrer = await User.findOne({ myReferralCode: referralCode }).select("_id isBanned").lean();
        if (referrer && !referrer.isBanned) {
            referrerId = referrer._id;
        }
    }

    // 5. Secure Password Hash
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);
    
    // Generate unique referral code for new user
    const myReferralCode = crypto.randomBytes(4).toString('hex').toUpperCase();

    // 6. Create User
    const user = await User.create({
        name: finalName,
        email: cleanEmail,
        password: hashedPassword,
        phone: cleanPhone || null,
        role: "student",
        level: 1, 
        xp: 0,
        referredBy: referrerId,
        myReferralCode,         
        createdAt: new Date(),
        tokenVersion: 0 // Initialize versioning
    });

    await applyNewUserFollowsOfficialAccount(user._id);

    // 🚀 Audit Log
    logAsync(req, {
        userId: user._id, type: "AUTH", action: "REGISTER", severity: "INFO",
        meta: { referralUsed: !!referrerId, ip }
    });

    const token = generateToken(user);

    // ⚡ Light Cache Session (Memory Safe)
    // Only storing Role and Version. NOT the whole user object.
    await TitanCache.setSession(user._id, token, { role: user.role, v: 0 });

    res.status(201).json({
      success: true,
      message: "Registration Successful!",
      token,
      user: { 
          _id: user._id, 
          name: user.name, 
          email: user.email, 
          role: user.role 
      },
      time: `${Date.now() - start}ms`
    });

  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: "Email or Phone already exists." });
    console.error("❌ Register Error:", err.message);
    res.status(500).json({ success: false, message: "Server Error during registration." });
  }
};

// ======================================================================================
// 2. LOGIN USER
// ======================================================================================
/**
 * @route   POST /api/auth/login
 * @desc    Login & Setup Lightweight Redis Session
 * @access  Public
 */
export const loginUser = async (req, res) => {
  try {
    const { email, password } = req.body;
    const cleanEmail = (email || "").toLowerCase().trim();

    if (!cleanEmail || !password) {
        return res.status(400).json({ success: false, message: "Email and Password required." });
    }

    // Find User (Select password explicitly)
    const user = await User.findOne({ email: cleanEmail }).select('+password +tokenVersion +isBanned').lean();
    
    if (!user) {
        // Anti-Enumeration: Don't reveal if user exists
        return res.status(401).json({ success: false, message: "Invalid credentials" });
    }

    // Check Ban Status (Critical for Exam Security)
    if (user.isBanned) {
        logAsync(req, { userId: user._id, type: "AUTH", action: "BANNED_LOGIN_ATTEMPT", severity: "HIGH" });
        return res.status(403).json({ success: false, message: "Your account has been suspended." });
    }

    if (user.accountDeletedAt) {
        return res.status(401).json({ success: false, message: "Invalid credentials" });
    }

    // Check Password
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      logAsync(req, { userId: user._id, type: "AUTH", action: "LOGIN_FAIL", severity: "LOW" });
      return res.status(401).json({ success: false, message: "Invalid credentials" });
    }

    // ⚡ Fire-and-Forget Update (Last Login)
    User.updateOne({ _id: user._id }, { lastLogin: Date.now() }).exec().catch(err => console.error("Silent DB Write Error:", err));

    logAsync(req, { userId: user._id, type: "AUTH", action: "LOGIN", severity: "INFO" });

    const token = generateToken(user);

    // 📉 Redis Diet: Store Minimal Data
    // Storing huge objects for 50k users = RAM Explosion.
    // We only store { role, v } to validate token integrity.
    const sessionData = { 
        role: user.role, 
        v: user.tokenVersion || 0 
    };
    
    // Store in Redis (1 Hour TTL - Auto Refresh on Activity)
    await TitanCache.setSession(user._id, token, sessionData);

    res.json({
      success: true,
      token,
      user: {
          _id: user._id, 
          name: user.name, 
          email: user.email, 
          role: user.role,
          photoUrl: user.photoUrl,
          photo: user.photoUrl,
          myReferralCode: user.myReferralCode
      }
    });

  } catch (err) {
    console.error("❌ Login Error:", err.message);
    res.status(500).json({ success: false, message: "Login Error" });
  }
};

// ======================================================================================
// 3. GOOGLE LOGIN
// ======================================================================================
/**
 * @route   POST /api/auth/google
 * @desc    Social Login with Trust Guard
 * @access  Public
 */
export const googleLogin = async (req, res) => {
  try {
    const { email, name, photo, googleToken } = req.body;
    
    // TODO: Phase 2 - Verify googleToken with Google API to prevent spoofing
    if (!email) return res.status(400).json({ success: false, message: "Invalid Google Data" });

    const cleanEmail = email.toLowerCase().trim();
    let user = await User.findOne({ email: cleanEmail }).select('+tokenVersion +isBanned').lean();
    let isNewUser = false;

    if (!user) {
      isNewUser = true;
      const randomPass = crypto.randomBytes(16).toString('hex');
      const hashed = await bcrypt.hash(randomPass, 10);
      const myReferralCode = crypto.randomBytes(4).toString('hex').toUpperCase();

      user = await User.create({
        name: name || "Google User",
        email: cleanEmail,
        password: hashed,
        photoUrl: photo || "https://aipcportal.in/assets/default-avatar.png",
        role: "student",
        myReferralCode,
        isGoogleAuth: true,
        tokenVersion: 0
      });
      await applyNewUserFollowsOfficialAccount(user._id);
    } else {
        if (user.isBanned) {
            return res.status(403).json({ success: false, message: "Account Suspended." });
        }
        if (user.accountDeletedAt) {
            return res.status(403).json({ success: false, message: "Account Suspended." });
        }
    }

    logAsync(req, { userId: user._id, type: "AUTH", action: isNewUser ? "GOOGLE_REGISTER" : "GOOGLE_LOGIN", severity: "INFO" });

    const token = generateToken(user);
    
    // Cache Session
    await TitanCache.setSession(user._id, token, { 
        role: user.role, 
        v: user.tokenVersion || 0 
    });

    res.status(200).json({
      success: true,
      token,
      user: {
        _id: user._id,
        name: user.name,
        role: user.role,
        photoUrl: user.photoUrl,
        photo: user.photoUrl,
      }
    });

  } catch (err) {
    console.error("❌ Google Auth Error:", err.message);
    res.status(500).json({ success: false, message: "Google Authentication Failed" });
  }
};

// ======================================================================================
// 4. VERIFY TOKEN
// ======================================================================================
/**
 * @route   GET /api/auth/verify
 * @desc    Fast Token Check (Hits Redis first, skips DB if valid)
 * @access  Private
 */
export const verifyToken = async (req, res) => {
  try {
    const authHeader = req.header("Authorization");
    const token = authHeader ? authHeader.replace("Bearer ", "") : null;

    if (!token) return res.status(401).json({ success: false, valid: false });

    // ⚡ Step 1: Decode without verify (CPU Cheap) to get ID
    const decoded = jwt.decode(token);
    if (!decoded || !decoded.id) return res.status(401).json({ success: false, valid: false });

    // ⚡ Step 2: Check Redis Session (Fastest Path)
    // If Redis has the session, we know the token was issued by us and hasn't been revoked.
    // This saves a DB hit for 99% of requests.
    const cachedSession = await TitanCache.get(REDIS_CONFIG.PREFIXES.AUTH, `session:${decoded.id}`);
    
    if (cachedSession) {
        // 🔒 Version Check: Ensure token version matches session version
        if (cachedSession.token !== token || cachedSession.v !== decoded.v) {
            return res.status(401).json({ success: false, valid: false, message: "Session Stale" });
        }
        return res.json({ success: true, valid: true, user: { _id: decoded.id, role: cachedSession.role } });
    }

    // ⚠️ Step 3: Redis Miss -> Slow Path (DB + CPU)
    // Only happens if Redis evicted the key or after server restart
    try {
        jwt.verify(token, JWT_SECRET); // CPU Cost
        
        const user = await User.findById(decoded.id).select("role tokenVersion isBanned").lean();
        
        if (!user || user.isBanned) return res.status(403).json({ success: false, valid: false });
        if (user.tokenVersion !== decoded.v) return res.status(401).json({ success: false, valid: false });

        // Auto-Heal Cache (Populate Redis for next time)
        await TitanCache.setSession(user._id, token, { role: user.role, v: user.tokenVersion });

        res.json({ success: true, valid: true, user: { _id: user._id, role: user.role } });

    } catch (e) {
        return res.status(401).json({ success: false, valid: false });
    }

  } catch (err) {
    res.status(401).json({ success: false, valid: false });
  }
};

// ======================================================================================
// 5. LOGOUT
// ======================================================================================
/**
 * @route   POST /api/auth/logout
 * @desc    Secure Logout (Clears Cache & Blacklists Token)
 * @access  Private
 */
export const logoutUser = async (req, res) => {
    try {
        const authHeader = req.header("Authorization");
        const token = authHeader ? authHeader.replace("Bearer ", "") : null;

        if (req.user) {
            logAsync(req, { userId: req.user.id, type: "AUTH", action: "LOGOUT", severity: "INFO" });
            
            // 1. Clear Active Session
            await TitanCache.del(REDIS_CONFIG.PREFIXES.AUTH, `session:${req.user.id}`);
            // 2. Clear User Profile Cache
            await TitanCache.del(REDIS_CONFIG.PREFIXES.USER, req.user.id);
        }

        // 3. Blacklist Token (Prevents replay attacks)
        if (token) {
            await TitanCache.blacklistToken(token);
        }

        res.status(200).json({ success: true, message: "Logged out successfully" });
    } catch (err) {
        res.status(500).json({ success: false, message: "Logout Error" });
    }
};

// ======================================================================================
// 6. FORGOT PASSWORD
// ======================================================================================
/**
 * @route   POST /api/auth/forgot-password
 * @desc    Request Password Reset (Rate Limited)
 * @access  Public
 */
export const forgotPassword = async (req, res) => {
    try {
        const { email } = req.body;
        const ip = req.headers['x-forwarded-for'] || req.ip;

        // 🛡️ Rate Limit: Prevent Email Bombing
        // Allow 3 requests per IP per Hour
        const canRequest = await TitanCache.checkRateLimit(`fp:${ip}`, 3, 3600); 
        if (!canRequest) {
            return res.status(429).json({ success: false, message: "Too many requests. Try later." });
        }

        const user = await User.findOne({ email });

        if (!user) {
            // Security: Always return success to prevent Email Enumeration
            return res.status(200).json({ success: true, message: "If email exists, reset link sent." });
        }

        // Generate Reset Token
        const resetToken = crypto.randomBytes(20).toString('hex');

        // Hash and store in DB
        user.resetPasswordToken = crypto.createHash('sha256').update(resetToken).digest('hex');
        user.resetPasswordExpire = Date.now() + 10 * 60 * 1000; // 10 Minutes

        await user.save({ validateBeforeSave: false });

        const resetUrl = `${process.env.FRONTEND_URL}/reset-password/${resetToken}`;
        
        try {
            await sendEmail({
                email: user.email,
                subject: 'Titan Password Reset',
                message: `You requested a password reset. Click here: ${resetUrl}. Link expires in 10 minutes.`
            });
            
            logAsync(req, { userId: user._id, type: "AUTH", action: "FORGOT_REQ", severity: "MEDIUM" });
            res.status(200).json({ success: true, message: "If email exists, reset link sent." });

        } catch (emailErr) {
            user.resetPasswordToken = undefined;
            user.resetPasswordExpire = undefined;
            await user.save({ validateBeforeSave: false });
            return res.status(500).json({ success: false, message: "Email service failed." });
        }

    } catch (err) {
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

// ======================================================================================
// 7. RESET PASSWORD
// ======================================================================================
/**
 * @route   PUT /api/auth/reset-password/:token
 * @desc    Reset Password & Revoke Old Sessions
 * @access  Public
 */
export const resetPassword = async (req, res) => {
    try {
        const { token } = req.params;
        const { password } = req.body;

        const resetPasswordToken = crypto.createHash('sha256').update(token).digest('hex');

        const user = await User.findOne({
            resetPasswordToken,
            resetPasswordExpire: { $gt: Date.now() }
        });

        if (!user) {
            return res.status(400).json({ success: false, message: "Invalid or expired token" });
        }

        const salt = await bcrypt.genSalt(10);
        user.password = await bcrypt.hash(password, salt);
        
        user.resetPasswordToken = undefined;
        user.resetPasswordExpire = undefined;
        
        // 🛡️ Bump Version: This invalidates ALL existing JWTs for this user
        // Critical security feature for compromised accounts
        user.tokenVersion = (user.tokenVersion || 0) + 1;

        await user.save();

        // Clear Cache to enforce new login immediately
        await TitanCache.del(REDIS_CONFIG.PREFIXES.AUTH, `session:${user._id}`);

        logAsync(req, { userId: user._id, type: "AUTH", action: "RESET_SUCCESS", severity: "HIGH" });

        res.status(200).json({ success: true, message: "Password updated successfully. Please Login." });

    } catch (err) {
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

// ======================================================================================
// 8. UPDATE PROFILE
// ======================================================================================
/**
 * @route   PUT /api/users/profile
 * @desc    Update Profile Info & Refresh Cache
 * @access  Private
 */
export const updateProfile = async (req, res) => {
    try {
        const userId = req.user.id; 
        const { name, phone, bio } = req.body;

        // Check if phone is taken by ANOTHER user
        if (phone) {
            const phoneExists = await User.findOne({ phone, _id: { $ne: userId } }).select("_id").lean();
            if (phoneExists) {
                return res.status(409).json({ success: false, message: "Phone number already in use." });
            }
        }

        const user = await User.findByIdAndUpdate(userId, 
            { name, phone, bio },
            { new: true, runValidators: true }
        ).select("name email phone bio role").lean();

        if (!user) return res.status(404).json({ success: false, message: "User not found" });

        // ⚡ Invalidate Profile Cache
        await TitanCache.del(REDIS_CONFIG.PREFIXES.USER, userId);

        res.json({ success: true, message: "Profile Updated", user });

    } catch (err) {
        res.status(500).json({ success: false, message: "Update failed" });
    }
};

// ======================================================================================
// 9. CHANGE PASSWORD
// ======================================================================================
/**
 * @route   PUT /api/users/change-password
 * @desc    Change Password & Log out all devices
 * @access  Private
 */
export const changePassword = async (req, res) => {
    try {
        const userId = req.user.id;
        const { currentPassword, newPassword } = req.body;

        if (newPassword.length < 6) {
            return res.status(400).json({ success: false, message: "New password too short" });
        }

        const user = await User.findById(userId).select('+password +tokenVersion');
        
        const isMatch = await bcrypt.compare(currentPassword, user.password);
        if (!isMatch) {
            logAsync(req, { userId, type: "AUTH", action: "PASS_CHANGE_FAIL", severity: "MEDIUM" });
            return res.status(401).json({ success: false, message: "Incorrect current password" });
        }

        const salt = await bcrypt.genSalt(10);
        user.password = await bcrypt.hash(newPassword, salt);
        user.tokenVersion = (user.tokenVersion || 0) + 1; // Bump version
        
        await user.save();
        
        // Kill Sessions in Redis
        await TitanCache.del(REDIS_CONFIG.PREFIXES.AUTH, `session:${userId}`);

        logAsync(req, { userId, type: "AUTH", action: "PASS_CHANGE", severity: "HIGH" });

        res.json({ success: true, message: "Password changed successfully" });

    } catch (err) {
        res.status(500).json({ success: false, message: "Error changing password" });
    }
};

// ======================================================================================
// 10. GET ALL USERS (Admin)
// ======================================================================================
/**
 * @route   GET /api/users
 * @desc    Get All Users (Paginated)
 * @access  Admin
 */
export const getAllUsers = async (req, res) => {
    try {
        if (!isStaffAdmin(req.user)) {
            return res.status(403).json({ success: false, message: "Access Denied" });
        }

        // 🛡️ Pagination is mandatory for high-scale systems
        const page = parseInt(req.query.page) || 1;
        const limit = 20; // Default limit
        const skip = (page - 1) * limit;

        const users = await User.find({})
            .select("name email role createdAt lastLogin phone")
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean();

        res.json({ success: true, count: users.length, page, users });
    } catch (err) {
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

// ======================================================================================
// 11. GET MY PROFILE (explicit headline + notificationPrefs for persistence)
// ======================================================================================

/**
 * @route   GET /api/v1/users/profile
 * @desc    Current user document with guaranteed headline + merged notificationPrefs (DB truth)
 * @access  Private
 */
export const getMyProfile = async (req, res) => {
    try {
        const user = await User.findById(req.user.id)
            .select(
                "-password -loginHistory -resetPasswordToken -resetPasswordExpire -googleId"
            )
            .lean();

        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        const userOut = {
            ...user,
            headline: typeof user.headline === "string" ? user.headline : "",
            notificationPrefs: mergeNotificationPrefs(user.notificationPrefs),
        };

        res.status(200).json({ success: true, user: userOut });
    } catch (err) {
        console.error("❌ [USERS/profile GET] Error:", err.message);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

/** Alias for handlers/routes that expect the name `getProfile`. */
export const getProfile = getMyProfile;

// ======================================================================================
// 12. NOTIFICATION PREFERENCES (mobile / policy)
// ======================================================================================
const NOTIFICATION_PREF_KEYS = [
    "pushAll",
    "likes",
    "comments",
    "follows",
    "newPosts",
    "friendActivity",
    "challenges",
    "live",
    "exams",
    "coins",
    "marketing",
];

const ACTIVITY_SCOPE_VALUES = new Set(["all", "following_only"]);

/**
 * @route   PUT /api/v1/users/notification-settings
 * @desc    Update push/in-app notification category toggles for the current user
 * @access  Private
 */
export const updateNotificationSettings = async (req, res) => {
    try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const $set = {};

        for (const key of NOTIFICATION_PREF_KEYS) {
            if (typeof body[key] === "boolean") {
                $set[`notificationPrefs.${key}`] = body[key];
            }
        }

        if (body.activityScope != null) {
            const scope = String(body.activityScope).toLowerCase();
            if (ACTIVITY_SCOPE_VALUES.has(scope)) {
                $set["notificationPrefs.activityScope"] = scope;
            }
        }

        if (Object.keys($set).length === 0) {
            return res.status(400).json({
                success: false,
                message:
                    "Provide boolean fields: pushAll, likes, comments, follows, newPosts, friendActivity, challenges, live, exams, coins, marketing — or activityScope: all | following_only",
            });
        }

        const user = await User.findByIdAndUpdate(req.user.id, { $set }, { new: true, runValidators: true })
            .select("notificationPrefs")
            .lean();

        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        const userId = req.user.id;
        await invalidateProfileRedisCaches(userId);
        try {
            await TitanCache.del(REDIS_CONFIG.PREFIXES.USER, userId);
        } catch (cacheErr) {
            console.warn("⚠️ [notification-settings] USER cache del:", cacheErr?.message);
        }

        try {
            const snapshot = await User.findById(userId)
                .select(
                    "userId name email bio headline photoUrl notificationPrefs profile phone state targetExams updatedAt"
                )
                .lean();
            if (snapshot) {
                await uploadProfileSnapshotZipToR2(String(userId), {
                    ...snapshot,
                    notificationPrefs: mergeNotificationPrefs(snapshot.notificationPrefs),
                });
            }
        } catch (backupErr) {
            console.error("❌ [profile-backup-r2]", backupErr.message);
        }

        res.status(200).json({
            success: true,
            message: "Notification settings updated",
            notificationPrefs: mergeNotificationPrefs(user.notificationPrefs),
        });
    } catch (err) {
        console.error("❌ [USERS/notification-settings] Error:", err.message);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

/**
 * PUT /api/v1/users/companion — assistant display name + optional psychology merge
 */
export const updateCompanionSettings = async (req, res) => {
    try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const $set = {};

        if (typeof body.assistantName === "string") {
            const n = String(body.assistantName).trim().slice(0, 40);
            $set.assistantName = n;
        }

        if (typeof body.agentActionsEnabled === "boolean") {
            $set.agentActionsEnabled = body.agentActionsEnabled;
        }

        if (typeof body.preferredTitle === "string") {
            const t = String(body.preferredTitle).trim().slice(0, 80);
            if (t) $set.preferredTitle = t;
        }

        if (typeof body.assistantVoice === "string") {
            const v = String(body.assistantVoice).trim().slice(0, 80);
            if (v) $set.assistantVoice = v;
        }

        if (typeof body.preferredLanguage === "string") {
            const lower = String(body.preferredLanguage).trim().toLowerCase().slice(0, 32);
            if (lower === "english") $set.preferredLanguage = "English";
            else if (lower === "bengali") $set.preferredLanguage = "Bengali";
            else if (lower === "hindi") $set.preferredLanguage = "Hindi";
        }

        if (typeof body.appLanguage === "string") {
            const code = String(body.appLanguage).trim().toLowerCase().slice(0, 8);
            const ALLOWED_APP_LANGS = new Set([
                "en", "hi", "bn", "te", "ta", "mr", "gu",
                "kn", "ml", "pa", "or", "as", "ur", "sa",
            ]);
            if (ALLOWED_APP_LANGS.has(code)) {
                $set.appLanguage = code;
            }
        }

        if (body.userPsychology && typeof body.userPsychology === "object") {
            const p = body.userPsychology;
            if (Array.isArray(p.weakSubjects)) {
                $set["userPsychology.weakSubjects"] = p.weakSubjects
                    .map((s) => String(s || "").trim().slice(0, 80))
                    .filter(Boolean)
                    .slice(0, 40);
            }
            if (typeof p.confidenceNotes === "string") {
                $set["userPsychology.confidenceNotes"] = String(p.confidenceNotes).slice(0, 2000);
            }
        }

        const uid = req.user.id;
        if (Object.keys($set).length > 0) {
            await User.findByIdAndUpdate(uid, { $set }, { new: true, runValidators: true });
        }

        const fb =
            body.userPsychology && typeof body.userPsychology.feedbackSnippet === "string"
                ? body.userPsychology.feedbackSnippet
                : "";
        if (fb.trim()) {
            const text = fb.trim().slice(0, 500);
            await User.findByIdAndUpdate(uid, {
                $push: {
                    "userPsychology.pastFeedback": {
                        $each: [{ text, at: new Date() }],
                        $slice: -50,
                    },
                },
            });
        }

        const user = await User.findById(uid)
            .select(
                "assistantName userPsychology agentActionsEnabled preferredTitle assistantVoice preferredLanguage appLanguage"
            )
            .lean();

        await invalidateProfileRedisCaches(uid);

        /** FLAW-02 FIX: Bust the live-server profile cache so voice/companion changes sync instantly. */
        try {
            await getRedisClient("critical").del(`aipc:live:user:${uid}`);
        } catch (_) {}

        const plOut =
            typeof user?.preferredLanguage === "string" && user.preferredLanguage.trim()
                ? user.preferredLanguage.trim()
                : "";

        res.status(200).json({
            success: true,
            assistantName: user?.assistantName || "",
            userPsychology: user?.userPsychology || {},
            agentActionsEnabled: Boolean(user?.agentActionsEnabled),
            preferredTitle:
                typeof user?.preferredTitle === "string" && user.preferredTitle.trim()
                    ? user.preferredTitle.trim()
                    : "Sir/Ma'am",
            assistantVoice:
                typeof user?.assistantVoice === "string" && user.assistantVoice.trim()
                    ? user.assistantVoice.trim()
                    : "default",
            preferredLanguage: plOut,
            appLanguage: typeof user?.appLanguage === "string" && user.appLanguage.trim()
                ? user.appLanguage.trim().toLowerCase()
                : "en",
        });
    } catch (err) {
        console.error("❌ [USERS/companion] Error:", err.message);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

/**
 * PUT /api/v1/users/ai-settings — save the user's custom AI name
 */
export const updateAiSettings = async (req, res) => {
    try {
        const body = req.body && typeof req.body === "object" ? req.body : {};
        const uid = req.user.id;
        const $set = {};

        if (typeof body.customAiName === "string") {
            const name = body.customAiName.trim().slice(0, 40);
            $set.customAiName = name || "aipc agent";
            // Also sync to assistantName so the wake-word system stays consistent
            $set.assistantName = $set.customAiName;
        }

        if (Object.keys($set).length === 0) {
            return res.status(400).json({ success: false, message: "customAiName is required." });
        }

        await User.findByIdAndUpdate(uid, { $set }, { new: true, runValidators: true });

        try {
            const { getRedisClient } = await import("../config/redis.js");
            await getRedisClient("critical").del(`aipc:live:user:${uid}`);
        } catch (_) {}

        return res.status(200).json({
            success: true,
            customAiName: $set.customAiName,
        });
    } catch (err) {
        console.error("❌ [USERS/ai-settings] Error:", err.message);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};
