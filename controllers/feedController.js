import fs from "fs";
import path from "path";
import os from "os";
import mongoose from "mongoose";
import sharp from "sharp";
import Post from "../models/Post.js";
import UserBehavior from "../models/UserBehavior.js";
import FeedPost from "../models/FeedPost.js";
import { feedDB } from "../config/db.js";
import { postCategoryTag } from "../services/RecommendationEngine.js";
import { getPersonalizedFeed } from "../services/feedService.js";
import { syncMatrixFromInteraction } from "../services/userProfileMatrixService.js";
import { recordDeepLearningEngagement } from "../services/AILearningEngine.js";
import { getCachedFeed, setCachedFeed } from "../services/cacheService.js";
import { awardFeedXp } from "../services/feedEngagementService.js";
import { compressData, decompressData } from "../utils/compressor.js";
import {
    uploadRawFileStreamToFeedR2,
    R2_CONTEXT_FEED,
    publicUrlForKey,
    getR2PublicBase,
} from "../services/r2Storage.js";
import { populateMainUser } from "../utils/crossDbPopulate.js";
import { mergeEngagementIntoFeedPostDocs } from "../services/engagementService.js";
import { resolveUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import { getCachedBlockedUsers } from "../services/blockCacheService.js";

const toObjectId = (id) => {
    try {
        return new mongoose.Types.ObjectId(id);
    } catch {
        return null;
    }
};

/** Drop rows the client cannot render or that would produce invalid poll/analytics ids. */
function isValidSmartFeedRow(row) {
    if (!row || typeof row !== "object") return false;
    const id = row._id;
    if (id == null || !mongoose.isValidObjectId(String(id))) return false;

    const type = String(row.type || "image").toLowerCase();

    if (type === "mcq") {
        const mcq = row.mcq;
        const qStr = mcq?.question != null ? String(mcq.question).trim() : "";
        if (!qStr) return false;
        const opts = mcq?.options || mcq?.choices;
        if (!Array.isArray(opts) || opts.length < 2) return false;
        return true;
    }

    const key = String(row.r2Url || row.r2MediaKey || "").trim();
    const mediaUrl = String(row.mediaUrl || row.r2MediaUrl || "").trim();
    return Boolean(key || mediaUrl);
}

function filterValidFeedPostPayloads(rows) {
    if (!Array.isArray(rows)) return [];
    return rows.filter(isValidSmartFeedRow);
}

/** Main `Post` docs (for-you) — only require a serializable valid id; media shape varies. */
function isValidForYouPost(p) {
    if (!p || typeof p !== "object") return false;
    return p._id != null && mongoose.isValidObjectId(String(p._id));
}

function filterForYouPosts(posts) {
    if (!Array.isArray(posts)) return [];
    return posts.filter(isValidForYouPost);
}

/**
 * GET /api/v1/feed/foryou (and /api/feed/foryou)
 * Supports cursor-based pagination via `?cursor=<lastPostId>` (preferred) or legacy `?page=`.
 */
export const getForYouFeed = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const cursorId = req.query.cursor ? String(req.query.cursor).trim() : null;

        const result = await getPersonalizedFeed(userId, page, cursorId);

        res.json({
            success: true,
            data: filterForYouPosts(result.data),
            hasMore: result.hasMore,
            page: result.page,
            nextCursor: result.nextCursor || undefined,
            profileSummary: result.profileSummary,
        });
    } catch (err) {
        console.error("[feed/foryou]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not load personalized feed." });
    }
};

function expandLeanFeedPost(doc, envelope) {
    const { compressedMetadata, compressedData, ...rest } = doc;
    const out = { ...rest };
    const legacyKey = out.r2Url || out.r2MediaKey;
    if (legacyKey) out.r2Url = legacyKey;
    if (out.r2MediaKey !== undefined) delete out.r2MediaKey;
    if (envelope && typeof envelope === "object" && !Buffer.isBuffer(envelope)) {
        if (envelope.content !== undefined) out.content = envelope.content;
        if (envelope.metadata !== undefined) out.metadata = envelope.metadata;
    }
    return out;
}

