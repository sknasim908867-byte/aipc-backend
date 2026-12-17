/**
 * Test per-user exam personalized push — node scripts/test-exam-personalized-push.mjs [name] [--send]
 */
import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import User from "../models/userModel.js";
import DailyExamPushBatch from "../models/DailyExamPushBatch.js";
import { primaryTargetExam, normalizeExamName } from "../utils/examNameNormalize.js";
import { buildPushCopyFromTemplate, pickUserRotation } from "../services/dailyExamPushCopy.js";
import { getOrCreateBatch } from "../services/dailyExamPushService.js";
import { sendAIPCNotification } from "../services/retentionEngine.js";
import { todayIST } from "../services/studyJourney/studyJourneyUtils.js";
import { collectFcmTokensFromLeanUser, userAllowsNotificationPush } from "../services/pushNotification.js";

const SEND = process.argv.includes("--send");
const args = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const lookup = args[0] || "Sk Nasim";

await mongoose.connect(process.env.MONGO_URI);

const users = mongoose.isValidObjectId(lookup)
    ? await User.find({ _id: lookup })
        .select("name targetExams profile notificationPrefs +fcmToken +fcmTokens")
        .lean()
    : await User.find({ name: new RegExp(lookup, "i") })
        .select("name targetExams profile notificationPrefs +fcmToken +fcmTokens")
        .lean();

if (!users.length) {
    console.log("No users found for:", lookup);
    process.exit(1);
}

console.log("=== EXAM-PERSONALIZED PUSH TEST ===\n");

for (const user of users.slice(0, 5)) {
    const rawExams = user.targetExams || [];
    const profileCsv = user.profile?.targetExam || "";
    const primary = primaryTargetExam(user);
    const tokens = collectFcmTokensFromLeanUser(user);
    const allowed = userAllowsNotificationPush(user.notificationPrefs, "exam_daily_update");

    console.log("User:", user.name, String(user._id));
    console.log("  targetExams[0]:", rawExams[0] || "(none)");
    console.log("  profile.targetExam:", profileCsv || "(none)");
    console.log("  primaryTargetExam (normalized):", primary || "(empty)");
    console.log("  FCM tokens:", tokens.length, "| prefs allow exam push:", allowed);

    if (!primary) {
        console.log("  SKIP: no primary exam\n");
        continue;
    }

    const dateKey = todayIST();
    let batch = await DailyExamPushBatch.findOne({ dateKey, examName: primary }).lean();
    if (!batch) {
        console.log("  No batch today — creating...");
        batch = await getOrCreateBatch(primary, dateKey);
    }

    const rot = pickUserRotation(String(user._id), dateKey, -1, -1, batch.hookVariants || []);
    const copy = buildPushCopyFromTemplate(user, batch, rot);

    console.log("  Batch exam:", batch.examName);
    console.log("  Hook:", (batch.newsHook || batch.hookVariants?.[0]?.hook || "").slice(0, 90));
    console.log("  Push title:", copy.title);
    console.log("  Push body:", copy.body?.slice(0, 100));
    console.log("  Deep link:", copy.route);

    const titleHasExam =
        copy.title.toLowerCase().includes(primary.toLowerCase().slice(0, 8)) ||
        copy.body.toLowerCase().includes(primary.toLowerCase().slice(0, 8));
    console.log("  Exam name in copy:", titleHasExam ? "YES" : "WARN — check copy");

    if (SEND && tokens.length && allowed) {
        const payload = {
            title: copy.title,
            body: copy.body,
            type: "exam_daily_update",
            route: copy.route,
            link: copy.route,
            imageUrl: batch.imageUrl,
            bigText: copy.bigText,
            actionLabel: "Practice Now",
            data: {
                examName: batch.examName,
                campaignId: `test:${dateKey}:${primary}`,
            },
        };
        const ok = await sendAIPCNotification(user._id, payload.title, payload.body, payload);
        console.log("  SENT:", ok ? "yes" : "no");
    } else if (SEND) {
        console.log("  NOT SENT:", !tokens.length ? "no FCM token" : "prefs blocked");
    }
    console.log("");
}

await mongoose.disconnect();
process.exit(0);
