/**
 * ======================================================================================
 * 🛡️ TITAN STUDENT ROUTES (v2026.2 - PROFILE + UPLOAD ADDED)
 * ======================================================================================
 * ✅ ADDED: GET  /profile         → Returns current user's full profile (Auth required)
 * ✅ ADDED: PUT  /profile         → Update current user's profile (Auth required)
 * ✅ ADDED: POST /upload          → File upload endpoint (Auth required)
 * ✅ FIXED: Existing routes preserved without modification
 * ======================================================================================
 */

import express from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import sharp from "sharp";

import redis, { isRedisReady } from "../config/redis.js";
import UserActivity from "../models/UserActivity.js";
import User from "../models/userModel.js";
import { protect } from "../middleware/authMiddleware.js";
import { uploadToR2, uploadGzippedToR2, deleteFromR2, isR2Url } from "../config/storage.js";
import { checkResumeQuota }                  from "../middleware/resumeQuota.js";
import { uploadGzippedResume, uploadPreGzippedResume, getResumeR2Key } from "../services/resumeService.js";
import { getPaginatedResults } from "../controllers/resultController.js";
import { buildDeviceFingerprint } from "../utils/deviceParser.js";
import { applyLocationThreshold } from "../utils/locationGeo.js";
import { invalidateAuthUserCache } from "../utils/authUserCache.js";
import { invalidateNearbyCacheForUser } from "../utils/nearbyCache.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const router = express.Router();

// ─── GET /student/results?page=1&limit=15 ─────────────────────────────────────
// Paginated exam result history for the authenticated user.
// Fallback endpoint when /spg/results is unavailable.
// Response: { data: Result[], hasMore, stats: { avgPercentage, bestScore } }
router.get("/results", protect, getPaginatedResults);

// ==========================================
// ⚡ IN-MEMORY CACHE (Redis usage reduction)
// Leaderboard: serves from memory for 60s, then refreshes from Redis
// Submit-score: batches writes, flushes to Redis every 30s
// This keeps Redis commands within Upstash free tier (10k/day) at 50k users
// ==========================================
let _leaderboardCache = { data: [], ts: 0 };

const _scoreQueue = [];
let _flushTimer = null;

function _scheduleFlush() {
    if (_flushTimer) return;
    _flushTimer = setTimeout(async () => {
        _flushTimer = null;
        if (!_scoreQueue.length || !redis) return;
        const batch = _scoreQueue.splice(0, _scoreQueue.length);
        try {
            const week = getWeekNumber(new Date());
            const key = `leaderboard_week_${week}`;
            const pipeline = redis.pipeline ? redis.pipeline() : null;
            for (const { userId, userName, score, subject } of batch) {
                if (pipeline) {
                    pipeline.zadd(key, score, userId);
                    pipeline.hset(`users:${userId}`, "name", userName, "subject", subject);
                } else {
                    await redis.zadd(key, score, userId);
                    await redis.hset(`users:${userId}`, "name", userName, "subject", subject);
                }
            }
            if (pipeline) await pipeline.exec();
            await redis.expire(key, 604800);
            _leaderboardCache.ts = 0; // Invalidate cache so next read is fresh
        } catch (e) {
            console.error("❌ [SCORE-FLUSH] Batch write failed:", e.message);
        }
    }, 30000); // Flush every 30 seconds
}

// ==========================================
// 📂 MULTER CONFIG — Disk-only, ZERO RAM
// All uploads land on temp disk first.
// Sharp or direct read processes from disk.
// Temp file is always deleted after R2 upload.
// ==========================================

// Temp dir — server.js already creates this via fs-extra.ensureDirSync
const TEMP_DIR = path.join(__dirname, "../temp/");

// Shared diskStorage factory
const makeDiskStorage = (prefix) =>
    multer.diskStorage({
        destination: (req, file, cb) => cb(null, TEMP_DIR),
        filename: (req, file, cb) => {
            const ext = path.extname(file.originalname).toLowerCase() || ".bin";
            cb(null, `${prefix}_${req.user?.id || "anon"}_${Date.now()}${ext}`);
        },
    });

