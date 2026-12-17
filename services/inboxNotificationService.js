/**
 * Persists push notifications into the SocialNotification inbox so users
 * see admin/cron/system alerts in the app notification tab — not just lock screen.
 */

import User from "../models/userModel.js";
import { bufferNotification } from "./notificationBuffer.js";
import {
    buildInboxTopicKey,
    canSendPushTopicToday,
    isBroadcastNotificationType,
    markPushTopicToday,
} from "./pushDailyDedupeService.js";

let cachedSystemSenderId = null;

async function resolveSystemSenderId() {
    if (cachedSystemSenderId) return cachedSystemSenderId;
    try {
        const u = await User.findOne({ role: { $in: ["admin", "superadmin"] } })
            .select("_id")
            .lean();
        cachedSystemSenderId = u?._id || null;
    } catch {
        cachedSystemSenderId = null;
    }
    return cachedSystemSenderId;
}

/**
 * @param {string|import('mongoose').Types.ObjectId} userId
 * @param {object} payload
 */
export async function persistInboxForUser(userId, payload = {}) {
    if (!userId) return;

    const notifType = String(payload.type || "system").toLowerCase();
    let inboxTopicKey = null;
    if (isBroadcastNotificationType(notifType)) {
        inboxTopicKey = buildInboxTopicKey(payload);
        if (!(await canSendPushTopicToday(userId, inboxTopicKey))) return;
    }

    const {
        type = "system",
        title,
        body,
        message,
        link,
        route,
        imageUrl,
        senderId,
        postId,
        meta,
    } = payload;

    const msg = String(message || body || title || "New notification").slice(0, 200);
    const deepLink = String(route || link || "/notifications").slice(0, 300);
    const sender = senderId || (await resolveSystemSenderId());

    const doc = {
        recipient: userId,
        type: String(type).slice(0, 64),
        message: msg,
        link: deepLink,
        ...(title ? { title: String(title).slice(0, 128) } : {}),
        ...(imageUrl ? { imageUrl: String(imageUrl).slice(0, 512) } : {}),
        ...(postId ? { post: postId } : {}),
        ...(meta && typeof meta === "object" ? { meta } : {}),
    };

    if (sender) doc.sender = sender;

    await bufferNotification(doc);

    if (inboxTopicKey) {
        await markPushTopicToday(userId, inboxTopicKey, "inbox");
    }
}

/**
 * @param {Array<string|import('mongoose').Types.ObjectId>} userIds
 * @param {object} payload
 */
export async function persistInboxBatch(userIds, payload = {}) {
    if (!Array.isArray(userIds) || !userIds.length) return;
    const unique = [...new Set(userIds.map((id) => String(id)).filter(Boolean))];
    await Promise.all(unique.map((uid) => persistInboxForUser(uid, payload)));
}

/** Build inbox payload from an FCM/admin push payload object. */
export function inboxPayloadFromPush(push = {}) {
    const nested = push.data && typeof push.data === "object" ? push.data : {};
    return {
        type: push.type || "system",
        title: push.title,
        body: push.body,
        message: push.body || nested.bigText || push.title,
        link: push.link,
        route: push.route,
        imageUrl: push.imageUrl || push.senderAvatar,
        senderId: push.senderId,
        postId: push.postId,
        meta: {
            actionLabel: nested.actionLabel,
            badge: nested.badge,
            promoId: nested.promoId,
            timerEndsAt: nested.timerEndsAt,
            videoUrl: nested.videoUrl,
        },
    };
}
