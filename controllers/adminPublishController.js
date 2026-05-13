/**
 * One-click creator publish: HLS reel (MP4) and/or MCQ with gzip explanation → Post + FeedPost + Redis bump.
 */
import fs from "fs";
import { randomUUID } from "crypto";
import Post from "../models/Post.js";
import FeedPost from "../models/FeedPost.js";
import User from "../models/userModel.js";
import { transcodeMp4ToHlsAndUpload } from "../services/videoService.js";
import { compressData } from "../utils/compressor.js";
import { clearSmartFeedLruCache } from "../services/cacheService.js";
import { getRedisClient, REDIS_CONFIG } from "../config/redis.js";
import { expandPostMcqForClient } from "../services/feedPostExpansion.js";
import { populateMainUser } from "../utils/crossDbPopulate.js";

const FEED_BUMP_KEY = `${REDIS_CONFIG.PREFIXES.SYSTEM}feed:last_publish`;

function parseJsonArray(raw, maxLen = 12) {
    if (raw == null || raw === "") return [];
    if (Array.isArray(raw)) {
        return raw.map((s) => String(s || "").trim()).filter(Boolean).slice(0, maxLen);
    }
    if (typeof raw === "string") {
        try {
            const v = JSON.parse(raw);
            return Array.isArray(v)
                ? v.map((s) => String(s || "").trim()).filter(Boolean).slice(0, maxLen)
                : [];
        } catch {
            return [];
        }
    }
    return [];
}

async function bumpFeedCacheAndRedis(postDoc, kind) {
    clearSmartFeedLruCache();
    try {
        const redis = getRedisClient("high_frequency");
        const payload = JSON.stringify({
            postId: String(postDoc._id),
            kind,
            at: new Date().toISOString(),
        });
        await redis.set(FEED_BUMP_KEY, payload, "EX", REDIS_CONFIG.TTL.MEDIUM);
    } catch (e) {
        console.warn("[admin/publish] Redis bump failed:", e?.message || e);
    }
}

/**
 * POST /api/v1/admin/publish — multipart optional `media` (MP4), body: kind, category, caption, mcq fields.
 */
