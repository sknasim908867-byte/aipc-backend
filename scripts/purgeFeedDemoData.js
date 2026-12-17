/**
 * CLI: purge demo / test feed data from Mongo.
 *
 *   node scripts/purgeFeedDemoData.js --dry-run
 *   node scripts/purgeFeedDemoData.js --mode=demo
 *   node scripts/purgeFeedDemoData.js --mode=all --confirm=DELETE_ALL_FEED_POSTS
 *
 * Env: MONGO_URI (main), FEED_DB_URI (feed DB — same connection as app via config/db.js)
 * Optional: FEED_DEMO_AUTHOR_EMAILS=admin@titan.com,other@test.com
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });

function arg(name, fallback = "") {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.split("=").slice(1).join("=") : fallback;
}

const dryRun = process.argv.includes("--dry-run");
const mode = arg("mode", "demo") === "all" ? "all" : "demo";
const confirm = arg("confirm", "");

async function main() {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) {
        console.error("MONGO_URI / MONGODB_URI not set");
        process.exit(1);
    }

    const mongoose = (await import("mongoose")).default;
    const { connectAnalyticsDatabase } = await import("../config/db.js");
    const {
        previewFeedDemoPurge,
        runFeedDemoPurge,
        CONFIRM_DELETE_ALL,
    } = await import("../services/purgeFeedDemoDataService.js");

    await mongoose.connect(uri);
    await connectAnalyticsDatabase();
    console.log("[purge-feed-demo] Connected to MongoDB");

    const preview = await previewFeedDemoPurge(mode);
    console.log("[purge-feed-demo] Preview:", JSON.stringify(preview, null, 2));

    if (dryRun) {
        console.log("[purge-feed-demo] Dry run only — no documents deleted.");
        await mongoose.disconnect().catch(() => {});
        process.exit(0);
    }

    if (mode === "all" && confirm !== CONFIRM_DELETE_ALL) {
        console.error(
            `[purge-feed-demo] Refusing mode=all without --confirm=${CONFIRM_DELETE_ALL}`,
        );
        await mongoose.disconnect().catch(() => {});
        process.exit(1);
    }

    const result = await runFeedDemoPurge({ mode, confirm, dryRun: false });
    console.log("[purge-feed-demo] Done:", JSON.stringify(result, null, 2));
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
}

main().catch(async (e) => {
    console.error("[purge-feed-demo] Fatal:", e?.message || e);
    try {
        const mongoose = (await import("mongoose")).default;
        await mongoose.disconnect();
    } catch { /* ignore */ }
    process.exit(1);
});
