import fs from "fs";
import path from "path";
import os from "os";
import { randomBytes } from "crypto";
import mongoose from "mongoose";
import sharp from "sharp";
import Post from "../models/Post.js";
import UserBehavior from "../models/UserBehavior.js";
import FeedPost from "../models/FeedPost.js";
import { feedDB } from "../config/db.js";
import { postCategoryTag } from "../services/RecommendationEngine.js";
import { getPersonalizedFeed } from "../services/feedService.js";
import { getTrendingFeed } from "../services/trendingFeedService.js";
import { syncMatrixFromInteraction } from "../services/userProfileMatrixService.js";
import { recordDeepLearningEngagement } from "../services/AILearningEngine.js";
import { getCachedFeed, setCachedFeed, clearSmartFeedLruCache } from "../services/cacheService.js";
import { awardFeedXp } from "../services/feedEngagementService.js";
import { compressData, decompressData } from "../utils/compressor.js";
import {
    uploadRawFileStreamToFeedR2,
    uploadRawFileAtKeyToFeedR2,
    isR2AccessDenied,
    R2_CONTEXT_FEED,
    R2_CONTEXT_DEFAULT,
    publicUrlForKey,
    getR2PublicBase,
} from "../services/r2Storage.js";
import { populateMainUser } from "../utils/crossDbPopulate.js";
import {
    mergeEngagementIntoFeedPostDocs,
    mergeViewBufferIntoPostDocs,
} from "../services/engagementService.js";
import { expandPostMcqForClient } from "../services/feedPostExpansion.js";
import { resolvePostR2Urls } from "../services/feedService.js";
import { createMirrorPostFromFeedPost } from "../services/profilePostMirror.js";
import { pushExamCountdownToTargetUsers } from "../services/examCountdownPushService.js";
import {
    getAuthorExamCountdownBlock,
    supersedeAuthorExamCountdowns,
    isExamCountdownActive,
    filterActiveExamCountdownRows,
} from "../services/examCountdownService.js";
import User from "../models/userModel.js";
import { publicUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import { getCachedBlockedUsers } from "../services/blockCacheService.js";
import { filterPostsFromDeletedAuthors, isDeletedAccount } from "../utils/activeUser.js";
import {
    verifyMagicBytes,
    materializeGzipPdfSafe,
} from "../utils/verifyMagicBytes.js";
import {
    assertUploadSizeByDetectedMime,
    cleanupTempFile,
} from "../services/uploadService.js";
import {
    FEED_DOC_MAX_BYTES,
} from "../constants/feedUploadLimits.js";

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

    if (type === "youtube") {
        const ym = row.youtubeMeta;
        return Boolean(ym?.videoId || ym?.playlistId);
    }

    const key = String(row.r2Url || row.r2MediaKey || "").trim();
    const mediaUrl = String(
        row.mediaUrl || row.r2MediaUrl || row.imageUrl || row.videoUrl || row.hlsMasterUrl || ""
    ).trim();
    const text = String(row.text || "").trim();
    const socialCardTypes = new Set([
        "post",
        "bank_share",
        "bank_repost",
        "result_share",
        "challenge",
        "challenge_activity",
        "video",
        "reel",
        "exam_countdown",
        "note_share",
        "youtube",
    ]);
    if (socialCardTypes.has(type) && (text || row.bankId || row.bankMeta || row.examCountdownMeta || row.noteMeta)) {
        if (type === "exam_countdown" && !isExamCountdownActive(row)) return false;
        return true;
    }
    if (["image", "post", "video", "reel"].includes(type) && (mediaUrl || key)) return true;
    return Boolean(key || mediaUrl);
}

/**
 * When FeedPost (smart pipeline) is empty, serve visible social Post docs so Trending still works.
 */
