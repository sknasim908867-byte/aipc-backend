/**
 * Smoke: hard-delete MCQ + bank_share posts (and FeedPost sidecars).
 * Usage: node scripts/test-hard-delete-mcq-bank.mjs
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });

const mongoose = (await import("mongoose")).default;
const { connectAnalyticsDatabase } = await import("../config/db.js");
const Post = (await import("../models/Post.js")).default;
const FeedPost = (await import("../models/FeedPost.js")).default;
const { hardDeletePostById, resolveCanonicalPostId } = await import(
    "../services/postHardDeleteService.js"
);

await mongoose.connect(process.env.MONGO_URI);
await connectAnalyticsDatabase();

const mcq = await Post.findOne({ type: "mcq", isDeleted: false }).sort({ createdAt: -1 }).lean();
const bank = await Post.findOne({
    type: { $in: ["bank_share", "bank_repost"] },
    isDeleted: false,
}).sort({ createdAt: -1 }).lean();

console.log("[test] sample mcq:", mcq?._id || "none");
console.log("[test] sample bank:", bank?._id || "none", bank?.bankId || "");

if (mcq) {
    const fp = await FeedPost.findOne({ postId: mcq._id }).select("_id").lean();
    const id = fp?._id || mcq._id;
    const canon = await resolveCanonicalPostId(id);
    console.log("[test] mcq resolve", String(id), "->", String(canon));
    const dry = await Post.findById(mcq._id).lean();
    if (dry) {
        console.log("[test] SKIP live mcq delete (set DELETE_LIVE=1 to run)");
        if (process.env.DELETE_LIVE === "1") {
            const r = await hardDeletePostById(id);
            console.log("[test] mcq delete", r);
        }
    }
}

if (bank && process.env.DELETE_LIVE === "1") {
    const r = await hardDeletePostById(bank._id);
    console.log("[test] bank delete", r);
}

await mongoose.disconnect();
console.log("[test] Done");
