import cron from "node-cron";
import { processDueScheduledPushes } from "../services/scheduledPushService.js";

/** @type {import("node-cron").ScheduledTask | null} */
let task = null;

export function startScheduledPushCron() {
    if (task) return;

    task = cron.schedule(
        "* * * * *",
        () => {
            processDueScheduledPushes().catch((err) => {
                console.error("[cron/scheduledPush] Job error:", err?.message || err);
            });
        },
        { timezone: "Asia/Kolkata" },
    );

    console.log("⏰ [cron] Admin scheduled push dispatcher — every minute (Asia/Kolkata).");
}

export function stopScheduledPushCron() {
    if (task) {
        task.stop();
        task = null;
    }
}