// ── SEC-01: Allowed MIME types (whitelist) ─────────────────────────────────────
// These are the ONLY types accepted by any upload endpoint.
// file.mimetype comes from the browser Content-Type header — it is the primary
// filter.  A secondary magic-byte check runs inside the route handler after the
// file lands on disk (see verifyMagicBytes below).
const ALLOWED_IMAGE_MIMES = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
const ALLOWED_DOC_MIMES   = [...ALLOWED_IMAGE_MIMES, "application/pdf", "application/gzip"];

function isClientPreCompressed(req) {
    return String(req.headers["x-client-compressed"] || "").trim() === "1";
}

/**
 * SEC-01: Secondary magic-byte verification.
 *
 * Reads the first 8 bytes of the temp file and compares them against known
 * file signatures.  This catches a MIME-spoofing attack where an attacker
 * sets Content-Type: image/jpeg but uploads a PHP/JS/EXE payload.
 *
 * Supported signatures:
 *   JPEG  — FF D8 FF
 *   PNG   — 89 50 4E 47
 *   WEBP  — 52 49 46 46 .. .. .. .. 57 45 42 50
 *   PDF   — 25 50 44 46
 */
async function verifyMagicBytes(filePath, declaredMime) {
    const fd     = await fs.promises.open(filePath, "r");
    const header = Buffer.alloc(12);
    await fd.read(header, 0, 12, 0);
    await fd.close();

    const isJpeg = header[0] === 0xFF && header[1] === 0xD8 && header[2] === 0xFF;
    const isPng  = header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4E && header[3] === 0x47;
    const isWebp = header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46
                && header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50;
    const isPdf  = header[0] === 0x25 && header[1] === 0x50 && header[2] === 0x44 && header[3] === 0x46;

    if (declaredMime === "application/pdf" && isPdf) return true;
    if ((declaredMime === "image/jpeg" || declaredMime === "image/jpg") && isJpeg) return true;
    if (declaredMime === "image/png"  && isPng)  return true;
    if (declaredMime === "image/webp" && isWebp) return true;
    return false;
}

// Document upload (resume / ID proof) — 5 MB cap (PDFs can legitimately be large)
const upload = multer({
    storage: makeDiskStorage("doc"),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (ALLOWED_DOC_MIMES.includes(file.mimetype)) cb(null, true);
        else cb(new Error("Invalid file type. Allowed: JPG, PNG, WEBP, PDF"), false);
    },
});

// Helper — delete a temp file silently
const cleanTemp = (filePath) => {
    if (filePath) fs.unlink(filePath, () => {});
};

// ==========================================
// 👤 PROFILE ENDPOINTS (NEW - Critical Fix)
// ==========================================

/**
 * GET /api/v1/student/profile
 * Returns the authenticated user's full profile from MongoDB.
 * Called by: MyProfileEditable.jsx
 */
router.get("/profile", protect, async (req, res) => {
    try {
        // Lean query for speed - no virtuals needed here
        const user = await User.findById(req.user.id)
            .select("-password -loginHistory -resetPasswordToken -resetPasswordExpire -googleId")
            .lean();

        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        const notificationPrefs = {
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
            ...(user.notificationPrefs && typeof user.notificationPrefs === "object"
                ? user.notificationPrefs
                : {}),
        };

        res.status(200).json({
            success: true,
            user: { ...user, notificationPrefs },
        });
    } catch (err) {
        console.error("❌ [STUDENT/PROFILE] GET Error:", err.message);
        res.status(500).json({ success: false, message: "Server Error" });
    }
});

/**
 * PUT /api/v1/student/profile
 * Update current user's profile fields.
 * Called by: MyProfileEditable.jsx (autosave)
 *
 * CRIT-01 FIX — Mass Assignment Prevention:
 * Uses an EXPLICIT WHITELIST instead of a blacklist. Only the fields listed in
 * PROFILE_WHITELIST can ever be written by this endpoint. Any field not on the
 * list (isAdmin, walletBalance, goldBalance, badges, streak, isPremium, role,
 * isBanned, password, googleId, etc.) is silently ignored, even if a malicious
 * client sends it. New fields added to the User model are blocked by default
 * until a developer explicitly adds them to the whitelist.
 */

/** Scalar root-level fields a student is allowed to update. */
const PROFILE_WHITELIST_ROOT = new Set([
    "name", "phone", "bio", "stream", "targetExams",
]);

