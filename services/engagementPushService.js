/**
 * ======================================================================================
 * 🎯 ENGAGEMENT PUSH SERVICE — follower activity, live, challenges, posts
 * ======================================================================================
 * Default copy: catchy English, high-engagement (avatars + deep links).
 * Respects notificationPrefs + activityScope (all | following_only).
 * ======================================================================================
 */

import mongoose from "mongoose";
import User from "../models/userModel.js";
import {
    sendMulticastPush,
    collectFcmTokensFromLeanUser,
    userAllowsNotificationPush,
} from "./pushNotification.js";
import {
    ROUTES,
    userProfileRoute,
    postRoute,
    challengeShareRoute,
    pkBattleRoute,
    yoloRoomRoute,
    classroomRoute,
} from "../utils/notificationDeepLinks.js";
import { resolveYoutubeThumbFromPost } from "../utils/youtubePushThumb.js";

export const PROMO_THUMB_COINS = "https://aipcportal.in/icon-192x192.png";
export const PROMO_THUMB_LIVE = "https://aipcportal.in/icon-192x192.png";
export const PROMO_THUMB_CHALLENGE = "https://aipcportal.in/icon-192x192.png";

function firstName(name) {
    const s = String(name || "").trim();
    if (!s) return "Someone";
    return s.split(/\s+/)[0] || s;
}

