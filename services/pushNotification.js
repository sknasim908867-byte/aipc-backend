/**
 * ======================================================================================
 * 🔔 TITAN PUSH NOTIFICATION SERVICE (Firebase Admin / FCM only)
 * ======================================================================================
 * Dispatches via admin.messaging() only (send, sendEachForMulticast).
 * Errors are always logged; callers should not rely on throws for control flow.
 * ======================================================================================
 */

import admin from "../config/firebase.js";
import User from "../models/userModel.js";

const AIPC_MESSAGING_CATEGORY = "aipc_messaging";
const AIPC_ANDROID_CHANNEL = "default";

/** Firebase Admin `FirebaseMessagingError.errorInfo.code` values that mean the token must be dropped. */
const FCM_DEAD_TOKEN_CODES = new Set([
    "messaging/registration-token-not-registered",
    "messaging/invalid-registration-token",
]);

/**
 * True when FCM reports the device token is no longer valid (app uninstalled,
 * token rotated, etc.). Matching these errors triggers DB cleanup so we stop
 * storing dead tokens.
 */
export function isUnregisteredFcmError(err) {
    if (!err) return false;
    const code = String(err.code || err.errorInfo?.code || "").trim();
    if (FCM_DEAD_TOKEN_CODES.has(code)) return true;
    const msg = String(err.message || err);
    const blob = `${msg} ${code}`.toLowerCase();
    if (blob.includes("requested entity was not found")) return true;
    if (blob.includes("unregistered")) return true;
    if (blob.includes("registration-token-not-registered")) return true;
    if (blob.includes("invalid-registration-token")) return true;
    return false;
}

/**
 * Remove one dead FCM token from User.fcmToken (legacy) and from User.fcmTokens map values.
 */
export async function removeDeadFcmTokenFromDb(rawToken) {
    const token = String(rawToken || "").trim();
    if (!token) return;

    try {
        await User.updateMany({ fcmToken: token }, { $set: { fcmToken: null } });

        const docs = await User.find({
            $expr: {
                $gt: [
                    {
                        $size: {
                            $filter: {
                                input: { $objectToArray: { $ifNull: ["$fcmTokens", {}] } },
                                as: "pair",
                                cond: { $eq: ["$$pair.v", token] },
                            },
                        },
                    },
                    0,
                ],
            },
        })
            .select("_id +fcmToken +fcmTokens")
            .lean();

        for (const doc of docs) {
            const unset = {};
            const ft = doc.fcmTokens;
            if (ft && typeof ft === "object" && !(ft instanceof Map)) {
                for (const [k, v] of Object.entries(ft)) {
                    if (String(v).trim() === token) unset[`fcmTokens.${k}`] = "";
                }
            } else if (ft instanceof Map) {
                for (const [k, v] of ft.entries()) {
                    if (String(v).trim() === token) unset[`fcmTokens.${k}`] = "";
                }
            }
            const update = {};
            if (Object.keys(unset).length) update.$unset = unset;
            if (doc.fcmToken === token) {
                update.$set = { ...(update.$set || {}), fcmToken: null };
            }
            if (Object.keys(update).length) {
                await User.updateOne({ _id: doc._id }, update);
            }
        }
    } catch (e) {
        console.warn(
            "[FCM] Dead token DB cleanup failed:",
            e?.message || e,
            `(token …${token.slice(-10)})`,
        );
    }
}

/**
 * Maps `payload.type` to `user.notificationPrefs` key.
 * `null` = do not block (account/security/system messages).
 */
function notificationTypeToPrefKey(type) {
    const t = String(type || "system").toLowerCase();
    const map = {
        like: "likes",
        comment: "comments",
        follow: "follows",
        bank_publish: "newPosts",
        room_created: "newPosts",
        bank_import: "newPosts",
        inactivity: "marketing",
        daily_reward: "marketing",
        job_alert: "marketing",
        battle_alert: "marketing",
        friend_activity: "marketing",
        yolo_live: "marketing",
        pk_battle: "marketing",
    };
    return map[t] ?? null;
}

