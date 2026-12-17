/**
 * Daily Auto-Pilot FOMO scan (Asia/Kolkata): streak-at-risk + 24h inactive cohorts.
 * Prepares push payloads and dispatches via FCM (honours notificationPrefs.marketing !== false).
 */
import cron from "node-cron";
import User from "../models/userModel.js";
import { sendPushNotification } from "../services/pushNotification.js";

const IS_PROD = process.env.NODE_ENV === "production";
const BATCH = 400;

/** @type {import("node-cron").ScheduledTask | null} */
let fomoTask = null;

/** Mirrors `feedEngagementService` IST calendar strings used in `feedStreakLastDate`. */
function yesterdayISTYmd() {
    const istShifted = new Date(new Date().getTime() + 5.5 * 60 * 60 * 1000 - 86400000);
    return istShifted.toISOString().slice(0, 10);
}

const baseUserFilter = {
    isBanned: false,
    accountDeletedAt: null,
    fcmToken: { $exists: true, $nin: [null, ""] },
    $nor: [
        { "notificationPrefs.pushAll": false },
        { "notificationPrefs.marketing": false },
    ],
};

/**
 * Build notification payloads (no I/O). Useful for tests / admin previews later.
 *
 * @param {object} opts
 * @param {Array<{ _id: unknown, name?: string, feedStreak?: number }>} opts.streakUsers
 * @param {Array<{ _id: unknown, name?: string }>} opts.inactiveUsers
 */
export function mergeAutoPilotFomoPayloads({ streakUsers = [], inactiveUsers = [] }) {
    /** @type {Map<string, { userId: string, title: string, body: string, link: string, type: string }>} */
    const map = new Map();

    for (const u of streakUsers) {
        const id = String(u?._id || "");
        if (!id) continue;
        const n = Math.max(1, Number(u.feedStreak) || 1);
        const first = (u.name || "").trim().split(/\s+/)[0] || "Champion";
        map.set(id, {
            userId: id,
            title: "🔥 Streak alert — Quiz Ladder",
            body: `Hi ${first}, your ${n}-day streak is about to break! Play 1 quick PYQ-style round now.`,
            link: "/kbc-exam",
            type: "auto_pilot_fomo_streak",
        });
    }

    for (const u of inactiveUsers) {
        const id = String(u?._id || "");
        if (!id || map.has(id)) continue;
        const first = (u.name || "").trim().split(/\s+/)[0] || "Friend";
        map.set(id, {
            userId: id,
            title: "⚡ PYQ drill waiting",
            body: `${first}, it's been 24h — bite-sized SSC/Railway/NEET-style MCQs are live on Quiz Ladder.`,
            link: "/kbc-exam",
            type: "auto_pilot_fomo_inactive",
        });
    }

    return [...map.values()];
}

/** Alias for operators wiring tooling — builds payloads without touching Mongo. */
export const prepareAutoPilotFomoPayloads = mergeAutoPilotFomoPayloads;

/**
 * Runs the scan: query Mongo → build payloads → send FCM (legacy token field).
 * @returns {Promise<{ streakCandidates: number, inactiveCandidates: number, payloads: number, sent: number }>}
 */
export async function runAutoPilotFomoJob() {
    const yesterday = yesterdayISTYmd();

    const streakUsers = await User.find({
        ...baseUserFilter,
        feedStreak: { $gte: 1 },
        feedStreakLastDate: yesterday,
    })
        .select("_id name feedStreak")
        .limit(BATCH)
        .lean();

    const now = Date.now();
    const ms24 = 24 * 60 * 60 * 1000;
    const ms48 = 48 * 60 * 60 * 1000;

    const inactiveUsers = await User.find({
        ...baseUserFilter,
        lastActive: { $lte: new Date(now - ms24), $gte: new Date(now - ms48) },
    })
        .select("_id name")
        .limit(BATCH)
        .lean();

    const payloads = mergeAutoPilotFomoPayloads({ streakUsers, inactiveUsers });

    const ids = payloads.map((p) => p.userId).filter(Boolean);
    const usersWithTok = await User.find({ _id: { $in: ids } })
        .select("+fcmToken")
        .lean();
    const tokenById = new Map(usersWithTok.map((u) => [String(u._id), u.fcmToken]));

    let sent = 0;
    for (const p of payloads) {
        const tok = tokenById.get(p.userId);
        if (!tok) continue;
        try {
            await sendPushNotification(tok, {
                title: p.title,
                body: p.body,
                link: p.link,
                type: p.type,
            });
            sent += 1;
        } catch (err) {
            if (!IS_PROD) console.warn("[cron/autoPilotFomo] send failed:", p.userId, err?.message);
        }
    }

    console.log(
        `[cron/autoPilotFomo] IST window | streak cohort=${streakUsers.length} inactive24–48h=${inactiveUsers.length} payloads=${payloads.length} sent=${sent}`,
    );

    return {
        streakCandidates: streakUsers.length,
        inactiveCandidates: inactiveUsers.length,
        payloads: payloads.length,
        sent,
    };
}

export function startAutoPilotFomoCron() {
    if (fomoTask) return;
    // 18:30 IST — same calendar day as streak; nudge before late-evening drop-off
    fomoTask = cron.schedule(
        "30 18 * * *",
        () => {
            runAutoPilotFomoJob().catch((e) => {
                console.error("[cron/autoPilotFomo] Job error:", e?.message || e);
            });
        },
        { timezone: "Asia/Kolkata", name: "auto-pilot:fomo" },
    );
    console.log("⏰ [cron] Auto-Pilot FOMO notifications scheduled daily 18:30 Asia/Kolkata.");
}

export function stopAutoPilotFomoCron() {
    fomoTask?.stop();
    fomoTask = null;
}
