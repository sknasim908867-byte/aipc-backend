import { randomBytes } from "crypto";
import { gzip } from "zlib";
import { promisify } from "util";
import { AdConfig, AdConfigHistory } from "../models/AdConfig.js";
import AdSettings from "../models/AdSettings.js";
import User from "../models/userModel.js";
import { verifySSV, checkRewardRateLimit, checkDailyCap } from "../services/AdMobSecurity.js";
import { getFeedProfile } from "../services/PsychProfilerService.js";
import redisClient, { REDIS_CONFIG, isRedisReady } from "../config/redis.js";
import { invalidate as invalidateSuperCache } from "../middleware/superCache.js";
import { putR2Object, getR2PublicBase, R2_CONTEXT_DEFAULT } from "../services/r2Storage.js";
import url from 'url';

const gzipAsync = promisify(gzip);

/** v2: includes engagementManualOverride + resolved auto vs manual caps */
const ADS_SETTINGS_REDIS_KEY = `${REDIS_CONFIG.PREFIXES.CACHE}ads:settings:v3`;
/** Long TTL — bust immediately on admin PUT; keeps DB cold under high fan-out. */
const ADS_SETTINGS_REDIS_TTL_SEC = REDIS_CONFIG.TTL.DEFAULT;

const AD_SETTINGS_FIELDS = [
    "appOpenEnabled",
    "bannerEnabled",
    "interstitialEnabled",
    "interstitialFrequency",
    "nativeEnabled",
    "feedInterstitialEnabled",
    "feedInterstitialStartAfterPosts",
    "feedInterstitialEveryNPosts",
    "feedInterstitialMinGapSeconds",
    "rewardLimitPerDay",
    "globalAdsActive",
    "engagementManualOverride",
    "inHousePromotionsEnabled",
];

const PLACEMENT_ALLOW = new Set([
    "home",
    "feed",
    "more",
    "kbc",
    "profile",
    "exam",
    "wallet",
    "global",
]);

function sanitizeInHousePromotions(raw) {
    if (!Array.isArray(raw)) return [];
    const trim = (s, n) => String(s ?? "").trim().slice(0, n);
    return raw.slice(0, 25).map((p) => {
        const placementRaw = String(p.placement || "home").toLowerCase().replace(/[^a-z0-9_-]/g, "") || "home";
        const placement = PLACEMENT_ALLOW.has(placementRaw) ? placementRaw : "home";
        const VALID_FORMATS = new Set(["image", "video", "youtube", "instagram"]);
        const format = VALID_FORMATS.has(p.format) ? p.format : "image";
        return {
            enabled: Boolean(p.enabled),
            placement,
            format,
            mediaUrl: trim(p.mediaUrl, 2048),
            thumbnailUrl: trim(p.thumbnailUrl, 2048),
            linkUrl: trim(p.linkUrl, 2048),
            title: trim(p.title, 200),
            body: trim(p.body, 600),
            targetCategories: Array.isArray(p.targetCategories)
                ? p.targetCategories
                      .map((c) => String(c).trim().slice(0, 80))
                      .filter(Boolean)
                      .slice(0, 20)
                : [],
            targetPlans: Array.isArray(p.targetPlans)
                ? p.targetPlans
                      .map((c) => String(c).toLowerCase().trim())
                      .filter(Boolean)
                      .slice(0, 10)
                : [],
            priority: Math.max(0, Math.min(9999, Number(p.priority) || 0)),
        };
    });
}

/** Matches aipc-app/lib/adsSettingsDefaults.js when server drives “automatic” mode. */
const AUTO_INTERSTITIAL_MIN = 10;
const AUTO_REWARD_PER_DAY = 10;

/** Bump when public `settings` shape changes — stale Redis payloads are ignored. */
const ADS_SETTINGS_CACHE_SCHEMA = 4;

function isFreshAdsSettingsCache(settings) {
    return (
        settings &&
        typeof settings === "object" &&
        settings._cacheSchema === ADS_SETTINGS_CACHE_SCHEMA
    );
}

