import fs from "fs";
import { promises as fsp } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import Story from "../models/Story.js";
import { assertUploadSizeByDetectedMime, cleanupTempFile } from "../services/uploadService.js";
import StoryView from "../models/StoryView.js";
import FeedPost from "../models/FeedPost.js";
import { createMirrorPostFromFeedPost } from "../services/profilePostMirror.js";
import { decompressFeedPayload } from "../services/feedPostCodec.js";
import { uploadStreamToR2, R2_CONTEXT_FEED, publicUrlForKey, purgeStoryMediaFromR2 } from "../services/r2Storage.js";
import { populateMainUser } from "../utils/crossDbPopulate.js";
import { transcodeMp4ToHlsAndUpload, trimMp4ToTempFile, probeDurationSec } from "../services/videoService.js";
import { extractMp4FromZipUpload, safeUnlink } from "../services/zipVideoExtract.js";
import { setHlsStoryCache, mgetHlsStoryCache, delHlsStoryCache } from "../services/redisService.js";
import { getCachedBlockedUsers } from "../services/blockCacheService.js";
import { isDeletedAccount } from "../utils/activeUser.js";
import {
    addStoryComment,
    getStoryComments,
    notifyFollowersNewStory,
    recordStoryView,
    toggleStoryLike,
    viewedStoryIdSet,
} from "../services/storyEngagement.js";
import mongoose from "mongoose";
import Post from "../models/Post.js";

const MAX_DURATION_HOURS = 24 * 7; // 7 days cap (adjust if product needs more)
const MAX_STORY_VIDEO_SEC = 60;

/** `"false"` skips server ffmpeg HLS; client should ship ready-to-play assets (e.g. zip) or accept progressive MP4 only. */
const STORY_SERVER_HLS = process.env.STORY_SERVER_HLS_TRANSCODE !== "false";
/** `"false"` skips server-side trim; client must send the final clip only. */
const STORY_SERVER_TRIM = process.env.STORY_SERVER_TRIM !== "false";

function mediaTypeFromMime(mime) {
    const m = mime || "";
    if (m.startsWith("image/")) return "image";
    if (m.startsWith("video/")) return "video";
    if (String(m).toLowerCase() === "application/zip") return "video";
    return null;
}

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
        "application/zip": "zip",
    };
    return map[mime] || "bin";
}

/** Matches `trim:startMs-endMs` from mobile reel composer (absolute ms on source timeline). */
function parseClientTrimRange(text) {
    const m = String(text).match(/trim:(\d+)-(\d+)/);
    if (!m) return null;
    const startMs = Number(m[1]);
    const endMs = Number(m[2]);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs + 80) {
        return null;
    }
    return { startMs, endMs };
}

function stripClientTrimToken(text) {
    return String(text).replace(/\s*trim:\d+-\d+/g, "").trim();
}

function parseDurationHours(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    const rounded = Math.floor(n);
    if (rounded > MAX_DURATION_HOURS) return null;
    return rounded;
}

/**
 * POST /upload — multipart: field `media`, body: durationInHours, optional text
 */
