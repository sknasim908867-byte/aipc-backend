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
import {
    ROUTES,
    userProfileRoute,
    postRoute,
    pkBattleRoute,
} from "../utils/notificationDeepLinks.js";

const AIPC_MESSAGING_CATEGORY = "aipc_messaging";
const AIPC_PROMO_CATEGORY = "aipc_promo";
const AIPC_ADVENTURE_CATEGORY = "aipc_study_adventure";
const AIPC_ANDROID_CHANNEL_DEFAULT = "aipc-default";
const AIPC_ANDROID_CHANNEL_MESSAGING = "aipc-messaging";
const AIPC_ANDROID_CHANNEL_PROMO = "aipc-promo";
const AIPC_ANDROID_CHANNEL_ADVENTURE = "aipc-adventure-3d-v1";

const MESSAGING_TYPES = new Set(["follow", "like", "comment", "message", "message_request", "bank_import"]);
const ADVENTURE_TYPES = new Set([
    "study_journey_smart_focus",
    "study_journey_morning",
    "study_journey_rescue",
    "study_journey_sprint",
    "study_journey_friend_beat",
    "study_journey_timetable_slot",
    "focus_guard_slot_block",
    "focus_guard_waste",
    "pk_battle",
    "pk_room_live",
    "challenge_created",
    "challenge_result",
]);
const PROMO_TYPES = new Set([
    "admin_promo",
    "welcome_broadcast",
    "admin_broadcast",
    "study_journey_engagement",
    "promo_video",
    "inactivity",
    "job_alert",
    "kbc_daily_ca_reset",
    "exam_daily_update",
]);

/** Firebase Admin must be initialized (FIREBASE_SERVICE_ACCOUNT in .env). */
function isFirebaseReady() {
    return admin.apps.length > 0;
}
export function isValidFcmDeviceToken(token) {
    const t = String(token || "").trim();
    if (!t || t.length < 20 || t.length > 4096) return false;
    if (/^ExponentPushToken/i.test(t) || /^ExpoPushToken/i.test(t)) return false;
    return true;
}

/** Collect every valid FCM token from legacy field + multi-device map. */
export function collectFcmTokensFromLeanUser(u) {
    const out = new Set();
    const legacy = u?.fcmToken && String(u.fcmToken).trim();
    if (legacy && isValidFcmDeviceToken(legacy)) out.add(legacy);
    const ft = u?.fcmTokens;
    if (!ft || typeof ft !== "object") return [...out];
    if (ft instanceof Map) {
        for (const v of ft.values()) {
            const x = v && String(v).trim();
            if (x && isValidFcmDeviceToken(x)) out.add(x);
        }
    } else {
        for (const v of Object.values(ft)) {
            const x = v && String(v).trim();
            if (x && isValidFcmDeviceToken(x)) out.add(x);
        }
    }
    return [...out];
}

/** Send push to all devices registered for a user document. */
export async function sendPushToUser(userLean, payload) {
    const tokens = collectFcmTokensFromLeanUser(userLean);
    if (!tokens.length) return;
    if (tokens.length === 1) {
        await sendPushNotification(tokens[0], payload);
        return;
    }
    await sendMulticastPush(tokens, payload);
}

function resolveAndroidChannelId(payload) {
    if (payload?.channelId) return String(payload.channelId);
    const t = String(payload?.type ?? "").toLowerCase();
    if (MESSAGING_TYPES.has(t)) return AIPC_ANDROID_CHANNEL_MESSAGING;
    if (ADVENTURE_TYPES.has(t)) return AIPC_ANDROID_CHANNEL_ADVENTURE;
    if (PROMO_TYPES.has(t)) return AIPC_ANDROID_CHANNEL_PROMO;
    return AIPC_ANDROID_CHANNEL_DEFAULT;
}

function resolveAccentColor(payload) {
    const t = String(payload?.type ?? "").toLowerCase();
    if (t.startsWith("focus_guard") || t === "warning" || t === "ban") return "#EF4444";
    if (t.includes("pk_") || t.includes("battle") || t.includes("challenge")) return "#A855F7";
    if (t.includes("gold") || t.includes("silver") || t.includes("reward") || t.includes("promo")) return "#F59E0B";
    if (t.includes("friend") || t.includes("follow")) return "#10B981";
    return "#6366F1";
}

