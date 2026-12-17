/**
 * Daily exam countdown prep reminders — once per post per day (not spam on every upload).
 * Runs 8:00 AM IST.
 */
import cron from "node-cron";
import {
    listExamCountdownsForDailyReminder,
    localCalendarYmd,
    markDailyReminderSent,
    expirePastExamCountdownPosts,
} from "../services/examCountdownService.js";
import { pushExamCountdownDailyReminder } from "../services/examCountdownPushService.js";

const log = (...a) => console.log("[ExamCountdownCron]", ...a);

let task = null;
let expiryTask = null;

async function runDailyExamCountdownReminders() {
    const todayYmd = localCalendarYmd();
    log("Starting daily reminders for", todayYmd);

    try {
        const expired = await expirePastExamCountdownPosts();
        if (expired.removed > 0) {
            log(`Expired ${expired.removed} past exam countdown post(s)`);
        }

        const posts = await listExamCountdownsForDailyReminder(todayYmd);
        let sentPosts = 0;

        for (const post of posts) {
            try {
                await pushExamCountdownDailyReminder(post);
                await markDailyReminderSent(post._id, todayYmd);
                sentPosts += 1;
            } catch (err) {
                log("skip post", post._id, err?.message || err);
            }
        }

        log(`Done — ${sentPosts}/${posts.length} posts reminded`);
    } catch (err) {
        log("failed:", err?.message || err);
    }
}

export function startExamCountdownReminderCron() {
    if (task) return;
    task = cron.schedule(
        "0 8 * * *",
        () => {
            void runDailyExamCountdownReminders();
        },
        { timezone: "Asia/Kolkata" },
    );
    // Hourly sweep so posts disappear soon after exam time (not only at 8 AM).
    expiryTask = cron.schedule(
        "5 * * * *",
        () => {
            void expirePastExamCountdownPosts()
                .then((r) => {
                    if (r.removed > 0) log(`Hourly expiry removed ${r.removed} post(s)`);
                })
                .catch((err) => log("hourly expiry failed:", err?.message || err));
        },
        { timezone: "Asia/Kolkata" },
    );
    log("Scheduled daily 8:00 AM IST + hourly expiry sweep");
}

export function stopExamCountdownReminderCron() {
    if (task) {
        task.stop();
        task = null;
    }
    if (expiryTask) {
        expiryTask.stop();
        expiryTask = null;
    }
}
