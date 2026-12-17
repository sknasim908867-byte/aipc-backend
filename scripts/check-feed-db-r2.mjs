/**
 * Safe diagnostic: compare main vs feed Mongo + R2 (no secrets printed).
 * Usage: node scripts/check-feed-db-r2.mjs
 */
import dotenv from "dotenv";
dotenv.config();

function redactUri(uri) {
    const s = String(uri || "").trim();
    if (!s) return "(not set)";
    try {
        const u = new URL(s.replace(/^mongodb(\+srv)?:\/\//, "https://"));
        const host = u.hostname || "?";
        const path = (s.match(/\/([^/?]+)(\?|$)/) || [])[1] || "?";
        return `${host}/${path}`;
    } catch {
        return s.slice(0, 40) + "…";
    }
}

const mongo = process.env.MONGO_URI || "";
const feed = process.env.FEED_DB_URI || "";
const same = mongo && feed && mongo === feed;

console.log(JSON.stringify({
    mainMongo: redactUri(mongo),
    feedMongo: redactUri(feed),
    sameMongoConnection: same,
    feedFallsBackToMain: !feed && !!mongo,
    mainR2Bucket: process.env.R2_BUCKET || "(unset)",
    feedR2Bucket: process.env.FEED_R2_BUCKET || "(unset)",
    feedR2Configured: Boolean(process.env.FEED_R2_ENDPOINT && process.env.FEED_R2_BUCKET),
    feedR2PublicUrl: Boolean(process.env.FEED_R2_PUBLIC_URL),
}, null, 2));

const mongoose = (await import("mongoose")).default;
const { connectAnalyticsDatabase } = await import("../config/db.js");
const Post = (await import("../models/Post.js")).default;
const FeedPost = (await import("../models/FeedPost.js")).default;

await mongoose.connect(mongo);
await connectAnalyticsDatabase();

const [activePosts, deletedPosts, feedPosts, feedWithPostId, feedOrphan] = await Promise.all([
    Post.countDocuments({ isDeleted: false }),
    Post.countDocuments({ isDeleted: true }),
    FeedPost.estimatedDocumentCount(),
    FeedPost.countDocuments({ postId: { $ne: null } }),
    FeedPost.countDocuments({ postId: null, storyId: null }),
]);

console.log("\nCounts:", JSON.stringify({
    post_active: activePosts,
    post_softDeleted: deletedPosts,
    feedPost_total: feedPosts,
    feedPost_linkedToPost: feedWithPostId,
    feedPost_orphanNoPostId: feedOrphan,
}, null, 2));

await mongoose.disconnect();
process.exit(0);