async function loadSocialPostsAsSmartFeed({ limit, cursorRaw, categoryRaw, blockedUserObjIds }) {
    const postFilter = { isDeleted: false, isHidden: false };
    if (blockedUserObjIds.length > 0) {
        postFilter.author = { $nin: blockedUserObjIds };
    }
    if (categoryRaw) {
        postFilter.categoryTag = categoryRaw;
    }
    if (cursorRaw) {
        const lastId = toObjectId(cursorRaw);
        if (!lastId) return [];
        postFilter._id = { $lt: lastId };
    }

    const rows = await Post.find(postFilter)
        .sort({ _id: -1 })
        .limit(limit)
        .select("-comments -reports")
        .populate(populateMainUser("author", "name photoUrl userId role bio targetExams accountDeletedAt"))
        .lean();

    const enriched = rows.map((post) => {
        const resolved = resolvePostR2Urls(post);
        const auth = resolved.author;
        if (auth && typeof auth === "object" && auth._id) {
            resolved.author = {
                ...auth,
                photoUrl: publicUserPhotoUrl(auth.photoUrl),
            };
        }
        const mediaUrl =
            resolved.r2MediaUrl || resolved.videoUrl || resolved.imageUrl || resolved.hlsMasterUrl || "";
        return expandPostMcqForClient({
            ...resolved,
            socialPostId: String(resolved._id),
            mediaUrl: mediaUrl || undefined,
            likeCount: resolved.likeCount || 0,
            commentCount: resolved.commentCount || 0,
            viewCount: resolved.viewCount ?? 0,
            _feedSource: "social_fallback",
        });
    });

    await mergeViewBufferIntoPostDocs(enriched);
    return filterActiveExamCountdownRows(filterForYouPosts(enriched));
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
    return filterPostsFromDeletedAuthors(posts.filter(isValidForYouPost));
}

/**
 * GET /api/v1/feed/foryou (and /api/feed/foryou)
 * Cursor pagination only: `?cursorId=<lastPostId>` (alias: `?cursor=`).
 */
export const getForYouFeed = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const cursorRaw = req.query.cursorId ?? req.query.cursor;
        const cursorId = cursorRaw ? String(cursorRaw).trim() : null;

        const result = await getPersonalizedFeed(userId, cursorId);

        res.json({
            success: true,
            data: filterForYouPosts(result.data),
            hasMore: result.hasMore,
            nextCursor: result.nextCursor || undefined,
            profileSummary: result.profileSummary,
        });
    } catch (err) {
        console.error("[feed/foryou]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not load personalized feed." });
    }
};

/**
 * GET /api/v1/feed/trending
 * Engagement-ranked feed with follower / 2-hop network boost.
 */
