/**
 * Apply compound indexes for hot read paths. Safe to re-run (idempotent).
 *
 * Usage (from backend root):
 *   npm run db:index
 *   MONGO_URI=... node scripts/apply-mongo-indexes.js
 *
 * Requires MONGO_URI (same as the main app). Uses db name "aipc" to match config/db.js.
 */

import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import mongoose from "mongoose";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });
dotenv.config({ path: path.join(__dirname, "..", ".env.production") });

const MONGO_URI = process.env.MONGO_URI;

async function main() {
    if (!MONGO_URI) {
        throw new Error("MONGO_URI is not set.");
    }

    await mongoose.connect(MONGO_URI, { dbName: "aipc" });
    const db = mongoose.connection.db;

    const specs = [
        {
            collection: "stories",
            keys: { expiresAt: 1 },
            options: { name: "expiresAt_1" },
        },
        {
            collection: "exams",
            keys: { status: 1, startTime: 1, endTime: 1 },
            options: { name: "status_startTime_endTime_compound" },
        },
        {
            collection: "questionbanks",
            keys: { isPublished: 1, isActive: 1, category: 1 },
            options: { name: "isPublished_isActive_category_compound" },
        },
        // Result model stores the user key as `studentId` (not userId).
        {
            collection: "results",
            keys: { studentId: 1, examId: 1 },
            options: { name: "studentId_examId_compound" },
        },
        {
            collection: "supportcaches",
            keys: { questionKey: 1 },
            options: { name: "questionKey_1", unique: true },
        },
        {
            collection: "supportcaches",
            keys: { question: "text" },
            options: { name: "question_text" },
        },
    ];

    for (const { collection, keys, options } of specs) {
        const name = await db.collection(collection).createIndex(keys, options);
        console.log(`[db:index] ${collection}: ${name}`);
    }

    // Story TTL: `expiresAt` with `expireAfterSeconds: 0` (Story.js). FeedPost TTL: `createdAt` (30d).
    // Run the app with syncIndexes / first connection so MongoDB creates them.

    console.log("[db:index] Done.");
}

try {
    await main();
} catch (err) {
    console.error("[db:index] Failed:", err.message || err);
    process.exitCode = 1;
} finally {
    await mongoose.connection.close().catch(() => {});
}

process.exit(process.exitCode ?? 0);