function resolveMessagingCategory(payload) {
    const t = String(payload?.type ?? "").toLowerCase();
    if (ADVENTURE_TYPES.has(t) || payload?.categoryId === AIPC_ADVENTURE_CATEGORY) {
        return AIPC_ADVENTURE_CATEGORY;
    }
    if (PROMO_TYPES.has(t) || payload?.categoryId === AIPC_PROMO_CATEGORY) {
        return AIPC_PROMO_CATEGORY;
    }
    if (MESSAGING_TYPES.has(t) || payload?.categoryId === AIPC_MESSAGING_CATEGORY) {
        return AIPC_MESSAGING_CATEGORY;
    }
    if (payload?.categoryId) return String(payload.categoryId);
    return null;
}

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
    if (blob.includes("not a valid fcm registration token")) return true;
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
export function notificationTypeToPrefKey(type) {
    const t = String(type || "system").toLowerCase();
    const map = {
        like: "likes",
        comment: "comments",
        follow: "follows",
        competitor_suggest: "follows",
        bank_publish: "newPosts",
        new_post: "newPosts",
        post_created: "newPosts",
        room_created: "live",
        room_live: "live",
        pk_room_live: "live",
        yolo_live: "live",
        bank_import: "newPosts",
        challenge_created: "challenges",
        challenge_joined: "challenges",
        challenge_activity: "friendActivity",
        challenge_result: "challenges",
        friend_activity: "friendActivity",
        exam_alert: "exams",
        exam_daily_update: "exams",
        exam_countdown: "exams",
        yolo_live: "live",
        pk_battle: "live",
        classroom_live: "live",
        battle_alert: "live",
        silver_daily: "coins",
        gold_loot: "coins",
        daily_reward: "coins",
        promo_video: "coins",
        inactivity: "marketing",
        job_alert: "marketing",
        study_journey_engagement: "marketing",
        study_journey_sprint: "marketing",
        study_journey_morning: "exams",
        study_journey_rescue: "exams",
        study_journey_smart_focus: "exams",
        study_journey_friend_beat: "friendActivity",
        study_journey_timetable_slot: "exams",
        focus_guard_waste: "exams",
        focus_guard_slot_block: "exams",
        admin_promo: "marketing",
        welcome_broadcast: "marketing",
        admin_broadcast: "marketing",
    };
    return map[t] ?? null;
}

/** Policy: master off + per-category off. System/account pushes always allowed. */
export function userAllowsNotificationPush(prefs, payloadType) {
    const p = prefs && typeof prefs === "object" ? prefs : {};
    if (p.pushAll === false) return false;
    const prefKey = notificationTypeToPrefKey(payloadType);
    if (!prefKey) return true;
    return p[prefKey] !== false;
}

async function findUsersForFcmTokens(tokens) {
    const tokenSet = new Set(tokens.map((t) => String(t).trim()).filter(Boolean));
    if (!tokenSet.size) return [];

    const users = await User.find({
        $or: [
            { fcmToken: { $in: [...tokenSet] } },
            { fcmTokens: { $exists: true, $ne: {} } },
        ],
    })
        .select("+fcmToken +fcmTokens notificationPrefs")
        .lean();

    return users.filter((u) => {
        for (const t of collectFcmTokensFromLeanUser(u)) {
            if (tokenSet.has(t)) return true;
        }
        return false;
    });
}

async function recipientAllowsNotificationType(fcmToken, payloadType) {
    const users = await findUsersForFcmTokens([fcmToken]);
    const user = users[0];
    if (!user) return true;
    return userAllowsNotificationPush(user.notificationPrefs, payloadType);
}