/** Nested profile.* sub-fields a student is allowed to update. */
const PROFILE_WHITELIST_NESTED = new Set([
    "state", "city", "address", "qualification",
    "institute", "passingYear", "targetExam", "gender",
]);

/** Notification preferences a student is allowed to update. */
const NOTIF_WHITELIST = new Set([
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
]);

/** Privacy / discoverability toggles a student is allowed to update. */
const PRIVACY_WHITELIST = new Set([
  "nearbyVisible",
  "showLastSeen",
  "autoDownloadMedia",
  "autoDownloadWifiOnly",
  "readReceipts",
]);

/**
 * PUT /api/v1/student/profile (also mounted at PUT /api/v1/profile for legacy clients)
 */
export async function putStudentProfile(req, res) {
    try {
        const body = req.body || {};
        const $set = {};
        /** sparse unique indexes still index "" → E11000; clear phone with $unset instead */
        const unsetFields = {};

        // ── Root-level scalar fields ──────────────────────────────────────────
        for (const field of PROFILE_WHITELIST_ROOT) {
            if (body[field] !== undefined) {
                const val = body[field];
                if (field === "phone") {
                    const empty =
                        val === null ||
                        val === undefined ||
                        (typeof val === "string" && val.trim() === "");
                    if (empty) {
                        unsetFields.phone = "";
                    } else {
                        $set.phone = typeof val === "string" ? val.trim() : val;
                    }
                    continue;
                }
                // Light type coercion: trim strings, pass arrays/booleans as-is.
                $set[field] = typeof val === "string" ? val.trim() : val;
            }
        }

        // ── Nested profile.* fields ───────────────────────────────────────────
        if (body.profile && typeof body.profile === "object" && !Array.isArray(body.profile)) {
            for (const field of PROFILE_WHITELIST_NESTED) {
                if (body.profile[field] !== undefined) {
                    const val = body.profile[field];
                    $set[`profile.${field}`] = typeof val === "string" ? val.trim() : val;
                }
            }
        }

        // ── Notification preferences ──────────────────────────────────────────
        if (body.notificationPrefs && typeof body.notificationPrefs === "object") {
            for (const pref of NOTIF_WHITELIST) {
                if (body.notificationPrefs[pref] !== undefined) {
                    $set[`notificationPrefs.${pref}`] = Boolean(body.notificationPrefs[pref]);
                }
            }
            const scope = String(body.notificationPrefs.activityScope || "").toLowerCase();
            if (scope === "all" || scope === "following_only") {
                $set["notificationPrefs.activityScope"] = scope;
            }
        }

        if (body.privacy && typeof body.privacy === "object") {
            for (const pref of PRIVACY_WHITELIST) {
                if (body.privacy[pref] !== undefined) {
                    $set[`privacy.${pref}`] = Boolean(body.privacy[pref]);
                }
            }
        }

        if (body.deviceFingerprint && typeof body.deviceFingerprint === "object" && !Array.isArray(body.deviceFingerprint)) {
            try {
                const fp = buildDeviceFingerprint(req, body.deviceFingerprint);
                const hasGps =
                    Number.isFinite(fp.gpsLat)
                    && Number.isFinite(fp.gpsLng);

                if (hasGps) {
                    const existingUser = await User.findById(req.user.id)
                        .select("deviceFingerprint locationGeo")
                        .lean();
                    const locationGeo = applyLocationThreshold(existingUser, fp);
                    if (locationGeo) {
                        $set.locationGeo = locationGeo;
                    }
                }

                $set.deviceFingerprint = fp;
            } catch (fpErr) {
                console.warn("❌ [STUDENT/PROFILE] deviceFingerprint merge failed:", fpErr?.message || fpErr);
            }
        }

        const updateOp = {};
        if (Object.keys($set).length) updateOp.$set = $set;
        if (Object.keys(unsetFields).length) updateOp.$unset = unsetFields;

        if (!updateOp.$set && !updateOp.$unset) {
            return res.status(200).json({ success: true, message: "Nothing to update" });
        }

        const user = await User.findByIdAndUpdate(
            req.user.id,
            updateOp,
            { new: true, runValidators: true }
        ).select("-password -loginHistory -resetPasswordToken -resetPasswordExpire -googleId");

        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        if (body.privacy?.nearbyVisible !== undefined) {
            void invalidateNearbyCacheForUser(String(req.user.id));
        }

        res.status(200).json({ success: true, message: "Profile updated", user });
    } catch (err) {
        console.error("❌ [STUDENT/PROFILE] PUT Error:", err.message);
        res.status(500).json({ success: false, message: "Update failed" });
    }
}

