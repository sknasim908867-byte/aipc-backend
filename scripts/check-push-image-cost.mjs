import dotenv from "dotenv";
dotenv.config();
import mongoose from "mongoose";
import DailyExamPushBatch from "../models/DailyExamPushBatch.js";
import { getPushAiUsageStats } from "../services/pushAiUsageTracker.js";
import { collectExamsWithPushUsers } from "../services/dailyExamPushService.js";
import { todayIST } from "../services/studyJourney/studyJourneyUtils.js";

await mongoose.connect(process.env.MONGO_URI);

const dateKey = todayIST();
const examCounts = await collectExamsWithPushUsers();
const stats = await getPushAiUsageStats(7);

const todayGemini = await DailyExamPushBatch.countDocuments({ dateKey, aiProvider: "gemini" });
const todayAll = await DailyExamPushBatch.countDocuments({ dateKey });
const todayUnsplash = await DailyExamPushBatch.countDocuments({
    dateKey,
    imageUrl: { $regex: "unsplash" },
});

const recent = await DailyExamPushBatch.find({ aiProvider: "gemini" })
    .sort({ updatedAt: -1 })
    .limit(20)
    .select("examName dateKey aiProvider imageUrl sentCount createdAt updatedAt")
    .lean();

console.log(JSON.stringify({
    dateKey,
    userBackedExams: examCounts.size,
    exams: [...examCounts.entries()].map(([e, c]) => ({ exam: e, users: c })),
    todayBatches: { total: todayAll, gemini: todayGemini, unsplash: todayUnsplash },
    pushAi7d: stats,
    recentGeminiBatches: recent,
}, null, 2));

await mongoose.disconnect();