/** Map populated `userId` + R2 key into the same author / media fields the mobile feed expects. */
function shapeSmartFeedRowForClient(doc) {
    const out = { ...doc };
    const u = out.userId;
    if (u && typeof u === "object" && u._id) {
        out.author = {
            _id: u._id,
            name: u.name || "Student",
            photoUrl: resolveUserPhotoUrl(u.photoUrl),
            role: u.role || "student",
            bio: u.bio || "",
        };
    } else if (u) {
        out.author = { _id: u, name: "Student", role: "student" };
    } else {
        out.author = { _id: null, name: "Student", role: "student" };
    }
    const key = (out.r2Url || "").trim() || (out.r2MediaKey || "").trim();
    const basePublic = getR2PublicBase(R2_CONTEXT_FEED);
    if (key && basePublic) {
        const url = `${basePublic}/${key}`;
        out.mediaUrl = url;
        out.r2MediaUrl = url;
    }
    if (out.type === "mcq" && out.content?.payload && !out.mcq) {
        out.mcq = out.content.payload;
    }
    if (typeof out.content?.caption === "string" && !out.text) {
        out.text = out.content.caption;
    }
    return out;
}

/**
 * GET /api/v1/feed/smart — LRU cache of decompressed rows; lean query; parallel gzip decode.
 */
export const getSmartFeed = async (req, res) => {
    try {
        const categoryRaw = req.query.category != null ? String(req.query.category).trim() : "";
        const cursorRaw = req.query.cursor != null ? String(req.query.cursor).trim() : "";
        const limitRaw = parseInt(String(req.query.limit ?? "10"), 10);
        const limit = Math.min(50, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 10));
        const categoryKey = categoryRaw || "all";

        // SCALE-FIX 1.3: Inject block filter to prevent blocked content from appearing
        let blockedUserObjIds = [];
        if (req.user) {
            const userId = req.user._id || req.user.id;
            const blockedStrs = await getCachedBlockedUsers(userId);
            blockedUserObjIds = blockedStrs.map(toObjectId).filter(Boolean);
        }

        const filter = categoryRaw ? { category: categoryRaw } : {};
        if (blockedUserObjIds.length > 0) {
            filter.userId = { $nin: blockedUserObjIds };
        }
        if (cursorRaw) {
            const lastId = toObjectId(cursorRaw);
            if (!lastId) {
                return res.status(400).json({ success: false, message: "Invalid cursor (expected post ObjectId)." });
            }
            filter._id = { $lt: lastId };
        }

        const cacheKey = cursorRaw ? null : `feed_${categoryKey}_head_${limit}`;
        if (cacheKey) {
            const cached = getCachedFeed(cacheKey);
            if (cached !== undefined) {
                const data = filterValidFeedPostPayloads(cached.map((row) => ({ ...row })));
                await mergeEngagementIntoFeedPostDocs(data);
                const hasMore = cached.length === limit;
                let nextCursor;
                if (data.length) {
                    nextCursor = hasMore ? String(data[data.length - 1]._id) : undefined;
                } else if (hasMore && cached.length) {
                    nextCursor = String(cached[cached.length - 1]._id);
                }
                return res.json({
                    success: true,
                    data,
                    hasMore,
                    limit,
                    nextCursor,
                    source: "cache",
                });
            }
        }

        const rows = await FeedPost.find(filter)
            .sort({ _id: -1 })
            .limit(limit)
            .select(
                "userId storyId postId category type r2Url r2MediaKey compressedMetadata compressedData viewCount likeCount commentCount createdAt updatedAt"
            )
            .populate(populateMainUser("userId", "name photoUrl userId role bio"))
            .lean();

        const envelopes = await Promise.all(
            rows.map(async (doc) => {
                const buf = doc.compressedMetadata || doc.compressedData;
                if (!buf) return null;
                try {
                    return await decompressData(buf);
                } catch (dErr) {
                    console.warn("[feed/smart] decompress failed:", String(doc._id), dErr?.message || dErr);
                    return null;
                }
            })
        );

        const base = rows
            .map((doc, i) => expandLeanFeedPost(doc, envelopes[i]))
            .map((row) => shapeSmartFeedRowForClient(row));
        if (cacheKey) {
            setCachedFeed(cacheKey, base);
        }
        const data = filterValidFeedPostPayloads(base).map((row) => ({ ...row }));
        await mergeEngagementIntoFeedPostDocs(data);
        const hasMore = rows.length === limit;
        let nextCursor;
        if (data.length) {
            nextCursor = hasMore ? String(data[data.length - 1]._id) : undefined;
        } else if (hasMore && rows.length) {
            nextCursor = String(rows[rows.length - 1]._id);
        }
        return res.json({
            success: true,
            data,
            hasMore,
            limit,
            nextCursor,
            source: "db",
        });
    } catch (err) {
        console.error("[feed/smart]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not load smart feed." });
    }
};

