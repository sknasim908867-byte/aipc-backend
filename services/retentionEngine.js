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
import mongoose    from "mongoose";
import User             from "../models/userModel.js";
import YoloFollow       from "../models/YoloFollow.js";
import CourseEnrollment from "../models/CourseEnrollment.js";
import { sendPushNotification, sendMulticastPush } from "./pushNotification.js";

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
            user = await User.findById(userId).select("+fcmToken").lean();
        }
        if (!user) {
            user = await User.findOne({ userId: String(userId) }).select("+fcmToken").lean();
        }

        if (!user?.fcmToken) return false;

        const link = deepLinkPath(data.link, data.url);
        await sendPushNotification(user.fcmToken, {
            title,
            body,
            link,
            type: data.type || "system",
            route: data.route,
            postId: data.postId,
            data: data.data,
        });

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
        const filter = { fcmToken: { $exists: true, $nin: [null, ""] } };
        if (excludeId && mongoose.isValidObjectId(String(excludeId))) {
            filter._id = { $ne: new mongoose.Types.ObjectId(String(excludeId)) };
        }

        // Stream users in batches instead of loading all tokens at once
        const BATCH = 500;
        let skip = 0;
        let totalSent = 0;

        while (true) {
            const users = await User.find(filter)
                .select("+fcmToken")
                .skip(skip)
                .limit(BATCH)
                .lean();

            if (users.length === 0) break;

            const tokens = users.map(u => u.fcmToken).filter(Boolean);
            if (tokens.length > 0) {
                await sendMulticastPush(tokens, {
                    title: payload.title,
                    body: payload.body,
                    link: payload.link || "/notifications",
                    type: payload.type || "system",
                });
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

/**
 * FCM to users who follow `hostUserId` in `yolo_follows` (YOLO Social Hub).
 * Data payload includes `url` and `link` set to `/yolo-room/:roomId` for Expo Router.
 *
 * @param {{ roomId: string, userId: string, title: string, body: string }} p
 * @returns {Promise<number>} number of messages submitted to FCM sendEach
 */
export const notifyYoloLiveFollowersPush = async ({ roomId, userId, title, body }) => {
    try {
        console.log(
            `[Retention] 🎙️ notifyYoloLiveFollowersPush ▶️ | roomId=${roomId} | hostUserId=${userId} | title=${String(title || "").slice(0, 40)}…`,
        );
        if (!roomId || !userId || !title || !body) {
            console.log(`[Retention] 🎙️ notifyYoloLiveFollowersPush ⛔ skipped — missing fields`);
            return 0;
        }

        const url = `/yolo-room/${String(roomId)}`;
        const followDocs = await YoloFollow.find({ following: String(userId) }, "follower").lean();
        const followerIds = [
            ...new Set(
                followDocs
                    .map((d) => d.follower)
                    .filter((id) => id && String(id) !== String(userId)),
            ),
        ];
        if (!followerIds.length) return 0;

        const objectIds = followerIds
            .filter((id) => mongoose.isValidObjectId(String(id)))
            .map((id) => new mongoose.Types.ObjectId(String(id)));
        const customIds = followerIds.filter((id) => !mongoose.isValidObjectId(String(id)));

        const or = [];
        if (objectIds.length) or.push({ _id: { $in: objectIds } });
        if (customIds.length) or.push({ userId: { $in: customIds } });
        if (!or.length) return 0;

        const users = await User.find({
            $or: or,
            fcmToken: { $exists: true, $nin: [null, ""] },
        })
            .select("+fcmToken")
            .lean();

        const tokens = users.map((u) => u.fcmToken).filter(Boolean);
        let sent = 0;
        const CHUNK = 500;
        for (let i = 0; i < tokens.length; i += CHUNK) {
            const batch = tokens.slice(i, i + CHUNK);
            await sendMulticastPush(batch, {
                title,
                body,
                link: String(url),
                type: "YOLO_LIVE",
            });
            sent += batch.length;
        }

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
        if (!roomId || !hostA || !hostB || String(hostA) === String(hostB)) {
            console.log(`[Retention] ⚔️ notifyPKBattleFollowersPush ⛔ skipped — invalid roomId or hosts`);
            return 0;
        }

        const path = `/pk-battle/${String(roomId)}`;
        const linkStr = String(path);
        const urlStr  = String(path);

        const hosts = [...new Set([String(hostA), String(hostB)])];
        const followDocs = await YoloFollow.find({ following: { $in: hosts } }, "follower").lean();
        const followerIds = [
            ...new Set(
                followDocs
                    .map((d) => d.follower)
                    .filter((id) => id && !hosts.includes(String(id))),
            ),
        ];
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
            $or: or,
            fcmToken: { $exists: true, $nin: [null, ""] },
        })
            .select("+fcmToken")
            .lean();

        const tokenSet = new Set(users.map((u) => u.fcmToken).filter(Boolean));
        const uniqueTokens = [...tokenSet];
        if (!uniqueTokens.length) {
            console.log(`[Retention] ⚔️ notifyPKBattleFollowersPush 📭 no FCM tokens`);
            return 0;
        }

        const pushTitle = title || "PK Battle Live! ⚔️";
        const pushBody  = body  || "Two creators are live — tap to watch.";

        const CHUNK = 500;
        let sent = 0;
        for (let i = 0; i < uniqueTokens.length; i += CHUNK) {
            const batch = uniqueTokens.slice(i, i + CHUNK);
            await sendMulticastPush(batch, {
                title: pushTitle,
                body: pushBody,
                link: linkStr,
                type: "PK_BATTLE",
            });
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

        const path = `/classroom/${String(roomId)}`;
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
            $or: or,
            fcmToken: { $exists: true, $nin: [null, ""] },
        })
            .select("+fcmToken")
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
        const now       = Date.now();
        const h24       = 24 * 60 * 60 * 1000;
        const h26       = 26 * 60 * 60 * 1000;
        const from      = new Date(now - h26);
        const to        = new Date(now - h24);

        // Find users who last updated their record between 24–26 hours ago
        // (updatedAt is a reliable proxy for last activity — login, exam, profile update)
        const users = await User.find({
            updatedAt:  { $gte: from, $lte: to },
            fcmToken:   { $exists: true, $nin: [null, ""] },
        })
        .select("+fcmToken name")
        .limit(500)
        .lean();

        if (users.length === 0) return;

        await Promise.all(
            users.map((u) =>
                u.fcmToken
                    ? sendPushNotification(u.fcmToken, {
                          title: `${u.name?.split(" ")[0] || "Hey"} Bhay, we missed you! 🩺`,
                          body: "New Radiotherapy mock tests are waiting for you. Level up now!",
                          link: "/mocks",
                          type: "inactivity",
                      })
                    : Promise.resolve(),
            ),
        );

        if (!IS_PROD) console.log(`[Retention:Inactivity] ✅ Sent to ${users.length} inactive users`);
    } catch (err) {
        console.warn("[Retention:Inactivity] cron error:", err.message);
    }
};

// ── Cron 2: Daily Reward Reminder (8:00 AM IST = 02:30 UTC) ─────────────────

const _runDailyRewardPush = async () => {
    try {
        const payload = {
            title:    "🎁 Your daily 10 AIPC Coins are ready!",
            body:     "Don't let your streak break. Claim your reward now!",
            link:     "/wallet",
            type:     "daily_reward",
        };

        const count = await broadcastAIPCNotification(payload);
        if (!IS_PROD) console.log(`[Retention:DailyReward] ✅ Sent to ${count} users`);
    } catch (err) {
        console.warn("[Retention:DailyReward] cron error:", err.message);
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
    const { title: jobTitle = "Radiotherapy Technologist", location = "India", link = "/jobs" } = jobData;

    await broadcastAIPCNotification({
        title:    `🚨 New Vacancy! ${jobTitle}`,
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
        link:     `/live-room/${roomId}`,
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

    console.log("🧠 [RetentionEngine] ✅ Cron jobs scheduled:");
    console.log("   ├── Inactivity check  : every 2 hours");
    console.log("   └── Daily reward push : 8:00 AM IST daily");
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
