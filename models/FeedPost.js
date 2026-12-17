import mongoose from "mongoose";
import { feedDB } from "../config/db.js";
import { compressData } from "../utils/compressor.js";

const FEED_TYPES = ["image", "video", "mcq"];

/**
 * Feed documents on `feedDB` (FEED_DB_URI). `compressedMetadata` holds gzip(JSON) or gzip(raw) envelope.
 * Legacy docs may still use `compressedData` or `r2MediaKey` — readers should fall back.
 */
const feedPostSchema = new mongoose.Schema(
    {
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            index: true,
        },
        /** Public or object key for media in R2 (gzip object body when uploaded via smart pipeline). */
        r2Url: {
            type: String,
            default: "",
            trim: true,
            maxlength: 900,
        },
        /** Legacy R2 key — prefer `r2Url` on new writes; still present on older documents */
        r2MediaKey: { type: String, default: "", trim: true, maxlength: 800 },
        storyId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Story",
            default: null,
        },
        postId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Post",
            default: null,
        },
        category: {
            type: String,
            default: "",
            trim: true,
            maxlength: 120,
            index: true,
        },
        type: {
            type: String,
            enum: FEED_TYPES,
            default: "image",
            index: true,
        },

        /** Denormalized engagement (Redis buffer flushed every 5m — see cron/syncEngagement.js). */
        viewCount: { type: Number, default: 0, min: 0 },
        likeCount: { type: Number, default: 0, min: 0 },
        commentCount: { type: Number, default: 0, min: 0 },

        compressedMetadata: { type: Buffer },
        /** @deprecated Prefer `compressedMetadata` */
        compressedData: { type: Buffer, select: true },
        vectorEmbedding: {
            type: [Number],
            default: undefined,
            select: false,
        },
        expiresAt: { type: Date, default: null, index: true },
        feedCardType: {
            type: String,
            enum: ['user_post', 'daily_quiz', 'did_you_know', 'poll', 'topper_spotlight', 'exam_countdown', null],
            default: null,
        },
    },
    { timestamps: true }
);

feedPostSchema.index({ createdAt: -1 });
feedPostSchema.index({ category: 1, createdAt: -1 });
feedPostSchema.index({ userId: 1, createdAt: -1 });
// Compound index for smart-feed query with block filter (userId $nin + sort by _id desc)
feedPostSchema.index({ userId: 1, _id: -1 });
// Compound index for admin story lookup and storyId-based sidecar queries
feedPostSchema.index({ storyId: 1, _id: -1 });
// Sparse index for postId back-reference (only set on mirrored story FeedPosts)
feedPostSchema.index({ postId: 1 }, { sparse: true });
/** Auto-delete feed post documents ~30 days after `createdAt` (MongoDB TTL). */
feedPostSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

/**
 * @param {object} params
 * @param {import("mongoose").Types.ObjectId|string} params.userId
 * @param {import("mongoose").Types.ObjectId|string|null} [params.storyId]
 * @param {import("mongoose").Types.ObjectId|string|null} [params.postId]
 * @param {unknown} [params.content]
 * @param {unknown} [params.metadata]
 * @param {string} [params.r2Url]
 * @param {string} [params.r2MediaKey] — legacy alias; stored as `r2Url` when `r2Url` omitted
 * @param {string} [params.category]
 * @param {"image"|"video"|"mcq"} [params.type]
 */
feedPostSchema.statics.createCompressed = async function createCompressed(params) {
    const {
        userId,
        storyId,
        postId,
        content,
        metadata,
        r2Url,
        r2MediaKey,
        category,
        type,
    } = params;
    const compressedMetadata = await compressData({ content, metadata });
    const url = (r2Url && String(r2Url).trim()) || (r2MediaKey && String(r2MediaKey).trim()) || "";
    const safeType = FEED_TYPES.includes(type) ? type : "image";
    return this.create({
        userId,
        storyId: storyId || null,
        postId: postId || null,
        category: (category && String(category).trim()) || "",
        type: safeType,
        compressedMetadata,
        r2Url: url,
        r2MediaKey: url,
    });
};

const FeedPost = feedDB.models.FeedPost || feedDB.model("FeedPost", feedPostSchema);

export default FeedPost;
