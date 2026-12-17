/**
 * Upload camera/manifest.json to feed R2 and verify public URL.
 * Usage: node scripts/upload-camera-manifest-r2.mjs [path-to-manifest.json]
 */
import dotenv from "dotenv";
import { readFileSync } from "fs";
import { resolve } from "path";
import {
    R2_CONTEXT_FEED,
    getClient,
    getBucketName,
    getR2PublicBase,
    isFeedR2Configured,
    putR2Object,
    listR2ObjectsWithPrefix,
} from "../services/r2Storage.js";

dotenv.config();

const KEY = "camera/manifest.json";
const manifestPath = resolve(process.argv[2] || "../aipc-app/static/camera/manifest.json");

async function testFeedLogin() {
    if (!isFeedR2Configured()) {
        throw new Error("FEED_R2_ENDPOINT and FEED_R2_BUCKET must be set");
    }
    const client = getClient(R2_CONTEXT_FEED);
    const bucket = getBucketName(R2_CONTEXT_FEED);
    const prefix = "camera/";
    const listed = await listR2ObjectsWithPrefix(prefix, 10, { context: R2_CONTEXT_FEED });
    return { bucket, endpoint: process.env.FEED_R2_ENDPOINT, publicBase: getR2PublicBase(R2_CONTEXT_FEED), listedCount: listed.length, listedKeys: listed.map((o) => o.key).slice(0, 5) };
}

async function main() {
    const raw = readFileSync(manifestPath, "utf8");
    JSON.parse(raw);

    console.log("Feed R2 login test…");
    const login = await testFeedLogin();
    console.log(JSON.stringify({ ok: true, ...login }, null, 2));

    console.log("\nUploading", KEY, "from", manifestPath);
    const publicUrl = await putR2Object({
        key: KEY,
        body: raw,
        contentType: "application/json; charset=utf-8",
        cacheControl: "public, max-age=3600",
        context: R2_CONTEXT_FEED,
    });
    console.log("Uploaded:", publicUrl);

    const res = await fetch(publicUrl, { method: "GET" });
    const text = await res.text();
    const parsed = JSON.parse(text);
    console.log(JSON.stringify({
        publicStatus: res.status,
        version: parsed.version,
        filterCount: parsed.filters?.length ?? 0,
        musicCount: parsed.musicTracks?.length ?? 0,
    }, null, 2));

    if (res.status !== 200) {
        process.exit(1);
    }
}

main().catch((err) => {
    console.error("FAILED:", err?.message || err);
    process.exit(1);
});