const FEED_UPLOAD_TYPES = new Set(["image", "video", "mcq"]);

function extensionFromUpload(file) {
    const ext = path.extname(file.originalname || "").replace(/^\./, "").toLowerCase();
    if (ext && /^[a-z0-9]{1,12}$/i.test(ext)) return ext;
    const mime = file.mimetype || "";
    const map = {
        "image/jpeg": "jpg",
        "image/jpg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
        "image/gif": "gif",
        "video/mp4": "mp4",
        "video/webm": "webm",
        "video/quicktime": "mov",
    };
    return map[mime] || "bin";
}

/**
 * POST /api/v1/feed/upload — multipart → temp disk → **stream** to feed R2 (multipart upload, low peak RAM).
 * Binary media is stored raw on R2; only the JSON envelope in Mongo is gzip-compressed (`compressedMetadata`).
 */
export const uploadPost = async (req, res) => {
    const tmpPath = req.file?.path;
    let webpTmpPath = null;
    try {
        const userId = req.user._id || req.user.id;
        const category =
            typeof req.body?.category === "string" ? req.body.category.trim().slice(0, 120) : "";
        let typeRaw = String(req.body?.type || "image").trim().toLowerCase();
        if (!FEED_UPLOAD_TYPES.has(typeRaw)) typeRaw = "image";

        let metadata = {};
        if (typeof req.body?.metadata === "string" && req.body.metadata.trim()) {
            try {
                metadata = JSON.parse(req.body.metadata);
            } catch {
                return res.status(400).json({ success: false, message: "Invalid metadata JSON." });
            }
        }

        let r2Key = "";
        let content;

        if (typeRaw === "mcq") {
            content = { kind: "feed_upload", category, type: typeRaw, payload: metadata };
        } else {
            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    message: 'Multipart field "media" is required for image/video posts.',
                });
            }
            const st = await fs.promises.stat(tmpPath);
            let uploadPath = tmpPath;
            let uploadMime = req.file.mimetype || "application/octet-stream";
            let ext = extensionFromUpload(req.file);

            // SCALE-FIX 2.2: Compress images to WebP (1080px wide, q82) before R2 upload — saves ~80% storage
            const isImageUpload = uploadMime.startsWith("image/");
            if (isImageUpload) {
                try {
                    webpTmpPath = path.join(os.tmpdir(), `aipc_webp_${Date.now()}_${Math.random().toString(36).slice(2)}.webp`);
                    await sharp(tmpPath)
                        .resize({ width: 1080, withoutEnlargement: true })
                        .webp({ quality: 82 })
                        .toFile(webpTmpPath);
                    uploadPath = webpTmpPath;
                    uploadMime = "image/webp";
                    ext = "webp";
                } catch (sharpErr) {
                    console.warn("[feed/upload] sharp WebP conversion failed, uploading original:", sharpErr?.message || sharpErr);
                    webpTmpPath = null;
                }
            }

            const stUpload = await fs.promises.stat(uploadPath);
            r2Key = await uploadRawFileStreamToFeedR2(uploadPath, uploadMime, ext);
            if (webpTmpPath) {
                await fs.promises.unlink(webpTmpPath).catch(() => {});
                webpTmpPath = null;
            }

            content = {
                kind: "feed_upload",
                category,
                type: typeRaw,
                mimetype: uploadMime,
                originalBytes: st.size,
                compressedMediaBytes: stUpload.size,
            };
        }

        const envelopeMeta = {
            ...metadata,
            r2Key,
            uploadedAt: new Date().toISOString(),
            storageEncoding: "identity",
        };

        const compressedMetadata = await compressData({ content, metadata: envelopeMeta });

        const doc = await FeedPost.create({
            userId,
            r2Url: r2Key,
            r2MediaKey: r2Key,
            category,
            type: typeRaw,
            compressedMetadata,
        });

        if (tmpPath) {
            await fs.promises.unlink(tmpPath).catch(() => {});
        }
        if (webpTmpPath) {
            await fs.promises.unlink(webpTmpPath).catch(() => {});
        }

        const publicMediaUrl = r2Key ? publicUrlForKey(r2Key, R2_CONTEXT_FEED) : "";

        return res.status(201).json({
            success: true,
            postId: doc._id,
            r2Url: r2Key,
            mediaUrl: publicMediaUrl || undefined,
        });
    } catch (err) {
        console.error("[feed/upload]", err?.message || err);
        if (tmpPath) fs.unlink(tmpPath, () => {});
        if (webpTmpPath) fs.unlink(webpTmpPath, () => {});
        res.status(500).json({ success: false, message: err?.message || "Upload failed." });
    }
};

