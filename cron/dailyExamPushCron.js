import cron from "node-cron";
import { runDailyExamPersonalizedPush } from "../services/dailyExamPushService.js";
import { isAutomationEnabled } from "../services/notificationAutomationService.js";

const log = (...a) => console.log("[DailyExamPushCron]", ...a);

let task = null;

export async function runDailyExamPushJob() {
    if (!(await isAutomationEnabled("dailyExamPersonalized"))) {
        log("Skipped — automation disabled");
        return { skipped: true };
    }
    return runDailyExamPersonalizedPush({ limit: 500 });
}

/** 9:15 AM IST daily */
export function startDailyExamPushCron() {
    if (task) return;
    task = cron.schedule(
        "15 9 * * *",
        () => runDailyExamPushJob().catch((e) => log("Fatal:", e.message)),
        { timezone: "Asia/Kolkata" },
    );
    log("✅ Scheduled daily exam personalized push (9:15 AM IST)");
}

export function stopDailyExamPushCron() {
    task?.stop();
    task = null;
}