export async function uploadStory(req, res) {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'Field "media" is required' });
        }

        const durationInHours = parseDurationHours(req.body?.durationInHours);
        if (durationInHours == null) {
            return res.status(400).json({
                success: false,
                message: `durationInHours must be a positive number up to ${MAX_DURATION_HOURS} hours`,
            });
        }

        const mediaType = mediaTypeFromMime(req.file.detectedMime || req.file.mimetype);
        if (!mediaType) {
            cleanupTempFile(req.file.path);
            return res.status(400).json({ success: false, message: "Only image or video uploads are allowed" });
        }

        const st = await fsp.stat(req.file.path);
        const sizeCheck = assertUploadSizeByDetectedMime(
            req.file.detectedMime || req.file.mimetype,
            st.size,
        );
        if (!sizeCheck.ok) {
            cleanupTempFile(req.file.path);
            return res.status(sizeCheck.status).json({ success: false, message: sizeCheck.message });
        }

        const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
        const extension = extensionFromUpload(req.file);
        const clientUploadedZip =
            extension === "zip" ||
            String(req.file.mimetype || "").toLowerCase() === "application/zip";

        let filePath = req.file.path;
        let displayText = text;
        let uploadExtension = extension;
        let uploadMime = req.file.mimetype;

        if (mediaType === "video" && clientUploadedZip) {
            try {
                const extractedPath = await extractMp4FromZipUpload(filePath);
                safeUnlink(filePath);
                filePath = extractedPath;
                uploadExtension = "mp4";
                uploadMime = "video/mp4";
            } catch (zipErr) {
                cleanupTempFile(req.file.path);
                return res.status(400).json({
                    success: false,
                    message: zipErr?.message || "ZIP upload must contain an MP4 video",
                });
            }
        }

        if (mediaType === "video") {
            try {
                const clipSec = await probeDurationSec(filePath);
                if (clipSec > MAX_STORY_VIDEO_SEC + 0.5) {
                    safeUnlink(filePath);
                    return res.status(400).json({
                        success: false,
                        message: `Video must be ${MAX_STORY_VIDEO_SEC} seconds or less (360p status upload)`,
                    });
                }
            } catch (durErr) {
                console.warn("[stories/upload] duration probe failed:", durErr?.message || durErr);
            }
        }

        if (STORY_SERVER_TRIM && mediaType === "video") {
            const trim = parseClientTrimRange(displayText);
            if (trim) {
                try {
                    const trimmedPath = await trimMp4ToTempFile(filePath, trim.startMs, trim.endMs);
                    safeUnlink(filePath);
                    filePath = trimmedPath;
                    displayText = stripClientTrimToken(displayText);
                } catch (trimErr) {
                    console.warn(
                        "[stories/upload] Client trim failed, using full clip:",
                        trimErr?.message || trimErr
                    );
                }
            }
        }

        let mediaFilename;
        let hlsPayload = null;
        let hlsFolderId = null;

        if (STORY_SERVER_HLS && mediaType === "video") {
            hlsFolderId = randomUUID().replace(/-/g, "");
            try {
                hlsPayload = await transcodeMp4ToHlsAndUpload(filePath, hlsFolderId);
            } catch (hlsErr) {
                console.warn("[stories/upload] HLS transcode/upload failed:", hlsErr?.message || hlsErr);
                hlsPayload = null;
                hlsFolderId = null;
            }
        }

        try {
            const readStream = fs.createReadStream(filePath);
            mediaFilename = await uploadStreamToR2(readStream, uploadMime, uploadExtension, {
                context: R2_CONTEXT_FEED,
            });
        } finally {
            safeUnlink(filePath);
        }
        const expiresAt = new Date(Date.now() + durationInHours * 60 * 60 * 1000);

        const publicUrl = publicUrlForKey(mediaFilename, R2_CONTEXT_FEED);

        const story = await Story.create({
            userId: req.user._id,
            mediaFilename,
            mediaType,
            text: displayText,
            expiresAt,
            ...(hlsPayload && hlsFolderId
                ? {
                      hlsVideoId: hlsFolderId,
                      hlsMasterUrl: hlsPayload.hlsMasterUrl,
                      videoDurationSec: hlsPayload.durationSec,
                      firstFrameBlurB64: hlsPayload.firstFrameBlurB64 || null,
                  }
                : {}),
        });

        if (hlsPayload && hlsFolderId) {
            try {
                await setHlsStoryCache(story._id, {
                    hlsMasterUrl: hlsPayload.hlsMasterUrl,
                    durationSec: hlsPayload.durationSec,
                    firstFrameBlurB64: hlsPayload.firstFrameBlurB64 || "",
                    hlsVideoId: hlsFolderId,
                });
            } catch (redisErr) {
                console.warn("[stories/upload] HLS Redis cache failed:", redisErr?.message || redisErr);
            }
        }

        try {
            const feedDoc = await FeedPost.createCompressed({
                userId: req.user._id,
                storyId: story._id,
                content: {
                    kind: "story",
                    text: displayText,
                    mediaType,
                },
                metadata: {
                    r2Key: mediaFilename,
                    durationInHours,
                    uploadedAt: new Date().toISOString(),
                    clientCompression: "react-native-compressor_hevc_or_fallback",
                    ...(clientUploadedZip ? { extractedFromZip: true } : {}),
                    ...(hlsPayload && hlsFolderId
                        ? {
                              hlsMasterUrl: hlsPayload.hlsMasterUrl,
                              videoDurationSec: hlsPayload.durationSec,
                              firstFrameBlurB64: hlsPayload.firstFrameBlurB64 || "",
                              hlsVideoId: hlsFolderId,
                          }
                        : {}),
                },
                r2Url: mediaFilename,
                type: mediaType === "image" ? "image" : "video",
            });
            let mirroredPostId = null;
            try {
                const mirrored = await createMirrorPostFromFeedPost(feedDoc.toObject(), {
                    incrementCount: true,
                });
                mirroredPostId = mirrored?._id || null;
            } catch (mirrorErr) {
                console.warn("[stories/upload] profile mirror failed:", mirrorErr?.message || mirrorErr);
            }

            const refreshedFp = await FeedPost.findOne({ storyId: story._id })
                .select("postId")
                .lean();
            const postIdForPush = refreshedFp?.postId || mirroredPostId;
            if (postIdForPush) {
                void notifyFollowersNewStory(req.user._id, story, postIdForPush);
            }
        } catch (fpErr) {
            console.warn("[stories/upload] FeedPost sidecar skipped:", fpErr?.message || fpErr);
        }

        const populated = await Story.findById(story._id)
            .populate(populateMainUser("userId", "name photoUrl accountDeletedAt"))
            .lean();

        const u = populated.userId;
        return res.status(201).json({
            success: true,
            mediaUrl: publicUrl,
            story: {
                _id: populated._id,
                mediaUrl: publicUrl,
                mediaFilename: populated.mediaFilename,
                mediaType: populated.mediaType,
                text: populated.text,
                createdAt: populated.createdAt,
                expiresAt: populated.expiresAt,
                ...(populated.hlsMasterUrl
                    ? {
                          hlsMasterUrl: populated.hlsMasterUrl,
                          videoDurationSec: populated.videoDurationSec,
                          firstFrameBlurB64: populated.firstFrameBlurB64 || undefined,
                          firstFrameBlurhash: populated.firstFrameBlurB64 || undefined,
                          hlsVideoId: populated.hlsVideoId,
                      }
                    : {}),
                user: u
                    ? {
                          id: u._id?.toString(),
                          name: u.name,
                          avatar: u.photoUrl,
                      }
                    : null,
            },
        });
    } catch (e) {
        console.error("[stories/upload]", e?.message || e);
        return res.status(500).json({
            success: false,
            message: e?.message || "Failed to create story",
        });
    }
}