async function filterTokensByNotificationPrefs(tokens, payloadType) {
    if (!tokens.length) return tokens;

    const users = await findUsersForFcmTokens(tokens);
    const tokenToUser = new Map();
    for (const u of users) {
        for (const t of collectFcmTokensFromLeanUser(u)) {
            if (!tokenToUser.has(t)) tokenToUser.set(t, u);
        }
    }

    return tokens.filter((t) => {
        const u = tokenToUser.get(t);
        if (!u) return true;
        return userAllowsNotificationPush(u.notificationPrefs, payloadType);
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
    };
    if (payload.route != null && payload.route !== "") {
        data.route = stringifyDataValue(payload.route);
        data.url = stringifyDataValue(payload.url ?? payload.route);
    }
    if (payload.campaignId != null && payload.campaignId !== "") {
        data.campaignId = stringifyDataValue(payload.campaignId);
    }
    if (payload.examName != null && payload.examName !== "") {
        data.examName = stringifyDataValue(payload.examName);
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
    const img = richNotificationImageUrl(payload);
    if (img) {
        data.imageUrl = stringifyDataValue(img);
        data.senderAvatar = stringifyDataValue(img);
        data.avatarUrl = stringifyDataValue(img);
    }
    const cat = resolveMessagingCategory(payload);
    if (cat) {
        data.categoryId = stringifyDataValue(cat);
    } else if (payload.categoryId != null && payload.categoryId !== "") {
        data.categoryId = stringifyDataValue(payload.categoryId);
    }
    if (payload.videoUrl != null && payload.videoUrl !== "") {
        data.videoUrl = stringifyDataValue(payload.videoUrl);
    }
    if (payload.subtitle != null && payload.subtitle !== "") {
        data.subtitle = stringifyDataValue(payload.subtitle);
    }
    const pushType = String(payload.type ?? "").toLowerCase();
    const threadPeerId = payload.senderId || payload.data?.senderId;
    if (threadPeerId && (pushType === "message" || pushType === "message_request")) {
        data.tag = stringifyDataValue(`dm-${threadPeerId}`);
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

function buildApnsPayload(payload, img) {
    const category = resolveMessagingCategory(payload);
    const title = payload.title || "AIPC";
    const body = payload.body || "You have a new notification";
    const aps = {
        alert: { title, body },
        sound: "default",
        ...(img ? { "mutable-content": 1 } : {}),
        ...(category ? { category } : {}),
    };
    return {
        payload: { aps },
        ...(img ? { fcmOptions: { imageUrl: img } } : {}),
    };
}

function buildExpoFcmDataPayload(payload) {
    const title = payload.title || "AIPC";
    const body = payload.body || "You have a new notification";
    const bigText =
        payload.data && typeof payload.data === "object" && payload.data.bigText
            ? String(payload.data.bigText)
            : "";
    const displayBody = bigText.trim() || body;
    const channelId = resolveAndroidChannelId(payload);
    const cat = resolveMessagingCategory(payload);
    const data = buildDataPayload(payload);

    // expo-notifications reads title/message/channelId/categoryId from data (not FCM notification block).
    data.title = stringifyDataValue(title);
    data.message = stringifyDataValue(displayBody);
    data.channelId = stringifyDataValue(channelId);
    if (cat) data.categoryId = stringifyDataValue(cat);
    if (payload.subtitle != null && payload.subtitle !== "") {
        data.subtitle = stringifyDataValue(payload.subtitle);
    }

    return data;
}

/** Types rendered by expo-notifications (Reply / Follow actions need data-only Android FCM). */
function shouldUseExpoDataOnlyAndroid(payload) {
    const t = String(payload?.type ?? "").toLowerCase();
    if (MESSAGING_TYPES.has(t)) return true;
    if (payload?.categoryId === AIPC_MESSAGING_CATEGORY) return true;
    return false;
}

/**
 * Android FCM config.
 * Messaging/social: data-only so expo-notifications presents with category actions (Reply).
 * Promos/system: include notification block for reliable display when app is killed.
 */
function buildAndroidFcmConfig(payload, img) {
    const base = { priority: "high", ttl: 86400 };
    if (shouldUseExpoDataOnlyAndroid(payload)) {
        return base;
    }

    const title = payload.title || "AIPC";
    const body = payload.body || "You have a new notification";
    const bigText =
        payload.data && typeof payload.data === "object" && payload.data.bigText
            ? String(payload.data.bigText)
            : "";
    const displayBody = bigText.trim() || body;
    const channelId = resolveAndroidChannelId(payload);
    const color = resolveAccentColor(payload);
    const isAdventure = channelId === AIPC_ANDROID_CHANNEL_ADVENTURE;

    return {
        ...base,
        notification: {
            title,
            body: displayBody,
            channelId,
            color,
            visibility: "public",
            priority: isAdventure ? "max" : "high",
            ...(isAdventure ? {
                defaultVibrateTimings: false,
                vibrateTimingsMillis: [0, 140, 80, 220, 80, 140],
                lightSettings: {
                    color: "#7C3AED",
                    lightOnDurationMillis: 280,
                    lightOffDurationMillis: 600,
                },
            } : {}),
            ...(img ? { imageUrl: img } : {}),
        },
    };
}

async function sendFCMSingle(token, payload) {
    if (!isFirebaseReady()) {
        console.error("[FCM] Firebase Admin not initialized — push skipped (check FIREBASE_SERVICE_ACCOUNT)");
        return;
    }
    const data = buildExpoFcmDataPayload(payload);
    const title = payload.title || "AIPC";
    const body = payload.body || "You have a new notification";
    const img = richNotificationImageUrl(payload);
    const apns = buildApnsPayload(payload, img);

    const message = {
        token,
        // Data-only on mobile — expo-notifications renders with lock-screen actions + tap handling.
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
        android: buildAndroidFcmConfig(payload, img),
        ...(Object.keys(apns.payload.aps).length ? { apns } : {}),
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
    if (!isFirebaseReady()) {
        console.error("[FCM] Firebase Admin not initialized — multicast skipped");
        return;
    }
    const data = buildExpoFcmDataPayload(payload);
    const title = payload.title || "AIPC";
    const body = payload.body || "You have a new notification";
    const img = richNotificationImageUrl(payload);
    const apns = buildApnsPayload(payload, img);

    const message = {
        tokens,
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
        android: buildAndroidFcmConfig(payload, img),
        ...(Object.keys(apns.payload.aps).length ? { apns } : {}),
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
    if (!isFirebaseReady()) {
        console.error("[FCM] Firebase Admin not initialized — batch push skipped");
        return;
    }

    const CHUNK = 500;
    for (let i = 0; i < tokens.length; i += CHUNK) {
        const batch = tokens
            .slice(i, i + CHUNK)
            .filter((t) => t && typeof t === "string" && t.trim());
        if (batch.length === 0) continue;

        const afterPrefs = await filterTokensByNotificationPrefs(batch, payload?.type);
        if (afterPrefs.length === 0) continue;

        await sendFCMMulticast(afterPrefs, payload);
    }
};

/**
 * Notify a user about a follow event.
 * @param {string} recipientFcmToken
 * @param {string|{ senderName: string, senderId?: string, senderAvatar?: string }} senderOrData
 */
function resolveRecipientTokens(recipientOrToken) {
    if (!recipientOrToken) return [];
    if (typeof recipientOrToken === "string") {
        const t = recipientOrToken.trim();
        return t ? [t] : [];
    }
    if (typeof recipientOrToken === "object") {
        return collectFcmTokensFromLeanUser(recipientOrToken);
    }
    return [];
}

async function dispatchToTokens(tokens, payload) {
    if (!tokens.length) return;
    if (tokens.length === 1) {
        await sendPushNotification(tokens[0], payload);
        return;
    }
    await sendMulticastPush(tokens, payload);
}

export const notifyFollow = async (recipientOrToken, senderOrData) => {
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
    const tokens = resolveRecipientTokens(recipientOrToken);
    await dispatchToTokens(tokens, {
        title: `👋 ${senderName} started following you!`,
        body: "Congratulations! View their profile and follow back to practice together 🎉",
        link: userProfileRoute(senderId),
        route: userProfileRoute(senderId),
        type: "follow",
        categoryId: AIPC_MESSAGING_CATEGORY,
        channelId: AIPC_ANDROID_CHANNEL_MESSAGING,
        senderId,
        ...(senderAvatar ? { senderAvatar } : {}),
    });
};

/**
 * Notify a user about a like on their post
 */
export const notifyLike = async (recipientOrToken, senderOrData) => {
    const senderName =
        typeof senderOrData === "string" ? senderOrData : senderOrData?.senderName || "Someone";
    const postId =
        typeof senderOrData === "object" && senderOrData?.postId != null
            ? String(senderOrData.postId)
            : "";
    const senderId =
        typeof senderOrData === "object" && senderOrData?.senderId != null
            ? String(senderOrData.senderId)
            : "";
    const senderAvatar =
        typeof senderOrData === "object" && senderOrData?.senderAvatar
            ? String(senderOrData.senderAvatar).trim()
            : "";
    const tokens = resolveRecipientTokens(recipientOrToken);
    await dispatchToTokens(tokens, {
        title: `❤️ ${senderName.split(/\s+/)[0] || senderName} liked your post!`,
        body: "Your post is getting heat — tap to see who reacted 🔥",
        link: postRoute(postId),
        route: postRoute(postId),
        type: "like",
        categoryId: AIPC_MESSAGING_CATEGORY,
        channelId: AIPC_ANDROID_CHANNEL_MESSAGING,
        postId,
        senderId,
        ...(senderAvatar ? { senderAvatar } : {}),
    });
};

/**
 * Notify a user about a comment on their post.
 * @param {string} recipientFcmToken
 * @param {string|{ senderName: string, postId: string, senderAvatar?: string }} senderOrData
 */
export const notifyComment = async (recipientOrToken, senderOrData) => {
    const senderName =
        typeof senderOrData === "string" ? senderOrData : senderOrData?.senderName || "Someone";
    const postId =
        typeof senderOrData === "object" && senderOrData?.postId != null
            ? String(senderOrData.postId)
            : "";
    const senderId =
        typeof senderOrData === "object" && senderOrData?.senderId != null
            ? String(senderOrData.senderId)
            : "";
    const senderAvatar =
        typeof senderOrData === "object" && senderOrData?.senderAvatar
            ? String(senderOrData.senderAvatar).trim()
            : "";
    const tokens = resolveRecipientTokens(recipientOrToken);
    await dispatchToTokens(tokens, {
        title: `💬 ${senderName.split(/\s+/)[0] || senderName} commented!`,
        body: "They left a message on your post — tap to read & reply 🔥",
        link: postRoute(postId),
        route: postRoute(postId),
        type: "comment",
        categoryId: AIPC_MESSAGING_CATEGORY,
        channelId: AIPC_ANDROID_CHANNEL_MESSAGING,
        postId,
        senderId,
        ...(senderAvatar ? { senderAvatar } : {}),
    });
};

/**
 * Notify a bank sharer that someone imported their bank.
 * @param {string} sharerToken - FCM token of the bank sharer
 * @param {object} data - { importerName, importerPhoto, bankTitle, postId, importerId }
 */
export const notifyBankImport = async (sharerToken, data) => {
    const { importerName, bankTitle, postId, importerId, importerPhoto } = data;
    const avatar =
        typeof importerPhoto === "string" && importerPhoto.trim() ? importerPhoto.trim() : "";
    await sendPushNotification(sharerToken, {
        title: `📥 ${importerName} imported your bank!`,
        body: `"${bankTitle}" — tap to follow them back`,
        link: ROUTES.notifications,
        route: ROUTES.notifications,
        type: "bank_import",
        categoryId: AIPC_MESSAGING_CATEGORY,
        channelId: AIPC_ANDROID_CHANNEL_MESSAGING,
        postId: postId || "",
        senderId: importerId || "",
        importerId: importerId || "",
        ...(avatar ? { senderAvatar: avatar } : {}),
    });
};

/**
 * Notify followers that a user they follow published/shared a new bank.
 */
export const notifyBankPublish = async (followerTokens, data) => {
    const { publisherName, bankTitle, questionCount, postId } = data;
    await sendMulticastPush(followerTokens, {
        title: `📚 ${publisherName} shared a question bank!`,
        body: `"${bankTitle}" • ${questionCount} Qs — tap to import & practice now 🚀`,
        link: ROUTES.feed,
        route: ROUTES.feed,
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
        link: pkBattleRoute(roomId),
        route: pkBattleRoute(roomId),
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
        channelId: AIPC_ANDROID_CHANNEL_DEFAULT,
        data: {
            roomId,
            action,
            userName,
            joinFree: "true", // frontend reads this to skip Gold deduction
        },
    });
};
