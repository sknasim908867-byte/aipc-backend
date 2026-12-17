/**
 * Smoke test: trending feed service + network push payload shape.
 * Usage: node scripts/test-trending-feed.mjs
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });

const { default: mongoose } = await import("mongoose");
const { connectAnalyticsDatabase } = await import("../config/db.js");
const { getTrendingFeed } = await import("../services/trendingFeedService.js");
const { followerEngagementPayload } = await import("../services/trendingNetworkPushService.js");
const { default: User } = await import("../models/userModel.js");

await mongoose.connect(process.env.MONGO_URI);
await connectAnalyticsDatabase();

const sampleUser = await User.findOne({ accountDeletedAt: null })
    .select("_id name")
    .sort({ updatedAt: -1 })
    .lean();

if (!sampleUser?._id) {
    console.error("No active user found — skip.");
    process.exit(1);
}

const userId = String(sampleUser._id);
const result = await getTrendingFeed(userId, { limit: 5 });
const count = result.data?.length ?? 0;

console.log("[trending] user:", sampleUser.name, userId);
console.log("[trending] posts:", count, "hasMore:", result.hasMore);
if (count > 0) {
    const top = result.data[0];
    console.log("[trending] top:", {
        id: String(top._id),
        type: top.type,
        score: top._trendingScore,
        network: top._networkEngagement,
        hint: top.trendingHint,
        likes: top.likeCount,
    });
}

const payload = followerEngagementPayload({
    actor: { _id: userId, name: "Test Actor" },
    author: { name: "Test Author" },
    post: { _id: new mongoose.Types.ObjectId(), type: "youtube" },
    action: "like",
});
console.log("[push] sample title:", payload.title);
console.log("[push] sample body:", payload.body);

await mongoose.disconnect();
console.log("OK");
