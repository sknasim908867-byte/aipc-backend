/**
 * Test default vs feed R2 bucket credentials (no secrets printed).
 */
import dotenv from "dotenv";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import {
    R2_CONTEXT_DEFAULT,
    R2_CONTEXT_FEED,
    getClient,
    getBucketName,
    isFeedR2Configured,
} from "../services/r2Storage.js";

dotenv.config();

async function probe(context) {
    const client = getClient(context);
    const bucket = getBucketName(context);
    try {
        const res = await client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 3, Prefix: "camera/" }));
        return {
            context,
            bucket,
            ok: true,
            keyCount: res.KeyCount ?? 0,
            sample: (res.Contents || []).map((o) => o.Key),
        };
    } catch (err) {
        return {
            context,
            bucket,
            ok: false,
            error: err?.name || err?.message || String(err),
        };
    }
}

console.log(JSON.stringify({
    feedConfigured: isFeedR2Configured(),
    hasFeedDedicatedKeys: Boolean(process.env.FEED_R2_ACCESS_KEY_ID && process.env.FEED_R2_SECRET_ACCESS_KEY),
    feedEndpoint: process.env.FEED_R2_ENDPOINT || null,
    feedPublicUrl: process.env.FEED_R2_PUBLIC_URL || null,
}, null, 2));

const results = await Promise.all([probe(R2_CONTEXT_DEFAULT), probe(R2_CONTEXT_FEED)]);
console.log("\nProbe:", JSON.stringify(results, null, 2));