router.put("/profile", protect, putStudentProfile);

/**
 * POST /api/v1/student/upload
 * Upload resume or ID proof — stored on Cloudflare R2, NOT local disk.
 *
 * Resume uploads are quota-controlled (checkResumeQuota runs after multer so
 * req.body.type is already available):
 *   • 1 free update per calendar month for all users.
 *   • Additional updates require PRO / ELITE subscription (up to 10 / 24 h).
 *   • Resume buffers are Gzip-compressed (level 9) before upload and stored
 *     under a deterministic key (resumes/user_<id><ext>.gz) so the object is
 *     silently overwritten on every subsequent upload.
 *
 * ID proof / photo uploads bypass the quota check entirely.
 */
router.post("/upload", protect, upload.single("file"), checkResumeQuota, async (req, res) => {
    const tempPath = req.file?.path;
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file received" });
        }

        // SEC-01: Magic-byte verification — catches MIME-spoofed payloads.
        const mimeType = req.file.mimetype;
        const clientCompressed = isClientPreCompressed(req);
        if (!(clientCompressed && mimeType === "application/gzip")) {
            const mimeOk = await verifyMagicBytes(req.file.path, mimeType);
            if (!mimeOk) {
                cleanTemp(tempPath);
                return res.status(400).json({ success: false, message: "File content does not match its declared type. Upload rejected." });
            }
        }

        const fileType = req.body.type;                   // "resume" | "id"
        const sourceName = String(req.body.originalName || req.file.originalname || "").replace(/\.gz$/i, "");
        const ext = path.extname(sourceName).toLowerCase() || (mimeType === "application/pdf" ? ".pdf" : ".bin");

        // Read file buffer (temp file is always cleaned up below)
        let fileBuffer = await fs.promises.readFile(tempPath);
        cleanTemp(tempPath);

        let fileUrl;

        if (fileType === "resume") {
            // ── RESUME: client gzip preferred; legacy path gzip on server ─────
            const existingUser = await User.findById(req.user.id).select("profile").lean();
            const oldUrl       = existingUser?.profile?.resumeUrl;

            const resumeExt = ext || ".pdf";
            const gzKey    = getResumeR2Key(req.user.id, resumeExt);
            const gzUrl    = `${process.env.R2_PUBLIC_URL}/${gzKey}`;
            if (isR2Url(oldUrl) && oldUrl !== gzUrl) {
                deleteFromR2(oldUrl).catch(() => {});
            }

            const originalMime = String(req.body.originalMime || req.headers["x-original-mime"] || "application/pdf");
            if (clientCompressed && mimeType === "application/gzip") {
                fileUrl = await uploadPreGzippedResume(req.user.id, fileBuffer, resumeExt, originalMime);
            } else {
                fileUrl = await uploadGzippedResume(req.user.id, fileBuffer, resumeExt, mimeType);
            }
            fileBuffer = null;

            // ── Update quota counters atomically ─────────────────────────────
            const now          = new Date();
            const quotaStats   = req._resumeQuota?.stats || {};
            const isPro        = req._resumeQuota?.isPro || false;
            const newMonthly   = (quotaStats.monthlyUpdateCount || 0) + 1;
            const newDaily     = (quotaStats.dailyUpdateCount   || 0) + 1;
            const dailyResetDate = quotaStats.dailyUpdateCount === 0 ? now : (quotaStats.dailyResetDate || now);

            await User.findByIdAndUpdate(req.user.id, {
                $set: {
                    "profile.resumeUrl":            fileUrl,
                    "resumeStats.lastUpdateDate":    now,
                    "resumeStats.monthlyUpdateCount": newMonthly,
                    "resumeStats.dailyUpdateCount":  newDaily,
                    "resumeStats.dailyResetDate":    dailyResetDate,
                },
            });

            const quota = {
                monthlyUsed:  newMonthly,
                monthlyLimit: 1,
                dailyUsed:    newDaily,
                dailyLimit:   10,
                isPro,
            };

            console.log(`✅ [UPLOAD] resume (gzipped) → ${fileUrl}`);
            return res.status(200).json({
                success: true,
                url:     fileUrl,
                message: "Resume updated & optimized (Gzipped)!",
                quota,
            });

        } else {
            // ── ID proof / image: unchanged path (no quota, no gzip) ─────────
            const folder = "id-proofs";
            const key    = `${folder}/${req.user.id}_${Date.now()}${ext}`;

            // Delete old file
            const existingUser = await User.findById(req.user.id).select("profile").lean();
            const oldUrl       = existingUser?.profile?.idProofUrl;
            if (isR2Url(oldUrl)) deleteFromR2(oldUrl).catch(() => {});

            // Images: app pre-compresses — skip server sharp when X-Client-Compressed: 1
            if (mimeType.startsWith("image/") && !clientCompressed) {
                fileBuffer = await sharp(fileBuffer)
                    .resize({ width: 1200, withoutEnlargement: true })
                    .jpeg({ quality: 85, progressive: true })
                    .toBuffer();
            }

            fileUrl    = await uploadToR2(key, fileBuffer, mimeType);
            fileBuffer = null;

            await User.findByIdAndUpdate(req.user.id, { "profile.idProofUrl": fileUrl });

            console.log(`✅ [UPLOAD] id → ${fileUrl}`);
            return res.status(200).json({ success: true, url: fileUrl, message: "File uploaded successfully" });
        }

    } catch (err) {
        cleanTemp(tempPath);
        console.error("❌ [STUDENT/UPLOAD] Error:", err.message);
        res.status(500).json({ success: false, message: err.message || "Upload failed" });
    }
});

