/**
 * Manual stale-data purge — safe to run on production (idempotent).
 * Usage: node scripts/runStaleDataPurge.js
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });

async function main() {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) {
        console.error("MONGO_URI / MONGODB_URI not set");
        process.exit(1);
    }

    const mongoose = (await import("mongoose")).default;
    const { connectAnalyticsDatabase } = await import("../config/db.js");
    const {
        runStudyJourneyDataPurge,
    } = await import("../cron/cleanupCron.js");

    await mongoose.connect(uri);
    await connectAnalyticsDatabase();
    console.log("[purge] Connected to MongoDB");

    const cutoff60 = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    const cutoff90 = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
    const cutoff30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const UserBehavior = (await import("../models/UserBehavior.js")).default;
    const FeedPost = (await import("../models/FeedPost.js")).default;
    const AppErrorLog = (await import("../models/appErrorLog.model.js")).default;

    const [behavior, orphanFeed, oldCrashes] = await Promise.all([
        UserBehavior.deleteMany({ createdAt: { $lt: cutoff60 } }),
        FeedPost.deleteMany({
            createdAt: { $lt: cutoff30 },
            storyId: null,
            postId: null,
        }),
        AppErrorLog.deleteMany({ createdAt: { $lt: cutoff90 } }),
    ]);

    console.log(
        `[purge] UserBehavior >60d: ${behavior.deletedCount || 0}, ` +
        `orphan FeedPost >30d: ${orphanFeed.deletedCount || 0}, ` +
        `AppErrorLog >90d: ${oldCrashes.deletedCount || 0}`
    );

    await runStudyJourneyDataPurge();

    await mongoose.disconnect();
    console.log("[purge] Done.");
    process.exit(0);
}

main().catch((e) => {
    console.error("[purge] Fatal:", e?.message || e);
    process.exit(1);
});