const ALLOWED_ACTIONS = new Set([
    "view",
    "like",
    "comment",
    "share",
    "more",
    "mcq_correct",
    "mcq_wrong",
    "watchTime",
    "deep_learning",
]);

/**
 * Shared body: postId, action (or legacy actionType), watchTimeSeconds (or watchTime),
 * optional categoryTag, difficulty (or difficultyLevel).
 */
async function persistUserBehavior(userId, body) {
    const {
        postId,
        action: actionRaw,
        actionType,
        watchTime,
        watchTimeSeconds,
        categoryTag,
        difficulty: diffRaw,
        difficultyLevel,
    } = body || {};

    const action = String(actionRaw || actionType || "").trim();
    if (!postId || !action) {
        return { error: { status: 400, message: "postId and action required." } };
    }

    if (!ALLOWED_ACTIONS.has(action)) {
        return { error: { status: 400, message: "Invalid action." } };
    }

    const pid = toObjectId(postId);
    if (!pid) {
        return { error: { status: 400, message: "Invalid postId." } };
    }

    const post = await Post.findById(pid).select("categoryTag difficultyLevel targetExams bankMeta").lean();

    const wt = Number(watchTimeSeconds ?? watchTime) || 0;
    const diff = Number(diffRaw ?? difficultyLevel);
    const safeDiff = Number.isFinite(diff) && diff >= 1 && diff <= 5 ? diff : undefined;

    const tag =
        (categoryTag && String(categoryTag).trim()) || postCategoryTag(post || {});

    const watchCapped = Math.max(0, Math.min(wt, 3600));
    await UserBehavior.create({
        userId,
        postId: pid,
        action,
        actionType: action,
        watchTimeSeconds: watchCapped,
        categoryTag: tag,
        difficulty: safeDiff ?? post?.difficultyLevel ?? 3,
        difficultyLevel: safeDiff ?? post?.difficultyLevel ?? 3,
    });

    try {
        await syncMatrixFromInteraction(userId, {
            action,
            actionType: action,
            categoryTag: tag,
            watchTimeSeconds: watchCapped,
        });
    } catch (mErr) {
        console.error("[feed] UserProfileMatrix sync failed:", mErr?.message || mErr);
    }

    if (action === "deep_learning") {
        recordDeepLearningEngagement({ userId: String(userId), subjectKey: tag }).catch(() => {});
    }

    awardFeedXp(userId, action).catch(() => {});

    return { ok: true };
}

/**
 * POST /api/v1/analytics/track (and /api/analytics/track)
 */
export const trackUserAction = async (req, res) => {
    try {
        if (feedDB.readyState !== 1) {
            return res.status(503).json({
                success: false,
                message: "Feed analytics database unavailable.",
            });
        }

        const userId = req.user._id || req.user.id;
        const result = await persistUserBehavior(userId, req.body);

        if (result.error) {
            return res.status(result.error.status).json({
                success: false,
                message: result.error.message,
            });
        }

        res.json({ success: true });
    } catch (err) {
        console.error("[analytics/track]", err?.message || err);
        res.status(500).json({ success: false, message: "Track failed." });
    }
};

/**
 * POST /api/v1/feed/log-action (and /api/feed/log-action)
 */
export const logFeedAction = async (req, res) => {
    try {
        if (feedDB.readyState !== 1) {
            return res.status(503).json({
                success: false,
                message: "Feed analytics database unavailable.",
            });
        }

        const userId = req.user._id || req.user.id;
        const result = await persistUserBehavior(userId, req.body);

        if (result.error) {
            return res.status(result.error.status).json({
                success: false,
                message: result.error.message,
            });
        }

        res.json({ success: true });
    } catch (err) {
        console.error("[feed/log-action]", err?.message || err);
        res.status(500).json({ success: false, message: "Log failed." });
    }
};
