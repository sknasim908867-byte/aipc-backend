import FeedPost from "../models/FeedPost.js";
import Post from "../models/Post.js";
import Story from "../models/Story.js";
import StoryView from "../models/StoryView.js";
import User from "../models/userModel.js";
import SocialNotification from "../models/SocialNotification.js";
import { bufferNotification } from "./notificationBuffer.js";
import { notifyLike, notifyComment } from "./pushNotification.js";
import { pushEngagementToUserIds, storyPostedPayload } from "./engagementPushService.js";
import { incrementView } from "./engagementService.js";
import { populateMainUser, mainUserModel } from "../utils/crossDbPopulate.js";
import { resolveUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import { trackEvent } from "./PsychProfilerService.js";
import mongoose from "mongoose";

/**
 * @param {string} storyId
 * @returns {Promise<{ story: object, feedPost: object, post: object } | null>}
 */
export async function resolveStoryEngagement(storyId) {
    if (!storyId || !/^[a-fA-F0-9]{24}$/.test(String(storyId))) return null;

    const story = await Story.findById(storyId).lean();
    if (!story) return null;

    const feedPost = await FeedPost.findOne({ storyId: story._id })
        .select("_id postId userId likeCount commentCount viewCount")
        .lean();
    if (!feedPost?.postId) return { story, feedPost, post: null };

    const post = await Post.findById(feedPost.postId)
        .select("author likes likeCount commentCount isDeleted type targetExams text")
        .lean();
    if (!post || post.isDeleted) return { story, feedPost, post: null };

    return { story, feedPost, post };
}

/**
 * Notify followers when a new 24h status is posted.
 */
export async function notifyFollowersNewStory(authorId, story, postId) {
    try {
        const user = await User.findById(authorId)
            .select("name photoUrl followers")
            .lean();
        if (!user?.followers?.length) return;

        const followerIds = user.followers
            .map((id) => String(id))
            .filter((id) => id && id !== String(authorId));
        if (!followerIds.length) return;

        const authorForPush = {
            _id: authorId,
            name: user.name,
            photoUrl: user.photoUrl,
        };
        await pushEngagementToUserIds(
            followerIds,
            storyPostedPayload(authorForPush, story, postId),
            { actorId: String(authorId) },
        );
    } catch (e) {
        console.warn("[stories] follower push:", e?.message || e);
    }
}

/**
 * @param {string} storyId
 * @param {string} viewerId
 */
export async function recordStoryView(storyId, viewerId) {
    const resolved = await resolveStoryEngagement(storyId);
    if (!resolved) return null;

    await StoryView.findOneAndUpdate(
        { storyId: resolved.story._id, viewerId },
        { $set: { viewedAt: new Date() } },
        { upsert: true },
    );

    if (resolved.feedPost?._id) {
        await incrementView(String(resolved.feedPost._id));
    }
    if (resolved.post?._id) {
        await incrementView(String(resolved.post._id));
    }

    return resolved;
}

/**
 * Toggle like on mirrored Post for a story.
 */
export async function toggleStoryLike(storyId, userId) {
    const resolved = await resolveStoryEngagement(storyId);
    if (!resolved?.post) {
        return { error: { status: 404, message: "Story engagement not available." } };
    }

    const post = resolved.post;
    const postId = post._id;
    const hasLiked = (post.likes || []).some((id) => id.toString() === userId.toString());

    if (hasLiked) {
        await Post.findByIdAndUpdate(postId, {
            $pull: { likes: userId },
            $inc: { likeCount: -1 },
        });
        return { liked: false, likeCount: Math.max(0, (post.likeCount || 1) - 1) };
    }

    await Post.findByIdAndUpdate(postId, {
        $addToSet: { likes: userId },
        $inc: { likeCount: 1, engagementScore: 2 },
    });

    trackEvent(userId, "LIKE_POST", {
        tags: post.targetExams || [],
        contentType: "story",
    });

    if (post.author.toString() !== userId.toString()) {
        const [sender, recipient] = await Promise.all([
            User.findById(userId).select("name photoUrl").lean(),
            User.findById(post.author).select("+fcmToken +fcmTokens").lean(),
        ]);

        const existingNotif = await SocialNotification.findOne({
            recipient: post.author,
            sender: userId,
            type: "like",
            post: postId,
        })
            .select("_id")
            .lean();

        if (!existingNotif) {
            await bufferNotification({
                recipient: post.author,
                sender: userId,
                type: "like",
                post: postId,
                message: `${sender?.name} liked your status`,
                link: `/feed`,
            });

            if (recipient && sender) {
                notifyLike(recipient, {
                    senderName: sender.name,
                    senderId: String(userId),
                    postId: String(postId),
                    senderAvatar: resolveUserPhotoUrl(sender.photoUrl) || "",
                }).catch(() => {});
            }
        }
    }

    return { liked: true, likeCount: (post.likeCount || 0) + 1 };
}

/**
 * Add comment on mirrored Post for a story.
 */
export async function addStoryComment(storyId, userId, text) {
    const resolved = await resolveStoryEngagement(storyId);
    if (!resolved?.post) {
        return { error: { status: 404, message: "Story engagement not available." } };
    }

    const postId = resolved.post._id;
    const post = await Post.findByIdAndUpdate(
        postId,
        {
            $push: { comments: { author: userId, text: text.trim().substring(0, 500) } },
            $inc: { commentCount: 1, engagementScore: 3 },
        },
        { new: true },
    ).select("author comments commentCount type targetExams");

    trackEvent(userId, "COMMENT", {
        tags: post.targetExams || [],
        contentType: "story",
    });

    if (post.author.toString() !== userId.toString()) {
        const [sender, recipient] = await Promise.all([
            User.findById(userId).select("name photoUrl").lean(),
            User.findById(post.author).select("+fcmToken +fcmTokens").lean(),
        ]);

        await bufferNotification({
            recipient: post.author,
            sender: userId,
            type: "comment",
            post: postId,
            message: `${sender?.name} commented on your status`,
            link: `/feed`,
        });

        if (recipient && sender) {
            notifyComment(recipient, {
                senderName: sender.name,
                senderId: String(userId),
                postId: String(postId),
                senderAvatar: resolveUserPhotoUrl(sender.photoUrl) || "",
            }).catch(() => {});
        }
    }

    const newComment = post.comments[post.comments.length - 1];
    const populated = await Post.populate(newComment, {
        path: "author",
        model: mainUserModel(),
        select: "name photoUrl userId",
    });

    const a = populated.author;
    if (a && typeof a === "object" && a._id) {
        populated.author = { ...a, photoUrl: resolveUserPhotoUrl(a.photoUrl) };
    }

    return {
        data: populated,
        commentCount: post.commentCount,
    };
}

/**
 * @param {string} storyId
 * @param {number} page
 */
export async function getStoryComments(storyId, page = 1) {
    const resolved = await resolveStoryEngagement(storyId);
    if (!resolved?.post) {
        return { error: { status: 404, message: "Story engagement not available." } };
    }

    const limit = 20;
    const skip = (page - 1) * limit;

    const post = await Post.findById(resolved.post._id)
        .select("comments")
        .populate(populateMainUser("comments.author", "name photoUrl userId role"))
        .lean();

    const comments = (post?.comments || [])
        .filter((c) => !c.isDeleted)
        .reverse()
        .slice(skip, skip + limit)
        .map((c) => {
            const a = c.author;
            if (a && typeof a === "object" && a._id) {
                return { ...c, author: { ...a, photoUrl: resolveUserPhotoUrl(a.photoUrl) } };
            }
            return c;
        });

    return { data: comments };
}

/**
 * @param {import("mongoose").Types.ObjectId[]} storyIds
 * @param {string} viewerId
 */
export async function viewedStoryIdSet(storyIds, viewerId) {
    if (!viewerId || !storyIds?.length) return new Set();
    const oid = new mongoose.Types.ObjectId(viewerId);
    const rows = await StoryView.find({
        viewerId: oid,
        storyId: { $in: storyIds },
    })
        .select("storyId")
        .lean();
    return new Set(rows.map((r) => String(r.storyId)));
}
