/**
 * Normalizes admin-panel push notification bodies into FCM payload fields
 * consumed by pushNotification.js / retentionEngine.js (Expo data-only FCM).
 */

const AIPC_MESSAGING_CATEGORY = "aipc_messaging";
const AIPC_PROMO_CATEGORY = "aipc_promo";
const AIPC_ANDROID_CHANNEL_MESSAGING = "aipc-messaging";
const AIPC_ANDROID_CHANNEL_PROMO = "aipc-promo";
const SOCIAL_TYPES = new Set(["follow", "like", "comment", "message"]);

function trimStr(v, max = 2000) {
    if (v == null) return "";
    return String(v).trim().slice(0, max);
}

function optionalHttpsUrl(v) {
    const s = trimStr(v, 2000);
    if (!s) return "";
    if (!/^https:\/\//i.test(s)) return null;
    return s;
}

/**
 * @param {object} body — req.body from admin push endpoints
 * @returns {{ ok: true, payload: object } | { ok: false, message: string }}
 */
export function buildAdminPushPayloadFromBody(body = {}) {
    const title = trimStr(body.title, 128);
    const bodyText = trimStr(body.body, 2000);
    if (!title || !bodyText) {
        return { ok: false, message: "title and body are required." };
    }

    const type = trimStr(body.type || "system", 64).toLowerCase() || "system";
    const route = trimStr(body.route, 512) || undefined;
    const linkRaw = trimStr(body.link, 512);
    const link = linkRaw || route || "/notifications";

    const imageUrl = optionalHttpsUrl(body.imageUrl);
    if (body.imageUrl && !imageUrl) {
        return { ok: false, message: "imageUrl must be a valid https URL." };
    }

    const videoUrl = optionalHttpsUrl(body.videoUrl);
    if (body.videoUrl && !videoUrl) {
        return { ok: false, message: "videoUrl must be a valid https URL." };
    }

    const senderId = trimStr(body.senderId, 128) || undefined;
    const postId = trimStr(body.postId, 128) || undefined;
    const senderAvatar = optionalHttpsUrl(body.senderAvatar) || imageUrl || undefined;
    const actionLabel = trimStr(body.actionLabel, 64) || undefined;
    const bigText = trimStr(body.bigText, 4000) || undefined;
    const badge = trimStr(body.badge, 32) || undefined;
    const promoId = trimStr(body.promoId, 128) || undefined;
    const timerEndsAt = trimStr(body.timerEndsAt, 64) || undefined;

    const isSocial = SOCIAL_TYPES.has(type);
    const isPromo = type === "admin_promo" || type === "study_journey_engagement"
        || type === "welcome_broadcast" || type === "admin_broadcast";

    const payload = {
        title,
        body: bodyText,
        link,
        type,
        ...(route ? { route } : {}),
        ...(imageUrl ? { imageUrl } : {}),
        ...(senderAvatar ? { senderAvatar } : {}),
        ...(senderId ? { senderId } : {}),
        ...(postId ? { postId } : {}),
        ...(isSocial ? { categoryId: AIPC_MESSAGING_CATEGORY } : {}),
        ...(isSocial ? { channelId: AIPC_ANDROID_CHANNEL_MESSAGING } : {}),
        ...(isPromo ? { categoryId: AIPC_PROMO_CATEGORY } : {}),
        ...(isPromo ? { channelId: AIPC_ANDROID_CHANNEL_PROMO } : {}),
        data: {
            ...(actionLabel ? { actionLabel } : {}),
            ...(bigText ? { bigText } : {}),
            ...(badge ? { badge } : {}),
            ...(promoId ? { promoId } : {}),
            ...(timerEndsAt ? { timerEndsAt } : {}),
            ...(videoUrl ? { videoUrl } : {}),
        },
    };

    return { ok: true, payload };
}