function toPublicSettings(doc) {
    if (!doc) return null;
    const o = typeof doc.toObject === "function" ? doc.toObject() : doc;
    /** false = automatic built-in caps; true or undefined = manual (legacy docs → manual). */
    const engagementManualOverride = o.engagementManualOverride !== false;

    /** Raw DB values (admin drafts — kept even in automatic mode). */
    const engagementDraftInterstitial = Math.max(
        1,
        Math.min(1440, Number(o.interstitialFrequency) || AUTO_INTERSTITIAL_MIN),
    );
    const engagementDraftReward = Math.max(
        0,
        Math.min(10, Number(o.rewardLimitPerDay) || 0),
    );

    const interstitialFrequency = engagementManualOverride
        ? engagementDraftInterstitial
        : AUTO_INTERSTITIAL_MIN;

    /** Silver rewarded completions/day — independent of display ads (banner/native/interstitial). */
    const rewardLimitPerDay = engagementManualOverride
        ? engagementDraftReward
        : AUTO_REWARD_PER_DAY;

    return {
        appOpenEnabled: o.appOpenEnabled !== false,
        bannerEnabled: o.bannerEnabled !== false,
        interstitialEnabled: o.interstitialEnabled !== false,
        interstitialFrequency,
        nativeEnabled: o.nativeEnabled !== false,
        feedInterstitialEnabled: o.feedInterstitialEnabled !== false,
        feedInterstitialStartAfterPosts: Math.max(
            1,
            Math.min(50, Number(o.feedInterstitialStartAfterPosts) || 3),
        ),
        feedInterstitialEveryNPosts: Math.max(
            1,
            Math.min(50, Number(o.feedInterstitialEveryNPosts) || 4),
        ),
        feedInterstitialMinGapSeconds: Math.max(
            10,
            Math.min(600, Number(o.feedInterstitialMinGapSeconds) || 45),
        ),
        rewardLimitPerDay,
        globalAdsActive: o.globalAdsActive !== false,
        engagementManualOverride,
        engagementDraftInterstitial,
        engagementDraftReward,
        inHousePromotionsEnabled: o.inHousePromotionsEnabled !== false,
        _cacheSchema: ADS_SETTINGS_CACHE_SCHEMA,
    };
}

/**
 * Admin: full engagement + in-house promotion rows (not cached — low frequency).
 */
