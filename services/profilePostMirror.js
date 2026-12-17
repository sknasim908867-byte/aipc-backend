/**
 * Profile grid uses `Post` (main DB). Feed/reel uploads create `FeedPost` (feed DB).
 * Mirror orphaned FeedPosts into Post so profile + /post/:id work like Instagram.
 */
import FeedPost from "../models/FeedPost.js";
import Post from "../models/Post.js";
import User from "../models/userModel.js";
import { publicUrlForKey, R2_CONTEXT_FEED } from "./r2Storage.js";
import { compressFeedPayload, expandFeedPostIfCompressed } from "./feedPostCodec.js";
import { resolvePostR2Urls } from "./feedService.js";

/** Same media fields the mobile feed expects (`InstaEduPost`). */
export function enrichProfilePostDoc(post) {
    if (!post || typeof post !== "object") return post;
    const resolved = resolvePostR2Urls(post);
    let mediaUrl = String(
        resolved.r2MediaUrl ||
            resolved.videoUrl ||
            resolved.imageUrl ||
            resolved.hlsMasterUrl ||
            resolved.mediaUrl ||
            ""
    ).trim();
    if (!mediaUrl && String(resolved.type || "").toLowerCase() === "youtube") {
        const vid = resolved.youtubeMeta?.videoId;
        if (vid) mediaUrl = `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
    }
    return {
        ...resolved,
        mediaUrl: mediaUrl || undefined,
        likeCount: resolved.likeCount || 0,
        viewCount: resolved.viewCount ?? 0,
    };
}

/**
 * @param {Record<string, unknown>} feedDoc — lean FeedPost
 * @param {{ incrementCount?: boolean }} [opts]
 */
export async function createMirrorPostFromFeedPost(feedDoc, opts = {}) {
    const { incrementCount = false } = opts;
    const expanded = await expandFeedPostIfCompressed(feedDoc);
    const meta = expanded.metadata && typeof expanded.metadata === "object" ? expanded.metadata : {};
    const content = expanded.content && typeof expanded.content === "object" ? expanded.content : {};

    const caption =
        (typeof meta.caption === "string" && meta.caption.trim()) ||
        (typeof content.caption === "string" && content.caption.trim()) ||
        (typeof content.text === "string" && content.text.trim()) ||
        "";

    const key = String(expanded.r2Url || expanded.r2MediaKey || meta.r2Key || "").trim();
    const publicUrl = key ? publicUrlForKey(key, R2_CONTEXT_FEED) : "";
    const hls = typeof meta.hlsMasterUrl === "string" ? meta.hlsMasterUrl.trim() : "";
    const isVideo =
        expanded.type === "video" ||
        Boolean(hls || (publicUrl && /\.(mp4|webm|mov)(\?|$)/i.test(publicUrl)));
    const blurRaw =
        typeof meta.firstFrameBlurB64 === "string" ? meta.firstFrameBlurB64.trim() : "";
    const posterFromBlur =
        blurRaw.length > 40 ? `data:image/jpeg;base64,${blurRaw}` : null;

    const kind = String(content.kind || meta.kind || "").toLowerCase();
    const isExamCountdown = kind === "exam_countdown" || expanded.feedCardType === "exam_countdown";
    const isMcqFeed = expanded.type === "mcq" || kind === "mcq";
    const mcqPayload =
        content.payload && typeof content.payload === "object"
            ? content.payload
            : meta.payload && typeof meta.payload === "object"
              ? meta.payload
              : null;

    let postType = "post";
    if (isExamCountdown) postType = "exam_countdown";
    else if (isMcqFeed) postType = "mcq";
    else if (hls) postType = "reel";
    else if (isVideo) postType = "video";
    else if (publicUrl) postType = "post";

    const stillCover = !isVideo && publicUrl ? publicUrl : posterFromBlur;

    const examName = String(meta.examName || content.examName || "").trim();
    const examDateRaw = meta.examDate || content.examDate;
    const examDate = examDateRaw ? new Date(examDateRaw) : null;
    const prizeText = String(meta.prizeText || content.prizeText || "").trim();
    const attachmentKind = String(meta.attachmentKind || content.attachmentKind || "none").toLowerCase();
    const documentUrl =
        typeof meta.documentUrl === "string" && meta.documentUrl.trim()
            ? meta.documentUrl.trim()
            : attachmentKind === "pdf" && publicUrl
              ? publicUrl
              : null;

    const targetExams = examName ? [examName] : [];

    const mcqDoc =
        isMcqFeed && mcqPayload
            ? {
                  question: String(mcqPayload.question || caption || "").trim().substring(0, 500),
                  options: (Array.isArray(mcqPayload.options) ? mcqPayload.options : [])
                      .map((o) => String(o || "").trim())
                      .filter(Boolean)
                      .slice(0, 4),
                  correctIndex: Math.min(
                      3,
                      Math.max(
                          0,
                          Number.isFinite(Number(mcqPayload.correctIndex))
                              ? Number(mcqPayload.correctIndex)
                              : 0,
                      ),
                  ),
                  votes: [0, 0, 0, 0],
              }
            : undefined;

    const post = await Post.create({
        author: expanded.userId,
        text: caption.substring(0, 1000),
        type: postType,
        imageUrl: attachmentKind !== "pdf" ? stillCover || null : null,
        r2MediaUrl: publicUrl || null,
        videoUrl: isVideo && publicUrl ? publicUrl : null,
        hlsMasterUrl: hls || null,
        categoryTag: String(expanded.category || examName || "").trim(),
        targetExams,
        expiresAt: examDate && !Number.isNaN(examDate.getTime()) ? examDate : null,
        mcq: mcqDoc,
        examCountdownMeta: isExamCountdown
            ? {
                  examName,
                  examDate: examDate && !Number.isNaN(examDate.getTime()) ? examDate : null,
                  prizeText,
                  attachmentKind: attachmentKind || "none",
                  documentUrl,
                  reviewStatus: "active",
                  lastDailyReminderYmd: "",
              }
            : undefined,
    });

    await FeedPost.updateOne({ _id: expanded._id }, { postId: post._id });

    if (incrementCount) {
        await User.findByIdAndUpdate(expanded.userId, { $inc: { postCount: 1 } });
    }

    return post;
}

/**
 * Create Post mirrors for feed uploads that never got a profile row (legacy data).
 */
/**
 * Keep smart-feed caption in sync when author edits the mirrored Post caption.
 * @param {import("mongoose").Types.ObjectId|string} postId
 * @param {string} text
 */
export async function syncFeedPostCaptionForPost(postId, text) {
    const caption = String(text || "").trim();
    const rows = await FeedPost.find({ postId })
        .select("_id compressedMetadata compressedData")
        .lean();
    for (const row of rows) {
        try {
            const expanded = await expandFeedPostIfCompressed(row);
            const content =
                expanded.content && typeof expanded.content === "object"
                    ? { ...expanded.content }
                    : {};
            const metadata =
                expanded.metadata && typeof expanded.metadata === "object"
                    ? { ...expanded.metadata }
                    : {};
            content.caption = caption;
            metadata.caption = caption;
            const compressedMetadata = await compressFeedPayload({ content, metadata });
            await FeedPost.updateOne({ _id: row._id }, { $set: { compressedMetadata } });
        } catch (err) {
            console.warn("[syncFeedPostCaptionForPost]", row._id, err?.message || err);
        }
    }
}

export async function backfillProfileMirrorsForUser(userId, { limit = 40 } = {}) {
    const orphans = await FeedPost.find({
        userId,
        $or: [{ postId: null }, { postId: { $exists: false } }],
        type: { $in: ["image", "video"] },
    })
        .sort({ createdAt: -1 })
        .limit(limit)
        .lean();

    let created = 0;
    for (const fp of orphans) {
        try {
            await createMirrorPostFromFeedPost(fp, { incrementCount: true });
            created += 1;
        } catch (err) {
            console.warn("[profilePostMirror] backfill skip", fp._id, err?.message || err);
        }
    }
    return created;
}
