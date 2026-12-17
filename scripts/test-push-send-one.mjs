/** Send one test push to an eligible user — node scripts/test-push-send-one.mjs */
import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import User from "../models/userModel.js";
import { sendAIPCNotification } from "../services/retentionEngine.js";
import DailyExamPushBatch from "../models/DailyExamPushBatch.js";
import { buildPushCopyFromTemplate, pickUserRotation } from "../services/dailyExamPushCopy.js";
import { todayIST } from "../services/studyJourney/studyJourneyUtils.js";

await mongoose.connect(process.env.MONGO_URI);
const since = new Date(Date.now() - 14 * 86400000);
const user = await User.findOne({
    lastActive: { $gte: since },
    fcmToken: { $exists: true, $nin: [null, ""] },
    targetExams: { $exists: true, $ne: [] },
})
    .select("name targetExams fcmToken")
    .lean();

if (!user) {
    console.log("SKIP: no user with valid fcmToken + targetExams");
    process.exit(0);
}

const exam = user.targetExams?.[0] || "SSC CHSL";
const dk = todayIST();
let batch = await DailyExamPushBatch.findOne({ dateKey: dk, examName: exam }).lean();
if (!batch) batch = await DailyExamPushBatch.findOne().sort({ createdAt: -1 }).lean();

const rot = pickUserRotation(String(user._id), dk, -1, -1, batch?.hookVariants || []);
const copy = buildPushCopyFromTemplate(
    user,
    batch || { examName: exam, hookVariants: [], newsHook: "Practice today on AIPC" },
    rot,
);

const sent = await sendAIPCNotification(user._id, copy.title, copy.body, {
    title: copy.title,
    body: copy.body,
    type: "exam_daily_update",
    route: copy.route,
    link: copy.route,
    imageUrl: batch?.imageUrl,
    bigText: copy.bigText,
    actionLabel: "Practice Now",
});

console.log(sent ? "PASS: Push sent to " + user.name : "FAIL: push not delivered");
console.log("Title:", copy.title);
console.log("Body:", (copy.body || "").slice(0, 120));
console.log("Image:", batch?.imageUrl ? "R2 banner yes" : "no image");
process.exit(sent ? 0 : 1);
