/**
 * Test behavior-wise exam push + deep links — node scripts/test-push-behavior-production.mjs [userId] [--send]
 */
import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import User from "../models/userModel.js";
import { primaryTargetExam } from "../utils/examNameNormalize.js";
import { getOrCreateBatch } from "../services/dailyExamPushService.js";
import { buildPushCopyFromTemplate, pickUserRotationWithBehavior } from "../services/dailyExamPushCopy.js";
import {
    getUserPushEngagement,
    onExamPushSent,
    shouldSkipExamPush,
} from "../services/pushUserEngagementService.js";
import { sendAIPCNotification } from "../services/retentionEngine.js";
import { todayIST } from "../services/studyJourney/studyJourneyUtils.js";
import { collectFcmTokensFromLeanUser } from "../services/pushNotification.js";

const SEND = process.argv.includes("--send");
const lookup = process.argv.find((a) => !a.startsWith("-") && a !== process.argv[0] && a !== process.argv[1])
    || "69a5c42281a7a28d1315c369";

await mongoose.connect(process.env.MONGO_URI);

const user = mongoose.isValidObjectId(lookup)
    ? await User.findById(lookup).select("name targetExams profile preferredLanguage fcmToken fcmTokens notificationPrefs").lean()
    : await User.findOne({ name: new RegExp(lookup, "i") }).select("name targetExams profile preferredLanguage fcmToken fcmTokens notificationPrefs").lean();

if (!user) {
    console.log("User not found:", lookup);
    process.exit(1);
}

const uid = String(user._id);
const exam = primaryTargetExam(user);
const dateKey = todayIST();
const engagement = await getUserPushEngagement(uid);
const skip = await shouldSkipExamPush(uid);
const tokens = collectFcmTokensFromLeanUser(user);

console.log("=== BEHAVIOR PUSH TEST ===");
console.log("User:", user.name, uid);
console.log("Exam:", exam);
console.log("Engagement:", engagement);
console.log("Would skip (4+ ignores):", skip);
console.log("FCM tokens:", tokens.length);

const batch = await getOrCreateBatch(exam, dateKey);
const rotation = pickUserRotationWithBehavior(uid, dateKey, -1, -1, batch.hookVariants || [], engagement);
const copy = buildPushCopyFromTemplate(user, batch, rotation, engagement);
copy.behaviorMode = rotation.behaviorMode;

const campaignId = `test:${dateKey}:${batch._id}:${rotation.featureIdx}:${rotation.hookIdx}`;
const route = copy.route;

console.log("\n--- Push content ---");
console.log("Mode:", rotation.behaviorMode);
console.log("Title:", copy.title);
console.log("Body:", copy.body?.slice(0, 120));
console.log("Route:", route);
console.log("Image:", batch.imageUrl?.slice(0, 80));
console.log("CampaignId:", campaignId);

const routes = ["/mock-test", "/study-journey", "/ai-tutor", "/(tabs)/challenges", "/kbc-exam"];
console.log("\n--- Deep link routes (exam push features) ---");
for (const r of routes) console.log(" ", r, "→ app route OK");

if (SEND && tokens.length && !skip) {
    const payload = {
        title: `[TEST] ${copy.title}`,
        body: copy.body,
        type: "exam_daily_update",
        link: route,
        route,
        url: route,
        campaignId,
        examName: exam,
        imageUrl: batch.imageUrl,
        bigText: copy.bigText,
        actionLabel: "Open Now",
        data: {
            type: "exam_daily_update",
            link: route,
            route,
            url: route,
            campaignId,
            examName: exam,
            featureKey: copy.featureKey,
            behaviorMode: rotation.behaviorMode,
        },
    };
    const ok = await sendAIPCNotification(user._id, payload.title, payload.body, payload);
    if (ok) await onExamPushSent(uid, { campaignId, featureIdx: rotation.featureIdx, hookIdx: rotation.hookIdx });
    console.log("\nSENT:", ok ? "yes — tap notification to test deep link" : "no");
} else if (SEND) {
    console.log("\nNOT SENT:", skip ? "user ignored too many pushes" : "no FCM token");
}

await mongoose.disconnect();
process.exit(0);
