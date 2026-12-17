/**
 * Push exam countdown posts to users whose targetExams match the exam name.
 */
import mongoose from "mongoose";
import User from "../models/userModel.js";
import {
    sendMulticastPush,
    collectFcmTokensFromLeanUser,
    userAllowsNotificationPush,
} from "./pushNotification.js";
import { postRoute } from "../utils/notificationDeepLinks.js";
import { resolveActorAvatar } from "./engagementPushService.js";

const CHUNK = 400;

function firstName(name) {
    const s = String(name || "").trim();
    if (!s) return "Someone";
    return s.split(/\s+/)[0] || s;
}

function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Build cohort regex — matches any user targetExam containing examName (case-insensitive). */
function targetExamMatchFilter(examName) {
    const trimmed = String(examName || "").trim();
    if (!trimmed) return null;
    const re = new RegExp(escapeRegex(trimmed), "i");
    return { targetExams: re };
}

export function examCountdownPushPayload(author, post, { examName, prizeText, previewImageUrl }) {
    const name = firstName(author?.name);
    const postId = post?._id ? String(post._id) : "";
    const route = postRoute(postId);
    const avatar = resolveActorAvatar(author);
    const examLabel = String(examName || post?.examCountdownMeta?.examName || "Exam").trim();
    const prize = String(prizeText || post?.examCountdownMeta?.prizeText || "").trim();
    const body = prize
        ? `${name} shared "${examLabel}" — ${prize}. Tap to see countdown ⏳`
        : `${name} posted an exam alert for "${examLabel}". Tap to view ⏳`;
    return {
        title: `📢 ${examLabel} — countdown started!`,
        body,
        link: route,
        route,
        type: "exam_countdown",
        channelId: "aipc-default",
        senderId: author?._id ? String(author._id) : "",
        senderAvatar: avatar,
        imageUrl: previewImageUrl || avatar || "",
        postId,
        data: {
            type: "exam_countdown",
            postId,
            examName: examLabel,
        },
    };
}

/**
 * Notify users preparing for the same exam (targetExams match). Non-blocking.
 * @returns {Promise<number>} tokens targeted
 */
export async function pushExamCountdownToTargetUsers(author, post, meta = {}) {
    const authorId = String(author?._id || author?.id || "");
    const examName = String(meta.examName || post?.examCountdownMeta?.examName || "").trim();
    const match = targetExamMatchFilter(examName);
    if (!match || !authorId) return 0;

    const previewImageUrl =
        meta.previewImageUrl ||
        post?.imageUrl ||
        post?.r2MediaUrl ||
        "";

    const payload = examCountdownPushPayload(author, post, {
        examName,
        prizeText: meta.prizeText,
        previewImageUrl,
    });

    let sent = 0;
    let skip = 0;
    const query = {
        ...match,
        accountDeletedAt: null,
        _id: { $ne: new mongoose.Types.ObjectId(authorId) },
        $or: [
            { fcmToken: { $exists: true, $nin: [null, ""] } },
            { fcmTokens: { $exists: true, $ne: {} } },
        ],
    };

    while (true) {
        const users = await User.find(query)
            .select("+fcmToken +fcmTokens notificationPrefs")
            .sort({ _id: 1 })
            .skip(skip)
            .limit(CHUNK)
            .lean();

        if (!users.length) break;

        const tokens = [];
        for (const u of users) {
            if (!userAllowsNotificationPush(u.notificationPrefs, "exam_alert")) continue;
            tokens.push(...collectFcmTokensFromLeanUser(u));
        }

        const unique = [...new Set(tokens)];
        if (unique.length) {
            await sendMulticastPush(unique, payload);
            sent += unique.length;
        }

        skip += users.length;
        if (users.length < CHUNK) break;
    }

    return sent;
}

function daysUntilExam(examDate) {
    const ms = new Date(examDate).getTime() - Date.now();
    if (ms <= 0) return 0;
    return Math.ceil(ms / 86400000);
}

/** Once per day per post — gentle prep reminder (not the same as initial alert). */
export function examCountdownDailyReminderPayload(post) {
    const postId = post?._id ? String(post._id) : "";
    const route = postRoute(postId);
    const examLabel = String(post?.examCountdownMeta?.examName || post?.targetExams?.[0] || "Exam").trim();
    const examDate = post?.examCountdownMeta?.examDate || post?.expiresAt;
    const days = examDate ? daysUntilExam(examDate) : 0;
    const previewImageUrl = post?.imageUrl || post?.r2MediaUrl || "";
    const daysTxt = days > 0 ? `${days} day${days === 1 ? "" : "s"} left` : "Exam soon";

    return {
        title: `⏳ ${examLabel} — ${daysTxt}`,
        body: `Daily prep reminder. Open the countdown & stay on track 📚`,
        link: route,
        route,
        type: "exam_countdown",
        channelId: "aipc-default",
        imageUrl: previewImageUrl,
        postId,
        data: {
            type: "exam_countdown",
            postId,
            examName: examLabel,
            reminder: "daily",
        },
    };
}

export async function pushExamCountdownDailyReminder(post) {
    const examName = String(post?.examCountdownMeta?.examName || post?.targetExams?.[0] || "").trim();
    const match = targetExamMatchFilter(examName);
    if (!match) return 0;

    const authorId = String(post?.author?._id || post?.author || "");
    const payload = examCountdownDailyReminderPayload(post);

    let sent = 0;
    let skip = 0;
    const query = {
        ...match,
        accountDeletedAt: null,
        ...(authorId && mongoose.isValidObjectId(authorId)
            ? { _id: { $ne: new mongoose.Types.ObjectId(authorId) } }
            : {}),
        $or: [
            { fcmToken: { $exists: true, $nin: [null, ""] } },
            { fcmTokens: { $exists: true, $ne: {} } },
        ],
    };

    while (true) {
        const users = await User.find(query)
            .select("+fcmToken +fcmTokens notificationPrefs")
            .sort({ _id: 1 })
            .skip(skip)
            .limit(CHUNK)
            .lean();

        if (!users.length) break;

        const tokens = [];
        for (const u of users) {
            if (!userAllowsNotificationPush(u.notificationPrefs, "exam_alert")) continue;
            tokens.push(...collectFcmTokensFromLeanUser(u));
        }

        const unique = [...new Set(tokens)];
        if (unique.length) {
            await sendMulticastPush(unique, payload);
            sent += unique.length;
        }

        skip += users.length;
        if (users.length < CHUNK) break;
    }

    return sent;
}
