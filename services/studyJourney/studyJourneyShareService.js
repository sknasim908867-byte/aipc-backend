import crypto from "crypto";
import Post from "../../models/Post.js";
import User from "../../models/userModel.js";
import StudyDailyLog from "../../models/StudyDailyLog.js";
import StudyJourneyProfile from "../../models/StudyJourneyProfile.js";
import { getStudyJourneyConfig, logStudyJourneyEvent } from "./studyJourneyConfigService.js";
import { todayIST } from "./studyJourneyUtils.js";
import { awardFeedXp } from "../feedEngagementService.js";

const WEB_ORIGIN = (process.env.PUBLIC_WEB_ORIGIN || "https://aipcportal.in").replace(/\/+$/, "");

export function studyJourneyPublicUrl(shareToken) {
    const t = String(shareToken || "").trim();
    if (!t) return `${WEB_ORIGIN}/study-journey`;
    return `${WEB_ORIGIN}/study-journey/share/${encodeURIComponent(t)}`;
}

function bandLabel(band) {
    return {
        starter: "Starter League",
        builder: "Builder League",
        rising: "Rising League",
        elite: "Elite League",
    }[band] || "Study Journey";
}

export function buildWhatsAppShareText({ name, mcqDone, dailyGoal, examSlug, band, streak, marksNet, shareToken }) {
    const first = String(name || "Student").split(" ")[0];
    const url = studyJourneyPublicUrl(shareToken);
    const net = Number(marksNet) || 0;
    const netLine = net >= 0 ? `📈 Marks recovered today: +${net.toFixed(1)}` : `📉 Fighting back: ${net.toFixed(1)} marks equiv`;

    return [
        `🔥 ${first} — Aaj ka Study Journey complete!`,
        `✅ ${mcqDone}/${dailyGoal} MCQ | ${bandLabel(band)}`,
        streak > 0 ? `🔥 Streak: ${streak} days` : null,
        netLine,
        examSlug ? `📚 Exam: ${examSlug.replace(/_/g, " ")}` : null,
        `📱 Study Journey = AIPC app only (not free on website)`,
        `🪙 Silver & 💎 Diamond rewards in app — download free 👇`,
        url,
        `#StudyJourney #AIPC`,
    ].filter(Boolean).join("\n");
}

export async function getTodaySharePreview(userId) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled) return { disabled: true };

    const dateKey = todayIST();
    const [log, profile, user] = await Promise.all([
        StudyDailyLog.findOne({ userId, dateKey }).lean(),
        StudyJourneyProfile.findOne({ userId }).lean(),
        User.findById(userId).select("name targetExams feedStreak").lean(),
    ]);

    if (!log) return { ready: false, reason: "No activity today yet." };

    let shareToken = log.shareToken;
    if (!shareToken) {
        shareToken = crypto.randomBytes(8).toString("hex");
        await StudyDailyLog.updateOne({ userId, dateKey }, { $set: { shareToken } });
    }

    const mcqDone = log.mcqDone || 0;
    const dailyGoal = log.dailyGoal || config.dailyGoals?.targetMcq || 50;
    const marksNet = (log.marksRecoveredEquiv || 0) - (log.marksLostEquiv || 0);

    const whatsappText = buildWhatsAppShareText({
        name: user?.name,
        mcqDone,
        dailyGoal,
        examSlug: log.examSlug || profile?.primaryExamSlug,
        band: log.skillBand || profile?.skillBand,
        streak: user?.feedStreak || 0,
        marksNet,
        shareToken,
    });

    return {
        ready: log.goalMet || mcqDone >= Math.min(dailyGoal, config.lootBox?.mcqRequired || 10),
        goalMet: !!log.goalMet,
        sharedToFeed: !!log.sharedToFeed,
        sharedWhatsApp: !!log.sharedWhatsApp,
        shareToken,
        shareUrl: studyJourneyPublicUrl(shareToken),
        whatsappText,
        whatsappUrl: `https://wa.me/?text=${encodeURIComponent(whatsappText)}`,
        card: {
            mcqDone,
            dailyGoal,
            progress: dailyGoal > 0 ? Math.min(1, mcqDone / dailyGoal) : 0,
            examSlug: log.examSlug || profile?.primaryExamSlug || "",
            band: log.skillBand || profile?.skillBand || "starter",
            bandLabel: bandLabel(log.skillBand || profile?.skillBand),
            streak: user?.feedStreak || 0,
            marksNet,
        },
        motivationSkip: pickMotivationMessage(),
    };
}

