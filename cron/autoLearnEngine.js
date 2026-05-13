/**
 * Hourly snapshot of safe, public-ish app stats → Redis for the App Guide (no PII).
 */
import cron from "node-cron";
import redis from "../config/redis.js";
import { AUTO_KNOWLEDGE_REDIS_KEY } from "../config/guideAutoKnowledgeKey.js";
import Exam from "../models/Exam.js";
import Notice from "../models/Notice.js";
import AppSettings from "../models/AppSettings.js";

/** @type {import("node-cron").ScheduledTask | null} */
let autoLearnTask = null;

const ACTIVE_EXAM_STATUSES = ["PUBLISHED", "LIVE_EVENT"];

function safeSnippet(text, max = 280) {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    if (!t) return "";
    return t.length > max ? `${t.slice(0, max)}…` : t;
}

export async function runAutoLearnEngineJob() {
    const [examCount, latestNotice, appRules] = await Promise.all([
        Exam.countDocuments({ status: { $in: ACTIVE_EXAM_STATUSES }, isDeleted: { $ne: true } }).catch(
            () => 0
        ),
        Notice.findOne().sort({ createdAt: -1 }).lean().catch(() => null),
        AppSettings.findOne().lean().catch(() => null),
    ]);

    const noticeTitle = latestNotice?.title ? safeSnippet(latestNotice.title, 200) : "None on file.";
    const uploadRule = appRules?.uploadInstructions
        ? safeSnippet(appRules.uploadInstructions, 400)
        : "Use the in-app Upload flow to add questions and save.";

    const autoKnowledgeString = `Current App State: We have ${examCount} active exams (published or live). Latest notice is "${noticeTitle}". General Rule: ${uploadRule}`;

    await redis.set(AUTO_KNOWLEDGE_REDIS_KEY, autoKnowledgeString);
    const noticeStatus = latestNotice ? `"${noticeTitle.slice(0, 60)}"` : "none";
    console.log(
        `[cron/autoLearn] auto_knowledge_base updated — active exams: ${examCount}, latest notice: ${noticeStatus}.`
    );
}

export function startAutoLearnCron() {
    if (autoLearnTask) return;
    autoLearnTask = cron.schedule(
        "0 * * * *",
        () => {
            runAutoLearnEngineJob().catch((e) => {
                console.error("[cron/autoLearn] Job error:", e?.message || e);
            });
        },
        { timezone: "Asia/Kolkata" }
    );
    console.log("⏰ [cron] Auto-learn engine scheduled hourly (Asia/Kolkata, minute 0).");
    runAutoLearnEngineJob().catch((e) => {
        console.warn("[cron/autoLearn] Initial run failed (non-fatal):", e?.message || e);
    });
}

export function stopAutoLearnCron() {
    autoLearnTask?.stop();
    autoLearnTask = null;
}
