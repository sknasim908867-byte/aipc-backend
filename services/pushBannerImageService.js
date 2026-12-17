/**
 * Daily push banner — paid GEMINI_IMAGE_KEY only, one image/exam/day cache, admin-tracked cost.
 */
import axios from "axios";
import sharp from "sharp";
import DailyExamPushBatch from "../models/DailyExamPushBatch.js";
import { collectTextGeminiKeys, tryKeys } from "./ApiKeyRotator.js";
import { uploadToR2 } from "../config/storage.js";
import { todayIST } from "./studyJourney/studyJourneyUtils.js";
import { getRedisClient, REDIS_CONFIG } from "../config/redis.js";
import { getGeminiImageKey, trackPushImageGen } from "./pushAiUsageTracker.js";

const log = (...a) => console.log("[PushBanner]", ...a);

const IMAGE_MODEL = String(process.env.GEMINI_IMAGE_MODEL || "gemini-2.5-flash-image").trim();
const MAX_DAILY_PAID_IMAGES = Math.max(1, Number(process.env.PUSH_IMAGE_MAX_DAILY || 12));

const FALLBACK_BANNERS = [
    "https://images.unsplash.com/photo-1434030216561-bf8bd7354ef4?auto=format&fit=crop&w=900&q=80&fm=webp",
    "https://images.unsplash.com/photo-1503676260728-1c00da094a0b?auto=format&fit=crop&w=900&q=80&fm=webp",
    "https://images.unsplash.com/photo-1522202176988-66273c2fd55f?auto=format&fit=crop&w=900&q=80&fm=webp",
];

function bannerCacheKey(examName, dateKey) {
    const slug = String(examName || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .slice(0, 60);
    return `${REDIS_CONFIG.KEY_PREFIX}push_banner:${dateKey}:${slug}`;
}

function collectImageKeys() {
    const imageKey = getGeminiImageKey();
    if (imageKey) return { keys: [imageKey], keyType: "paid" };
    if (process.env.PUSH_IMAGE_ALLOW_FREE_GEMINI === "true") {
        const free = collectTextGeminiKeys();
        if (free.length) return { keys: free, keyType: "free" };
    }
    return { keys: [], keyType: "none" };
}

const IMAGE_STYLES = [
    "Bold cinematic lighting, warm orange-teal gradient, student silhouette with books, high contrast, scroll-stopping mobile notification thumbnail.",
    "Urgent exam countdown mood — dramatic clock and trophy glow, deep blue and gold, energetic FOMO composition, eye-catching center focus.",
    "Celebration success vibe — confetti, rising graph metaphor, bright green and purple, aspirational Indian student victory moment.",
    "Calm focused study — minimalist desk setup, soft morning light, motivational zen, clean negative space for notification preview.",
];

function buildClickPrompt(exam, hook, styleVariant = 0) {
    const style = IMAGE_STYLES[styleVariant % IMAGE_STYLES.length];
    return `Design a scroll-stopping mobile push notification hero image for Indian exam prep app AIPC.
Exam: ${exam}. News theme: ${hook || "daily exam update"}.
Visual goal: make user WANT to tap — bold colors, strong focal point, emotional urgency.
${style}
Rules: NO text, NO letters, NO words, NO logos. Pure visual storytelling. 16:9 landscape.`;
}

function fallbackUrl(examName, dateKey) {
    const seed = `${dateKey}:${examName}`;
    const h = [...seed].reduce((a, c) => a + c.charCodeAt(0), 0);
    return FALLBACK_BANNERS[h % FALLBACK_BANNERS.length];
}

function parseGeminiImageResponse(data) {
    const parts = data?.candidates?.[0]?.content?.parts || [];
    for (const p of parts) {
        const inline = p.inlineData || p.inline_data;
        if (inline?.data) {
            const mime = inline.mimeType || inline.mime_type || "image/png";
            return { buffer: Buffer.from(inline.data, "base64"), mime };
        }
    }
    return null;
}

function usageTokens(data) {
    const u = data?.usageMetadata || data?.usage_metadata;
    if (!u) return null;
    const imageOut =
        u.candidatesTokenCount
        ?? u.candidates_token_count
        ?? u.totalTokenCount
        ?? u.total_token_count;
    return Number.isFinite(imageOut) ? imageOut : null;
}

async function paidImagesToday(dateKey) {
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return 0;
        const n = await r.get(`aipc:push_ai:day:${dateKey}:image_ok`);
        return parseInt(n || "0", 10) || 0;
    } catch {
        return 0;
    }
}