/**
 * GET /feed — non-expired stories only
 */
export async function getStoryFeed(req, res) {
    try {
        const now = new Date();

        // SCALE-FIX 1.3: Block bypass prevention — filter out stories from blocked authors
        const storyFilter = { expiresAt: { $gt: now } };
        if (req.user) {
            const userId = req.user._id || req.user.id;
            const blockedStrs = await getCachedBlockedUsers(userId);
            if (blockedStrs.length > 0) {
                const blockedObjIds = blockedStrs
                    .map((id) => { try { return new mongoose.Types.ObjectId(id); } catch { return null; } })
                    .filter(Boolean);
                storyFilter.userId = { $nin: blockedObjIds };
            }
        }

        // Hard limit of 50 stories to prevent OOM on the 1 GB VPS.
        const rows = await Story.find(storyFilter)
            .sort({ createdAt: -1 })
            .limit(50)
            .populate(populateMainUser("userId", "name photoUrl accountDeletedAt"))
            .lean();

        const storyIds = rows.map((r) => r._id);
        const videoIds = rows.filter((r) => r.mediaType === "video").map((r) => r._id);
        const redisPlayback = await mgetHlsStoryCache(videoIds);

        const sidecars =
            storyIds.length > 0
                ? await FeedPost.find({ storyId: { $in: storyIds } })
                      .select(
                          "storyId postId likeCount commentCount viewCount compressedMetadata compressedData",
                      )
                      .lean()
                : [];
        const sideByStory = new Map(sidecars.map((d) => [String(d.storyId), d]));

        const postIds = sidecars.map((s) => s.postId).filter(Boolean);
        const postsById = new Map();
        if (postIds.length > 0) {
            const posts = await Post.find({ _id: { $in: postIds }, isDeleted: { $ne: true } })
                .select("likes likeCount commentCount")
                .lean();
            for (const p of posts) postsById.set(String(p._id), p);
        }

        const viewerId = req.user?._id || req.user?.id;
        const serverViewed =
            viewerId && storyIds.length
                ? await viewedStoryIdSet(storyIds, String(viewerId))
                : new Set();

        const decompressedByStory = new Map();
        await Promise.all(
            sidecars.map(async (d) => {
                const buf = d.compressedMetadata ?? d.compressedData;
                if (buf) {
                    const envelope = await decompressFeedPayload(buf);
                    if (envelope) decompressedByStory.set(String(d.storyId), envelope);
                }
            })
        );

        const stories = rows.filter((s) => !isDeletedAccount(s.userId)).map((s) => {
            const u = s.userId;
            const mediaUrl = publicUrlForKey(s.mediaFilename, R2_CONTEXT_FEED);
            const feedEnvelope = decompressedByStory.get(String(s._id)) || null;
            const side = sideByStory.get(String(s._id)) || null;
            const postDoc = side?.postId ? postsById.get(String(side.postId)) : null;
            const likedByMe =
                viewerId && postDoc?.likes
                    ? postDoc.likes.some((id) => id.toString() === String(viewerId))
                    : false;

            const fromRedis = redisPlayback.get(String(s._id));
            const fromDoc =
                s.mediaType === "video" && s.hlsMasterUrl
                    ? {
                          hlsMasterUrl: s.hlsMasterUrl,
                          durationSec: s.videoDurationSec,
                          firstFrameBlurB64: s.firstFrameBlurB64 || "",
                          hlsVideoId: s.hlsVideoId,
                      }
                    : null;
            const playback = fromRedis || fromDoc;

            return {
                _id: s._id,
                mediaUrl,
                mediaFilename: s.mediaFilename,
                mediaType: s.mediaType,
                text: s.text,
                textCaption: s.text,
                createdAt: s.createdAt,
                expiresAt: s.expiresAt,
                ...(feedEnvelope ? { content: feedEnvelope.content, metadata: feedEnvelope.metadata } : {}),
                ...(playback
                    ? {
                          hlsMasterUrl: playback.hlsMasterUrl,
                          videoDurationSec: playback.durationSec,
                          firstFrameBlurB64: playback.firstFrameBlurB64 || undefined,
                          firstFrameBlurhash: playback.firstFrameBlurB64 || undefined,
                          hlsVideoId: playback.hlsVideoId,
                      }
                    : {}),
                feedPostId: side?._id ? String(side._id) : null,
                postId: side?.postId ? String(side.postId) : null,
                likeCount: postDoc?.likeCount ?? side?.likeCount ?? 0,
                commentCount: postDoc?.commentCount ?? side?.commentCount ?? 0,
                isLiked: likedByMe,
                viewedByMe: serverViewed.has(String(s._id)),
                user: u
                    ? {
                          id: u._id?.toString(),
                          name: u.name,
                          avatar: u.photoUrl,
                      }
                    : null,
            };
        });

        return res.json({ success: true, stories });
    } catch (e) {
        console.error("[stories/feed]", e?.message || e);
        return res.status(500).json({ success: false, message: "Failed to load stories" });
    }
}