async function recipientAllowsNotificationType(fcmToken, payloadType) {
    const prefKey = notificationTypeToPrefKey(payloadType);
    if (!prefKey) return true;

    const user = await User.findOne({ fcmToken: String(fcmToken).trim() })
        .select("notificationPrefs")
        .lean();
    if (!user) return true;

    const prefs = user.notificationPrefs || {};
    return prefs[prefKey] !== false;
}

async function filterTokensByNotificationPrefs(tokens, payloadType) {
    const prefKey = notificationTypeToPrefKey(payloadType);
    if (!prefKey || !tokens.length) return tokens;

    const users = await User.find({ fcmToken: { $in: tokens } })
        .select("+fcmToken notificationPrefs")
        .lean();

    const byToken = new Map(users.filter((u) => u.fcmToken).map((u) => [u.fcmToken, u]));
    return tokens.filter((t) => {
        const u = byToken.get(t);
        if (!u) return true;
        const prefs = u.notificationPrefs || {};
        return prefs[prefKey] !== false;
    });
}

/**
 * FCM `data` payload: all values must be strings.
 */
function stringifyDataValue(v) {
    if (v === undefined || v === null) return "";
    if (typeof v === "string") return v;
    return String(v);
}

function buildDataPayload(payload) {
    const data = {
        link: stringifyDataValue(payload.link ?? "/notifications"),
        type: stringifyDataValue(payload.type ?? "system"),
        click_action: "FLUTTER_NOTIFICATION_CLICK",
    };
    if (payload.route != null && payload.route !== "") {
        data.route = stringifyDataValue(payload.route);
    }
    if (payload.postId != null && payload.postId !== "") {
        data.postId = stringifyDataValue(payload.postId);
    }
    if (payload.senderId != null && payload.senderId !== "") {
        data.senderId = stringifyDataValue(payload.senderId);
    }
    if (payload.importerId != null && payload.importerId !== "") {
        data.importerId = stringifyDataValue(payload.importerId);
    }
    if (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)) {
        for (const [k, v] of Object.entries(payload.data)) {
            data[k] = stringifyDataValue(v);
        }
    }
    // After data merge so categoryId cannot be clobbered by nested `data`
    if (String(payload.type ?? "") === "follow") {
        data.categoryId = stringifyDataValue(AIPC_MESSAGING_CATEGORY);
    }
    if (payload.categoryId != null && payload.categoryId !== "") {
        data.categoryId = stringifyDataValue(payload.categoryId);
    }
    if (payload.imageUrl != null && payload.imageUrl !== "") {
        data.imageUrl = stringifyDataValue(payload.imageUrl);
    }
    if (payload.videoUrl != null && payload.videoUrl !== "") {
        data.videoUrl = stringifyDataValue(payload.videoUrl);
    }
    return data;
}