// ==========================================
// 📸 PROFILE PHOTO UPLOAD (R2 + Sharp)
// ==========================================

// SEC-01: Photo uploads — strict 2 MB cap (profile photos compress to <100 KB via Sharp anyway)
const photoUploadMiddleware = multer({
    storage: makeDiskStorage("photo"),
    limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB hard cap for photos
    fileFilter: (req, file, cb) => {
        if (ALLOWED_IMAGE_MIMES.includes(file.mimetype)) cb(null, true);
        else cb(new Error("Only JPG, PNG, or WEBP images are allowed"), false);
    },
});

/**
 * POST /api/v1/student/upload-photo
 *
 * Memory strategy for 1 GB / 50k users:
 *   1. Multer writes upload to temp disk  → 0 RAM
 *   2. Sharp reads from disk, resizes to 512 × 512 cover crop,
 *      converts to WebP quality 80         → ~30–60 KB buffer
 *   3. Temp file deleted immediately
 *   4. Old R2 avatar deleted (async, non-blocking)
 *   5. Compressed WebP buffer sent to R2
 *   6. Buffer freed, DB updated
 *
 * Result: peak RAM per upload ≈ 60 KB (vs 250 KB with memoryStorage)
 */
router.post("/upload-photo", protect, photoUploadMiddleware.single("photo"), async (req, res) => {
    const tempPath = req.file?.path;
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No image received" });
        }

        // SEC-01: Magic-byte verification — reject disguised executables/scripts.
        const clientCompressed = isClientPreCompressed(req);
        if (!clientCompressed) {
            const mimeOk = await verifyMagicBytes(req.file.path, req.file.mimetype);
            if (!mimeOk) {
                cleanTemp(tempPath);
                return res.status(400).json({ success: false, message: "Image content does not match its declared type. Upload rejected." });
            }
        }

        let photoUrl;
        let sizeKB;

        if (clientCompressed) {
            // Store native image directly on R2 CDN (instant expo-image / Web / PDF load — no client ungzip lag!)
            const rawBuffer = await fs.promises.readFile(tempPath);
            cleanTemp(tempPath);
            const isPng = String(req.file.mimetype || "").includes("png");
            const isWebp = String(req.file.mimetype || "").includes("webp");
            const innerExt = isWebp ? "webp" : isPng ? "png" : "jpg";
            const innerMime = isWebp ? "image/webp" : isPng ? "image/png" : "image/jpeg";
            const key = `avatars/${req.user.id}_${Date.now()}.${innerExt}`;
            sizeKB = Math.round(rawBuffer.length / 1024);
            photoUrl = await uploadToR2(key, rawBuffer, innerMime);
        } else {
            // Legacy app versions — sharp WebP crop (stored uncompressed for universal fast load)
            let webpBuffer = await sharp(tempPath)
                .resize({ width: 512, height: 512, fit: "cover", position: "attention" })
                .webp({ quality: 82, effort: 4 })
                .toBuffer();

            cleanTemp(tempPath);

            const key = `avatars/${req.user.id}_${Date.now()}.webp`;
            sizeKB = Math.round(webpBuffer.length / 1024);
            photoUrl = await uploadToR2(key, webpBuffer, "image/webp");
            webpBuffer = null;
        }

        // 3. Delete old R2 avatar (non-blocking)
        const existing = await User.findById(req.user.id).select("photoUrl").lean();
        if (isR2Url(existing?.photoUrl)) {
            deleteFromR2(existing.photoUrl).catch((e) =>
                console.warn("⚠️ [PHOTO] Old delete failed (non-critical):", e.message)
            );
        }

        // 4. Persist URL + bust L1 auth user cache so next APIs see fresh photoUrl immediately
        await User.findByIdAndUpdate(req.user.id, { photoUrl });
        invalidateAuthUserCache(req.user.id);

        console.log(`✅ [PHOTO] ${req.user.id} → ${sizeKB} KB → R2${clientCompressed ? " (client-compressed)" : ""}`);
        res.status(200).json({ success: true, url: photoUrl, message: "Profile photo updated" });

    } catch (err) {
        cleanTemp(tempPath);
        console.error("❌ [PHOTO-UPLOAD] Error:", err.message);
        res.status(500).json({ success: false, message: err.message || "Upload failed" });
    }
});

