/**
 * Upload locale JSON packs to feed R2 (locales/*.json + manifest.json).
 * Usage: node scripts/upload-locale-packs-r2.mjs
 */
import dotenv from "dotenv";
import { readFileSync, readdirSync } from "fs";
import { join, resolve } from "path";
import {
    R2_CONTEXT_FEED,
    getR2PublicBase,
    isFeedR2Configured,
    putR2Object,
} from "../services/r2Storage.js";

dotenv.config();

const LOCALES_DIR = resolve("../aipc-app/static/locales");

async function uploadFile(key, filePath, cacheControl = "public, max-age=86400") {
    const raw = readFileSync(filePath, "utf8");
    JSON.parse(raw);
    const publicUrl = await putR2Object({
        key,
        body: raw,
        contentType: "application/json; charset=utf-8",
        cacheControl,
        context: R2_CONTEXT_FEED,
    });
    return publicUrl;
}

async function main() {
    if (!isFeedR2Configured()) {
        throw new Error("FEED_R2_ENDPOINT and FEED_R2_BUCKET must be set");
    }

    const files = readdirSync(LOCALES_DIR).filter((f) => f.endsWith(".json"));
    if (!files.length) {
        throw new Error(`No locale JSON in ${LOCALES_DIR} — run build-locale-packs.mjs first`);
    }

    console.log("Feed R2 public base:", getR2PublicBase(R2_CONTEXT_FEED));
    const uploaded = [];

    for (const file of files.sort()) {
        const key = `locales/${file}`;
        const url = await uploadFile(key, join(LOCALES_DIR, file));
        uploaded.push({ key, url });
        console.log("Uploaded:", key);
    }

    const sample = uploaded.find((u) => u.key === "locales/bn.json") || uploaded[0];
    if (sample) {
        const res = await fetch(sample.url);
        console.log(JSON.stringify({ sample: sample.key, status: res.status }, null, 2));
        if (res.status !== 200) process.exit(1);
    }

    console.log(`Done — ${uploaded.length} locale files on feed R2`);
}

main().catch((err) => {
    console.error("FAILED:", err?.message || err);
    process.exit(1);
});
