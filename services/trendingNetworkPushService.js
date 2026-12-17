/**
 * Push when a user's follower engages on someone else's post (like/comment).
 * Copy: "Your follower {name} liked/commented on {author}'s class video / notes…"
 */
import mongoose from "mongoose";
import User from "../models/userModel.js";
import { getRedisClient } from "../config/redis.js";
import {
    pushEngagementToUserIds,
    resolveActorAvatar,
} from "./engagementPushService.js";
import { postRoute } from "../utils/notificationDeepLinks.js";
import { resolveYoutubeThumbFromPost } from "../utils/youtubePushThumb.js";

function firstName(name) {
    const s = String(name || "").trim();
    if (!s) return "Someone";
    return s.split(/\s+/)[0] || s;
}

function postContentLabel(post) {
    const type = String(post?.type || "").toLowerCase();
    if (type === "youtube") return "class video";
    if (type === "note_share") return "notes/PDF";
    if (type === "mcq") return "MCQ poll";
    if (type === "bank_share" || type === "bank_repost") return "question bank";
    return "post";
}

export function followerEngagementPayload({ actor, author, post, action }) {
    const actorName = firstName(actor?.name);
    const authorName = firstName(author?.name);
    const postId = post?._id ? String(post._id) : "";
    const route = postRoute(postId);
    const label = postContentLabel(post);
    const verb = action === "comment" ? "commented on" : "liked";
    const avatar = resolveActorAvatar(actor);
    const ytThumb =
        String(post?.type || "").toLowerCase() === "youtube"
            ? resolveYoutubeThumbFromPost(post)
            : "";
    const postImg = post?.imageUrl;
    const imageUrl =
        ytThumb ||
        (typeof postImg === "string" && /^https?:\/\//i.test(postImg.trim())
            ? postImg.trim()
            : "") ||
        avatar ||
        undefined;

    return {
        title: "🔥 Trending in your network",
        body: `Your follower ${actorName} ${verb} ${authorName}'s ${label} — tap to watch`,
        link: route,
        route,
        type: "network_engagement",
        channelId: "aipc-messaging",
        senderId: actor?._id ? String(actor._id) : "",
        postId,
        imageUrl,
        senderAvatar: avatar,
        data: {
            postId,
            action,
            actorId: actor?._id ? String(actor._id) : "",
        },
    };
}

async function shouldSendNetworkPush(actorId, postId, action) {
    try {
        const r = getRedisClient("high_frequency");
        const key = `net_eng:${actorId}:${postId}:${action}`;
        const ok = await r.set(key, "1", "EX", 3600, "NX");
        return ok === "OK";
    } catch {
        return true;
    }
}

/**
 * Notify users who follow the actor (actor is their follower).
 * @param {{ actorId: string, actor?: object, post: object, action: 'like'|'comment' }} params
 */
export async function notifyNetworkEngagementOnPost({ actorId, actor, post, action }) {
    if (!actorId || !post?._id || !post?.author) return 0;
    const authorId = String(post.author?._id || post.author || "");
    if (authorId === String(actorId)) return 0;

    const allowed = await shouldSendNetworkPush(String(actorId), String(post._id), action);
    if (!allowed) return 0;

    const actorObjId = mongoose.isValidObjectId(actorId)
        ? new mongoose.Types.ObjectId(actorId)
        : null;
    if (!actorObjId) return 0;

    const recipients = await User.find({
        followers: actorObjId,
        _id: { $nin: [actorObjId, new mongoose.Types.ObjectId(authorId)] },
    })
        .select("_id")
        .limit(250)
        .lean();

    const recipientIds = recipients.map((u) => String(u._id)).filter(Boolean);
    if (!recipientIds.length) return 0;

    let actorDoc = actor;
    let authorDoc = null;
    if (!actorDoc?.name) {
        actorDoc = await User.findById(actorId).select("name photoUrl").lean();
    }
    authorDoc = await User.findById(authorId).select("name photoUrl").lean();

    const payload = followerEngagementPayload({
        actor: actorDoc,
        author: authorDoc,
        post,
        action,
    });

    return pushEngagementToUserIds(recipientIds, payload, { actorId: String(actorId) });
}
