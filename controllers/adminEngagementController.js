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

        const [total, posts] = await Promise.all([
            Post.countDocuments(filter),
            Post.find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate("author", "name email userId photoUrl")
                .select("text type imageUrl r2MediaUrl videoUrl likeCount viewCount commentCount shareCount isHidden isDeleted reportCount createdAt author categoryTag")
                .lean(),
        ]);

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

        const post = await Post.findById(id)
            .populate("author", "name email userId photoUrl")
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

        const post = await Post.findById(id).select("likeCount viewCount commentCount shareCount isDeleted");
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

        console.log(`[admin/engagement] Post ${id} | mode=${mode} | before:`, before, "| after:", after,
            `| admin: ${req.user?.name || req.user?.email || req.user?._id}`);

        return res.json({ success: true, message: "Engagement updated.", postId: id, mode, before, after });
    } catch (err) {
        console.error("[admin/posts] set-engagement:", err);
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

        const post = await Post.findById(id).select("isHidden isDeleted text");
        if (!post || post.isDeleted) return res.status(404).json({ success: false, message: "Post not found." });

        post.isHidden = !post.isHidden;
        await post.save();

        return res.json({ success: true, postId: id, isHidden: post.isHidden,
            message: post.isHidden ? "Post hidden from feed." : "Post unhidden (visible)." });
    } catch (err) {
        console.error("[admin/posts] hide:", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};

/**
 * DELETE /api/v1/admin/posts/:id
 * Soft-delete a post (sets isDeleted = true).
 */
export const adminDeletePost = async (req, res) => {
    try {
        const { id } = req.params;
        if (!safeId(id)) return res.status(400).json({ success: false, message: "Invalid post ID." });

        const post = await Post.findByIdAndUpdate(
            id,
            { isDeleted: true },
            { new: true, select: "_id isDeleted" }
        );

        if (!post) return res.status(404).json({ success: false, message: "Post not found." });

        console.log(`[admin/posts] Soft-deleted post ${id} by admin ${req.user?.email || req.user?._id}`);
        return res.json({ success: true, message: "Post deleted.", postId: id });
    } catch (err) {
        console.error("[admin/posts] delete:", err);
        return res.status(500).json({ success: false, message: err?.message || "Server error." });
    }
};
