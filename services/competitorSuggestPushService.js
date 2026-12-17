/**
 * Competitor follow suggestions — push users who share the same target exam.
 * Runs once daily; 72 h cooldown per recipient.
 */

import cron from "node-cron";
import User from "../models/userModel.js";
import { sendAIPCNotification } from "./retentionEngine.js";
import { isAutomationEnabled } from "./notificationAutomationService.js";
import { userProfileRoute } from "../utils/notificationDeepLinks.js";
import { resolveUserPhotoUrl } from "../utils/resolveUserPhotoUrl.js";

const IS_PROD = process.env.NODE_ENV === "production";
const ENABLED = process.env.COMPETITOR_SUGGEST_PUSH !== "false";
const COOLDOWN_MS = 72 * 60 * 60 * 1000;
const BATCH_LIMIT = 150;

function log(msg) {
    if (!IS_PROD) console.log(`[CompetitorSuggest] ${msg}`);
}

function firstName(name) {
    const s = String(name || "").trim();
    if (!s) return "A competitor";
    return s.split(/\s+/)[0] || s;
}

function trimExamLabel(exam) {
    const s = String(exam || "").trim();
    if (!s) return "your exam";
    return s.length > 42 ? `${s.slice(0, 40)}…` : s;
}

async function runCompetitorSuggestPush() {
    if (!ENABLED) return;
    if (!(await isAutomationEnabled("competitorSuggest"))) return;

    const cutoff = new Date(Date.now() - COOLDOWN_MS);
    const recipients = await User.find({
        isBanned: { $ne: true },
        accountDeletedAt: null,
        "targetExams.0": { $exists: true },
        $or: [
            { fcmToken: { $exists: true, $nin: [null, ""] } },
            { fcmTokens: { $exists: true, $ne: {} } },
        ],
        $and: [
            {
                $or: [
                    { lastCompetitorSuggestAt: { $lt: cutoff } },
                    { lastCompetitorSuggestAt: null },
                ],
            },
        ],
    })
        .select("+fcmToken +fcmTokens _id name targetExams following blockedUsers notificationPrefs lastCompetitorSuggestAt")
        .sort({ lastActive: -1 })
        .limit(BATCH_LIMIT)
        .lean();

    if (!recipients.length) {
        log("No eligible recipients.");
        return;
    }

    let sent = 0;

    for (const recipient of recipients) {
        const exams = (recipient.targetExams || []).filter(Boolean);
        if (!exams.length) continue;

        const excludeIds = [
            recipient._id,
            ...(recipient.following || []),
            ...(recipient.blockedUsers || []),
        ];

        const competitor = await User.findOne({
            _id: { $nin: excludeIds },
            isBanned: { $ne: true },
            accountDeletedAt: null,
            name: { $exists: true, $nin: [null, ""] },
            targetExams: { $in: exams },
        })
            .select("name photoUrl targetExams _id")
            .sort({ lastActive: -1 })
            .lean();

        if (!competitor) continue;

        const sharedExam =
            exams.find((e) => (competitor.targetExams || []).includes(e)) || exams[0];
        const examShort = trimExamLabel(sharedExam);
        const avatar = resolveUserPhotoUrl(competitor.photoUrl);
        const competitorId = String(competitor._id);

        const ok = await sendAIPCNotification(
            recipient._id,
            `⚔️ Competitor on ${examShort}`,
            `${firstName(competitor.name)} is also preparing for ${examShort}. Follow & challenge them!`,
            {
                type: "competitor_suggest",
                link: userProfileRoute(competitorId),
                route: userProfileRoute(competitorId),
                senderId: competitorId,
                imageUrl: avatar,
                senderAvatar: avatar,
            },
        );

        if (ok) {
            sent += 1;
            await User.updateOne(
                { _id: recipient._id },
                { $set: { lastCompetitorSuggestAt: new Date() } },
            );
        }
    }

    log(`Sent ${sent} competitor suggestion push(es).`);
}

let _started = false;

export function startCompetitorSuggestPushCron() {
    if (_started) return;
    _started = true;

    // Daily at 10:00 AM IST
    cron.schedule(
        "0 10 * * *",
        () => {
            runCompetitorSuggestPush().catch((err) => {
                console.warn("[CompetitorSuggest] cron failed:", err?.message || err);
            });
        },
        { timezone: "Asia/Kolkata", name: "competitor:suggest-push" },
    );

    log("Cron scheduled — daily 10:00 AM IST.");
}
