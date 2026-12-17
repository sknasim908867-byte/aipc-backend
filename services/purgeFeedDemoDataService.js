/**
 * Purge demo / test feed posts from Mongo + feed sidecars.
 * Used by admin maintenance API and scripts/purgeFeedDemoData.js
 */
import mongoose from "mongoose";
import User from "../models/userModel.js";
import Post from "../models/Post.js";
import FeedPost from "../models/FeedPost.js";
import { purgeTitanPostMediaFromR2 } from "./r2Storage.js";
import { clearSmartFeedLruCache } from "./cacheService.js";

const CONFIRM_DELETE_ALL = "DELETE_ALL_FEED_POSTS";

const DEFAULT_DEMO_EMAILS = ["admin@titan.com"];

const SYSTEM_FEED_CARD_TYPES = ["daily_quiz", "did_you_know", "poll", "topper_spotlight"];

const DEMO_TEXT_RX =
    /\b(demo|test post|sample post|dummy post|did you know|daily quiz|topper spotlight)\b/i;

const BATCH_SIZE = 40;

function demoAuthorEmails() {
    const raw = process.env.FEED_DEMO_AUTHOR_EMAILS || "";
    const fromEnv = raw
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    return [...new Set([...DEFAULT_DEMO_EMAILS.map((e) => e.toLowerCase()), ...fromEnv])];
}

async function resolveDemoAuthorIds() {
    const emails = demoAuthorEmails();
    const users = await User.find({
        $or: [
            { email: { $in: emails } },
            { name: { $regex: /^Titan Admin$/i } },
        ],
        accountDeletedAt: null,
    })
        .select("_id email name")
        .lean();
    return users.map((u) => u._id);
}

function buildPostFilter(authorIds, mode) {
    if (mode === "all") {
        return { isDeleted: false };
    }
    const or = [{ author: { $in: authorIds } }];
    if (authorIds.length === 0) {
        or.length = 0;
    }
    or.push({ text: { $regex: DEMO_TEXT_RX } });
    return {
        isDeleted: false,
        ...(or.length ? { $or: or } : { text: { $regex: DEMO_TEXT_RX } }),
    };
}

function buildFeedPostFilter(authorIds, mode) {
    if (mode === "all") {
        return {};
    }
    const or = [
        { feedCardType: { $in: SYSTEM_FEED_CARD_TYPES } },
    ];
    if (authorIds.length) {
        or.push({ userId: { $in: authorIds } });
    }
    return { $or: or };
}

export async function previewFeedDemoPurge(mode = "demo") {
    const safeMode = mode === "all" ? "all" : "demo";
    const authorIds = safeMode === "all" ? [] : await resolveDemoAuthorIds();
    const postFilter = buildPostFilter(authorIds, safeMode);
    const feedFilter = buildFeedPostFilter(authorIds, safeMode);

    const [posts, feedPosts, demoAuthors] = await Promise.all([
        Post.countDocuments(postFilter),
        FeedPost.countDocuments(feedFilter),
        safeMode === "demo"
            ? User.find({ _id: { $in: authorIds } }).select("email name").lean()
            : Promise.resolve([]),
    ]);

    return {
        mode: safeMode,
        posts,
        feedPosts,
        demoAuthorEmails: demoAuthorEmails(),
        demoAuthors: demoAuthors.map((u) => ({
            id: String(u._id),
            email: u.email,
            name: u.name,
        })),
        confirmPhraseRequired: safeMode === "all" ? CONFIRM_DELETE_ALL : null,
        note:
            safeMode === "all"
                ? "Removes ALL active feed posts and ALL FeedPost sidecars. Requires confirm phrase."
                : "Removes posts by demo/test authors, demo-tagged text, and system feed cards.",
    };
}

async function decrementAuthorPostCounts(countsByAuthor) {
    for (const [authorId, n] of countsByAuthor.entries()) {
        if (!n || !mongoose.isValidObjectId(authorId)) continue;
        await User.findByIdAndUpdate(authorId, { $inc: { postCount: -Math.abs(n) } }).catch(() => {});
    }
}

/**
 * @param {{ mode?: 'demo'|'all', dryRun?: boolean, confirm?: string }} opts
 */
export async function runFeedDemoPurge(opts = {}) {
    const mode = opts.mode === "all" ? "all" : "demo";
    const dryRun = opts.dryRun === true;

    if (mode === "all" && opts.confirm !== CONFIRM_DELETE_ALL) {
        const err = new Error(`mode=all requires body.confirm="${CONFIRM_DELETE_ALL}"`);
        err.code = "CONFIRM_REQUIRED";
        throw err;
    }

    const authorIds = mode === "all" ? [] : await resolveDemoAuthorIds();
    const postFilter = buildPostFilter(authorIds, mode);
    const feedFilter = buildFeedPostFilter(authorIds, mode);

    const preview = await previewFeedDemoPurge(mode);
    if (dryRun) {
        return { dryRun: true, ...preview, deleted: { posts: 0, feedPosts: 0 } };
    }

    const authorDec = new Map();
    let postsPurged = 0;

    for (;;) {
        const batch = await Post.find(postFilter)
            .select("_id author text imageUrl r2MediaUrl videoUrl hlsMasterUrl")
            .sort({ _id: 1 })
            .limit(BATCH_SIZE)
            .lean();

        if (!batch.length) break;

        for (const post of batch) {
            try {
                await purgeTitanPostMediaFromR2(post);
            } catch (r2Err) {
                console.warn("[purgeFeedDemo] R2:", r2Err?.message || r2Err);
            }
            await Post.findByIdAndUpdate(post._id, { isDeleted: true });
            await FeedPost.deleteMany({
                $or: [{ postId: post._id }, { _id: post._id }],
            });
            const aid = post.author ? String(post.author) : null;
            if (aid) authorDec.set(aid, (authorDec.get(aid) || 0) + 1);
            postsPurged += 1;
        }
    }

    const feedDelete = await FeedPost.deleteMany(feedFilter);
    const feedPostsPurged = feedDelete.deletedCount || 0;

    await decrementAuthorPostCounts(authorDec);
    clearSmartFeedLruCache();

    return {
        dryRun: false,
        mode,
        preview,
        deleted: {
            posts: postsPurged,
            feedPosts: feedPostsPurged,
        },
        authorsAdjusted: authorDec.size,
    };
}

export { CONFIRM_DELETE_ALL };