// ==========================================
// Multer error handler
// ==========================================
router.use((err, req, res, next) => {
    if (err instanceof multer.MulterError || err.message?.includes("Invalid file") || err.message?.includes("Only JPG")) {
        return res.status(400).json({ success: false, message: err.message });
    }
    next(err);
});

// ==========================================
// 🔥 FEATURE 1: MISTAKE VAULT (ভুলের খাতা)
// ==========================================
router.post("/save-mistake", async (req, res) => {
    try {
        const { userId, bankId, subject, question } = req.body;

        await UserActivity.updateOne(
            { userId, questionId: question.id },
            {
                userId,
                bankId,
                subject,
                questionId: question.id,
                questionText: question.question,
                correctAnswer: question.answer,
                savedAt: new Date()
            },
            { upsert: true }
        );

        res.json({ success: true, message: "Saved to Vault 🧠" });
    } catch (error) {
        console.error("Mistake Save Error:", error);
        res.status(500).json({ success: false });
    }
});

router.get("/mistakes/:userId", async (req, res) => {
    try {
        const mistakes = await UserActivity.find({ userId: req.params.userId })
            .sort({ savedAt: -1 })
            .limit(50)
            .lean();
        res.json({ success: true, mistakes });
    } catch (error) {
        res.status(500).json({ success: false });
    }
});

router.delete("/mistakes/:id", async (req, res) => {
    try {
        await UserActivity.findByIdAndDelete(req.params.id);
        res.json({ success: true, message: "Cleared! 🎉" });
    } catch (error) {
        res.status(500).json({ success: false });
    }
});

// ==========================================
// 🏆 FEATURE 2: LIVE LEADERBOARD (Redis)
// ==========================================
/**
 * CRIT-02 FIX — Leaderboard Score Spoofing Prevention:
 * 1. `protect` middleware is now required — unauthenticated callers get 401.
 * 2. `userId` is taken from the verified JWT, NOT from req.body, so a user
 *    cannot inflate another user's score by passing a different userId.
 * 3. Score is capped at MAX_SCORE_PER_SESSION. Any value above the cap is
 *    clamped to the cap (graceful) rather than crashing; the cap itself is
 *    far above any realistic exam score so legitimate clients are unaffected.
 */
