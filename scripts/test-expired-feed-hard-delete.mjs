/**
 * Test expired feed + KBC rank hard-delete (dry-run then live).
 * Usage:
 *   node scripts/test-expired-feed-hard-delete.mjs
 *   node scripts/test-expired-feed-hard-delete.mjs --run
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });

const runLive = process.argv.includes("--run");

async function main() {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) {
        console.error("MONGO_URI not set");
        process.exit(1);
    }

    const mongoose = (await import("mongoose")).default;
    const { connectAnalyticsDatabase } = await import("../config/db.js");
    const { runExpiredFeedHardDelete, kbcRankPurgeCutoffYmd } = await import(
        "../services/expiredFeedHardDeleteService.js"
    );
    const Challenge = (await import("../models/Challenge.js")).default;
    const Post = (await import("../models/Post.js")).default;
    const KbcDailyRank = (await import("../models/kbcDailyRankModel.js")).default;

    await mongoose.connect(uri);
    await connectAnalyticsDatabase();

    const cutoff = new Date(Date.now() - 86400000);
    const kbcCutoff = kbcRankPurgeCutoffYmd();

    const [expiredChallenges, expiredPosts, oldRanks] = await Promise.all([
        Challenge.countDocuments({ expiresAt: { $lte: cutoff } }),
        Post.countDocuments({
            type: { $in: ["challenge", "challenge_activity"] },
            isDeleted: false,
            $or: [
                { "challengeMeta.expiresAt": { $lte: cutoff } },
                { expiresAt: { $lte: cutoff } },
            ],
        }),
        KbcDailyRank.countDocuments({ istYmd: { $lt: kbcCutoff } }),
    ]);

    console.log("=== Expired feed hard-delete test ===");
    console.log(`Grace: 1 day | expiry cutoff: ${cutoff.toISOString()}`);
    console.log(`KBC rank cutoff (keep >= yesterday IST): ${kbcCutoff}`);
    console.log(`Candidates — challenges: ${expiredChallenges}, challenge posts: ${expiredPosts}, kbc ranks: ${oldRanks}`);

    const dry = await runExpiredFeedHardDelete({ dryRun: true });
    console.log("Dry-run stats:", dry);

    if (!runLive) {
        console.log("\nPass --run to execute hard delete.");
        await mongoose.disconnect();
        process.exit(0);
    }

    const live = await runExpiredFeedHardDelete();
    console.log("Live stats:", live);

    const [afterCh, afterPo, afterRank] = await Promise.all([
        Challenge.countDocuments({ expiresAt: { $lte: cutoff } }),
        Post.countDocuments({
            type: { $in: ["challenge", "challenge_activity"] },
            isDeleted: false,
            $or: [
                { "challengeMeta.expiresAt": { $lte: cutoff } },
                { expiresAt: { $lte: cutoff } },
            ],
        }),
        KbcDailyRank.countDocuments({ istYmd: { $lt: kbcCutoff } }),
    ]);

    console.log(`After — challenges: ${afterCh}, challenge posts: ${afterPo}, kbc ranks: ${afterRank}`);
    console.log("OK");
    await mongoose.disconnect();
    process.exit(0);
}

main().catch((e) => {
    console.error("FAIL:", e?.message || e);
    process.exit(1);
});
