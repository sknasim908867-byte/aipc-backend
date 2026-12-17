/**
 * Midnight (Asia/Kolkata): one Gemini call → multilingual motivation JSON → Redis.
 */
import cron from "node-cron";
import axios from "axios";
import redis from "../config/redis.js";
import { collectTextGeminiKeys, getGeminiImageOnlyKeys } from "../services/ApiKeyRotator.js";
import { geminiDefaultModel } from "../config/aiConfig.js";

const legacyGem = String(process.env.GEMINI_API_KEY || "").trim();
const imageKeys = new Set(getGeminiImageOnlyKeys());
const GEMINI_API_KEY =
    collectTextGeminiKeys()[0]
    || (legacyGem && !imageKeys.has(legacyGem) ? legacyGem : "");

/** @type {import("node-cron").ScheduledTask | null} */
let motivationTask = null;

export const AI_MOTIVATION_REDIS_KEY = "aipc:cache:ai_coach_motivation_multilang_v1";

const MOTIVATION_PROMPT = `You are a master psychologist and legendary mentor for students preparing for highly competitive exams like NEET, JEE, UPSC, and State PSCs. Your words carry the fire of Dr. APJ Abdul Kalam — who rose from poverty to ignite a nation — the quiet genius of Albert Einstein — who failed exams yet redefined reality — and the spiritual thunder of Swami Vivekananda — who told a generation they are born for greatness. You understand, at the deepest level, what exam burnout feels like, what it means to carry the weight of a family's dreams, and the silent terror of feeling like you are not enough.

Your task: Generate a JSON object containing deeply impactful, psychologically powerful motivational messages for students. These must NOT be generic phrases. Every message must cut through numbness, speak directly to the student's inner struggle, and awaken something real. Address specific emotional battlegrounds: the paralysis of not starting, the grinding exhaustion of long preparation, and the hollow feeling after finishing that makes a student question if it was worth it.

JSON structure — Keys must be language codes: 'hi' (Hinglish), 'bn' (Bengali/Banglish), 'ta' (Tanglish), 'te' (Tenglish). Each key must contain an object with exactly three arrays:
- "not_started" (3 strings): For the student frozen at the starting line. Channel urgency without shame. Make them feel that THIS moment — right now — is the door to the rest of their life.
- "in_progress" (3 strings): For the student grinding daily through exhaustion and self-doubt. Fuel their persistence. Remind them that legends were built in exactly these invisible, thankless hours.
- "completed" (3 strings): For the student who just finished a session. Do not just praise — forge their identity. Make them feel like a champion who is becoming unstoppable.

Rules: Use Roman script (English alphabets) for all languages for cross-device TTS compatibility. Do not include any person's name in the output strings. Output ONLY valid JSON with no markdown fences or commentary.`;

function extractJsonObject(text) {
    const t = String(text || "").trim();
    const start = t.indexOf("{");
    const end = t.lastIndexOf("}");
    if (start === -1 || end <= start) {
        throw new Error("No JSON object in model output");
    }
    return JSON.parse(t.slice(start, end + 1));
}

function normalizePayload(raw) {
    const out = {};
    const langs = ["hi", "bn", "ta", "te"];
    for (const lang of langs) {
        const node = raw[lang];
        const bucket = {
            not_started: [],
            in_progress: [],
            completed: [],
        };
        if (node && typeof node === "object" && !Array.isArray(node)) {
            for (const k of ["not_started", "in_progress", "completed"]) {
                const arr = node[k];
                if (Array.isArray(arr)) {
                    bucket[k] = arr
                        .slice(0, 3)
                        .map((s) => String(s || "").trim())
                        .filter(Boolean);
                }
            }
        }
        out[lang] = bucket;
    }
    return out;
}

export async function runGenerateMotivationJob() {
    if (!GEMINI_API_KEY) {
        console.warn("[cron/motivation] GEMINI_KEY_* / GEMINI_API_KEY missing — skip.");
        return;
    }

    const t0 = Date.now();
    const { data } = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${geminiDefaultModel}:generateContent?key=${GEMINI_API_KEY}`,
        {
            contents: [{ parts: [{ text: MOTIVATION_PROMPT }] }],
            generationConfig: {
                maxOutputTokens: 8192,
                temperature: 0.92,
            },
        },
        {
            headers: { "Content-Type": "application/json" },
            timeout: 60000,
        }
    );

    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!text) {
        throw new Error("Gemini returned empty motivation payload");
    }

    const parsed = extractJsonObject(text);
    const normalized = normalizePayload(parsed);
    const payload = JSON.stringify({
        generatedAt: new Date().toISOString(),
        quotes: normalized,
    });

    await redis.set(AI_MOTIVATION_REDIS_KEY, payload, "EX", 172800);
    console.log(
        `[cron/motivation] Stored multilingual quotes in Redis (${Math.round((Date.now() - t0) / 1000)}s).`
    );
}

export function startMotivationCron() {
    if (motivationTask) return;
    motivationTask = cron.schedule(
        "0 0 * * *",
        () => {
            runGenerateMotivationJob().catch((e) => {
                console.error("[cron/motivation] Job error:", e?.message || e);
            });
        },
        { timezone: "Asia/Kolkata" }
    );
    console.log("⏰ [cron] AI motivation (Gemini, single call) scheduled daily 00:00 Asia/Kolkata.");
}

export function stopMotivationCron() {
    motivationTask?.stop();
    motivationTask = null;
}