const MAX_SCORE_PER_SESSION = 1000; // Realistic ceiling for any single exam

router.post("/submit-score", protect, async (req, res) => {
    try {
        // Identity from JWT — client-supplied userId is intentionally ignored.
        const userId   = req.user.id;
        const userName = req.user.name || "Anonymous";

        const rawScore = parseInt(req.body.score) || 0;
        const subject  = req.body.subject || "General";

        if (rawScore < 0) {
            return res.status(400).json({ success: false, message: "Score cannot be negative." });
        }

        // Clamp to maximum instead of crashing — alerts can fire on the clamped log.
        const score = Math.min(rawScore, MAX_SCORE_PER_SESSION);

        if (rawScore > MAX_SCORE_PER_SESSION) {
            console.warn(`⚠️ [LEADERBOARD] Score clamped for user ${userId}: submitted ${rawScore}, capped to ${MAX_SCORE_PER_SESSION}`);
        }

        if (isRedisReady()) {
            _scoreQueue.push({ userId, userName, score, subject });
            _scheduleFlush();
        }

        res.json({ success: true, message: "Rank Updated! 🚀" });
    } catch (error) {
        console.error(error);
        res.status(500).json({ success: false });
    }
});

router.get("/leaderboard", async (req, res) => {
    try {
        // Serve from in-memory cache for 60s — zero Redis commands per hit
        const now = Date.now();
        if (now - _leaderboardCache.ts < 60000 && _leaderboardCache.data.length > 0) {
            return res.json({ success: true, data: _leaderboardCache.data });
        }

        if (!isRedisReady()) return res.json({ success: true, data: _leaderboardCache.data.length ? _leaderboardCache.data : [] });

        const week = getWeekNumber(new Date());
        const key = `leaderboard_week_${week}`;

        const topIds = await redis.zrevrange(key, 0, 9, "WITHSCORES");
        const pairs = [];
        for (let i = 0; i < topIds.length; i += 2) {
            pairs.push({ rank: (i / 2) + 1, id: topIds[i], score: parseInt(topIds[i + 1], 10) || 0 });
        }

        const detailsList = await Promise.all(
            pairs.map((p) => redis.hgetall(`users:${p.id}`).catch(() => ({}))),
        );
        const leaderboard = pairs.map((p, idx) => ({
            rank: p.rank,
            name: detailsList[idx]?.name || "Anonymous",
            score: p.score,
            subject: detailsList[idx]?.subject || "General",
        }));

        _leaderboardCache = { data: leaderboard, ts: Date.now() };
        res.json({ success: true, data: leaderboard });
    } catch (error) {
        // Fallback to cached data on Redis error
        if (_leaderboardCache.data.length > 0) {
            return res.json({ success: true, data: _leaderboardCache.data });
        }
        res.status(500).json({ success: false, error: "Redis Error" });
    }
});

// ==========================================
// 🧘 FEATURE 3: DAILY SADHANA (Streak)
// ==========================================
router.post("/check-in", async (req, res) => {
    try {
        const { userId } = req.body;
        if (!isRedisReady()) return res.json({ success: false });

        const key = `streak:${userId}`;
        const lastCheckIn = await redis.get(`${key}:date`);
        const today = new Date().toISOString().split("T")[0];

        if (lastCheckIn === today) {
            return res.json({ success: true, message: "Already checked in today!" });
        }

        let streak = await redis.get(`${key}:count`) || 0;
        streak = parseInt(streak);

        const isStreakBroken = !(await redis.exists(`${key}:active`));

        if (isStreakBroken && streak > 0) {
            streak = 1;
        } else {
            streak += 1;
        }

        await redis.set(`${key}:count`, streak);
        await redis.set(`${key}:date`, today);
        await redis.set(`${key}:active`, "true", "EX", 172800);

        res.json({
            success: true,
            streak,
            message: `🔥 ${streak} Day Streak! Keep it up!`
        });
    } catch (e) {
        res.status(500).json({ success: false });
    }
});