/**
 * POST /:storyId/view — record view (unwatched → watched ordering).
 */
export async function markStoryViewed(req, res) {
    try {
        const storyId = req.params.storyId;
        if (!storyId || !/^[a-fA-F0-9]{24}$/.test(String(storyId))) {
            return res.status(400).json({ success: false, message: "Invalid story id." });
        }
        const userId = req.user._id || req.user.id;
        const resolved = await recordStoryView(storyId, userId);
        if (!resolved) {
            return res.status(404).json({ success: false, message: "Story not found." });
        }
        return res.json({ success: true, viewedByMe: true });
    } catch (e) {
        console.error("[stories/view]", e?.message || e);
        return res.status(500).json({ success: false, message: "Failed to record view." });
    }
}

/**
 * POST /:storyId/like — toggle like (mirrored Post + push to author).
 */
export async function likeStory(req, res) {
    try {
        const storyId = req.params.storyId;
        if (!storyId || !/^[a-fA-F0-9]{24}$/.test(String(storyId))) {
            return res.status(400).json({ success: false, message: "Invalid story id." });
        }
        const userId = req.user._id || req.user.id;
        const result = await toggleStoryLike(storyId, userId);
        if (result?.error) {
            return res.status(result.error.status).json({
                success: false,
                message: result.error.message,
            });
        }
        return res.json({
            success: true,
            liked: result.liked,
            likeCount: result.likeCount,
        });
    } catch (e) {
        console.error("[stories/like]", e?.message || e);
        return res.status(500).json({ success: false, message: "Could not update like." });
    }
}