export const getAdSettingsForAdmin = async (req, res) => {
    try {
        const doc = await AdSettings.findOne({ key: "global" }).lean();
        if (!doc) {
            const empty = await AdSettings.findOneAndUpdate(
                { key: "global" },
                {},
                { new: true, upsert: true, setDefaultsOnInsert: true },
            ).lean();
            return res.json({
                success: true,
                settings: toPublicSettings(empty),
                inHousePromotions: empty.inHousePromotions || [],
                inHousePromotionsEnabled: empty.inHousePromotionsEnabled !== false,
            });
        }
        res.json({
            success: true,
            settings: toPublicSettings(doc),
            inHousePromotions: doc.inHousePromotions || [],
            inHousePromotionsEnabled: doc.inHousePromotionsEnabled !== false,
        });
    } catch (e) {
        console.error("[getAdSettingsForAdmin]", e);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

/**
 * Public: optional auth — returns one matched in-house creative for placement (psych + plan aware).
 */
export const getInHousePromotion = async (req, res) => {
    try {
        let placement = String(req.query.placement || "home")
            .toLowerCase()
            .replace(/[^a-z0-9_-]/g, "");
        if (!placement) placement = "home";
        if (!PLACEMENT_ALLOW.has(placement)) placement = "home";

        const doc = await AdSettings.findOne({ key: "global" }).lean();
        if (!doc || doc.globalAdsActive === false || doc.inHousePromotionsEnabled === false) {
            res.set("Cache-Control", "private, no-store");
            return res.json({ success: true, promotion: null });
        }

        const promos = Array.isArray(doc.inHousePromotions) ? doc.inHousePromotions : [];
        let candidates = promos.filter(
            (p) =>
                p &&
                p.enabled &&
                String(p.mediaUrl || "").trim() &&
                (p.placement === placement || p.placement === "global"),
        );
        if (candidates.length === 0) {
            res.set("Cache-Control", "private, no-store");
            return res.json({ success: true, promotion: null });
        }

        let userPlan = "free";
        let userCategories = [];
        const uid = req.user?._id || req.user?.id;
        if (uid) {
            const u = await User.findById(uid).select("subscriptionPlan").lean();
            userPlan = String(u?.subscriptionPlan || "free").toLowerCase();
            const profile = await getFeedProfile(uid);
            userCategories = (profile?.topCategories || [])
                .map((c) => String(c.category || "").toLowerCase().trim())
                .filter(Boolean);
        }

        candidates = candidates.filter((p) => {
            const plans = (p.targetPlans || []).map((x) => String(x).toLowerCase().trim()).filter(Boolean);
            if (plans.length > 0) {
                if (!uid) return false;
                if (!plans.includes(userPlan)) return false;
            }
            const cats = (p.targetCategories || []).map((x) => String(x).toLowerCase().trim()).filter(Boolean);
            if (cats.length === 0) return true;
            if (!uid) return false;
            if (userCategories.length === 0) return false;
            return cats.some(
                (c) =>
                    userCategories.includes(c) ||
                    userCategories.some((uc) => uc.includes(c) || c.includes(uc)),
            );
        });

        candidates.sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0));
        if (candidates.length === 0) {
            res.set("Cache-Control", "private, no-store");
            return res.json({ success: true, promotion: null, promotions: [] });
        }

        const rawLimit = parseInt(req.query.limit, 10);
        const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 10) : 1;
        const selected = candidates.slice(0, limit);

        const RESPONSE_FORMATS = new Set(["image", "video", "youtube", "instagram"]);
        const mapPromo = (p) => ({
            id: p._id != null ? String(p._id) : undefined,
            placement: p.placement,
            format: RESPONSE_FORMATS.has(p.format) ? p.format : "image",
            mediaUrl: String(p.mediaUrl || "").trim(),
            thumbnailUrl: String(p.thumbnailUrl || "").trim(),
            linkUrl: String(p.linkUrl || "").trim(),
            title: String(p.title || "").trim(),
            body: String(p.body || "").trim(),
        });

        res.set("Cache-Control", "private, no-store");
        res.json({
            success: true,
            promotion: mapPromo(selected[0]),
            promotions: selected.map(mapPromo),
        });
    } catch (e) {
        console.error("[getInHousePromotion]", e);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

/**
 * Public: remote ad flags for mobile (Redis → Mongo, TTL refreshed on read).
 */
export const getAdSettings = async (req, res) => {
    const t0 = Date.now();
    try {
        /** When Redis is offline or not configured, the default-export proxy has no .get — skip cache. */
        let cached = null;
        if (isRedisReady()) {
            try {
                cached = await redisClient.get(ADS_SETTINGS_REDIS_KEY);
            } catch (redisErr) {
                console.warn("[getAdSettings] redis get failed, using DB", redisErr?.message);
            }
        }
        if (cached) {
            let settings;
            try {
                settings = JSON.parse(cached);
            } catch (parseErr) {
                console.warn(
                    "[getAdSettings] corrupt Redis payload for ads:settings:v2 — invalidating, using DB",
                    parseErr?.message,
                );
                if (isRedisReady()) {
                    try {
                        await redisClient.del(ADS_SETTINGS_REDIS_KEY);
                    } catch (_) {}
                }
            }
            if (isFreshAdsSettingsCache(settings)) {
                if (process.env.NODE_ENV !== "production") {
                    console.log(
                        `[getAdSettings] s=cache ${Date.now() - t0}ms globalAdsActive=${settings?.globalAdsActive}`,
                    );
                }
                // Hybrid spike path: nginx SSD + superCache L1/L2; admin save busts Redis + superCache.
                res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=60");
                return res.json({
                    success: true,
                    s: "cache",
                    settings,
                });
            }
        }

        const doc = await AdSettings.findOneAndUpdate(
            { key: "global" },
            {},
            { new: true, upsert: true, setDefaultsOnInsert: true }
        ).lean();

        const settings = toPublicSettings(doc);
        if (isRedisReady()) {
            try {
                await redisClient.set(
                    ADS_SETTINGS_REDIS_KEY,
                    JSON.stringify(settings),
                    "EX",
                    ADS_SETTINGS_REDIS_TTL_SEC
                );
            } catch (redisErr) {
                console.warn("[getAdSettings] redis set failed (response still ok)", redisErr?.message);
            }
        }

        if (process.env.NODE_ENV !== "production") {
            console.log(
                `[getAdSettings] s=db ${Date.now() - t0}ms globalAdsActive=${settings?.globalAdsActive}`,
            );
        }
        res.set("Cache-Control", "public, max-age=30, s-maxage=120, stale-while-revalidate=60");
        res.json({ success: true, s: "db", settings });
    } catch (e) {
        console.error(
            "[getAdSettings]",
            e?.name,
            e?.message,
            e?.code ?? "",
        );
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

/**
 * Admin: update global remote ad settings; purge Redis + super-cache for /ads.
 */
export const updateAdSettings = async (req, res) => {
    try {
        const patch = {};
        for (const field of AD_SETTINGS_FIELDS) {
            if (req.body[field] === undefined) continue;
            patch[field] = req.body[field];
        }

        if (patch.rewardLimitPerDay !== undefined) {
            patch.rewardLimitPerDay = Math.max(
                0,
                Math.min(10, Number(patch.rewardLimitPerDay) || 0),
            );
        }

        if (patch.interstitialFrequency !== undefined) {
            patch.interstitialFrequency = Math.max(
                1,
                Math.min(1440, Number(patch.interstitialFrequency) || AUTO_INTERSTITIAL_MIN),
            );
        }

        if (patch.interstitialEnabled !== undefined) {
            patch.interstitialEnabled = Boolean(patch.interstitialEnabled);
        }

        if (patch.engagementManualOverride !== undefined) {
            patch.engagementManualOverride = Boolean(patch.engagementManualOverride);
        }

        if (patch.inHousePromotionsEnabled !== undefined) {
            patch.inHousePromotionsEnabled = Boolean(patch.inHousePromotionsEnabled);
        }

        if (patch.feedInterstitialEnabled !== undefined) {
            patch.feedInterstitialEnabled = Boolean(patch.feedInterstitialEnabled);
        }

        if (patch.feedInterstitialStartAfterPosts !== undefined) {
            patch.feedInterstitialStartAfterPosts = Math.max(
                1,
                Math.min(50, Number(patch.feedInterstitialStartAfterPosts) || 3),
            );
        }

        if (patch.feedInterstitialEveryNPosts !== undefined) {
            patch.feedInterstitialEveryNPosts = Math.max(
                1,
                Math.min(50, Number(patch.feedInterstitialEveryNPosts) || 4),
            );
        }

        if (patch.feedInterstitialMinGapSeconds !== undefined) {
            patch.feedInterstitialMinGapSeconds = Math.max(
                10,
                Math.min(600, Number(patch.feedInterstitialMinGapSeconds) || 45),
            );
        }

        if (Array.isArray(req.body.inHousePromotions)) {
            patch.inHousePromotions = sanitizeInHousePromotions(req.body.inHousePromotions);
        }

        if (Object.keys(patch).length === 0) {
            return res.status(400).json({
                success: false,
                message: "No valid fields to update",
            });
        }

        const updated = await AdSettings.findOneAndUpdate(
            { key: "global" },
            { $set: patch, $setOnInsert: { key: "global" } },
            { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
        );

        if (isRedisReady()) {
            try {
                await redisClient.del(ADS_SETTINGS_REDIS_KEY);
            } catch (redisErr) {
                console.warn("[updateAdSettings] redis del failed (non-fatal)", redisErr?.message);
            }
        }
        await invalidateSuperCache("/ads");

        const lean = updated.toObject ? updated.toObject() : updated;
        res.json({
            success: true,
            settings: toPublicSettings(updated),
            inHousePromotions: lean.inHousePromotions || [],
            inHousePromotionsEnabled: lean.inHousePromotionsEnabled !== false,
        });
    } catch (e) {
        if (e.name === "ValidationError" || e.name === "CastError") {
            return res.status(400).json({
                success: false,
                message: e.message,
            });
        }
        console.error("[updateAdSettings]", e);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

// Redis setup
let redis = null;
(async () => {
    try {
        const r = await import("../config/redis.js");
        redis = r.default;
    } catch (e) {}
})();

/**
 * 🚀 GET CONFIG (Zero DB Load)
 * Platform Aware (Android/iOS/Web)
 */
export const getAdConfig = async (req, res) => {
    try {
        const { platform = 'android', env = 'production' } = req.query;
        const cacheKey = `titan:adconf:v2:${platform}:${env}`;

        // 1. RAM Cache Hit
        if (isRedisReady()) {
            const cached = await redis.get(cacheKey);
            if (cached) return res.json({ success: true, s: 'cache', config: JSON.parse(cached) });
        }

        // 2. DB Fetch
        const config = await AdConfig.findOne({ platform, environment: env }).lean();

        if (!config) {
            // Default Fallback Config (Prevents App Crash)
            return res.json({ 
                success: true, 
                s: 'default',
                config: { isActive: false, frequency: { interstitialInterval: 10 } } 
            });
        }

        // 3. Cache Set (10 Mins)
        if (isRedisReady()) await redis.set(cacheKey, JSON.stringify(config), "EX", 600);

        res.json({ success: true, s: 'db', config });
    } catch (e) {
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

/**
 * 👮 UPDATE CONFIG (Atomic Versioning & History)
 */
export const updateAdConfig = async (req, res) => {
    try {
        const { platform, environment } = req.body;
        
        // 1. Fetch current for History (full doc — snapshot uses .toObject())
        const current = await AdConfig.findOne({ platform, environment });
        
        if (current) {
            // Save History Snapshot
            await AdConfigHistory.create({
                configId: current._id,
                version: current.version,
                snapshot: current.toObject(),
                changedBy: req.user._id,
                reason: "Admin Update"
            });
        }

        // 2. Atomic Upsert
        const updated = await AdConfig.findOneAndUpdate(
            { platform, environment },
            { 
                ...req.body, 
                $inc: { version: 1 }, // Atomic Version Bump
                updatedBy: req.user._id
            },
            { new: true, upsert: true, setDefaultsOnInsert: true }
        );

        // 3. Invalidate Cache
        if (isRedisReady()) await redis.del(`titan:adconf:v2:${platform}:${environment}`);

        res.json({ success: true, config: updated });

    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
};

/**
 * Admin: upload image or video for an in-house promo creative.
 * Images → gzip → R2  (URL ends in .ext.gz, client decompresses with pako)
 * Videos → raw → R2   (MP4/WebM are already compressed; gzip adds no benefit)
 *
 * POST /admin/ads/promo-upload  (multipart field: "media")
 * Returns: { success: true, url: "https://cdn.../ads/..." }
 */
export const uploadAdPromoMedia = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }
        const { buffer, mimetype, originalname } = req.file;

        // Safe extension
        const rawExt = (originalname || "file").split(".").pop().toLowerCase().replace(/[^\w]/g, "") || "bin";

        const IMAGE_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"]);
        const VIDEO_TYPES = new Set(["video/mp4", "video/quicktime", "video/webm", "video/x-msvideo"]);
        const isImage = IMAGE_TYPES.has(mimetype) || mimetype.startsWith("image/");
        const isVideo = VIDEO_TYPES.has(mimetype) || mimetype.startsWith("video/");

        if (!isImage && !isVideo) {
            return res.status(400).json({ success: false, message: `Unsupported type: ${mimetype}` });
        }

        const uid = `${Date.now()}_${randomBytes(6).toString("hex")}`;

        let publicUrl;
        if (isImage) {
            // Gzip the image — client (pako) decompresses on device, zero server load at read time
            const compressed = await gzipAsync(buffer, { level: 6 });
            const key = `ads/${uid}.${rawExt}.gz`;
            publicUrl = await putR2Object({
                key,
                body: compressed,
                contentType: mimetype,
                context: R2_CONTEXT_DEFAULT,
            });
        } else {
            // Raw video — already compressed codec, gzip wastes CPU and adds latency
            const key = `ads/${uid}.${rawExt}`;
            publicUrl = await putR2Object({
                key,
                body: buffer,
                contentType: mimetype,
                context: R2_CONTEXT_DEFAULT,
            });
        }

        res.json({ success: true, url: publicUrl });
    } catch (e) {
        console.error("[uploadAdPromoMedia]", e);
        res.status(500).json({ success: false, message: e.message || "Upload failed" });
    }
};

/**
 * @deprecated DISABLED — This legacy unauthenticated GET callback is permanently
 * decommissioned. It created a dual-cap exploit (separate 20-ad/day counter) that
 * allowed up to 300 extra Silver per day independent of the primary SSV system.
 *
 * All AdMob SSV callbacks are now handled exclusively by:
 *   GET /api/v1/wallet/admob/ssv  (in wallet.controller.js)
 * which uses ECDSA signature verification + atomic Redis credit tokens.
 *
 * This function is intentionally a no-op. If this route is accidentally re-enabled,
 * it will return 410 Gone and credit nothing.
 */
export const adMobCallback = async (_req, res) => {
    console.warn('[adMobCallback] DEPRECATED endpoint called — returning 410 Gone. This route is disabled.');
    return res.status(410).send('This endpoint has been permanently decommissioned. No reward was issued.');
};