export const getTrendingFeedHandler = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const cursorId = req.query.cursor ? String(req.query.cursor).trim() : null;
        const tag =
            (req.query.tag != null ? String(req.query.tag).trim() : "") ||
            (req.query.category != null ? String(req.query.category).trim() : "") ||
            null;
        const limitRaw = parseInt(String(req.query.limit ?? "15"), 10);
        const limit = Math.min(50, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 15));

        const result = await getTrendingFeed(userId, { cursorId, limit, tag });

        res.json({
            success: true,
            data: filterForYouPosts(result.data),
            hasMore: result.hasMore,
            nextCursor: result.nextCursor || undefined,
            source: "trending",
        });
    } catch (err) {
        console.error("[feed/trending]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not load trending feed." });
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
    if (out._id) out.feedPostId = String(out._id);
    if (out.postId) {
        out.socialPostId = String(out.postId);
        out.profilePostId = String(out.postId);
    }
    const u = out.userId;
    if (isDeletedAccount(u)) {
        return null;
    }
    if (u && typeof u === "object" && u._id) {
        out.author = {
            _id: u._id,
            name: u.name || "Student",
            photoUrl: publicUserPhotoUrl(u.photoUrl),
            role: u.role || "student",
            bio: u.bio || "",
            targetExams: Array.isArray(u.targetExams) ? u.targetExams : [],
        };
    } else if (u) {
        out.author = { _id: u, name: "Student", role: "student" };
    } else {
        out.author = { _id: null, name: "Student", role: "student" };
    }
    const key = (out.r2Url || "").trim() || (out.r2MediaKey || "").trim();
    const meta = out.metadata && typeof out.metadata === "object" ? out.metadata : {};
    const content = out.content && typeof out.content === "object" ? out.content : {};
    const metaKey = String(meta.r2Key || content.r2Key || "").trim();
    const r2Ctx = meta.r2Context || content.r2Context || out.metadata?.r2Context || out.content?.r2Context;
    const basePublic = getR2PublicBase(r2Ctx === "default" ? R2_CONTEXT_DEFAULT : R2_CONTEXT_FEED);
    const mediaKey = key || metaKey;
    if (mediaKey) {
        const url = basePublic
            ? `${basePublic}/${mediaKey.replace(/^\//, "")}`
            : publicUrlForKey(mediaKey, r2Ctx === "default" ? R2_CONTEXT_DEFAULT : R2_CONTEXT_FEED);
        if (url) {
            out.mediaUrl = url;
            out.r2MediaUrl = url;
            out.imageUrl = out.imageUrl || url;
            if (!out.r2Url) out.r2Url = mediaKey;
        }
    }
    if (typeof meta.hlsMasterUrl === "string" && meta.hlsMasterUrl.trim()) {
        out.hlsMasterUrl = meta.hlsMasterUrl.trim();
    }
    if (typeof meta.videoUrl === "string" && meta.videoUrl.trim()) {
        out.videoUrl = meta.videoUrl.trim();
    }
    if (out.type === "mcq" && out.content?.payload && !out.mcq) {
        out.mcq = out.content.payload;
        out.type = "mcq";
    }
    if (typeof out.content?.caption === "string" && !out.text) {
        out.text = out.content.caption;
    }
    if (!out.text) {
        const cap = String(meta.caption || content.caption || content.text || "").trim();
        if (cap) out.text = cap;
    }
    const cardKind = String(
        out.feedCardType || meta.kind || (content.kind === "exam_countdown" ? "exam_countdown" : "") || "",
    ).toLowerCase();
    if (cardKind === "exam_countdown") {
        out.type = "exam_countdown";
        const examName = String(meta.examName || content.examName || "").trim();
        const examDate = meta.examDate || content.examDate || null;
        out.examCountdownMeta = {
            examName,
            examDate,
            prizeText: String(meta.prizeText || content.prizeText || "").trim(),
            attachmentKind: String(meta.attachmentKind || content.attachmentKind || "none").toLowerCase(),
            documentUrl: meta.documentUrl || null,
        };
        if (examName) out.targetExams = [examName];
        if (examDate) out.expiresAt = examDate;
        if (!out.text) out.text = meta.caption || (examName ? `${examName} exam alert` : "Exam alert");
        if (!isExamCountdownActive(out)) return null;
    }
    if (out.type === "exam_countdown" && !isExamCountdownActive(out)) return null;
    return out;
}

const SMART_FEED_SOCIAL_TYPES = new Set([
    "note_share",
    "exam_countdown",
    "bank_share",
    "bank_repost",
    "mcq",
    "image",
    "video",
    "reel",
    "post",
    "youtube",
]);

