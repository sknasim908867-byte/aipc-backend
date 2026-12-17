import mongoose from "mongoose";
import {
    incrementView,
    toggleLike,
    incrementComment,
} from "../services/engagementService.js";
import Post from "../models/Post.js";
import { getCachedBlockedUsers } from "../services/blockCacheService.js";
import { userBlockedYouPayload, youBlockedUserPayload } from "../utils/blockHelpers.js";

function invalidPostId(postId) {
    const s = String(postId || "").trim();
    return !mongoose.Types.ObjectId.isValid(s);
}

export const engageView = async (req, res) => {
    try {
        const postId = req.body?.postId;
        if (invalidPostId(postId)) {
            return res.status(400).json({ success: false, message: "Invalid postId." });
        }
        const n = await incrementView(postId);
        if (n === null) {
            return res.status(503).json({ success: false, message: "Engagement buffer unavailable." });
        }
        res.json({ success: true });
    } catch (err) {
        console.error("[feed/engage/view]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not record view." });
    }
};

export const engageLike = async (req, res) => {
    try {
        const userId = req.user._id || req.user.id;
        const postId = req.body?.postId;
        if (invalidPostId(postId)) {
            return res.status(400).json({ success: false, message: "Invalid postId." });
        }

        // SCALE-FIX 1.2: Bi-directional block check via Redis cache (no N+1 DB reads)
        const post = await Post.findById(postId).select("author isDeleted").lean();
        if (!post || post.isDeleted) {
            return res.status(404).json({ success: false, message: "Post not found." });
        }
        const authorId = post.author;
        const [myBlocked, authorBlocked] = await Promise.all([
            getCachedBlockedUsers(userId),
            getCachedBlockedUsers(authorId),
        ]);
        const authorStr = String(authorId);
        const userStr = String(userId);
        if (authorBlocked.includes(userStr)) {
            return res.status(403).json(userBlockedYouPayload());
        }
        if (myBlocked.includes(authorStr)) {
            return res.status(403).json(youBlockedUserPayload());
        }

        const result = await toggleLike(postId, userId);
        if (result === null) {
            return res.status(503).json({ success: false, message: "Engagement buffer unavailable." });
        }
        res.json({ success: true, liked: result.liked });
    } catch (err) {
        console.error("[feed/engage/like]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not toggle like." });
    }
};

export const engageComment = async (req, res) => {
    try {
        const userId = req.user?._id || req.user?.id;
        const postId = req.body?.postId;
        if (invalidPostId(postId)) {
            return res.status(400).json({ success: false, message: "Invalid postId." });
        }

        // SCALE-FIX 1.2: Bi-directional block check via Redis cache (no N+1 DB reads)
        if (userId) {
            const post = await Post.findById(postId).select("author isDeleted").lean();
            if (!post || post.isDeleted) {
                return res.status(404).json({ success: false, message: "Post not found." });
            }
            const authorId = post.author;
            const [myBlocked, authorBlocked] = await Promise.all([
                getCachedBlockedUsers(userId),
                getCachedBlockedUsers(authorId),
            ]);
            const authorStr = String(authorId);
            const userStr = String(userId);
            if (authorBlocked.includes(userStr)) {
                return res.status(403).json(userBlockedYouPayload());
            }
            if (myBlocked.includes(authorStr)) {
                return res.status(403).json(youBlockedUserPayload());
            }
        }

        const n = await incrementComment(postId);
        if (n === null) {
            return res.status(503).json({ success: false, message: "Engagement buffer unavailable." });
        }
        res.json({ success: true });
    } catch (err) {
        console.error("[feed/engage/comment]", err?.message || err);
        res.status(500).json({ success: false, message: "Could not buffer comment count." });
    }
};