// ==========================================
// 👻 FEATURE 4: GHOST RIVAL
// ==========================================
router.get("/get-challenger", async (req, res) => {
    try {
        if (!isRedisReady()) {
            return res.json({ success: true, rival: { name: "AI Bot", score: 75 } });
        }

        const week = getWeekNumber(new Date());
        const key = `leaderboard_week_${week}`;

        const count = await redis.zcard(key);
        if (count === 0) return res.json({ success: true, rival: { name: "Bot Alpha", score: 60 } });

        const randomIdx = Math.floor(Math.random() * Math.min(count, 20));
        const rivalData = await redis.zrevrange(key, randomIdx, randomIdx, "WITHSCORES");

        if (rivalData.length > 0) {
            const id = rivalData[0];
            const score = rivalData[1];
            const details = await redis.hgetall(`users:${id}`);

            return res.json({
                success: true,
                rival: {
                    name: details.name || "Unknown Rival",
                    score: parseInt(score)
                }
            });
        }

        res.json({ success: false });
    } catch (e) {
        res.json({ success: false });
    }
});

// ==========================================
// 📊 FEATURE 5: ACTIVITY TRACKING (Fire-and-Forget)
// ==========================================

/**
 * POST /api/v1/student/track-activity
 * Records user actions (tab switch, scroll, click). Silent fail acceptable.
 */
router.post("/track-activity", async (req, res) => {
    try {
        const { userId, action, details, time } = req.body;
        if (!userId || !action) return res.status(400).json({ success: false });

        // Lightweight: store in Redis with 7-day TTL
        if (isRedisReady()) {
            const key = `activity:${userId}`;
            const entry = JSON.stringify({ action, details, time: time || Date.now() });
            await redis.lpush(key, entry);
            await redis.ltrim(key, 0, 99);       // Keep last 100 events
            await redis.expire(key, 604800);      // 7 days TTL
        }
        res.json({ success: true });
    } catch (e) {
        res.json({ success: false }); // Silent fail
    }
});

// ==========================================
// ⏱️ FEATURE 6: STUDY TIME TRACKING
// ==========================================

/**
 * POST /api/v1/student/study-time
 * Logs how many minutes a student studied in a session.
 *
 * CRIT-02 FIX — Study Time Spoofing Prevention:
 * A single continuous session cannot realistically exceed 6 hours (360 minutes).
 * Any value above MAX_SESSION_MINUTES is rejected outright with HTTP 400 so that
 * a script cannot inflate totalStudyMinutes (and therefore leaderboard rankings)
 * by sending an arbitrarily large duration in a single request.
 */
const MAX_SESSION_MINUTES = 360; // 6 hours — realistic hard ceiling per ping

router.post("/study-time", protect, async (req, res) => {
    try {
        const rawMinutes = req.body.minutes;
        const userId = req.user.id;

        const minutes = Number(rawMinutes);

        if (!Number.isFinite(minutes) || minutes <= 0) {
            return res.status(400).json({ success: false, message: "Invalid minutes value. Must be a positive number." });
        }

        if (minutes > MAX_SESSION_MINUTES) {
            return res.status(400).json({
                success: false,
                message: `Session duration exceeds the maximum allowed (${MAX_SESSION_MINUTES} minutes). Split into separate sessions.`,
            });
        }

        await User.findByIdAndUpdate(userId, {
            $inc: { "profile.totalStudyMinutes": Math.floor(minutes) }
        });

        res.json({ success: true, message: "Study time logged." });
    } catch (e) {
        res.status(500).json({ success: false });
    }
});

// ==========================================
// 🎯 FEATURE 7: BONUS STATUS CHECK
// ==========================================

/**
 * GET /api/v1/student/bonus-status
 * Returns whether a time-based bonus (Shubh Muhurat) is currently active.
 */
router.get("/bonus-status", async (req, res) => {
    try {
        const hour = new Date().getHours();
        // Bonus active during study peak hours: 6-9 AM and 8-11 PM IST
        const isActive = (hour >= 6 && hour <= 9) || (hour >= 20 && hour <= 23);
        res.json({
            success: true,
            active: isActive,
            message: isActive ? "🔥 Bonus Hour Active! Double XP now!" : "Bonus inactive right now."
        });
    } catch (e) {
        res.json({ success: true, active: false });
    }
});

// Helper Function
function getWeekNumber(d) {
    d = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
    return weekNo;
}

export default router;
