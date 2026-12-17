/**
 * Download camera sound sources and upload to feed R2 (run on backend server).
 * Usage: node scripts/sync-camera-sounds-r2.mjs [path-to-sounds-upload.json]
 */
import dotenv from "dotenv";
import { readFileSync } from "fs";
import { resolve } from "path";
import { R2_CONTEXT_FEED, putR2Object } from "../services/r2Storage.js";

dotenv.config();

const soundsPath = resolve(process.argv[2] || "/tmp/camera-sounds-upload.json");

async function main() {
    const entries = JSON.parse(readFileSync(soundsPath, "utf8"));
    if (!Array.isArray(entries) || entries.length === 0) {
        throw new Error("sounds-upload.json is empty or invalid");
    }

    const downloaded = new Map();
    let uploaded = 0;

    for (const entry of entries) {
        const key = String(entry.key || "").trim();
        const sourceUrl = String(entry.sourceUrl || "").trim();
        if (!key || !sourceUrl) continue;

        let body = downloaded.get(sourceUrl);
        if (!body) {
            const res = await fetch(sourceUrl, {
                headers: {
                    "User-Agent": "Mozilla/5.0 (compatible; AIPC-Camera-Sync/1.0)",
                    Accept: "audio/mpeg,audio/*,*/*",
                },
            });
            if (!res.ok) {
                throw new Error(`Download failed ${sourceUrl}: ${res.status}`);
            }
            body = Buffer.from(await res.arrayBuffer());
            downloaded.set(sourceUrl, body);
        }

        const publicUrl = await putR2Object({
            key,
            body,
            contentType: "audio/mpeg",
            cacheControl: "public, max-age=86400",
            context: R2_CONTEXT_FEED,
        });
        uploaded += 1;
        console.log(`OK ${key} → ${publicUrl}`);
    }

    console.log(JSON.stringify({ uploaded, uniqueSources: downloaded.size }, null, 2));
}

main().catch((err) => {
    console.error("FAILED:", err?.message || err);
    process.exit(1);
});
