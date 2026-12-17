/**
 * One-time / manual: detach soft-deleted accounts from social graph (no content deletes).
 * Usage (on server, from aipc-backend dir):
 *   node scripts/cleanupDeletedAccounts.js
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });

const BATCH = 50;

async function main() {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) {
        console.error("MONGO_URI / MONGODB_URI not set");
        process.exit(1);
    }

    const mongoose = (await import("mongoose")).default;
    const User = (await import("../models/userModel.js")).default;
    const { connectAnalyticsDatabase, feedDB } = await import("../config/db.js");
    const { cleanupDeletedUserParticipation } = await import("../utils/softDeleteUserCleanup.js");

    await mongoose.connect(uri);
    await connectAnalyticsDatabase();
    console.log("[cleanupDeletedAccounts] Connected to MongoDB (main + feed)");

    const pending = await User.countDocuments({ accountDeletedAt: { $ne: null } });
    console.log(`[cleanupDeletedAccounts] Soft-deleted accounts to detach (no content delete): ${pending}`);
    if (pending === 0) {
        console.log("[cleanupDeletedAccounts] Nothing to do.");
        await mongoose.disconnect();
        return;
    }

    let total = 0;
    let ok = 0;
    let failed = 0;

    for (;;) {
        const batch = await User.find({ accountDeletedAt: { $ne: null } })
            .select("_id userId accountDeletedAt")
            .sort({ accountDeletedAt: 1 })
            .limit(BATCH)
            .lean();

        if (!batch.length) break;

        for (const u of batch) {
            total += 1;
            const id = String(u._id);
            process.stdout.write(`  [${total}/${pending}] ${id} … `);
            try {
                const r = await cleanupDeletedUserParticipation(u._id, { slug: u.userId });
                if (r.ok) {
                    ok += 1;
                    console.log("ok");
                } else {
                    failed += 1;
                    console.log(`partial (${r.steps?.filter((s) => !s.ok).map((s) => s.label).join(", ")})`);
                }
            } catch (e) {
                failed += 1;
                console.log(`fail: ${e?.message || e}`);
            }
        }

        if (batch.length < BATCH) break;
    }

    console.log(`\n[cleanupDeletedAccounts] Done. total=${total} ok=${ok} failed=${failed}`);
    await Promise.allSettled([
        mongoose.disconnect(),
        feedDB.readyState === 1 ? feedDB.close() : Promise.resolve(),
    ]);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