/** Blend main-DB social cards (notes, exam alerts, MCQs) into Trending head page. */
async function mergeSocialPostsIntoSmartFeed(data, { limit, blockedUserObjIds, categoryRaw }) {
    if (!Array.isArray(data)) return data;
    const social = await loadSocialPostsAsSmartFeed({
        limit: Math.max(limit, 15),
        cursorRaw: "",
        categoryRaw,
        blockedUserObjIds,
    });
    const seen = new Set(data.map((r) => String(r._id)));
    const extras = social.filter(
        (p) => SMART_FEED_SOCIAL_TYPES.has(p.type) && p._id && !seen.has(String(p._id)) && isExamCountdownActive(p),
    );
    if (!extras.length) return data;
    const merged = [...data, ...extras];
    merged.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    return merged.slice(0, limit);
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
            if (cached !== undefined && cached.length > 0) {
                // Deduplicate by _id (prevents repeat rows on back-to-back refreshes)
                const seenIds = new Set();
                const dedupedCached = cached.filter((row) => {
                    const id = row?._id ? String(row._id) : null;
                    if (!id || seenIds.has(id)) return false;
                    seenIds.add(id);
                    return true;
                });
                let data = filterPostsFromDeletedAuthors(
                    filterValidFeedPostPayloads(dedupedCached.map((row) => ({ ...row })))
                );
                if (data.length > 0) {
                    await mergeEngagementIntoFeedPostDocs(data);
                    if (!cursorRaw) {
                        data = await mergeSocialPostsIntoSmartFeed(data, {
                            limit,
                            blockedUserObjIds,
                            categoryRaw,
                        });
                    }
                    const hasMore = data.length === limit;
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
                clearSmartFeedLruCache();
            }
        }

        const feedPostCount = await FeedPost.estimatedDocumentCount();
        if (feedPostCount === 0) {
            const data = await loadSocialPostsAsSmartFeed({
                limit,
                cursorRaw,
                categoryRaw,
                blockedUserObjIds,
            });
            const hasMore = data.length === limit;
            const nextCursor = hasMore && data.length ? String(data[data.length - 1]._id) : undefined;
            if (cacheKey && data.length > 0) {
                setCachedFeed(cacheKey, data);
            }
            return res.json({
                success: true,
                data,
                hasMore,
                limit,
                nextCursor,
                source: "social_fallback",
            });
        }

        const rows = await FeedPost.find(filter)
            .sort({ _id: -1 })
            .limit(limit)
            .select(
                "userId storyId postId category type feedCardType r2Url r2MediaKey compressedMetadata compressedData viewCount likeCount commentCount createdAt updatedAt expiresAt"
            )
            .populate(populateMainUser("userId", "name photoUrl userId role bio targetExams"))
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
            .map((row) => shapeSmartFeedRowForClient(row))
            .filter(Boolean);
        let data = filterPostsFromDeletedAuthors(
            filterValidFeedPostPayloads(base).map((row) => ({ ...row }))
        );
        let source = "db";

        if (data.length === 0) {
            data = await loadSocialPostsAsSmartFeed({
                limit,
                cursorRaw,
                categoryRaw,
                blockedUserObjIds,
            });
            source = "social_fallback";
        } else {
            await mergeEngagementIntoFeedPostDocs(data);
            if (!cursorRaw) {
                data = await mergeSocialPostsIntoSmartFeed(data, {
                    limit,
                    blockedUserObjIds,
                    categoryRaw,
                });
            }
        }

        // Always cache the already-filtered payload — never raw rows that may contain
        // deleted-user entries (they would be served from cache until TTL expires).
        if (cacheKey && data.length > 0) {
            setCachedFeed(cacheKey, data);
        }

        const hasMore = data.length === limit;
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
            source,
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

function uploadErrorMessage(err, fallback = "Upload failed.") {
    if (isR2AccessDenied(err)) {
        return "Media storage is temporarily unavailable. Please try again in a few minutes.";
    }
    return err?.message || fallback;
}

function isClientPreCompressed(req) {
    return String(req.headers["x-client-compressed"] || "").trim() === "1";
}

/** App sends gzip PDF — gunzip once and store raw PDF (no sharp / re-compress). */
async function materializeClientPdfUpload(tmpPath, req) {
    const uploadMime = String(req.file?.mimetype || "").toLowerCase();
    const isGzipPdf =
        isClientPreCompressed(req) &&
        (uploadMime === "application/gzip" || /\.pdf\.gz$/i.test(req.file?.originalname || ""));
    if (!isGzipPdf) {
        return {
            uploadPath: tmpPath,
            uploadMime: uploadMime || "application/octet-stream",
            ext: "pdf",
            cleanupPath: null,
        };
    }

    const gzipOk = await verifyMagicBytes(tmpPath, "application/gzip");
    if (!gzipOk) {
        throw new Error("Invalid gzip PDF upload.");
    }

    const originalMime = String(req.headers["x-original-mime"] || "application/pdf").toLowerCase();
    return materializeGzipPdfSafe(tmpPath, originalMime);
}

/**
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
        let r2Context = R2_CONTEXT_FEED;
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
            let uploadMime =
                req.file.detectedMime || req.file.mimetype || "application/octet-stream";
            let ext = extensionFromUpload(req.file);

            const sizeCheck = assertUploadSizeByDetectedMime(uploadMime, st.size);
            if (!sizeCheck.ok) {
                cleanupTempFile(tmpPath);
                return res.status(sizeCheck.status).json({ success: false, message: sizeCheck.message });
            }
            uploadMime = sizeCheck.detectedMime || uploadMime;

            const isImageUpload = uploadMime.startsWith("image/");
            if (isImageUpload && !isClientPreCompressed(req)) {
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
            const postSizeCheck = assertUploadSizeByDetectedMime(uploadMime, stUpload.size);
            if (!postSizeCheck.ok) {
                cleanupTempFile(uploadPath);
                if (tmpPath !== uploadPath) cleanupTempFile(tmpPath);
                return res.status(postSizeCheck.status).json({ success: false, message: postSizeCheck.message });
            }

            const uploaded = await uploadRawFileStreamToFeedR2(uploadPath, uploadMime, ext);
            r2Key = uploaded.key;
            r2Context = uploaded.context;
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
            r2Context,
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

        const caption =
            (typeof metadata?.caption === "string" && metadata.caption.trim()) || "";

        let profilePostId = doc._id;
        try {
            const mirror = await createMirrorPostFromFeedPost(
                {
                    ...doc.toObject(),
                    metadata: { ...metadata, caption, r2Key },
                    content,
                },
                { incrementCount: true }
            );
            profilePostId = mirror._id;
        } catch (mirrorErr) {
            console.warn("[feed/upload] profile mirror failed:", mirrorErr?.message || mirrorErr);
            await User.findByIdAndUpdate(userId, { $inc: { postCount: 1 } }).catch(() => {});
        }

        if (tmpPath) {
            await fs.promises.unlink(tmpPath).catch(() => {});
        }
        if (webpTmpPath) {
            await fs.promises.unlink(webpTmpPath).catch(() => {});
        }

        const publicMediaUrl = r2Key ? publicUrlForKey(r2Key, r2Context) : "";

        clearSmartFeedLruCache();
        return res.status(201).json({
            success: true,
            postId: profilePostId,
            feedPostId: doc._id,
            r2Url: r2Key,
            mediaUrl: publicMediaUrl || undefined,
        });
    } catch (err) {
        console.error("[feed/upload]", err?.message || err);
        if (tmpPath) fs.unlink(tmpPath, () => {});
        if (webpTmpPath) fs.unlink(webpTmpPath, () => {});
        res.status(500).json({ success: false, message: uploadErrorMessage(err) });
    }
};

const EXAM_COUNTDOWN_MAX_BYTES = FEED_DOC_MAX_BYTES;

function attachmentKindFromMime(mime) {
    const m = String(mime || "").toLowerCase();
    if (m === "application/pdf") return "pdf";
    if (m.includes("jpeg") || m.includes("jpg")) return "jpeg";
    if (m.includes("png")) return "png";
    if (m.includes("webp")) return "webp";
    return "none";
}

/**
 * POST /api/v1/feed/exam-countdown — JPEG/PDF up to 3MB → feed R2 + lean FeedPost + push targetExams cohort.
 */
export const uploadExamCountdown = async (req, res) => {
    const tmpPath = req.file?.path;
    let webpTmpPath = null;
    let pdfTmpPath = null;
    try {
        const userId = req.user._id || req.user.id;
        let body = {};
        if (typeof req.body?.metadata === "string" && req.body.metadata.trim()) {
            try {
                body = JSON.parse(req.body.metadata);
            } catch {
                return res.status(400).json({ success: false, message: "Invalid metadata JSON." });
            }
        } else if (req.body && typeof req.body === "object") {
            body = req.body;
        }

        const examName = String(body.examName || "").trim();
        const examDateRaw = body.examDate;
        const prizeText = String(body.prizeText || body.prize || "").trim().slice(0, 300);
        const caption = String(body.caption || body.text || "").trim().slice(0, 1000);

        if (!examName) {
            return res.status(400).json({ success: false, message: "examName is required." });
        }

        const block = await getAuthorExamCountdownBlock(userId);
        if (block) {
            return res.status(403).json({
                success: false,
                code: "EXAM_COUNTDOWN_UNDER_REVIEW",
                message:
                    "Your previous exam alert is under review for fake reports. You cannot post another until it is resolved.",
                blockedPostId: block.postId,
            });
        }

        const examDate = examDateRaw ? new Date(examDateRaw) : null;
        if (!examDate || Number.isNaN(examDate.getTime()) || examDate.getTime() <= Date.now()) {
            return res.status(400).json({ success: false, message: "examDate must be a future date/time." });
        }
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: 'Attach a JPEG or PDF (max 5 MB) in field "media".',
            });
        }

        const st = await fs.promises.stat(tmpPath);
        if (st.size > EXAM_COUNTDOWN_MAX_BYTES) {
            return res.status(413).json({ success: false, message: "File must be 5 MB or smaller." });
        }

        let uploadPath = tmpPath;
        let uploadMime =
            req.file.detectedMime || req.file.mimetype || "application/octet-stream";
        let ext = extensionFromUpload(req.file);
        let attachmentKind = attachmentKindFromMime(uploadMime);

        const isImageUpload = uploadMime.startsWith("image/");
        let isPdf = uploadMime === "application/pdf" || ext === "pdf";

        if (isClientPreCompressed(req) && (uploadMime === "application/gzip" || /\.pdf\.gz$/i.test(req.file.originalname || ""))) {
            try {
                const pdfMat = await materializeClientPdfUpload(tmpPath, req);
                uploadPath = pdfMat.uploadPath;
                uploadMime = pdfMat.uploadMime;
                ext = pdfMat.ext;
                attachmentKind = "pdf";
                isPdf = true;
                pdfTmpPath = pdfMat.cleanupPath;
            } catch (pdfErr) {
                cleanupTempFile(tmpPath);
                return res.status(400).json({
                    success: false,
                    message: pdfErr?.message || "Invalid PDF upload.",
                });
            }
        }

        if (!isImageUpload && !isPdf) {
            return res.status(400).json({ success: false, message: "Only JPEG, PNG, WebP, or PDF allowed." });
        }

        if (isImageUpload && !isClientPreCompressed(req)) {
            try {
                webpTmpPath = path.join(os.tmpdir(), `aipc_ec_${Date.now()}_${Math.random().toString(36).slice(2)}.webp`);
                await sharp(tmpPath)
                    .resize({ width: 1080, withoutEnlargement: true })
                    .webp({ quality: 80 })
                    .toFile(webpTmpPath);
                const stWebp = await fs.promises.stat(webpTmpPath);
                if (stWebp.size <= EXAM_COUNTDOWN_MAX_BYTES) {
                    uploadPath = webpTmpPath;
                    uploadMime = "image/webp";
                    ext = "webp";
                    attachmentKind = "webp";
                }
            } catch (sharpErr) {
                console.warn("[feed/exam-countdown] sharp failed:", sharpErr?.message || sharpErr);
            }
        }

        const uploaded = await uploadRawFileStreamToFeedR2(uploadPath, uploadMime, ext);
        const r2Key = uploaded.key;
        const r2Context = uploaded.context;
        if (webpTmpPath) {
            await fs.promises.unlink(webpTmpPath).catch(() => {});
            webpTmpPath = null;
        }

        const publicMediaUrl = r2Key ? publicUrlForKey(r2Key, r2Context) : "";
        const metadata = {
            kind: "exam_countdown",
            examName,
            examDate: examDate.toISOString(),
            prizeText,
            caption,
            attachmentKind,
            documentUrl: isPdf ? publicMediaUrl : null,
            r2Key,
            r2Context,
            uploadedAt: new Date().toISOString(),
        };

        const content = {
            kind: "exam_countdown",
            examName,
            examDate: examDate.toISOString(),
            prizeText,
            attachmentKind,
        };

        const compressedMetadata = await compressData({ content, metadata });

        const doc = await FeedPost.create({
            userId,
            r2Url: r2Key,
            r2MediaKey: r2Key,
            category: examName.slice(0, 120),
            type: isPdf ? "image" : "image",
            feedCardType: "exam_countdown",
            expiresAt: examDate,
            compressedMetadata,
        });

        let profilePostId = doc._id;
        let mirrorPost = null;
        try {
            mirrorPost = await createMirrorPostFromFeedPost(
                {
                    ...doc.toObject(),
                    feedCardType: "exam_countdown",
                    metadata: { ...metadata, caption, r2Key },
                    content,
                },
                { incrementCount: true },
            );
            profilePostId = mirrorPost._id;
        } catch (mirrorErr) {
            console.warn("[feed/exam-countdown] mirror failed:", mirrorErr?.message || mirrorErr);
            await User.findByIdAndUpdate(userId, { $inc: { postCount: 1 } }).catch(() => {});
        }

        await supersedeAuthorExamCountdowns(userId, profilePostId);

        if (tmpPath) await fs.promises.unlink(tmpPath).catch(() => {});
        if (pdfTmpPath) await fs.promises.unlink(pdfTmpPath).catch(() => {});

        const author = await User.findById(userId).select("name photoUrl").lean();
        const previewImageUrl = isPdf ? "" : publicMediaUrl;
        if (mirrorPost && author) {
            void pushExamCountdownToTargetUsers(author, mirrorPost, {
                examName,
                prizeText,
                previewImageUrl,
            }).catch((err) => {
                console.warn("[feed/exam-countdown] push:", err?.message || err);
            });
        }

        clearSmartFeedLruCache();
        return res.status(201).json({
            success: true,
            postId: profilePostId,
            feedPostId: doc._id,
            r2Url: r2Key,
            mediaUrl: publicMediaUrl || undefined,
            examName,
            examDate: examDate.toISOString(),
        });
    } catch (err) {
        console.error("[feed/exam-countdown]", err?.message || err);
        if (tmpPath) fs.unlink(tmpPath, () => {});
        if (webpTmpPath) fs.unlink(webpTmpPath, () => {});
        if (pdfTmpPath) fs.unlink(pdfTmpPath, () => {});
        res.status(500).json({ success: false, message: uploadErrorMessage(err) });
    }
};