/**
 * POST /:storyId/comments
 */
export async function commentOnStory(req, res) {
    try {
        const storyId = req.params.storyId;
        const { text } = req.body;
        if (!storyId || !/^[a-fA-F0-9]{24}$/.test(String(storyId))) {
            return res.status(400).json({ success: false, message: "Invalid story id." });
        }
        if (!text?.trim()) {
            return res.status(400).json({ success: false, message: "Comment text required." });
        }
        const userId = req.user._id || req.user.id;
        const result = await addStoryComment(storyId, userId, text);
        if (result?.error) {
            return res.status(result.error.status).json({
                success: false,
                message: result.error.message,
            });
        }
        return res.status(201).json({
            success: true,
            data: result.data,
            commentCount: result.commentCount,
        });
    } catch (e) {
        console.error("[stories/comment]", e?.message || e);
        return res.status(500).json({ success: false, message: "Could not add comment." });
    }
}

/**
 * GET /:storyId/comments?page=1
 */
export async function listStoryComments(req, res) {
    try {
        const storyId = req.params.storyId;
        if (!storyId || !/^[a-fA-F0-9]{24}$/.test(String(storyId))) {
            return res.status(400).json({ success: false, message: "Invalid story id." });
        }
        const page = parseInt(req.query.page, 10) || 1;
        const result = await getStoryComments(storyId, page);
        if (result?.error) {
            return res.status(result.error.status).json({
                success: false,
                message: result.error.message,
            });
        }
        return res.json({ success: true, data: result.data });
    } catch (e) {
        console.error("[stories/comments]", e?.message || e);
        return res.status(500).json({ success: false, message: "Failed to load comments." });
    }
}

/**
 * DELETE /:storyId — remove story, sidecar FeedPost rows, Redis HLS cache, and R2 source + HLS prefix.
 */
export async function deleteStory(req, res) {
    try {
        const storyId = req.params.storyId;
        if (!storyId || !/^[a-fA-F0-9]{24}$/.test(String(storyId))) {
            return res.status(400).json({ success: false, message: "Invalid story id." });
        }

        const story = await Story.findOne({ _id: storyId, userId: req.user._id });
        if (!story) {
            return res.status(404).json({ success: false, message: "Story not found." });
        }

        await purgeStoryMediaFromR2(story);
        await delHlsStoryCache(story._id);
        await FeedPost.deleteMany({ storyId: story._id });
        await StoryView.deleteMany({ storyId: story._id });
        await Story.findByIdAndDelete(story._id);

        return res.json({ success: true, message: "Story deleted." });
    } catch (e) {
        console.error("[stories/delete]", e?.message || e);
        return res.status(500).json({ success: false, message: e?.message || "Failed to delete story." });
    }
}
