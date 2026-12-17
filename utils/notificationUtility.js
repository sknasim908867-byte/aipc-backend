/**
 * ======================================================================================
 * 🔔 AIPC NOTIFICATION UTILITY (FCM Retention Engine — 100% Free, Zero Redis)
 * ======================================================================================
 * Author      : Nasim Bhay
 * Description : Class-based wrapper around Firebase Admin SDK.
 *               Provides domain-specific push methods for every AIPC feature.
 *               INTENTIONALLY has NO Redis dependency — all state lives in FCM/DB.
 *
 * Usage:
 *   import NotificationUtility from "../utils/notificationUtility.js";
 *
 *   // Single send
 *   await NotificationUtility.sendPush(token, "Title", "Body", { link: "/jobs" });
 *
 *   // Domain helpers
 *   await NotificationUtility.notifyNewJob([token1, token2], "Radiotherapy Physicist");
 *   await NotificationUtility.notifyLiveRoom(tokens, "Nasim", "Anatomy MCQs", "room_abc");
 * ======================================================================================
 */

import admin from "../config/firebase.js";
import { isUnregisteredFcmError, removeDeadFcmTokenFromDb } from "../services/pushNotification.js";
import { pkBattleRoute, yoloRoomRoute, classroomRoute, ROUTES } from "./notificationDeepLinks.js";

// ── Shared constants ─────────────────────────────────────────────────────────

const ICON  = "https://aipcportal.in/icon-192x192.png";
const BADGE = "https://aipcportal.in/badge-72x72.png";
const BASE_LINK = "https://aipcportal.in";