function pickMotivationMessage() {
    const msgs = [
        "Koi baat nahi — private win bhi win hai! 💪 Kal share karna.",
        "Tum apne liye padh rahe ho — that's the real victory ✨",
        "+XP mil chuka hai. Share optional hai — no pressure 😊",
        "Topper bhi kabhi share nahi karta — consistency matter karta hai 📚",
    ];
    return msgs[Math.floor(Math.random() * msgs.length)];
}

export async function shareProgressToFeed(userId, { text = "", visibility = "public" } = {}) {
    const config = await getStudyJourneyConfig();
    if (!config.enabled || !config.features?.progressShare) {
        return { error: "Progress sharing is disabled." };
    }

    const preview = await getTodaySharePreview(userId);
    if (preview.disabled) return { error: "Study Journey disabled." };
    if (!preview.ready) return { error: "Complete more MCQ before sharing." };

    const dateKey = todayIST();
    const log = await StudyDailyLog.findOne({ userId, dateKey }).lean();
    if (!log) return { error: "No log for today." };

    if (log.sharedToFeed && log.shareToken) {
        const existing = await Post.findOne({
            author: userId,
            type: "study_progress",
            "studyProgressMeta.shareToken": log.shareToken,
            isDeleted: false,
        }).select("_id").lean();
        if (existing) {
            return {
                postId: existing._id,
                shareToken: log.shareToken,
                shareUrl: studyJourneyPublicUrl(log.shareToken),
                alreadyShared: true,
            };
        }
    }

    const user = await User.findById(userId).select("name targetExams feedStreak").lean();
    const shareToken = preview.shareToken || log.shareToken || crypto.randomBytes(8).toString("hex");
    const mcqDone = log.mcqDone || 0;
    const dailyGoal = log.dailyGoal || 50;
    const marksNet = (log.marksRecoveredEquiv || 0) - (log.marksLostEquiv || 0);

    const postText = text.trim() || `🔥 Aaj ${mcqDone}/${dailyGoal} MCQ complete! #StudyJourney`;

    const post = await Post.create({
        author: userId,
        text: postText.substring(0, 1000),
        type: "study_progress",
        visibility: visibility || "public",
        targetExams: user?.targetExams || [],
        studyProgressMeta: {
            shareToken,
            dateKey,
            mcqDone,
            dailyGoal,
            examSlug: log.examSlug || "",
            skillBand: log.skillBand || "starter",
            streak: user?.feedStreak || 0,
            marksNet,
        },
    });

    await StudyDailyLog.updateOne(
        { userId, dateKey },
        { $set: { shareToken, sharedToFeed: true } }
    );
    await User.findByIdAndUpdate(userId, { $inc: { postCount: 1 } });
    awardFeedXp(userId, "share").catch(() => {});

    await logStudyJourneyEvent(userId, "progress_shared_feed", {
        examSlug: log.examSlug,
        skillBand: log.skillBand,
        payload: { postId: post._id, shareToken },
    });

    return {
        postId: post._id,
        shareToken,
        shareUrl: studyJourneyPublicUrl(shareToken),
        whatsappText: buildWhatsAppShareText({
            name: user?.name,
            mcqDone,
            dailyGoal,
            examSlug: log.examSlug,
            band: log.skillBand,
            streak: user?.feedStreak,
            marksNet,
            shareToken,
        }),
    };
}

export async function markWhatsAppShared(userId) {
    const dateKey = todayIST();
    await StudyDailyLog.updateOne(
        { userId, dateKey },
        { $set: { sharedWhatsApp: true } },
        { upsert: false }
    );
    await logStudyJourneyEvent(userId, "progress_shared_whatsapp", { payload: { dateKey } });
    return { ok: true, motivation: pickMotivationMessage() };
}

export async function getPublicShareByToken(shareToken) {
    const token = String(shareToken || "").trim();
    if (!token) return null;

    const post = await Post.findOne({
        type: "study_progress",
        "studyProgressMeta.shareToken": token,
        isDeleted: false,
    })
        .populate("author", "name photoUrl userId")
        .lean();

    if (post) {
        return {
            type: "feed_post",
            post,
            shareUrl: studyJourneyPublicUrl(token),
        };
    }

    const log = await StudyDailyLog.findOne({ shareToken: token }).lean();
    if (!log) return null;

    const user = await User.findById(log.userId).select("name photoUrl userId targetExams").lean();
    return {
        type: "daily_log",
        student: user,
        meta: {
            mcqDone: log.mcqDone,
            dailyGoal: log.dailyGoal,
            examSlug: log.examSlug,
            skillBand: log.skillBand,
            dateKey: log.dateKey,
        },
        shareUrl: studyJourneyPublicUrl(token),
    };
}
