/**
 * One-off Gemini image model probe — run: GEMINI_KEY=xxx node scripts/test-gemini-image.mjs
 * Do NOT commit keys.
 */
import "dotenv/config";
import axios from "axios";

const key = process.env.GEMINI_KEY || process.env.GEMINI_KEY_1;
if (!key) {
    console.error("Set GEMINI_KEY");
    process.exit(1);
}

import { generateGeminiImageWaterfall } from "../services/pushBannerImageService.js";

const prompt = "Simple motivational study desk scene for Indian students, no text, 16:9, vibrant.";
const keys = [
    process.env.GEMINI_KEY,
    process.env.GEMINI_KEY_1,
    process.env.GEMINI_KEY_2,
    process.env.GEMINI_KEY_3,
].filter(Boolean);

console.log(`Keys to test: ${keys.length} (from env)`);
for (let i = 0; i < keys.length; i += 1) {
    process.env.GEMINI_KEY_1 = keys[i];
    console.log(`\n--- Key slot ${i + 1} (${String(keys[i]).slice(0, 6)}…) ---`);
    const r = await generateGeminiImageWaterfall(prompt);
    if (r.ok) {
        console.log(`SUCCESS model=${r.model} bytes=${r.img.buffer.length}`);
        process.exit(0);
    }
    console.log("FAIL", r.reason, r.errors?.join("; "));
}
console.log("\nNo key produced an image.");
