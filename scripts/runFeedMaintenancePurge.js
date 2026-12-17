/**
 * One-shot: remove demo feed + purge posts older than FEED_RETENTION_DAYS (default 120).
 * Keeps youtube + note_share posts.
 *
 * Usage:
 *   node scripts/runFeedMaintenancePurge.js
 *   node scripts/runFeedMaintenancePurge.js --dry-run
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });

const dryRun = process.argv.includes("--dry-run");

async function main() {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) {
        console.error("MONGO_URI not set");
        process.exit(1);
    }

    const mongoose = (await import("mongoose")).default;
    const { connectAnalyticsDatabase } = await import("../config/db.js");
    const { runFeedDemoPurge } = await import("../services/purgeFeedDemoDataService.js");
    const { runOldFeedRetentionPurge } = await import("../services/oldFeedRetentionService.js");

    await mongoose.connect(uri);
    await connectAnalyticsDatabase();
    console.log("[maintenance] Connected", dryRun ? "(dry-run)" : "");

    if (dryRun) {
        const { previewFeedDemoPurge } = await import("../services/purgeFeedDemoDataService.js");
        const demo = await previewFeedDemoPurge("demo");
        const retention = await runOldFeedRetentionPurge({ dryRun: true });
        console.log("[maintenance] Demo preview:", demo);
        console.log("[maintenance] Retention preview:", retention);
    } else {
        const demo = await runFeedDemoPurge({ mode: "demo" });
        console.log("[maintenance] Demo purge:", demo.deleted);
        const retention = await runOldFeedRetentionPurge();
        console.log("[maintenance] Retention purge:", retention);
    }

    await mongoose.disconnect();
    console.log("[maintenance] Done.");
    process.exit(0);
}

main().catch((e) => {
    console.error("[maintenance] Fatal:", e?.message || e);
    process.exit(1);
});