/** GET /api/v1/feed/exam-countdown/status — can this user post a new alert? */
export const getExamCountdownAuthorStatus = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const block = await getAuthorExamCountdownBlock(userId);
        if (block) {
            return res.json({
                success: true,
                canPost: false,
                code: "EXAM_COUNTDOWN_UNDER_REVIEW",
                message:
                    "Your exam alert is under review. Resolve fake reports before posting again.",
                blockedPostId: block.postId,
                examName: block.examName,
            });
        }
        return res.json({ success: true, canPost: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err?.message || "Could not check status." });
    }
};

const SHARE_NOTES_MAX_BYTES = FEED_DOC_MAX_BYTES;

/**
 * POST /api/v1/feed/share-notes — PDF (≤3MB) or text note → feed post.
 */
export const uploadShareNotes = async (req, res) => {
    const tmpPath = req.file?.path;
    let pdfTmpPath = null;
    try {
        const userId = req.user._id || req.user.id;
        let body = {};
        if (typeof req.body?.metadata === "string" && req.body.metadata.trim()) {
            try {
                body = JSON.parse(req.body.metadata);
            } catch {
                return res.status(400).json({ success: false, message: "Invalid metadata JSON." });
            }
        } else if (req.body && typeof req.body === "object") {
            body = req.body;
        }

        const caption = String(body.caption || body.text || "").trim().slice(0, 1000);
        const textNote = String(body.textNote || body.noteText || "").trim().slice(0, 8000);
        const visibility = ["public", "followers", "private"].includes(body.visibility)
            ? body.visibility
            : "public";

        let attachmentKind = "text";
        let documentUrl = null;
        let previewText = textNote.slice(0, 500);

        if (req.file) {
            const st = await fs.promises.stat(tmpPath);
            if (st.size > SHARE_NOTES_MAX_BYTES) {
                return res.status(413).json({ success: false, message: "PDF must be 5 MB or smaller." });
            }
            let uploadMime = req.file.detectedMime || req.file.mimetype || "";
            const isClientGzipPdf =
                isClientPreCompressed(req) &&
                (uploadMime === "application/gzip" || /\.pdf\.gz$/i.test(req.file.originalname || ""));

            if (!isClientGzipPdf && uploadMime !== "application/pdf") {
                return res.status(400).json({ success: false, message: "Only PDF uploads are supported for notes." });
            }

            let pdfUploadPath = tmpPath;
            if (isClientGzipPdf) {
                try {
                    const pdfMat = await materializeClientPdfUpload(tmpPath, req);
                    pdfUploadPath = pdfMat.uploadPath;
                    uploadMime = pdfMat.uploadMime;
                    pdfTmpPath = pdfMat.cleanupPath;
                } catch (pdfErr) {
                    return res.status(400).json({
                        success: false,
                        message: pdfErr?.message || "Invalid PDF upload.",
                    });
                }
            } else {
                uploadMime = req.file.detectedMime || "application/pdf";
            }

            const ext = path.extname(req.file.originalname || "") || ".pdf";
            const noteKey = `notes/${userId}/${Date.now()}_${randomBytes(6).toString("hex")}${ext.replace(/\.gz$/i, "")}`;
            const uploaded = await uploadRawFileAtKeyToFeedR2(pdfUploadPath, noteKey, "application/pdf");
            documentUrl = uploaded.publicUrl;
            attachmentKind = "pdf";
            previewText = caption || "Study notes PDF";
        } else if (!textNote) {
            return res.status(400).json({
                success: false,
                message: "Add a text note or attach a PDF (max 5 MB).",
            });
        }

        const post = await Post.create({
            author: userId,
            type: "note_share",
            text: caption || previewText.slice(0, 500),
            visibility,
            noteMeta: {
                attachmentKind,
                documentUrl,
                pageCount: 0,
                previewText,
            },
        });

        await User.findByIdAndUpdate(userId, { $inc: { postCount: 1 } }).catch(() => {});

        if (tmpPath) await fs.promises.unlink(tmpPath).catch(() => {});
        if (pdfTmpPath) await fs.promises.unlink(pdfTmpPath).catch(() => {});

        const populated = await Post.findById(post._id)
            .populate(populateMainUser("author", "name photoUrl userId role"))
            .lean();

        clearSmartFeedLruCache();
        return res.status(201).json({
            success: true,
            postId: post._id,
            mediaUrl: documentUrl || undefined,
            data: { ...populated, isLiked: false },
        });
    } catch (err) {
        console.error("[feed/share-notes]", err?.message || err);
        if (tmpPath) fs.unlink(tmpPath, () => {});
        if (pdfTmpPath) fs.unlink(pdfTmpPath, () => {});
        res.status(500).json({ success: false, message: uploadErrorMessage(err) });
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
    "image_fullscreen",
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
