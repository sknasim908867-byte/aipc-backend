/**
 * ======================================================================================
 * 🧠 AIPC USER RETENTION ENGINE
 * ======================================================================================
 * Central FCM dispatch + automated cron-driven notification triggers.
 *
 * EXPORTS:
 *   sendAIPCNotification(userId, title, body, data)  → sends to 1 user by DB _id / userId string
 *   broadcastAIPCNotification(payload, excludeId)    → multicast to all users with fcmToken
 *   startRetentionEngine()                           → boots all cron jobs (called once from server.js)
 *
 * CRON JOBS:
 *   1. Inactivity trigger   — every 2 hours: users inactive for exactly 24–26 h → "Come Back" push
 *   2. Daily reward          — 8:00 AM IST daily: users with fcmToken → coin claim reminder
 *   3. Job alert             — exported fn: call when a new vacancy is saved to DB
 * ======================================================================================
 */

import cron        from "node-cron";
import {
    runMorningGoalPush,
    runRescuePush,
    runDailyLogPrep,
    runHourlyEngagementPush,
    runTimetableSlotPush,
    runFocusGuardMidSlotCheck,
    runSmartStudyFocusPush,
} from "./studyJourney/studyJourneyPushService.js";
import mongoose    from "mongoose";
import User             from "../models/userModel.js";
import YoloFollow       from "../models/YoloFollow.js";
import CourseEnrollment from "../models/CourseEnrollment.js";
import { resolveUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";
import {
    sendPushNotification,
    sendMulticastPush,
    sendPushToUser,
    collectFcmTokensFromLeanUser,
    userAllowsNotificationPush,
} from "./pushNotification.js";
import {
    dailySilverCoinPayload,
    goldLootPromoPayload,
    yoloLiveTalkPayload,
    pkBattleLivePayload,
    classroomLivePayload,
    roomCreatedPayload,
    recipientAllowsActivity,
} from "./engagementPushService.js";
import {
    collectFollowerUserIdsForHosts,
    loadFollowerUsersWithPushTokens,
} from "./followerReachService.js";
import {
    buildPushTopicKey,
    canSendPushTopicToday,
    filterUsersForPushTopicToday,
    isBroadcastNotificationType,
    markPushTopicToday,
} from "./pushDailyDedupeService.js";
import {
    ROUTES,
    pkBattleRoute,
    yoloRoomRoute,
    classroomRoute,
} from "../utils/notificationDeepLinks.js";
import {
    persistInboxForUser,
    persistInboxBatch,
    inboxPayloadFromPush,
} from "./inboxNotificationService.js";
import {
    getNotificationAutomationConfig,
    isAutomationEnabled,
    renderAutomationText,
} from "./notificationAutomationService.js";

/** Dedupe FCM tokens across many user documents (multi-device). */
function collectTokensFromUsers(users) {
    const set = new Set();
    for (const u of users || []) {
        for (const t of collectFcmTokensFromLeanUser(u)) set.add(t);
    }
    return [...set];
}

const IS_PROD = process.env.NODE_ENV === "production";

// ── Internal helpers ─────────────────────────────────────────────────────────

const deepLinkPath = (link, url) => String(url || link || "/notifications");

// ── Public: single-user notification ────────────────────────────────────────

/**
 * Send a notification to ONE user identified by their MongoDB _id or custom userId string.
 *
 * @param {string|mongoose.Types.ObjectId} userId   DB _id or custom userId field
 * @param {string}  title
 * @param {string}  body
 * @param {object}  data  { link?, type?, imageUrl?, actions? }
 * @returns {Promise<boolean>} true if sent successfully
 */
export const sendAIPCNotification = async (userId, title, body, data = {}) => {
    try {
        if (!userId || !title || !body) return false;

        // Resolve the fcmToken by either MongoDB _id or custom userId string
        let user = null;
        if (mongoose.isValidObjectId(String(userId))) {
            user = await User.findById(userId).select("+fcmToken +fcmTokens").lean();
        }
        if (!user) {
            user = await User.findOne({ userId: String(userId) }).select("+fcmToken +fcmTokens").lean();
        }

        const userTokens = collectFcmTokensFromLeanUser(user);
        if (!userTokens.length) return false;

        const link = deepLinkPath(data.link, data.url);
        const payload = {
            title,
            body,
            link,
            type: data.type || "system",
            route: data.route,
            url: data.url || data.route || link,
            campaignId: data.campaignId,
            examName: data.examName,
            postId: data.postId,
            senderId: data.senderId,
            imageUrl: data.imageUrl,
            senderAvatar: data.senderAvatar || data.imageUrl,
            channelId: data.channelId,
            categoryId: data.categoryId,
            data: {
                ...(data.data && typeof data.data === "object" ? data.data : {}),
                ...(data.bigText ? { bigText: data.bigText } : {}),
                ...(data.timerEndsAt ? { timerEndsAt: data.timerEndsAt } : {}),
                ...(data.actionLabel ? { actionLabel: data.actionLabel } : {}),
                ...(data.promoId ? { promoId: data.promoId } : {}),
                ...(data.videoUrl ? { videoUrl: data.videoUrl } : {}),
                ...(data.badge ? { badge: data.badge } : {}),
            },
        };

        await sendPushToUser(user, payload);

        void persistInboxForUser(
            user._id,
            inboxPayloadFromPush({
                title,
                body,
                type: payload.type,
                link,
                route: data.route,
                imageUrl: data.imageUrl,
                senderId: data.senderId,
                postId: data.postId,
                data: payload.data,
            }),
        ).catch(() => {});

        if (!IS_PROD) console.log(`[Retention] ✅ Sent to user ${userId}: "${title}"`);
        return true;
    } catch (err) {
        if (!IS_PROD) console.warn("[Retention] sendAIPCNotification failed:", err.message);
        return false;
    }
};

// ── Public: multicast to all users ──────────────────────────────────────────

/**
 * Broadcast a notification to all users who have an FCM token.
 * Fans out in batches of 500 (Firebase multicast limit).
 *
 * @param {object} payload     { title, body, link?, type?, imageUrl? }
 * @param {string} excludeId   Optional MongoDB _id to exclude (e.g. the sender)
 * @returns {Promise<number>}  Approximate number of tokens targeted
 */
export const broadcastAIPCNotification = async (payload, excludeId = null) => {
    try {
        const filter = {
            $or: [
                { fcmToken: { $exists: true, $nin: [null, ""] } },
                {
                    $expr: {
                        $gt: [
                            { $size: { $ifNull: [{ $objectToArray: "$fcmTokens" }, []] } },
                            0,
                        ],
                    },
                },
            ],
        };
        if (excludeId && mongoose.isValidObjectId(String(excludeId))) {
            filter._id = { $ne: new mongoose.Types.ObjectId(String(excludeId)) };
        }

        // Stream users in batches instead of loading all tokens at once
        const BATCH = 500;
        let skip = 0;
        let totalSent = 0;

        while (true) {
            const users = await User.find(filter)
                .select("+fcmToken +fcmTokens notificationPrefs")
                .skip(skip)
                .limit(BATCH)
                .lean();

            if (users.length === 0) break;

            const tokens = [];
            const eligibleUserIds = [];
            const broadcastTopicKey = isBroadcastNotificationType(payload.type || "system")
                ? buildPushTopicKey(payload)
                : null;
            for (const u of users) {
                if (!userAllowsNotificationPush(u.notificationPrefs, payload.type || "system")) {
                    continue;
                }
                if (broadcastTopicKey) {
                    const uid = u?._id ? String(u._id) : "";
                    if (uid && !(await canSendPushTopicToday(uid, broadcastTopicKey))) continue;
                }
                eligibleUserIds.push(u._id);
                tokens.push(...collectFcmTokensFromLeanUser(u));
            }
            if (tokens.length > 0) {
                await sendMulticastPush(tokens, {
                    title: payload.title,
                    body: payload.body,
                    link: payload.link || "/notifications",
                    type: payload.type || "system",
                    route: payload.route,
                    postId: payload.postId,
                    senderId: payload.senderId,
                    imageUrl: payload.imageUrl,
                    senderAvatar: payload.senderAvatar,
                    channelId: payload.channelId,
                    categoryId: payload.categoryId,
                    data: payload.data,
                });
                void persistInboxBatch(
                    eligibleUserIds,
                    inboxPayloadFromPush(payload),
                ).catch(() => {});
                if (broadcastTopicKey) {
                    for (const uid of eligibleUserIds) {
                        await markPushTopicToday(String(uid), broadcastTopicKey, "sent");
                    }
                }
                totalSent += tokens.length;
            }

            if (users.length < BATCH) break;
            skip += BATCH;
        }

        if (!IS_PROD) console.log(`[Retention] 📣 Broadcast to ${totalSent} tokens`);
        return totalSent;
    } catch (err) {
        console.warn("[Retention] broadcastAIPCNotification failed:", err.message);
        return 0;
    }
};

/** Collect tokens + user ids that pass prefs / activityScope. Broadcast types also respect daily dedupe. */
async function collectEligibleFollowerTokens(users, payload, actorId, topicKey) {
    const { expandExcludeUserIds, filterUsersExcludingActors } = await import(
        "../utils/pushActorExclusion.js"
    );
    const actorExclude = actorId ? await expandExcludeUserIds([String(actorId)]) : new Set();

    const isBroadcast = isBroadcastNotificationType(payload?.type);
    let dedupedUsers =
        isBroadcast && topicKey ? await filterUsersForPushTopicToday(users, topicKey) : users;
    dedupedUsers = filterUsersExcludingActors(dedupedUsers, actorExclude);

    const tokens = new Set();
    const eligibleIds = [];
    for (const u of dedupedUsers || []) {
        if (!recipientAllowsActivity(u, payload, actorId)) continue;
        const uid = u?._id ? String(u._id) : u?.userId ? String(u.userId) : "";
        if (uid) eligibleIds.push(uid);
        for (const t of collectFcmTokensFromLeanUser(u)) tokens.add(t);
    }
    return { tokens: [...tokens], eligibleIds };
}

/**
 * FCM to users who follow `hostUserId` when a PK room is created (room name in title).
 * @param {{ roomId: string, userId: string, userName?: string, roomName?: string }} p
 */
export const notifyPkRoomLiveFollowersPush = async ({ roomId, userId, userName, roomName }) => {
    try {
        console.log(
            `[Retention] 🔴 notifyPkRoomLiveFollowersPush ▶️ | roomId=${roomId} | hostUserId=${userId} | roomName=${String(roomName || "").slice(0, 40)}`,
        );
        if (!roomId || !userId) {
            console.log(`[Retention] 🔴 notifyPkRoomLiveFollowersPush ⛔ skipped — missing roomId or userId`);
            return 0;
        }

        const followerIds = await collectFollowerUserIdsForHosts([String(userId)], {
            excludeIds: [String(userId)],
        });
        if (!followerIds.length) return 0;

        const followers = await loadFollowerUsersWithPushTokens(followerIds);
        if (!followers.length) return 0;

        const host = await (mongoose.isValidObjectId(String(userId))
            ? User.findById(userId).select("name photoUrl").lean()
            : User.findOne({ userId: String(userId) }).select("name photoUrl").lean());

        const hostName = host?.name || userName || "Someone";
        const hostAvatar = resolveUserPhotoUrl(host?.photoUrl) || "";
        const fcmPayload = roomCreatedPayload({
            hostName,
            hostAvatar,
            roomId,
            kind: "pk",
            hostUserId: String(userId),
            roomName: roomName || "",
        });
        fcmPayload.type = "pk_room_live";

        const { tokens, eligibleIds } = await collectEligibleFollowerTokens(
            followers,
            fcmPayload,
            String(userId),
            null,
        );
        if (!tokens.length) return 0;

        const CHUNK = 500;
        let sent = 0;
        for (let i = 0; i < tokens.length; i += CHUNK) {
            const batch = tokens.slice(i, i + CHUNK);
            await sendMulticastPush(batch, fcmPayload);
            sent += batch.length;
        }

        await persistInboxBatch(eligibleIds, {
            type: fcmPayload.type,
            title: fcmPayload.title,
            body: fcmPayload.body,
            route: fcmPayload.route,
            link: fcmPayload.link,
            imageUrl: fcmPayload.imageUrl,
            senderId: String(userId),
            meta: { roomId: String(roomId) },
        });

        if (!IS_PROD) console.log(`[Retention] 🔴 PK_ROOM_LIVE push → ${sent} device(s), room ${roomId}`);
        return sent;
    } catch (err) {
        console.warn("[Retention] notifyPkRoomLiveFollowersPush:", err.message);
        return 0;
    }
};

/**
 * FCM to users who follow `hostUserId` in `yolo_follows` (YOLO Social Hub).
 * Data payload includes `url` and `link` set to `/yolo-room/:roomId` for Expo Router.
 *
 * @param {{ roomId: string, userId: string, title: string, body: string }} p
 * @returns {Promise<number>} number of messages submitted to FCM sendEach
 */
export const notifyYoloLiveFollowersPush = async ({ roomId, userId, title, body, roomTitle }) => {
    try {
        console.log(
            `[Retention] 🎙️ notifyYoloLiveFollowersPush ▶️ | roomId=${roomId} | hostUserId=${userId} | title=${String(title || "").slice(0, 40)}…`,
        );
        if (!roomId || !userId || !title || !body) {
            console.log(`[Retention] 🎙️ notifyYoloLiveFollowersPush ⛔ skipped — missing fields`);
            return 0;
        }

        const followerIds = await collectFollowerUserIdsForHosts([userId], {
            excludeIds: [String(userId)],
        });
        if (!followerIds.length) return 0;

        const followers = await loadFollowerUsersWithPushTokens(followerIds);
        if (!followers.length) return 0;

        const host = await (mongoose.isValidObjectId(String(userId))
            ? User.findById(userId).select("name photoUrl").lean()
            : User.findOne({ userId: String(userId) }).select("name photoUrl").lean());

        const hostAvatar = resolveUserPhotoUrl(host?.photoUrl) || "";
        const hostName = host?.name || "Someone";
        const fcmPayload = yoloLiveTalkPayload({
            hostName,
            hostAvatar,
            roomId,
            hostUserId: userId,
            roomTitle: roomTitle || "",
        });
        if (title) fcmPayload.title = title;
        if (body) fcmPayload.body = body;

        const { tokens, eligibleIds } = await collectEligibleFollowerTokens(
            followers,
            fcmPayload,
            String(userId),
            null,
        );
        if (!tokens.length) return 0;

        let sent = 0;
        const CHUNK = 500;
        for (let i = 0; i < tokens.length; i += CHUNK) {
            const batch = tokens.slice(i, i + CHUNK);
            await sendMulticastPush(batch, fcmPayload);
            sent += batch.length;
        }

        await persistInboxBatch(eligibleIds, {
            type: fcmPayload.type,
            title: fcmPayload.title,
            body: fcmPayload.body,
            route: fcmPayload.route,
            link: fcmPayload.link,
            imageUrl: fcmPayload.imageUrl,
            senderId: String(userId),
            meta: { roomId: String(roomId) },
        });

        if (!IS_PROD) console.log(`[Retention] 🎙️ YOLO_LIVE push → ${sent} device(s), room ${roomId}`);
        return sent;
    } catch (err) {
        console.warn("[Retention] notifyYoloLiveFollowersPush:", err.message);
        return 0;
    }
};

/**
 * FCM to followers of BOTH hostA and hostB (yolo_follows). Tokens deduped so mutual followers get one push.
 */
export const notifyPKBattleFollowersPush = async (data = {}) => {
    try {
        const { roomId, hostA, hostB, title, body } = data;
        console.log(
            `[Retention] ⚔️ notifyPKBattleFollowersPush ▶️ | roomId=${roomId} | hostA=${hostA} | hostB=${hostB}`,
        );
        if (!roomId || !hostA) {
            console.log(`[Retention] ⚔️ notifyPKBattleFollowersPush ⛔ skipped — invalid roomId or hostA`);
            return 0;
        }
        const effectiveHostB = hostB && String(hostB) !== String(hostA) ? String(hostB) : String(hostA);

        const path = pkBattleRoute(roomId);
        const linkStr = String(path);
        const urlStr  = String(path);

        const hosts = [...new Set([String(hostA), effectiveHostB])];
        const followerIds = await collectFollowerUserIdsForHosts(hosts, { excludeIds: hosts });
        if (!followerIds.length) {
            console.log(`[Retention] ⚔️ notifyPKBattleFollowersPush 📭 no followers for either host`);
            return 0;
        }

        const objectIds = followerIds
            .filter((id) => mongoose.isValidObjectId(String(id)))
            .map((id) => new mongoose.Types.ObjectId(String(id)));
        const customIds = followerIds.filter((id) => !mongoose.isValidObjectId(String(id)));

        const or = [];
        if (objectIds.length) or.push({ _id: { $in: objectIds } });
        if (customIds.length) or.push({ userId: { $in: customIds } });
        if (!or.length) return 0;

        const users = await User.find({
            $and: [
                { $or: or },
                {
                    $or: [
                        { fcmToken: { $exists: true, $nin: [null, ""] } },
                        { fcmTokens: { $exists: true, $ne: {} } },
                    ],
                },
            ],
        })
            .select("+fcmToken +fcmTokens notificationPrefs following")
            .lean();

        const vsLabel =
            typeof title === "string" && title.includes(" vs ")
                ? title.replace(/\s*—.*$/, "").trim()
                : null;
        const fcmPayload = pkBattleLivePayload({
            hostName: "Host",
            hostAvatar: "",
            roomId,
            hostUserId: hostA,
            vsLabel,
        });
        fcmPayload.link = linkStr;
        fcmPayload.route = urlStr;
        if (title) fcmPayload.title = title;
        if (body) fcmPayload.body = body;

        const { expandExcludeUserIds, filterUsersExcludingActors } = await import(
            "../utils/pushActorExclusion.js"
        );
        const hostExclude = await expandExcludeUserIds(hosts);
        const eligibleUsers = filterUsersExcludingActors(users, hostExclude);

        const uniqueTokens = [];
        const tokenSet = new Set();
        for (const u of eligibleUsers) {
            if (!recipientAllowsActivity(u, fcmPayload, hostA)) continue;
            for (const t of collectFcmTokensFromLeanUser(u)) {
                if (!tokenSet.has(t)) {
                    tokenSet.add(t);
                    uniqueTokens.push(t);
                }
            }
        }
        if (!uniqueTokens.length) {
            console.log(`[Retention] ⚔️ notifyPKBattleFollowersPush 📭 no FCM tokens`);
            return 0;
        }

        const CHUNK = 500;
        let sent = 0;
        for (let i = 0; i < uniqueTokens.length; i += CHUNK) {
            const batch = uniqueTokens.slice(i, i + CHUNK);
            await sendMulticastPush(batch, fcmPayload);
            sent += batch.length;
        }

        console.log(`[Retention] ⚔️ notifyPKBattleFollowersPush ✅ sent ${sent} (deduped tokens) | room ${roomId}`);
        return sent;
    } catch (err) {
        console.warn("[Retention] notifyPKBattleFollowersPush:", err.message);
        return 0;
    }
};

/**
 * FCM to students enrolled in courseId or batchId (course_enrollments collection).
 */
export const notifyClassroomStudentsPush = async (data = {}) => {
    try {
        const { roomId, courseId, batchId, title, body, hostUserId } = data;
        console.log(
            `[Retention] 🎓 notifyClassroomStudentsPush ▶️ | roomId=${roomId} | courseId=${courseId || "—"} | batchId=${batchId || "—"}`,
        );
        if (!roomId) {
            console.log(`[Retention] 🎓 notifyClassroomStudentsPush ⛔ skipped — no roomId`);
            return 0;
        }
        if (!courseId && !batchId) {
            console.log(`[Retention] 🎓 notifyClassroomStudentsPush ⛔ skipped — need courseId or batchId`);
            return 0;
        }

        const q = courseId ? { courseId: String(courseId) } : { batchId: String(batchId) };
        const enrollRows = await CourseEnrollment.find(q).select("studentUserId").lean();
        const studentIds = [
            ...new Set(
                enrollRows
                    .map((r) => r.studentUserId)
                    .filter((id) => id && (!hostUserId || String(id) !== String(hostUserId))),
            ),
        ];
        if (!studentIds.length) {
            console.log(`[Retention] 🎓 notifyClassroomStudentsPush 📭 no enrolled students for query`, q);
            return 0;
        }

        const path = classroomRoute(roomId);
        const linkStr = String(path);
        const urlStr  = String(path);

        const objectIds = studentIds
            .filter((id) => mongoose.isValidObjectId(String(id)))
            .map((id) => new mongoose.Types.ObjectId(String(id)));
        const customIds = studentIds.filter((id) => !mongoose.isValidObjectId(String(id)));

        const or = [];
        if (objectIds.length) or.push({ _id: { $in: objectIds } });
        if (customIds.length) or.push({ userId: { $in: customIds } });
        if (!or.length) return 0;

        const users = await User.find({
            $and: [
                { $or: or },
                {
                    $or: [
                        { fcmToken: { $exists: true, $nin: [null, ""] } },
                        { fcmTokens: { $exists: true, $ne: {} } },
                    ],
                },
            ],
        })
            .select("+fcmToken +fcmTokens notificationPrefs")
            .lean();

        const tokenSet = new Set(users.map((u) => u.fcmToken).filter(Boolean));
        const uniqueTokens = [...tokenSet];
        if (!uniqueTokens.length) {
            console.log(`[Retention] 🎓 notifyClassroomStudentsPush 📭 no FCM tokens for enrolled students`);
            return 0;
        }

        const pushTitle = title || "Live class started 📚";
        const pushBody  = body  || "Your teacher is live — tap to join.";

        const CHUNK = 500;
        let sent = 0;
        for (let i = 0; i < uniqueTokens.length; i += CHUNK) {
            const batch = uniqueTokens.slice(i, i + CHUNK);
            await sendMulticastPush(batch, {
                title: pushTitle,
                body: pushBody,
                link: linkStr,
                type: "CLASSROOM_LIVE",
            });
            sent += batch.length;
        }

        console.log(`[Retention] 🎓 notifyClassroomStudentsPush ✅ sent ${sent} | room ${roomId}`);
        return sent;
    } catch (err) {
        console.warn("[Retention] notifyClassroomStudentsPush:", err.message);
        return 0;
    }
};

// ── Cron 1: Inactivity Trigger (24h "Come Back" Hook) ───────────────────────

const _runInactivityCheck = async () => {
    try {
        if (!(await isAutomationEnabled("inactivity"))) return;

        const autoCfg = await getNotificationAutomationConfig();
        const inactivityCfg = autoCfg?.inactivity || {};

        const now       = Date.now();
        const h24       = 24 * 60 * 60 * 1000;
        const h26       = 26 * 60 * 60 * 1000;
        const from      = new Date(now - h26);
        const to        = new Date(now - h24);

        // Users inactive 24–26h by lastActive (heartbeat + exam + login touch this field)
        const users = await User.find({
            lastActive: { $gte: from, $lte: to },
            $or: [
                { fcmToken: { $exists: true, $nin: [null, ""] } },
                { "fcmTokens.0": { $exists: true } },
            ],
        })
        .select("+fcmToken +fcmTokens name feedStreak")
        .limit(500)
        .lean();

        if (users.length === 0) return;

        await Promise.all(
            users.map(async (u) => {
                const tokens = collectFcmTokensFromLeanUser(u);
                if (tokens.length === 0) return;
                const streakLine =
                    (u.feedStreak || 0) > 0
                        ? `Your ${u.feedStreak}-day streak is waiting — come back!`
                        : (inactivityCfg.body || "New exam practice and challenges are waiting — come back!");
                const firstName = u.name?.split(" ")[0] || "Hey";
                const title = renderAutomationText(
                    inactivityCfg.title || "{name}, we missed you! 🩺",
                    { name: firstName },
                );
                await Promise.all(
                    tokens.map((token) =>
                        sendPushNotification(token, {
                            title,
                            body: streakLine,
                            link: ROUTES.mocks,
                            route: ROUTES.mocks,
                            type: "inactivity",
                        }),
                    ),
                );
                void persistInboxForUser(u._id, {
                    type: "inactivity",
                    title,
                    body: streakLine,
                    message: streakLine,
                    link: ROUTES.mocks,
                    route: ROUTES.mocks,
                }).catch(() => {});
            }),
        );

        if (!IS_PROD) console.log(`[Retention:Inactivity] ✅ Sent to ${users.length} inactive users`);
    } catch (err) {
        console.warn("[Retention:Inactivity] cron error:", err.message);
    }
};

// ── Cron 2: Daily Reward Reminder (8:00 AM IST = 02:30 UTC) ─────────────────

const _runDailyRewardPush = async () => {
    try {
        if (!(await isAutomationEnabled("dailyReward"))) return;

        const autoCfg = await getNotificationAutomationConfig();
        const cfg = autoCfg?.dailyReward || {};
        const payload = dailySilverCoinPayload();
        if (cfg.title) payload.title = cfg.title;
        if (cfg.body) payload.body = cfg.body;

        const count = await broadcastAIPCNotification(payload);
        if (!IS_PROD) console.log(`[Retention:DailyReward] ✅ Sent to ${count} users`);
    } catch (err) {
        console.warn("[Retention:DailyReward] cron error:", err.message);
    }
};

/** Evening gold loot / promo nudge — 6:30 PM IST */
const _runGoldLootPromoPush = async () => {
    try {
        if (!(await isAutomationEnabled("goldLoot"))) return;

        const autoCfg = await getNotificationAutomationConfig();
        const cfg = autoCfg?.goldLoot || {};
        const payload = goldLootPromoPayload();
        if (cfg.title) payload.title = cfg.title;
        if (cfg.body) payload.body = cfg.body;

        const count = await broadcastAIPCNotification(payload);
        if (!IS_PROD) console.log(`[Retention:GoldLoot] ✅ Sent to ${count} users`);
    } catch (err) {
        console.warn("[Retention:GoldLoot] cron error:", err.message);
    }
};

// ── Public: Job Portal Alert (call on new vacancy save) ──────────────────────

/**
 * Triggered when a new job vacancy is posted.
 * Broadcasts to all users with an FCM token.
 *
 * @param {{ title: string, location?: string, deadline?: string, link?: string }} jobData
 */
export const notifyNewJobPosted = async (jobData = {}) => {
    const { title: jobTitle, location = "India", link = "/jobs" } = jobData;
    if (!jobTitle || !String(jobTitle).trim()) return;

    await broadcastAIPCNotification({
        title:    `🚨 New Vacancy! ${String(jobTitle).trim()}`,
        body:     `Post open in ${location}. Apply before the deadline!`,
        link,
        type:     "job_alert",
    });
};

// ── Public: Battle / Live Room Alert ─────────────────────────────────────────

/**
 * Triggered when a new Live Q&A room or PK Battle starts.
 * Used by liveBridgeSubscriber.js — already calls notifyRoomCreated() from pushNotification.js.
 * This export provides a richer alternative with action buttons.
 *
 * @param {{ hostName: string, roomId: string, topic?: string, excludeUserId?: string }} data
 */
export const notifyBattleStarted = async ({ hostName, roomId, topic, excludeUserId } = {}) => {
    if (!hostName || !roomId) return;

    await broadcastAIPCNotification({
        title:    `⚔️ Battle Alert! ${hostName} is LIVE now!`,
        body:     topic
            ? `Topic: ${topic} — Join and win coins!`
            : "Join the battle now and compete for glory!",
        link:     pkBattleRoute(roomId),
        route:    pkBattleRoute(roomId),
        type:     "battle_alert",
    }, excludeUserId || null);
};

// ── Public: Friend Activity Alert ────────────────────────────────────────────

/**
 * Notify a user that their friend scored high on an exam.
 *
 * @param {string} recipientUserId   MongoDB _id of the user to notify
 * @param {{ friendName: string, examName: string, percentage: number }} data
 */
export const notifyFriendActivity = async (recipientUserId, data = {}) => {
    const { friendName = "Your friend", examName = "Mock Test", percentage = 0 } = data;

    await sendAIPCNotification(recipientUserId, `🏆 ${friendName} scored ${percentage}%!`, `They scored ${percentage}% in ${examName}. Can you beat them?`, {
        link:  "/spg/result/history",
        type:  "friend_activity",
    });
};

// ── Engine Boot ───────────────────────────────────────────────────────────────

let _started = false;

/** @type {import("node-cron").ScheduledTask[]} */
let _retentionCronTasks = [];

/**
 * Start all retention cron jobs.
 * Idempotent — safe to call multiple times; only starts once.
 *
 * Call from server.js after the DB is connected.
 */
export const startRetentionEngine = () => {
    if (_started) return;
    _started = true;

    // Inactivity check — every 2 hours (catches the 24h window precisely)
    // Cron: "0 */2 * * *"
    _retentionCronTasks.push(
        cron.schedule("0 */2 * * *", _runInactivityCheck, {
            timezone: "Asia/Kolkata",
            name: "retention:inactivity",
        })
    );

    // Daily reward push — 8:00 AM IST every day
    // IST = UTC+5:30, so 8:00 IST = 02:30 UTC
    // Cron: "30 2 * * *"
    _retentionCronTasks.push(
        cron.schedule("30 2 * * *", _runDailyRewardPush, {
            timezone: "Asia/Kolkata",
            name: "retention:daily-reward",
        })
    );

    // Gold loot promo — 6:30 PM IST (13:00 UTC)
    _retentionCronTasks.push(
        cron.schedule("0 13 * * *", _runGoldLootPromoPush, {
            timezone: "Asia/Kolkata",
            name: "retention:gold-loot",
        })
    );

    // Study Journey — morning goal 6:30 AM IST
    _retentionCronTasks.push(
        cron.schedule("30 6 * * *", () => runMorningGoalPush().catch(() => {}), {
            timezone: "Asia/Kolkata",
            name: "study-journey:morning",
        })
    );

    // Study Journey — 11 PM rescue IST
    _retentionCronTasks.push(
        cron.schedule("0 23 * * *", () => runRescuePush().catch(() => {}), {
            timezone: "Asia/Kolkata",
            name: "study-journey:rescue",
        })
    );

    // Study Journey — 5:30 PM IST smart focus nudge (Revision Vault / Friend Circle / Pomodoro)
    _retentionCronTasks.push(
        cron.schedule("30 17 * * *", () => runSmartStudyFocusPush().catch(() => {}), {
            timezone: "Asia/Kolkata",
            name: "study-journey:smart-focus",
        })
    );

    // Prep daily logs for active users — 5:45 AM IST
    _retentionCronTasks.push(
        cron.schedule("15 5 * * *", () => runDailyLogPrep().catch(() => {}), {
            timezone: "Asia/Kolkata",
            name: "study-journey:prep",
        })
    );

    // Study Journey — hourly engagement (staggered :15 to avoid stacking with other :00 crons)
    _retentionCronTasks.push(
        cron.schedule("15 * * * *", () => runHourlyEngagementPush().catch(() => {}), {
            timezone: "Asia/Kolkata",
            name: "study-journey:hourly-engagement",
        })
    );

    _retentionCronTasks.push(
        cron.schedule("10 * * * *", () => runTimetableSlotPush().catch(() => {}), {
            timezone: "Asia/Kolkata",
            name: "study-journey:timetable-slot",
        })
    );

    _retentionCronTasks.push(
        cron.schedule("0,30 * * * *", () => runFocusGuardMidSlotCheck().catch(() => {}), {
            timezone: "Asia/Kolkata",
            name: "focus-guard:mid-slot",
        })
    );

    console.log("🧠 [RetentionEngine] ✅ Cron jobs scheduled:");
    console.log("   ├── Inactivity check  : every 2 hours");
    console.log("   ├── Silver daily push : 8:00 AM IST");
    console.log("   ├── Gold loot promo   : 6:30 PM IST");
    console.log("   ├── Study Journey     : morning 6:30 / rescue 11 PM / hourly engagement / prep 5:45 AM IST");
};

/** Stops cron tasks and releases references (graceful shutdown / avoid duplicate timers). */
export const stopRetentionEngine = () => {
    for (const t of _retentionCronTasks) {
        try {
            t.stop();
        } catch (_) {
            /* ignore */
        }
    }
    _retentionCronTasks = [];
    _started = false;
};
