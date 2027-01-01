import cron from "node-cron";
import { cleanupExpiredPracticeArchives } from "../services/studyJourney/practiceArchiveService.js";

/** @type {import("node-cron").ScheduledTask | null} */
let practiceCleanupTask = null;

/**
 * Daily at 03:30 AM IST — deletes practice archive `.json.gz` objects in R2
 * and any remaining MongoDB pointers older than 1 year (365 days).
 */
export function startPracticeArchiveCleanupCron() {
    if (practiceCleanupTask) return;
    practiceCleanupTask = cron.schedule(
        "30 3 * * *",
        () => {
            cleanupExpiredPracticeArchives().catch((e) => {
                console.warn("[practiceArchiveCleanupCron]", e?.message || e);
            });
        },
        { timezone: "Asia/Kolkata" }
    );
    console.log("⏰ [practiceArchiveCleanup] Cron scheduled (daily 03:30 IST, 1-year TTL)");
}

export function stopPracticeArchiveCleanupCron() {
    if (practiceCleanupTask) {
        practiceCleanupTask.stop();
        practiceCleanupTask = null;
    }
}