/** Non-empty HTTPS URL for rich notification avatars */
function avatarUrl(payload) {
    const u = payload?.senderAvatar;
    if (typeof u !== "string" || !u.trim()) return null;
    const s = u.trim();
    if (!/^https?:\/\//i.test(s)) return null;
    return s;
}

/** Rich image: explicit `imageUrl` (e.g. admin broadcast) or social `senderAvatar`. */
function richNotificationImageUrl(payload) {
    const direct = payload?.imageUrl;
    if (typeof direct === "string" && direct.trim() && /^https?:\/\//i.test(direct.trim())) {
        return direct.trim();
    }
    return avatarUrl(payload);
}

async function sendFCMSingle(token, payload) {
    const data = buildDataPayload(payload);
    const title = payload.title || "AIPC";
    const body = payload.body || "You have a new notification";
    const img = richNotificationImageUrl(payload);

    const message = {
        token,
        notification: { title, body },
        data,
        webpush: {
            notification: {
                title,
                body,
                icon: img || "https://aipcportal.in/icon-192x192.png",
                badge: "https://aipcportal.in/badge-72x72.png",
                ...(img ? { image: img } : {}),
                click_action: payload.link || "/notifications",
            },
            fcm_options: {
                link: payload.link || "/notifications",
            },
        },
        android: {
            priority: "high",
            notification: {
                channelId: AIPC_ANDROID_CHANNEL,
                defaultSound: true,
                defaultVibrateTimings: true,
                sound: "default",
                click_action: "FLUTTER_NOTIFICATION_CLICK",
                ...(img ? { imageUrl: img } : {}),
            },
        },
        ...(img
            ? {
                  apns: {
                      payload: {
                          aps: {
                              "mutable-content": 1,
                              sound: "default",
                          },
                      },
                      fcmOptions: {
                          imageUrl: img,
                      },
                  },
              }
            : {}),
    };

    try {
        await admin.messaging().send(message);
    } catch (err) {
        console.error(`[FCM-FATAL] Failed to send push to ${token} | Reason: ${err.message}`);
        if (isUnregisteredFcmError(err)) {
            void removeDeadFcmTokenFromDb(token);
        }
    }
}

async function sendFCMMulticast(tokens, payload) {
    const data = buildDataPayload(payload);
    const title = payload.title || "AIPC";
    const body = payload.body || "You have a new notification";
    const img = richNotificationImageUrl(payload);

    const message = {
        tokens,
        notification: { title, body },
        data,
        webpush: {
            notification: {
                title,
                body,
                icon: img || "https://aipcportal.in/icon-192x192.png",
                ...(img ? { image: img } : {}),
            },
            fcm_options: {
                link: payload.link || "/notifications",
            },
        },
        android: {
            priority: "high",
            notification: {
                channelId: AIPC_ANDROID_CHANNEL,
                defaultSound: true,
                defaultVibrateTimings: true,
                ...(img ? { imageUrl: img } : {}),
            },
        },
        ...(img
            ? {
                  apns: {
                      payload: {
                          aps: {
                              "mutable-content": 1,
                              sound: "default",
                          },
                      },
                      fcmOptions: {
                          imageUrl: img,
                      },
                  },
              }
            : {}),
    };

    try {
        const result = await admin.messaging().sendEachForMulticast(message);
        if (result.failureCount > 0) {
            result.responses.forEach((r, i) => {
                if (!r.success) {
                    const t = tokens[i];
                    const reason = r.error?.message || String(r.error || "unknown");
                    console.error(`[FCM-FATAL] Failed to send push to ${t} | Reason: ${reason}`);
                    if (r.error && isUnregisteredFcmError(r.error)) {
                        void removeDeadFcmTokenFromDb(t);
                    }
                }
            });
        }
    } catch (err) {
        console.error(`[FCM-FATAL] Failed to send push (multicast) | Reason: ${err.message}`);
    }
}

/**
 * Send a single push notification via FCM.
 * @param {string} fcmToken - Raw FCM device token
 * @param {object} payload - { title, body, link, type, route?, postId?, senderId?, senderAvatar?, channelId?, data?, ... }
 */
export const sendPushNotification = async (fcmToken, payload) => {
    if (!fcmToken || typeof fcmToken !== "string" || !fcmToken.trim()) return;

    const allowed = await recipientAllowsNotificationType(fcmToken, payload?.type);
    if (!allowed) return;

    await sendFCMSingle(fcmToken.trim(), payload);
};

/**
 * Send push notification to multiple FCM tokens (max 500 per Firebase batch).
 * @param {string[]} tokens
 * @param {object} payload
 */
export const sendMulticastPush = async (tokens, payload) => {
    if (!tokens || tokens.length === 0) return;

    const batch = tokens.slice(0, 500).filter((t) => t && typeof t === "string" && t.trim());
    if (batch.length === 0) return;

    const afterPrefs = await filterTokensByNotificationPrefs(batch, payload?.type);
    if (afterPrefs.length === 0) return;

    await sendFCMMulticast(afterPrefs, payload);
};

/**
 * Notify a user about a follow event.
 * @param {string} recipientFcmToken
 * @param {string|{ senderName: string, senderId?: string, senderAvatar?: string }} senderOrData
 */
export const notifyFollow = async (recipientFcmToken, senderOrData) => {
    const senderName =
        typeof senderOrData === "string" ? senderOrData : senderOrData?.senderName || "Someone";
    const senderId =
        typeof senderOrData === "object" && senderOrData?.senderId != null
            ? String(senderOrData.senderId)
            : "";
    const senderAvatar =
        typeof senderOrData === "object" && senderOrData?.senderAvatar
            ? String(senderOrData.senderAvatar).trim()
            : "";
    await sendPushNotification(recipientFcmToken, {
        title: `${senderName} started following you`,
        body: "Tap to view their profile",
        link: "/notifications",
        type: "follow",
        categoryId: AIPC_MESSAGING_CATEGORY,
        channelId: "aipc-messaging",
        senderId,
        ...(senderAvatar ? { senderAvatar } : {}),
    });
};

/**
 * Notify a user about a like on their post
 */
export const notifyLike = async (recipientFcmToken, senderName) => {
    await sendPushNotification(recipientFcmToken, {
        title: `${senderName} liked your post`,
        body: "Your post is getting traction!",
        link: "/notifications",
        type: "like",
    });
};

/**
 * Notify a user about a comment on their post.
 * @param {string} recipientFcmToken
 * @param {string|{ senderName: string, postId: string, senderAvatar?: string }} senderOrData
 */
export const notifyComment = async (recipientFcmToken, senderOrData) => {
    const senderName =
        typeof senderOrData === "string" ? senderOrData : senderOrData?.senderName || "Someone";
    const postId =
        typeof senderOrData === "object" && senderOrData?.postId != null
            ? String(senderOrData.postId)
            : "";
    const senderAvatar =
        typeof senderOrData === "object" && senderOrData?.senderAvatar
            ? String(senderOrData.senderAvatar).trim()
            : "";
    await sendPushNotification(recipientFcmToken, {
        title: `${senderName} commented on your post`,
        body: "Check out what they said",
        link: "/notifications",
        type: "comment",
        categoryId: AIPC_MESSAGING_CATEGORY,
        channelId: "aipc-messaging",
        postId,
        ...(senderAvatar ? { senderAvatar } : {}),
    });
};

/**
 * Notify a bank sharer that someone imported their bank.
 * @param {string} sharerToken - FCM token of the bank sharer
 * @param {object} data - { importerName, importerPhoto, bankTitle, postId, importerId }
 */
export const notifyBankImport = async (sharerToken, data) => {
    const { importerName, bankTitle, postId, importerId } = data;
    await sendPushNotification(sharerToken, {
        title: `📥 ${importerName} imported your bank!`,
        body: `"${bankTitle}" — tap to follow them back`,
        link: `/notifications`,
        type: "bank_import",
        postId: postId || "",
        importerId: importerId || "",
    });
};

/**
 * Notify followers that a user they follow published/shared a new bank.
 */
export const notifyBankPublish = async (followerTokens, data) => {
    const { publisherName, bankTitle, questionCount, postId } = data;
    await sendMulticastPush(followerTokens, {
        title: `📚 New bank from ${publisherName}`,
        body: `"${bankTitle}" • ${questionCount} questions — tap to import!`,
        link: `/feed`,
        type: "bank_publish",
        postId: postId || "",
    });
};

/**
 * Notify a bank creator that someone purchased full access to their paid bank.
 */
export const notifyBankPurchase = async (creatorToken, data) => {
    const { buyerName, bankTitle, earning, bankId } = data;
    await sendPushNotification(creatorToken, {
        title: `💰 ${buyerName} bought your bank!`,
        body: `"${bankTitle}" — you earned ${earning} 🪙 Gold Coins`,
        link: `/spg/bank`,
        type: "bank_import",
    });
};

/**
 * Notify a bank creator that their bank was flagged for suspicious activity.
 */
export const notifyBankFlagged = async (creatorToken, data) => {
    const { bankTitle, isBanned, days } = data;
    const body = isBanned
        ? `"${bankTitle}" removed. You're banned from paid publishing for ${days} days.`
        : `"${bankTitle}" flagged for review and temporarily removed from feed.`;
    await sendPushNotification(creatorToken, {
        title: `⚠️ Suspicious Activity Detected`,
        body,
        link: `/spg/bank`,
        type: "system",
    });
};

/**
 * Notify a user that they've been banned from paid publishing.
 */
export const notifyBankBanned = async (creatorToken, data) => {
    const { bankTitle, days } = data;
    await sendPushNotification(creatorToken, {
        title: `🚫 Paid Publishing Banned — ${days} Days`,
        body: `Your bank "${bankTitle}" was removed. You cannot publish paid banks for ${days} days. Be careful with suspicious activity.`,
        link: `/spg/bank`,
        type: "system",
    });
};

/**
 * Notify all active users (multicast) that a new live battle room was created.
 * @param {string[]} followerTokens - FCM tokens of users to notify
 * @param {{ hostName: string, roomId: string, topic?: string }} data
 */
export const notifyRoomCreated = async (followerTokens, data) => {
    const { hostName, roomId, topic } = data;
    await sendMulticastPush(followerTokens, {
        title: `🎮 New Battle Room by ${hostName}`,
        body: topic
            ? `Topic: ${topic} — Join now and compete live!`
            : "A live battle room just opened — join now!",
        link: `/live/${roomId}`,
        type: "room_created",
    });
};

/**
 * Notify a specific user that their account has been deleted or banned by admin.
 * @param {string} userFcmToken
 * @param {{ reason?: string }} data
 */
export const notifyUserDeleted = async (userFcmToken, data = {}) => {
    const { reason } = data;
    await sendPushNotification(userFcmToken, {
        title: `🚨 Account Action Required`,
        body: reason
            ? `Your account has been affected: ${reason}`
            : "Your account has been removed by an administrator.",
        link: `/auth`,
        type: "user_deleted",
    });
};

/**
 * Broadcast to all followers of a user that they created or joined a PK Battle Room.
 *
 * The `route` field in the notification data is consumed by the app's
 * extractRoute() helper → router.push('/pk-battle/:roomId') so tapping
 * the notification or the in-app banner "Join" button takes the follower
 * directly into the live room.  Joining via this link is FREE — no Gold deducted.
 *
 * @param {string[]} followerTokens - FCM device tokens of the user's followers
 * @param {{
 *   userName:   string,
 *   userAvatar: string,   HTTPS avatar URL (shown as rich notification image)
 *   roomId:     string,
 *   action:     'created' | 'joined'
 * }} data
 */
export const broadcastPkBattleJoin = async (followerTokens, data) => {
    if (!followerTokens || followerTokens.length === 0) return;

    const { userName = "Someone", userAvatar = "", roomId, action = "created" } = data;
    if (!roomId) return;

    const verb = action === "joined" ? "joined" : "opened";
    const route = `/pk-battle/${roomId}`;

    await sendMulticastPush(followerTokens, {
        title: `⚔️ ${userName} ${verb} a Battle Room!`,
        body: "Tap Join — entry is FREE for you! 🎮",
        link: route,
        route, // consumed by extractRoute() in usePushNotifications
        type: "pk_battle",
        senderAvatar: userAvatar,
        channelId: "default",
        data: {
            roomId,
            action,
            userName,
            joinFree: "true", // frontend reads this to skip Gold deduction
        },
    });
};
