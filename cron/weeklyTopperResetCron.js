import cron from "node-cron";
import { invalidateTopperOfDayCache } from "../services/feedEngagementService.js";

/** @type {import("node-cron").ScheduledTask | null} */
let weeklyTopperResetTask = null;

/**
 * Monday 00:05 IST — bust weekly topper cache so new week starts fresh at zero.
 * 00:05 IST = Sunday 18:35 UTC.
 */
export function startWeeklyTopperResetCron() {
    if (weeklyTopperResetTask) return weeklyTopperResetTask;

    weeklyTopperResetTask = cron.schedule("35 18 * * 0", () => {
        try {
            invalidateTopperOfDayCache();
            console.log("[WeeklyTopper] Monday reset — cache cleared (IST week rollover)");
        } catch (err) {
            console.warn("[WeeklyTopper] reset cron failed:", err?.message || err);
        }
    }, { timezone: "UTC" });

    return weeklyTopperResetTask;
}

export function stopWeeklyTopperResetCron() {
    if (weeklyTopperResetTask) {
        weeklyTopperResetTask.stop();
        weeklyTopperResetTask = null;
    }
}
