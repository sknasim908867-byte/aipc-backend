/**
 * AiCache — Gzip-compressed MongoDB cache for AI Support Chat responses.
 *
 * • promptHash   : SHA-256 hex of the normalized user message — primary dedup key.
 * • compressedResponse : Raw gzip Buffer of the filtered AI reply (never plain text).
 * • createdAt    : Auto-expires after AI_CACHE_TTL_DAYS (default 7 days) via MongoDB TTL index.
 */
import mongoose from "mongoose";

const TTL_DAYS = Number(process.env.AI_CACHE_TTL_DAYS) || 7;
const TTL_SECONDS = TTL_DAYS * 24 * 60 * 60;

const aiCacheSchema = new mongoose.Schema(
    {
        promptHash: {
            type: String,
            required: true,
            unique: true,
            index: true,
            trim: true,
            maxlength: 64,
        },
        compressedResponse: {
            type: Buffer,
            required: true,
        },
        createdAt: {
            type: Date,
            default: Date.now,
            expires: TTL_SECONDS, // MongoDB TTL index — auto-delete after N days
        },
    },
    {
        collection: "aicaches",
        versionKey: false,
    }
);

export default mongoose.models.AiCache || mongoose.model("AiCache", aiCacheSchema);
