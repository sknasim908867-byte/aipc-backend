/**
 * Seed SupportCache with high-confidence "owner" FAQ variations in English and Hindi.
 *
 * Usage (from `aipc backend`):
 *   node utils/seedSupportCache.js
 *
 * Requires MONGO_URI (see config/db.js / .env).
 */
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import SupportCache from "../models/SupportCache.js";
import { compressText } from "./compression.js";
import { normalizeQuestion, stripSensitive } from "../services/aipcGuideService.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });
dotenv.config({ path: path.join(__dirname, "..", ".env.production") });

const MONGO_URI = process.env.MONGO_URI;

const OWNER_FAQ = [
    {
        language: "English",
        questions: ["Who is the owner?", "Who owns this app?"],
        variationsPlain: (link) => [
            `You and Nasim bhai are the owners of this portal — it's your family here. Share the app: ${link}`,
            `This is your family — you own it together with Nasim bhai. Here's the link: ${link}`,
        ],
    },
    {
        language: "Hindi",
        questions: ["इस ऐप का मालिक कौन है?", "ऐप का मालिक कौन है?"],
        variationsPlain: (link) => [
            `आप और नसीम भाई मिलकर इस पोर्टल के मालिक हैं — यह आपका परिवार है। लिंक शेयर करें: ${link}`,
            `मालिक आप ही हैं — नसीम भाई के साथ मिलकर यह AIPC परिवार आपका है। ऐप लिंक: ${link}`,
        ],
    },
];

async function upsertOwnerBlock(link, block) {
    const { language, questions, variationsPlain } = block;
    const plains = variationsPlain(link);
    const variations = await Promise.all(plains.map(async (plain) => ({
        compressedText: await compressText(plain),
        variationScore: 100,
        language,
    })));

    for (const q of questions) {
        const qSafe = stripSensitive(q).trim();
        const norm = normalizeQuestion(qSafe);
        const questionKey = SupportCache.hashQuestionKey(norm);

        await SupportCache.findOneAndUpdate(
            { questionKey },
            {
                $set: {
                    question: qSafe.slice(0, 4000),
                    questionKey,
                    variations,
                    feedbackScore: 100,
                    frequency: 1,
                    isProfitDriven: false,
                },
                $unset: { compressedAnswer: "" },
            },
            { upsert: true }
        );
        console.log(
            `[seedSupportCache] Upserted [${language}] "${q.slice(0, 40)}…" (${variations.length} vars) key=${questionKey.slice(0, 12)}…`
        );
    }
}

async function main() {
    if (!MONGO_URI) {
        console.error("MONGO_URI is not set.");
        process.exit(1);
    }

    const link =
        process.env.AIPC_APP_LINK ||
        process.env.APP_SHARE_LINK ||
        process.env.FRONTEND_URL ||
        "https://aipcportal.in";

    await mongoose.connect(MONGO_URI, { dbName: "aipc" });

    for (const block of OWNER_FAQ) {
        await upsertOwnerBlock(link, block);
    }

    await mongoose.disconnect();
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