export function resolveActorAvatar(user) {
    const u = user?.photoUrl ?? user?.avatar ?? user?.profilePicture;
    if (typeof u === "string" && /^https?:\/\//i.test(u.trim())) return u.trim();
    return "";
}

function withAvatar(payload, avatar) {
    if (!avatar) return payload;
    return { ...payload, senderAvatar: avatar, imageUrl: payload.imageUrl || avatar };
}

function collectTokensFromUserDocs(users) {
    const set = new Set();
    for (const u of users || []) {
        for (const t of collectFcmTokensFromLeanUser(u)) set.add(t);
    }
    return [...set];
}

function recipientAllowsActivity(user, payload, actorId) {
    if (!userAllowsNotificationPush(user.notificationPrefs, payload.type || "system")) {
        return false;
    }
    const type = String(payload.type || "").toLowerCase();
    // Direct 1:1 social signals — never block because activityScope is following_only
    // (e.g. a new follower is not in the recipient's following list yet).
    if (
        type === "follow" ||
        type === "competitor_suggest" ||
        type === "message" ||
        type === "like" ||
        type === "comment" ||
        type === "exam_countdown" ||
        type === "group_live_exam" ||
        type === "network_engagement"
    ) {
        return true;
    }
    const scope = String(user.notificationPrefs?.activityScope || "all").toLowerCase();
    if (scope !== "following_only") return true;
    if (!actorId) return true;
    const following = (user.following || []).map((id) => String(id));
    return following.includes(String(actorId));
}

export { recipientAllowsActivity };

/**
 * Collect FCM tokens for many user IDs (all devices per user).
 */
export async function collectTokensForUserIds(userIds) {
    const ids = [...new Set((userIds || []).map((id) => String(id)).filter(Boolean))];
    if (!ids.length) return [];

    const objectIds = ids
        .filter((id) => mongoose.isValidObjectId(id))
        .map((id) => new mongoose.Types.ObjectId(id));

    const or = [];
    if (objectIds.length) or.push({ _id: { $in: objectIds } });

    const users = await User.find(or.length ? { $or: or } : { _id: null })
        .select("+fcmToken +fcmTokens notificationPrefs following")
        .lean();

    return collectTokensFromUserDocs(users);
}

/**
 * Push to specific users (followers, friends). Honors prefs + activityScope.
 * @param {string[]} userIds
 * @param {object} payload — must include `type`; `senderId` for following_only filter
 */
export async function pushEngagementToUserIds(userIds, payload, options = {}) {
    const actorId = options.actorId ?? payload.senderId ?? payload.actorId ?? "";
    const ids = [...new Set((userIds || []).map((id) => String(id)).filter(Boolean))];
    if (!ids.length) return 0;

    const objectIds = ids
        .filter((id) => mongoose.isValidObjectId(id))
        .map((id) => new mongoose.Types.ObjectId(id));

    const or = [];
    if (objectIds.length) or.push({ _id: { $in: objectIds } });

    const users = await User.find(or.length ? { $or: or } : { _id: null })
        .select("+fcmToken +fcmTokens notificationPrefs following")
        .lean();

    const tokens = [];
    for (const u of users) {
        if (!recipientAllowsActivity(u, payload, actorId)) continue;
        tokens.push(...collectFcmTokensFromLeanUser(u));
    }

    const unique = [...new Set(tokens)];
    if (!unique.length) return 0;

    const CHUNK = 500;
    let sent = 0;
    for (let i = 0; i < unique.length; i += CHUNK) {
        const batch = unique.slice(i, i + CHUNK);
        await sendMulticastPush(batch, payload);
        sent += batch.length;
    }
    return sent;
}

/** New challenge from someone you follow */
export function challengeCreatedPayload(creator, challenge) {
    const name = firstName(creator?.name);
    const challengeTitle = challenge?.title || "Challenge";
    const shareToken = challenge?.shareToken || "";
    const route = challengeShareRoute(shareToken);
    const avatar = resolveActorAvatar(creator);
    return withAvatar(
        {
            title: `🏆 ${name} dropped a new challenge!`,
            body: `"${challengeTitle}" — spots are filling fast. Tap to compete now ⚔️🔥`,
            link: route,
            route,
            type: "challenge_created",
            channelId: "aipc-default",
            senderId: creator?._id ? String(creator._id) : "",
            imageUrl: challenge?.bankMeta?.thumbnailUrl || PROMO_THUMB_CHALLENGE,
            data: {
                challengeId: challenge?._id ? String(challenge._id) : "",
                shareToken: String(shareToken),
            },
        },
        avatar,
    );
}

/** Live exam challenge released in a study group */
export function groupLiveExamPayload(actor, group, examChallenge, recipient) {
    const recipientName = firstName(recipient?.name);
    const groupName = String(group?.name || "your study group").trim() || "your study group";
    const examTitle = examChallenge?.title || "Live Exam";
    const groupId = group?._id ? String(group._id) : "";
    const route = groupId
        ? `/(tabs)/groups?groupId=${encodeURIComponent(groupId)}`
        : ROUTES.notifications;
    const avatar = resolveActorAvatar(actor);
    return withAvatar(
        {
            title: `Hi ${recipientName}, a Live Exam Challenge '${examTitle}' has been released in your study group!`,
            body: "Click to participate.",
            link: route,
            route,
            type: "group_live_exam",
            channelId: "aipc-messaging",
            senderId: actor?._id ? String(actor._id) : "",
            imageUrl: PROMO_THUMB_CHALLENGE,
            data: {
                groupId,
                examId: examChallenge?.examId ? String(examChallenge.examId) : "",
                messageType: "group_exam",
            },
        },
        avatar,
    );
}

/** Friend joined a challenge */
export function friendJoinedChallengePayload(joiner, challenge) {
    const name = firstName(joiner?.name);
    const challengeTitle = challenge?.title || "Challenge";
    const shareToken = challenge?.shareToken || "";
    const route = challengeShareRoute(shareToken);
    const avatar = resolveActorAvatar(joiner);
    return withAvatar(
        {
            title: `⚡ ${name} just entered the arena!`,
            body: `"${challengeTitle}" — can you beat them? Join free before it's too late 🎯`,
            link: route,
            route,
            type: "friend_activity",
            channelId: "aipc-messaging",
            senderId: joiner?._id ? String(joiner._id) : "",
            imageUrl: PROMO_THUMB_CHALLENGE,
            data: {
                challengeId: challenge?._id ? String(challenge._id) : "",
                shareToken: String(shareToken),
            },
        },
        avatar,
    );
}

/** New 24h status from someone you follow */
export function storyPostedPayload(author, story, postId) {
    const name = firstName(author?.name);
    const route = postRoute(postId ? String(postId) : "");
    const preview = String(story?.text || "").trim().slice(0, 72);
    const avatar = resolveActorAvatar(author);
    const mediaHint = story?.mediaType === "video" ? "🎬" : "📸";
    return withAvatar(
        {
            title: `${mediaHint} ${name} posted a new status`,
            body: preview
                ? `${preview}${preview.length >= 72 ? "…" : ""} — tap to view (24h)`
                : "Fresh study update — tap to view before it disappears ⏳",
            link: route || ROUTES.feed,
            route: route || ROUTES.feed,
            type: "new_post",
            channelId: "aipc-messaging",
            senderId: author?._id ? String(author._id) : "",
            postId: postId ? String(postId) : "",
            storyId: story?._id ? String(story._id) : "",
            data: {
                postId: postId ? String(postId) : "",
                storyId: story?._id ? String(story._id) : "",
            },
        },
        avatar,
    );
}

/** Rich notification image for a new post (YouTube thumb preferred for class posts). */
function resolvePostPushImage(author, post) {
    const isYoutubeClass = String(post?.type || "").toLowerCase() === "youtube";
    if (isYoutubeClass) {
        const ytThumb = resolveYoutubeThumbFromPost(post);
        if (ytThumb) return ytThumb;
    }
    const avatar = resolveActorAvatar(author);
    const postImg = post?.imageUrl;
    if (typeof postImg === "string" && /^https?:\/\//i.test(postImg.trim())) {
        return postImg.trim();
    }
    return avatar || "";
}

/** New post from someone you follow */
export function postCreatedPayload(author, post) {
    const name = firstName(author?.name);
    const postId = post?._id ? String(post._id) : "";
    const route = postRoute(postId);
    const preview = String(post?.text || "").trim().slice(0, 72);
    const avatar = resolveActorAvatar(author);
    const isYoutubeClass = String(post?.type || "").toLowerCase() === "youtube";
    const pushImage = resolvePostPushImage(author, post);

    const payload = {
        title: isYoutubeClass
            ? `📺 ${name} shared a class video`
            : `✨ ${name} just posted — see it first!`,
        body: isYoutubeClass
            ? preview
                ? `${preview}${preview.length >= 72 ? "…" : ""} Tap to watch on Feed 🎓`
                : `${name} shared a new class. Tap to watch on Feed 🎓`
            : preview
            ? `${preview}${preview.length >= 72 ? "…" : ""} Tap to react 🔥`
            : "Fresh update on your feed. Tap to like, comment & share 💬",
        link: route,
        route,
        type: "new_post",
        channelId: "aipc-messaging",
        senderId: author?._id ? String(author._id) : "",
        postId,
        data: { postId },
        senderAvatar: avatar,
        imageUrl: pushImage || avatar || undefined,
    };

    if (!payload.imageUrl && avatar) {
        return withAvatar(payload, avatar);
    }
    return payload;
}

/** New exam / mock practice alert for followers */
export function newExamPracticePayload(publisher, examTitle) {
    const name = firstName(publisher?.name);
    const avatar = resolveActorAvatar(publisher);
    return withAvatar(
        {
            title: "📚 Hot practice drop in your network!",
            body: `${name} started "${examTitle || "Mock Test"}" — your friends are already in. Your move 🚀`,
            link: ROUTES.mocks,
            route: ROUTES.mocks,
            type: "exam_alert",
            imageUrl: PROMO_THUMB_CHALLENGE,
            senderId: publisher?._id ? String(publisher._id) : "",
        },
        avatar,
    );
}

/** Daily silver coin check-in */
export function dailySilverCoinPayload(firstNameArg) {
    const who = firstNameArg || "Hey";
    return {
        title: `🪙 ${who}, free Silver is waiting!`,
        body: "Claim your daily coins now — streak bonus inside. Tap before midnight ⏰✨",
        link: ROUTES.wallet,
        route: ROUTES.wallet,
        type: "silver_daily",
        imageUrl: PROMO_THUMB_COINS,
        data: { promoKind: "silver_daily" },
    };
}

/** Gold coin loot / promo video */
export function goldLootPromoPayload() {
    return {
        title: "💰 Gold Loot is LIVE right now!",
        body: "Watch → claim bonus Gold. Limited window — tap before it's gone 🎁🔥",
        link: ROUTES.wallet,
        route: ROUTES.wallet,
        type: "gold_loot",
        imageUrl: PROMO_THUMB_COINS,
        data: { promoKind: "gold_loot", hasPromoVideo: "true" },
    };
}

/** Live broadcast — YOLO Release Talk / open mic */
export function yoloLiveTalkPayload({ hostName, hostAvatar, roomId, hostUserId, roomTitle }) {
    const name = firstName(hostName);
    const route = yoloRoomRoute(roomId);
    const img = hostAvatar || PROMO_THUMB_LIVE;
    const roomLabel = roomTitle ? String(roomTitle).trim().slice(0, 60) : "";
    return {
        title: roomLabel || `🎙️ ${name} is LIVE — Release Talk!`,
        body: roomLabel
            ? `${name} is live in "${roomLabel}". Tap to join the room now 🔴`
            : "They're on mic RIGHT NOW. Tap to join the room — don't scroll past this 🔴✨",
        link: route,
        route,
        type: "yolo_live",
        senderId: hostUserId ? String(hostUserId) : "",
        senderAvatar: img,
        imageUrl: img,
        data: { roomId: String(roomId || ""), liveKind: "release_talk" },
    };
}

/** PK battle live */
export function pkBattleLivePayload({ hostName, hostAvatar, roomId, hostUserId, vsLabel }) {
    const route = pkBattleRoute(roomId);
    const img = hostAvatar || PROMO_THUMB_LIVE;
    const title = vsLabel
        ? `⚔️ ${vsLabel} — PK is LIVE!`
        : `⚔️ ${firstName(hostName)} started a PK battle!`;
    return {
        title,
        body: "Two creators battling live — tap to watch, cheer & win Silver 🏆🔥",
        link: route,
        route,
        type: "pk_battle",
        senderId: hostUserId ? String(hostUserId) : "",
        senderAvatar: img,
        imageUrl: img,
        data: { roomId: String(roomId || ""), joinFree: "true" },
    };
}

/** Classroom live */
export function classroomLivePayload({ hostName, hostAvatar, roomId, hostUserId }) {
    const route = classroomRoute(roomId);
    const img = hostAvatar || PROMO_THUMB_LIVE;
    return {
        title: `🎓 ${firstName(hostName)} is teaching LIVE!`,
        body: "Class is in session — tap to join before seats fill 📖✨",
        link: route,
        route,
        type: "classroom_live",
        senderId: hostUserId ? String(hostUserId) : "",
        senderAvatar: img,
        imageUrl: img,
        data: { roomId: String(roomId || "") },
    };
}

/** Generic live broadcast router */
export function liveBroadcastPayload({ hostName, hostAvatar, roomId, kind = "yolo", hostUserId }) {
    if (kind === "pk") {
        return pkBattleLivePayload({ hostName, hostAvatar, roomId, hostUserId });
    }
    if (kind === "classroom") {
        return classroomLivePayload({ hostName, hostAvatar, roomId, hostUserId });
    }
    return yoloLiveTalkPayload({ hostName, hostAvatar, roomId, hostUserId });
}

/** Host opened a live room (PK / YOLO lobby) */
export function roomCreatedPayload({ hostName, hostAvatar, roomId, kind = "pk", hostUserId, roomName }) {
    const roomLabel = roomName ? String(roomName).trim().slice(0, 60) : "";
    if (kind === "yolo") {
        return yoloLiveTalkPayload({ hostName, hostAvatar, roomId, hostUserId, roomTitle: roomLabel });
    }
    const route = pkBattleRoute(roomId);
    const img = hostAvatar || PROMO_THUMB_LIVE;
    const host = firstName(hostName);
    return {
        title: roomLabel || `🔴 ${host} went LIVE!`,
        body: roomLabel
            ? `${host} opened "${roomLabel}". Tap to join the room now ⚡`
            : `${host} started a live PK room. Tap to join now 🎙️⚡`,
        link: route,
        route,
        type: "room_created",
        senderId: hostUserId ? String(hostUserId) : "",
        senderAvatar: img,
        imageUrl: img,
        data: { roomId: String(roomId || "") },
    };
}

/** Study buddy connect — follow + study-buddy FCM to recipient */
export function studyBuddyConnectPayload(sender, sharedExams = []) {
    const name = firstName(sender?.name);
    const senderId = sender?._id ? String(sender._id) : "";
    const avatar = resolveActorAvatar(sender);
    const exams = (Array.isArray(sharedExams) ? sharedExams : [])
        .map((e) => String(e || "").trim())
        .filter(Boolean)
        .slice(0, 2)
        .join(", ");
    const examHint = exams ? ` for ${exams}` : "";
    return withAvatar(
        {
            title: `🤝 ${name} wants to study together!`,
            body: `New study buddy match${examHint} — connect and prep together 📚✨`,
            link: userProfileRoute(senderId),
            route: userProfileRoute(senderId),
            type: "study_buddy",
            categoryId: "aipc_messaging",
            channelId: "aipc-messaging",
            senderId,
        },
        avatar,
    );
}

/** New friend / follower */
export function newFriendFollowPayload(sender) {
    const name = firstName(sender?.name);
    const senderId = sender?._id ? String(sender._id) : "";
    const avatar = resolveActorAvatar(sender);
    return withAvatar(
        {
            title: `🎉 ${name} followed you!`,
            body: "New connection unlocked — view their profile & follow back to study together 👋✨",
            link: userProfileRoute(senderId),
            route: userProfileRoute(senderId),
            type: "follow",
            categoryId: "aipc_messaging",
            channelId: "aipc-messaging",
            senderId,
        },
        avatar,
    );
}

/** Direct message (1:1 chat) — WhatsApp-style: sender name + preview + inline Reply category. */
export function directMessagePayload(sender, previewText) {
    const name = firstName(sender?.name);
    const senderId = sender?._id ? String(sender._id) : "";
    const avatar = resolveActorAvatar(sender);
    const preview = String(previewText || "").trim().slice(0, 240);
    const route = `/(tabs)/messages?userId=${encodeURIComponent(senderId)}`;
    return withAvatar(
        {
            title: name,
            subtitle: "Message",
            body: preview || "Sent you a message",
            link: route,
            route,
            type: "message",
            categoryId: "aipc_messaging",
            channelId: "aipc-messaging",
            senderId,
            data: { senderId, bigText: preview },
        },
        avatar,
    );
}

/** Message request — receiver does not follow sender yet (Facebook Messenger style). */
export function messageRequestPayload(sender, previewText) {
    const name = firstName(sender?.name);
    const senderId = sender?._id ? String(sender._id) : "";
    const avatar = resolveActorAvatar(sender);
    const preview = String(previewText || "").trim().slice(0, 240);
    const route = `/(tabs)/messages?userId=${encodeURIComponent(senderId)}`;
    return withAvatar(
        {
            title: name,
            subtitle: "Message request",
            body: preview || "Sent you a message request",
            link: route,
            route,
            type: "message_request",
            categoryId: "aipc_messaging",
            channelId: "aipc-messaging",
            senderId,
            data: { senderId, bigText: preview, isMessageRequest: "1" },
        },
        avatar,
    );
}