export async function publishCreatorContent(req, res) {
    const tmpPath = req.file?.path;
    const userId = req.user._id || req.user.id;

    try {
        const kind = String(req.body?.kind || "").trim().toLowerCase();
        if (kind !== "video" && kind !== "mcq") {
            return res.status(400).json({ success: false, message: 'kind must be "video" or "mcq".' });
        }

        const category = typeof req.body?.category === "string" ? req.body.category.trim().slice(0, 120) : "";
        const caption =
            typeof req.body?.caption === "string"
                ? req.body.caption.trim().slice(0, 1000)
                : typeof req.body?.text === "string"
                  ? req.body.text.trim().slice(0, 1000)
                  : "";
        const targetExams = parseJsonArray(req.body?.targetExams, 8);

        const author = await User.findById(userId).select("name photoUrl userId role targetExams").lean();
        if (!author) {
            return res.status(401).json({ success: false, message: "Author not found." });
        }

        if (kind === "video") {
            if (!req.file) {
                return res.status(400).json({ success: false, message: 'Multipart field "media" (MP4) is required for video publish.' });
            }
            const mime = req.file.mimetype || "";
            if (!mime.includes("mp4") && !mime.includes("video")) {
                return res.status(400).json({ success: false, message: "Only MP4/video uploads are supported for this endpoint." });
            }

            const hlsFolderId = randomUUID().replace(/-/g, "");
            let hlsPayload;
            try {
                hlsPayload = await transcodeMp4ToHlsAndUpload(tmpPath, hlsFolderId);
            } catch (hlsErr) {
                console.error("[admin/publish] HLS failed:", hlsErr?.message || hlsErr);
                return res.status(500).json({
                    success: false,
                    message: hlsErr?.message || "HLS transcode failed.",
                });
            }

            const post = await Post.create({
                author: userId,
                text: caption,
                type: "reel",
                categoryTag: category,
                targetExams: targetExams.length ? targetExams : author.targetExams || [],
                visibility: "public",
                hlsMasterUrl: hlsPayload.hlsMasterUrl,
                videoUrl: hlsPayload.hlsMasterUrl,
                r2MediaUrl: "",
                engagementScore: 120,
            });

            try {
                await FeedPost.createCompressed({
                    userId,
                    postId: post._id,
                    content: {
                        kind: "admin_reel",
                        caption,
                        hlsMasterUrl: hlsPayload.hlsMasterUrl,
                        durationSec: hlsPayload.durationSec,
                    },
                    metadata: {
                        hlsVideoId: hlsFolderId,
                        hlsMasterUrl: hlsPayload.hlsMasterUrl,
                        videoDurationSec: hlsPayload.durationSec,
                        firstFrameBlurB64: hlsPayload.firstFrameBlurB64 || "",
                        uploadedAt: new Date().toISOString(),
                    },
                    r2Url: `stories/hls/${hlsFolderId}/index.m3u8`,
                    category,
                    type: "video",
                });
            } catch (fpErr) {
                console.warn("[admin/publish] FeedPost sidecar skipped:", fpErr?.message || fpErr);
            }

            await bumpFeedCacheAndRedis(post, "video");

            const populated = await Post.findById(post._id)
                .populate(populateMainUser("author", "name photoUrl userId role targetExams bio"))
                .lean();

            if (tmpPath) fs.unlink(tmpPath, () => {});

            return res.status(201).json({
                success: true,
                data: populated,
            });
        }

        /* MCQ */
        const question =
            typeof req.body?.question === "string" ? req.body.question.trim().slice(0, 2000) : "";
        if (!question) {
            if (tmpPath) fs.unlink(tmpPath, () => {});
            return res.status(400).json({ success: false, message: "question is required for MCQ publish." });
        }

        let options = parseJsonArray(req.body?.options, 4);
        if (options.length < 4 && typeof req.body?.options === "string") {
            try {
                const o = JSON.parse(req.body.options);
                if (Array.isArray(o)) options = o.map((s) => String(s || "").trim()).filter(Boolean).slice(0, 4);
            } catch {
                /* ignore */
            }
        }
        while (options.length < 4) {
            options.push(`Option ${String.fromCharCode(65 + options.length)}`);
        }
        options = options.slice(0, 4);

        const correctIndex = Math.min(3, Math.max(0, parseInt(String(req.body?.correctIndex ?? "0"), 10) || 0));
        const explanationRaw =
            typeof req.body?.explanationMarkdown === "string"
                ? req.body.explanationMarkdown
                : typeof req.body?.explanation === "string"
                  ? req.body.explanation
                  : "";
        const explanationTrim = explanationRaw.trim().slice(0, 24_000);

        let explanationGzip;
        if (explanationTrim) {
            explanationGzip = await compressData(Buffer.from(explanationTrim, "utf8"));
        }

        const post = await Post.create({
            author: userId,
            text: caption,
            type: "mcq",
            categoryTag: category,
            targetExams: targetExams.length ? targetExams : author.targetExams || [],
            visibility: "public",
            mcq: {
                question,
                options,
                correctIndex,
                correctKey: ["A", "B", "C", "D"][correctIndex] || "A",
                votes: [0, 0, 0, 0],
                ...(explanationGzip ? { explanationGzip } : {}),
            },
            engagementScore: 100,
        });

        try {
            await FeedPost.createCompressed({
                userId,
                postId: post._id,
                content: {
                    kind: "admin_mcq",
                    question,
                    options,
                    correctIndex,
                },
                metadata: {
                    hasExplanation: Boolean(explanationTrim),
                    uploadedAt: new Date().toISOString(),
                },
                category,
                type: "mcq",
            });
        } catch (fpErr) {
            console.warn("[admin/publish] FeedPost MCQ sidecar skipped:", fpErr?.message || fpErr);
        }

        await bumpFeedCacheAndRedis(post, "mcq");

        const populated = await Post.findById(post._id)
            .populate(populateMainUser("author", "name photoUrl userId role targetExams bio"))
            .lean();

        if (tmpPath) fs.unlink(tmpPath, () => {});

        return res.status(201).json({
            success: true,
            data: await expandPostMcqForClient(populated),
        });
    } catch (err) {
        console.error("[admin/publish]", err?.message || err);
        if (tmpPath) fs.unlink(tmpPath, () => {});
        res.status(500).json({ success: false, message: err?.message || "Publish failed." });
    }
}