const resolveFcmLink = (link) => {
    if (!link) return `${BASE_LINK}/notifications`;
    if (/^https?:\/\//i.test(link) || /^[a-z][a-z0-9+.-]*:\/\//i.test(link)) return link;
    return `${BASE_LINK}${link}`;
};

// ── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Build a single-device FCM message object.
 */
const _buildSingle = (token, title, body, data = {}) => ({
    token,
    notification: { title, body },
    data: {
        link:         data.link  || "/notifications",
        type:         data.type  || "system",
        click_action: "FLUTTER_NOTIFICATION_CLICK",
        ...Object.fromEntries(
            Object.entries(data).map(([k, v]) => [k, String(v)])
        ),
    },
    webpush: {
        notification: {
            title,
            body,
            icon:               ICON,
            badge:              BADGE,
            image:              data.imageUrl || undefined,
            requireInteraction: Boolean(data.requireInteraction),
            vibrate:            data.vibrate || [200, 100, 200],
            tag:                `aipc-${data.type || "system"}`,
            renotify:           true,
            actions:            data.actions || [],
        },
        fcm_options: { link: resolveFcmLink(data.link) },
    },
    android: {
        priority: "high",
        notification: {
            channelId: "default",
            defaultSound: true,
            defaultVibrateTimings: true,
            sound:        "default",
            click_action: "FLUTTER_NOTIFICATION_CLICK",
            image:        data.imageUrl || undefined,
        },
    },
    apns: {
        payload: {
            aps: { sound: "default", badge: 1, "content-available": 1 },
        },
    },
});

/**
 * Build a multicast FCM message (max 500 tokens per Firebase spec).
 */
const _buildMulticast = (tokens, title, body, data = {}) => ({
    tokens: tokens.slice(0, 500).filter(Boolean),
    notification: { title, body },
    data: {
        link: data.link || "/notifications",
        type: data.type || "system",
    },
    webpush: {
        notification: {
            title,
            body,
            icon:               ICON,
            badge:              BADGE,
            image:              data.imageUrl || undefined,
            requireInteraction: Boolean(data.requireInteraction),
            vibrate:            data.vibrate || [200, 100, 200],
            tag:                `aipc-${data.type || "system"}`,
            renotify:           true,
            actions:            data.actions || [],
        },
        fcm_options: { link: resolveFcmLink(data.link) },
    },
    android: {
        priority: "high",
        notification: {
            channelId: "default",
            defaultSound: true,
            defaultVibrateTimings: true,
            sound: "default",
            image: data.imageUrl || undefined,
        },
    },
});

// ── Silent-fail wrapper (Firebase Admin only) ───────────────────────────────

const _safeSend = async (label, fn, token = null) => {
    try {
        return await fn();
    } catch (err) {
        if (token) {
            console.error(`[FCM-FATAL] Failed to send push to ${token} | Reason: ${err.message}`);
            if (isUnregisteredFcmError(err)) void removeDeadFcmTokenFromDb(token);
        } else {
            console.error(`[FCM-FATAL] Failed to send push (${label}) | Reason: ${err.message}`);
        }
        return null;
    }
};

// ── NotificationUtility class ────────────────────────────────────────────────

class NotificationUtility {

    // ── Core primitives ──────────────────────────────────────────────────────

    /**
     * Send a push notification to a single FCM device token.
     *
     * @param {string} token    FCM device token
     * @param {string} title    Notification title
     * @param {string} body     Notification body
     * @param {object} data     Optional extra fields: { link, type, imageUrl, actions, ... }
     * @returns {Promise<string|null>} Firebase message ID or null on failure
     */
    static async sendPush(token, title, body, data = {}) {
        if (!token || !title || !body) return null;
        return _safeSend(
            "sendPush",
            () => admin.messaging().send(_buildSingle(token, title, body, data)),
            token
        );
    }

    /**
     * Send the same push notification to multiple FCM device tokens.
     * Automatically fans out in 500-token batches (Firebase multicast limit).
     *
     * @param {string[]} tokens   Array of FCM device tokens
     * @param {string}   title
     * @param {string}   body
     * @param {object}   data     Optional extra fields
     * @returns {Promise<number>} Total tokens targeted
     */
    static async sendMulticast(tokens, title, body, data = {}) {
        if (!tokens?.length) return 0;

        const validTokens = tokens.filter(Boolean);
        if (validTokens.length === 0) return 0;

        let totalSent = 0;
        const BATCH = 500;

        for (let i = 0; i < validTokens.length; i += BATCH) {
            const batch = validTokens.slice(i, i + BATCH);
            const msg = _buildMulticast(batch, title, body, data);
            try {
                const result = await admin.messaging().sendEachForMulticast(msg);
                if (result.failureCount > 0) {
                    result.responses.forEach((r, j) => {
                        if (!r.success) {
                            const t = batch[j];
                            const reason = r.error?.message || String(r.error || "unknown");
                            console.error(`[FCM-FATAL] Failed to send push to ${t} | Reason: ${reason}`);
                            if (r.error && isUnregisteredFcmError(r.error)) void removeDeadFcmTokenFromDb(t);
                        }
                    });
                }
            } catch (err) {
                console.error(`[FCM-FATAL] Failed to send push (sendMulticast batch) | Reason: ${err.message}`);
            }
            totalSent += batch.length;
        }

        return totalSent;
    }

    // ── Job Portal ────────────────────────────────────────────────────────────

    /**
     * Notify multiple users about a new Radiotherapy job vacancy.
     * Call this from your job controller when a new vacancy is saved to DB.
     *
     * @param {string[]} tokens      FCM tokens of users to alert
     * @param {string}   jobTitle    e.g. "Radiotherapy Physicist — AIIMS Delhi"
     * @param {object}   opts        { location?, deadline?, link? }
     */
    static async notifyNewJob(tokens, jobTitle, opts = {}) {
        const { location = "India", link = "/jobs" } = opts;
        console.log(`📢 [FCM:notifyNewJob] Notifying ${tokens.length} users → "${jobTitle}"`);

        return this.sendMulticast(
            tokens,
            `🚨 New Vacancy! ${jobTitle}`,
            `Post open in ${location}. Apply before the deadline!`,
            { link, type: "job_alert", requireInteraction: true, actions: [
                { action: "apply", title: "📝 APPLY NOW" },
                { action: "later", title: "Later" }
            ]}
        );
    }

    // ── Live Rooms / PK Battle ────────────────────────────────────────────────

    /**
     * Notify multiple users that a live room / PK Battle has started.
     * Call from liveRoomController or liveBridgeSubscriber when a room opens.
     *
     * @param {string[]} tokens      FCM tokens of users to notify
     * @param {string}   hostName    Room host's display name
     * @param {string}   roomName    Battle topic / room name
     * @param {string}   roomId      Live room ID (used to build deep-link)
     * @param {string}   roomPhotoUrl
     */
    static async notifyLiveRoom(tokens, hostName, roomName, roomId, roomPhotoUrl = "", opts = {}) {
        if (!hostName || !roomId) return 0;
        const kind = String(opts.kind || "pk").toLowerCase();
        const route =
            kind === "yolo"
                ? yoloRoomRoute(roomId)
                : kind === "classroom"
                  ? classroomRoute(roomId)
                  : pkBattleRoute(roomId);
        const type =
            kind === "yolo" ? "yolo_live" : kind === "classroom" ? "classroom_live" : "pk_battle";

        console.log(`📢 [FCM:notifyLiveRoom] Notifying ${tokens.length} users → room "${roomId}" by "${hostName}"`);

        return this.sendMulticast(
            tokens,
            `🔥 ${hostName} is Live: ${roomName || "PK Battle"}`,
            "Join now to win Silver and climb the rank!",
            {
                link: route,
                route,
                type,
                requireInteraction: true,
                vibrate: [100, 50, 100, 50, 200],
                imageUrl: roomPhotoUrl || undefined,
                actions: [{ action: "join", title: "JOIN NOW" }],
            }
        );
    }

    // ── Social ────────────────────────────────────────────────────────────────

    /**
     * Notify a user that someone followed them.
     * @param {string} token      Recipient's FCM token
     * @param {string} senderName
     */
    static async notifyFollow(token, senderName) {
        return this.sendPush(token,
            `${senderName} started following you`,
            "Tap to view their profile",
            { link: "/notifications", type: "follow" }
        );
    }

    /**
     * Notify a user about a like on their post.
     */
    static async notifyLike(token, senderName) {
        return this.sendPush(token,
            `${senderName} liked your post`,
            "Your post is getting traction!",
            { link: "/notifications", type: "like" }
        );
    }

    /**
     * Notify a user about a comment on their post.
     */
    static async notifyComment(token, senderName) {
        return this.sendPush(token,
            `${senderName} commented on your post`,
            "Check out what they said",
            { link: "/notifications", type: "comment" }
        );
    }

    // ── Question Bank ─────────────────────────────────────────────────────────

    /**
     * Notify followers that a new bank was published.
     * @param {string[]} tokens
     * @param {{ publisherName, bankTitle, questionCount, postId }} data
     */
    static async notifyBankPublish(tokens, { publisherName, bankTitle, questionCount = 0, postId = "" }) {
        return this.sendMulticast(tokens,
            `📚 New bank from ${publisherName}`,
            `"${bankTitle}" • ${questionCount} questions — tap to import!`,
            { link: "/feed", type: "bank_publish", postId }
        );
    }

    /**
     * Notify a bank creator that someone purchased their paid bank.
     * @param {string} token
     * @param {{ buyerName, bankTitle, earning }} data
     */
    static async notifyBankPurchase(token, { buyerName, bankTitle, earning = 0 }) {
        return this.sendPush(token,
            `💰 ${buyerName} bought your bank!`,
            `"${bankTitle}" — you earned ${earning} 🪙 Gold Coins`,
            { link: "/spg/bank", type: "bank_import" }
        );
    }

    // ── System ────────────────────────────────────────────────────────────────

    /**
     * Send a generic system notification to a single user.
     */
    static async notifySystem(token, title, body, link = "/notifications") {
        return this.sendPush(token, title, body, { link, type: "system" });
    }
}

export default NotificationUtility;
