import fs from "fs";
import { promises as fsp } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import Story from "../models/Story.js";
import FeedPost from "../models/FeedPost.js";
import { decompressFeedPayload } from "../services/feedPostCodec.js";
import { uploadStreamToR2, R2_CONTEXT_FEED, publicUrlForKey, purgeStoryMediaFromR2 } from "../services/r2Storage.js";
import { populateMainUser } from "../utils/crossDbPopulate.js";
import { transcodeMp4ToHlsAndUpload, trimMp4ToTempFile } from "../services/videoService.js";
import { setHlsStoryCache, mgetHlsStoryCache, delHlsStoryCache } from "../services/redisService.js";
import { getCachedBlockedUsers } from "../services/blockCacheService.js";
import mongoose from "mongoose";

const MAX_DURATION_HOURS = 24 * 7; // 7 days cap (adjust if product needs more)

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
 * FLAW-01 FIX: Validate file magic bytes against its declared MIME type.
 * Prevents MIME-spoofed uploads from reaching ffmpeg and causing CPU exhaustion.
 * @param {string} filePath - absolute path to the uploaded temp file
 * @param {string} declaredMime - MIME type declared by multer / the client
 * @returns {Promise<boolean>} true if magic bytes match the declared MIME category
 */
async function validateFileMagicBytes(filePath, declaredMime) {
    const VIDEO_SIGNATURES = [
        { bytes: [0x00, 0x00, 0x00, null, 0x66, 0x74, 0x79, 0x70], mime: "video/" },  // mp4/mov ftyp box
        { bytes: [0x1a, 0x45, 0xdf, 0xa3], mime: "video/webm" },                        // WebM/MKV EBML
        { bytes: [0x52, 0x49, 0x46, 0x46], mime: "video/avi" },                         // AVI RIFF
    ];
    const IMAGE_SIGNATURES = [
        { bytes: [0xff, 0xd8, 0xff], mime: "image/jpeg" },
        { bytes: [0x89, 0x50, 0x4e, 0x47], mime: "image/png" },
        { bytes: [0x47, 0x49, 0x46], mime: "image/gif" },
        { bytes: [0x52, 0x49, 0x46, 0x46], mime: "image/webp" },
        { bytes: [0x50, 0x4b, 0x03, 0x04], mime: "application/zip" },
    ];

    let fd;
    try {
        fd = await fsp.open(filePath, "r");
        const buf = Buffer.alloc(16);
        await fd.read(buf, 0, 16, 0);
        await fd.close();

        const sigs = declaredMime.startsWith("image/") || declaredMime === "application/zip"
            ? IMAGE_SIGNATURES
            : VIDEO_SIGNATURES;

        for (const sig of sigs) {
            const match = sig.bytes.every((b, i) => b === null || buf[i] === b);
            if (match) return true;
        }
        return false;
    } catch {
        if (fd) { try { await fd.close(); } catch (_) {} }
        return false;
    }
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

        const mediaType = mediaTypeFromMime(req.file.mimetype);
        if (!mediaType) {
            return res.status(400).json({ success: false, message: "Only image or video uploads are allowed" });
        }

        /** FLAW-01 FIX: Reject files whose magic bytes do not match their declared MIME type. */
        const magicValid = await validateFileMagicBytes(req.file.path, req.file.mimetype);
        if (!magicValid) {
            fs.unlink(req.file.path, () => {});
            return res.status(400).json({ success: false, message: "File content does not match declared type. Upload rejected." });
        }

        const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
        const extension = extensionFromUpload(req.file);
        const isZipUpload =
            extension === "zip" ||
            String(req.file.mimetype || "").toLowerCase() === "application/zip";

        let filePath = req.file.path;
        let displayText = text;

        if (STORY_SERVER_TRIM && mediaType === "video" && !isZipUpload) {
            const trim = parseClientTrimRange(displayText);
            if (trim) {
                try {
                    const trimmedPath = await trimMp4ToTempFile(filePath, trim.startMs, trim.endMs);
                    fs.unlink(filePath, () => {});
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

        if (STORY_SERVER_HLS && mediaType === "video" && !isZipUpload) {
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
            const uploadMime = isZipUpload ? "application/zip" : req.file.mimetype;
            mediaFilename = await uploadStreamToR2(readStream, uploadMime, extension, {
                context: R2_CONTEXT_FEED,
            });
        } finally {
            fs.unlink(filePath, () => {});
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
            await FeedPost.createCompressed({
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
                    ...(isZipUpload ? { videoPackagedAsZip: true } : {}),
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
                type: mediaType,
            });
        } catch (fpErr) {
            console.warn("[stories/upload] FeedPost sidecar skipped:", fpErr?.message || fpErr);
        }

        const populated = await Story.findById(story._id)
            .populate(populateMainUser("userId", "name photoUrl"))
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
            .populate(populateMainUser("userId", "name photoUrl"))
            .lean();

        const videoIds = rows.filter((r) => r.mediaType === "video").map((r) => r._id);
        const redisPlayback = await mgetHlsStoryCache(videoIds);

        const idsNeedingSidecar = rows
            .filter((r) => r.mediaType !== "video" || !redisPlayback.has(String(r._id)))
            .map((r) => r._id);

        const sidecars =
            idsNeedingSidecar.length > 0
                ? await FeedPost.find({ storyId: { $in: idsNeedingSidecar } })
                      .select("storyId compressedMetadata compressedData")
                      .lean()
                : [];
        const sideByStory = new Map(sidecars.map((d) => [String(d.storyId), d]));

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

        const stories = rows.map((s) => {
            const u = s.userId;
            const mediaUrl = publicUrlForKey(s.mediaFilename, R2_CONTEXT_FEED);
            const feedEnvelope = decompressedByStory.get(String(s._id)) || null;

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
        await Story.findByIdAndDelete(story._id);

        return res.json({ success: true, message: "Story deleted." });
    } catch (e) {
        console.error("[stories/delete]", e?.message || e);
        return res.status(500).json({ success: false, message: e?.message || "Failed to delete story." });
    }
}
