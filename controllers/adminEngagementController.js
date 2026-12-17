/**
 * Admin Manual Engagement Controller
 * POST /api/v1/admin/posts/:id/engagement   → set/adjust likes, views, comments
 * GET  /api/v1/admin/posts                  → list feed posts with engagement stats
 * GET  /api/v1/admin/posts/:id              → single post engagement detail
 * DELETE /api/v1/admin/posts/:id            → soft-delete a post
 * PATCH  /api/v1/admin/posts/:id/hide       → toggle hide/unhide a post
 */

import mongoose from "mongoose";
import Post from "../models/Post.js";
import FeedPost from "../models/FeedPost.js";
import Story from "../models/Story.js";
import { populateMainUser } from "../utils/crossDbPopulate.js";
import { resolveUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import { publicUrlForKey, R2_CONTEXT_FEED, purgeStoryMediaFromR2 } from "../services/r2Storage.js";
import { delHlsStoryCache } from "../services/redisService.js";
import StoryView from "../models/StoryView.js";
import {
    resolveCanonicalPostId,
    hardDeletePostById,
} from "../services/postHardDeleteService.js";
import { logAdminAction } from "../services/adminAuditLog.js";

async function resolveAdminPostId(paramId) {
    const raw = String(paramId || "").trim();
    if (!safeId(raw)) return null;
    return (await resolveCanonicalPostId(raw)) || (safeId(raw) ? raw : null);
}

function safeId(id) {
    return mongoose.Types.ObjectId.isValid(String(id || ""));
}

/**
 * GET /api/v1/admin/posts
 * List feed posts with engagement. Supports ?page=1&limit=20&q=search&type=reel
 */
export const adminListPosts = async (req, res) => {
    try {
        const page  = Math.max(1, parseInt(String(req.query.page  || "1"),  10));
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "20"), 10)));
        const skip  = (page - 1) * limit;
        const q     = String(req.query.q || "").trim();
        const type  = String(req.query.type || "").trim();

        const filter = { isDeleted: false };
        if (q) filter.$or = [
            { text: { $regex: q, $options: "i" } },
            { categoryTag: { $regex: q, $options: "i" } },
        ];
        if (type) filter.type = type;

        const [total, rows] = await Promise.all([
            Post.countDocuments(filter),
            Post.find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate(populateMainUser("author", "name email userId photoUrl accountDeletedAt"))
                .select("text type imageUrl r2MediaUrl videoUrl hlsMasterUrl likeCount viewCount commentCount shareCount isHidden isDeleted reportCount createdAt author categoryTag")
                .lean(),
        ]);

        const posts = rows.map((p) => {
            const a = p.author;
            const author =
                a && typeof a === "object" && a._id
                    ? { ...a, photoUrl: resolveUserPhotoUrl(a.photoUrl) }
                    : a;
            return { ...p, author, source: "post" };
        });

        return res.json({ success: true, total, page, limit, posts });
    } catch (err) {
        console.error("[admin/posts] list:", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * GET /api/v1/admin/posts/:id
 * Single post detail with full engagement breakdown.
 */
export const adminGetPost = async (req, res) => {
    try {
        const { id } = req.params;
        if (!safeId(id)) return res.status(400).json({ success: false, message: "Invalid post ID." });

        const canonicalId = await resolveAdminPostId(id);
        if (!canonicalId) return res.status(404).json({ success: false, message: "Post not found." });

        const post = await Post.findById(canonicalId)
            .populate(populateMainUser("author", "name email userId photoUrl"))
            .select("-likes")
            .lean();

        if (!post) return res.status(404).json({ success: false, message: "Post not found." });
        return res.json({ success: true, post });
    } catch (err) {
        console.error("[admin/posts] get:", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * POST /api/v1/admin/posts/:id/engagement
 * Manually set or adjust engagement counts on a post.
 *
 * Body (all optional):
 *   { likeCount, viewCount, commentCount, shareCount,
 *     mode: "set" | "add" | "subtract" }
 *
 * mode="set"      → directly sets the value (default)
 * mode="add"      → increments by the value
 * mode="subtract" → decrements by the value (floors at 0)
 */
export const adminSetEngagement = async (req, res) => {
    try {
        const { id } = req.params;
        if (!safeId(id)) return res.status(400).json({ success: false, message: "Invalid post ID." });

        const { likeCount, viewCount, commentCount, shareCount, mode = "set" } = req.body;

        if (!["set", "add", "subtract"].includes(mode)) {
            return res.status(400).json({ success: false, message: "mode must be 'set', 'add', or 'subtract'." });
        }

        const canonicalId = await resolveAdminPostId(id);
        if (!canonicalId) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }

        const post = await Post.findById(canonicalId).select(
            "likeCount viewCount commentCount shareCount isDeleted",
        );
        if (!post || post.isDeleted) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }

        const apply = (current, incoming) => {
            if (incoming === undefined || incoming === null || incoming === "") return current;
            const val = Math.max(0, parseInt(String(incoming), 10));
            if (isNaN(val)) return current;
            if (mode === "set")      return val;
            if (mode === "add")      return current + val;
            if (mode === "subtract") return Math.max(0, current - val);
            return current;
        };

        const before = {
            likeCount: post.likeCount,
            viewCount: post.viewCount,
            commentCount: post.commentCount,
            shareCount: post.shareCount,
        };

        post.likeCount    = apply(post.likeCount,    likeCount);
        post.viewCount    = apply(post.viewCount,    viewCount);
        post.commentCount = apply(post.commentCount, commentCount);
        post.shareCount   = apply(post.shareCount,   shareCount);

        await post.save();

        const after = {
            likeCount: post.likeCount,
            viewCount: post.viewCount,
            commentCount: post.commentCount,
            shareCount: post.shareCount,
        };

        console.log(
            `[admin/engagement] Post ${canonicalId} | mode=${mode} | before:`,
            before,
            "| after:",
            after,
            `| admin: ${req.user?.name || req.user?.email || req.user?._id}`,
        );

        return res.json({
            success: true,
            message: "Engagement updated.",
            postId: String(canonicalId),
            mode,
            before,
            after,
        });
    } catch (err) {
        console.error("[admin/posts] set-engagement:", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * GET /api/v1/admin/stories
 * List active 24h statuses for moderation (feed DB).
 */
export const adminListStories = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
        const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || "20"), 10)));
        const skip = (page - 1) * limit;
        const now = new Date();

        const filter = { expiresAt: { $gt: now } };
        const [total, rows] = await Promise.all([
            Story.countDocuments(filter),
            Story.find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate(populateMainUser("userId", "name email userId photoUrl accountDeletedAt"))
                .lean(),
        ]);

        const storyIds = rows.map((r) => r._id);
        const sidecars =
            storyIds.length > 0
                ? await FeedPost.find({ storyId: { $in: storyIds } })
                      .select("storyId postId likeCount commentCount viewCount")
                      .lean()
                : [];
        const sideByStory = new Map(sidecars.map((d) => [String(d.storyId), d]));

        const stories = rows.map((s) => {
            const u = s.userId;
            const side = sideByStory.get(String(s._id));
            return {
                _id: s._id,
                text: s.text,
                mediaType: s.mediaType,
                mediaUrl: publicUrlForKey(s.mediaFilename, R2_CONTEXT_FEED),
                createdAt: s.createdAt,
                expiresAt: s.expiresAt,
                postId: side?.postId ? String(side.postId) : null,
                feedPostId: side?._id ? String(side._id) : null,
                likeCount: side?.likeCount ?? 0,
                commentCount: side?.commentCount ?? 0,
                viewCount: side?.viewCount ?? 0,
                user: u && typeof u === "object"
                    ? {
                          id: u._id?.toString(),
                          name: u.name,
                          email: u.email,
                          photoUrl: resolveUserPhotoUrl(u.photoUrl),
                      }
                    : null,
            };
        });

        return res.json({ success: true, total, page, limit, stories });
    } catch (err) {
        console.error("[admin/stories] list:", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * DELETE /api/v1/admin/stories/:storyId — remove status + sidecar + R2 (admin moderation).
 */
export const adminDeleteStory = async (req, res) => {
    try {
        const { storyId } = req.params;
        if (!safeId(storyId)) {
            return res.status(400).json({ success: false, message: "Invalid story id." });
        }
        const story = await Story.findById(storyId).lean();
        if (!story) {
            return res.status(404).json({ success: false, message: "Story not found." });
        }

        const side = await FeedPost.findOne({ storyId: story._id }).select("postId").lean();

        await purgeStoryMediaFromR2(story);
        await delHlsStoryCache(story._id);
        await FeedPost.deleteMany({ storyId: story._id });
        await StoryView.deleteMany({ storyId: story._id });
        await Story.findByIdAndDelete(story._id);

        if (side?.postId) {
            await hardDeletePostById(side.postId, { decrementAuthor: true });
        }

        console.log(
            `[admin/stories] Deleted ${storyId} by admin ${req.user?.email || req.user?._id}`,
        );
        return res.json({ success: true, message: "Story removed.", storyId });
    } catch (err) {
        console.error("[admin/stories] delete:", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * PATCH /api/v1/admin/posts/:id/hide
 * Toggle hide (isHidden) on a post without deleting it.
 */
export const adminToggleHidePost = async (req, res) => {
    try {
        const { id } = req.params;
        if (!safeId(id)) return res.status(400).json({ success: false, message: "Invalid post ID." });

        const canonicalId = await resolveAdminPostId(id);
        if (!canonicalId) return res.status(404).json({ success: false, message: "Post not found." });

        const post = await Post.findById(canonicalId).select("isHidden isDeleted text");
        if (!post || post.isDeleted) return res.status(404).json({ success: false, message: "Post not found." });

        post.isHidden = !post.isHidden;
        await post.save();

        return res.json({
            success: true,
            postId: String(canonicalId),
            isHidden: post.isHidden,
            message: post.isHidden ? "Post hidden from feed." : "Post unhidden (visible).",
        });
    } catch (err) {
        console.error("[admin/posts] hide:", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * DELETE /api/v1/admin/posts/:id
 * Hard-delete post + FeedPost sidecars + R2 media (accepts Post or FeedPost id).
 */
export const adminDeletePost = async (req, res) => {
    try {
        const { id } = req.params;
        if (!safeId(id)) return res.status(400).json({ success: false, message: "Invalid post ID." });

        const result = await hardDeletePostById(id, { decrementAuthor: true });
        if (!result.deleted) {
            return res.status(404).json({
                success: false,
                message: result.reason === "invalid_id" ? "Invalid post ID." : "Post not found.",
            });
        }

        logAdminAction(req, "POST_HARD_DELETE", {
            rawId: id,
            postId: result.postId || null,
            kind: result.kind,
        });

        console.log(
            `[admin/posts] Hard-deleted ${result.postId || id} (${result.kind}) by admin ${req.user?.email || req.user?._id}`,
        );
        return res.json({
            success: true,
            message: "Post permanently deleted.",
            postId: result.postId || id,
            hardDelete: true,
            kind: result.kind,
        });
    } catch (err) {
        console.error("[admin/posts] delete:", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};