async function readBannerFromMongo(examName, dateKey) {
    try {
        const batch = await DailyExamPushBatch.findOne({ dateKey, examName })
            .select("imageUrl aiProvider")
            .lean();
        const url = batch?.imageUrl;
        if (
            url
            && batch.aiProvider === "gemini"
            && !String(url).includes("unsplash.com")
        ) {
            return { imageUrl: url, source: "mongo_cached", model: IMAGE_MODEL };
        }
    } catch { /* ignore */ }
    return null;
}

async function generateWithModel(prompt, apiKey, model) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const res = await axios.post(
        url,
        {
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
                responseModalities: ["IMAGE"],
                imageConfig: { aspectRatio: "16:9" },
            },
        },
        { timeout: 90000, headers: { "Content-Type": "application/json" } },
    );
    const img = parseGeminiImageResponse(res.data);
    if (!img?.buffer?.length) {
        throw new Error(`${model}: response had no image bytes`);
    }
    return { img, tokens: usageTokens(res.data) };
}

async function readBannerCache(examName, dateKey) {
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return null;
        const raw = await r.get(bannerCacheKey(examName, dateKey));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed?.imageUrl && !String(parsed.imageUrl).includes("unsplash.com")) {
            return parsed;
        }
    } catch { /* ignore */ }
    return null;
}

async function writeBannerCache(examName, dateKey, payload) {
    try {
        const r = getRedisClient("high_frequency");
        if (!r || r.status !== "ready") return;
        await r.setex(bannerCacheKey(examName, dateKey), 86400 * 2, JSON.stringify(payload));
    } catch { /* ignore */ }
}

async function uploadWebpBuffer(buffer, exam, dateKey) {
    const webp = await sharp(buffer)
        .resize(900, 506, { fit: "cover" })
        .webp({ quality: 82 })
        .toBuffer();
    const safeExam = exam.replace(/[^a-zA-Z0-9]+/g, "_").slice(0, 40);
    const fileKey = `push-banners/${dateKey}/${safeExam}_${Date.now()}.webp`;
    return uploadToR2(fileKey, webp, "image/webp");
}

/**
 * @returns {Promise<{ imageUrl: string, source: string, model?: string, cached?: boolean }>}
 */
export async function generateDailyPushBanner(examName, headline, { styleVariant = 0 } = {}) {
    const exam = String(examName || "Exam").trim().slice(0, 80);
    const hook = String(headline || "").trim().slice(0, 120);
    const dateKey = todayIST();

    const cached = await readBannerCache(exam, dateKey);
    if (cached?.imageUrl) {
        trackPushImageGen({ cached: true, success: true });
        log(`Cache hit banner for ${exam}`);
        return { imageUrl: cached.imageUrl, source: cached.source || "cached", model: cached.model, cached: true };
    }

    const mongoCached = await readBannerFromMongo(exam, dateKey);
    if (mongoCached?.imageUrl) {
        trackPushImageGen({ cached: true, success: true });
        await writeBannerCache(exam, dateKey, mongoCached);
        log(`Mongo cache hit banner for ${exam}`);
        return { ...mongoCached, cached: true };
    }

    const usedToday = await paidImagesToday(dateKey);
    if (usedToday >= MAX_DAILY_PAID_IMAGES) {
        log(`Daily paid image cap (${MAX_DAILY_PAID_IMAGES}) reached — fallback for ${exam}`);
        trackPushImageGen({ success: false, keyType: "paid" });
        return { imageUrl: fallbackUrl(exam, dateKey), source: "fallback", capped: true };
    }

    const prompt = buildClickPrompt(exam, hook, styleVariant);

    const { keys, keyType } = collectImageKeys();
    if (!keys.length) {
        trackPushImageGen({ success: false, keyType });
        log("No Gemini image keys configured");
        return { imageUrl: fallbackUrl(exam, dateKey), source: "fallback" };
    }

    try {
        const result = await tryKeys(keys, (key) => generateWithModel(prompt, key, IMAGE_MODEL));
        const imageUrl = await uploadWebpBuffer(result.img.buffer, exam, dateKey);
        trackPushImageGen({
            model: IMAGE_MODEL,
            success: true,
            tokens: result.tokens,
            keyType,
        });
        const payload = { imageUrl, source: "gemini", model: IMAGE_MODEL };
        await writeBannerCache(exam, dateKey, payload);
        log(`✅ Gemini banner (${IMAGE_MODEL}, ${keyType}) uploaded for ${exam}`);
        return payload;
    } catch (err) {
        trackPushImageGen({ model: IMAGE_MODEL, success: false, keyType });
        log(`Gemini image failed (${keyType}): ${String(err?.message || err).slice(0, 120)}`);
    }

    return { imageUrl: fallbackUrl(exam, dateKey), source: "fallback" };
}
