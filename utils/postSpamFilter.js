import Post from "../models/Post.js";
import { extractYoutubeMeta, isValidYoutubeMeta } from "./extractYoutubeMeta.js";

const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;
const MAX_URLS_IN_TEXT = 5;
const REPEAT_CHAR_THRESHOLD = 12;

function countUrls(text) {
    return (String(text || "").match(/https?:\/\//gi) || []).length;
}

function hasRepeatSpam(text) {
    return new RegExp(`(.)\\1{${REPEAT_CHAR_THRESHOLD},}`).test(String(text || ""));
}

function isShoutSpam(text) {
    const t = String(text || "").trim();
    if (t.length < 50) return false;
    const letters = t.replace(/[^a-zA-Z]/g, "");
    if (letters.length < 30) return false;
    const upper = letters.replace(/[^A-Z]/g, "").length;
    return upper / letters.length > 0.85;
}

/**
 * Content-level spam guard for POST /social/posts (runs after rate limiter).
 * @returns {Promise<{ ok: true } | { ok: false, status: number, message: string, code?: string }>}
 */
export async function assertPostAllowed(userId, { type, text, mcq, youtubeUrl } = {}) {
    const postType = String(type || "post").toLowerCase();
    const bodyText = String(text || "").trim();

    if (postType === "youtube") {
        const urlRaw = String(youtubeUrl || bodyText || "").trim();
        const meta = extractYoutubeMeta(urlRaw);
        if (!isValidYoutubeMeta(meta)) {
            return { ok: false, status: 400, message: "Invalid YouTube link." };
        }
        const since = new Date(Date.now() - DUPLICATE_WINDOW_MS);
        const dup = await Post.findOne({
            author: userId,
            isDeleted: false,
            type: "youtube",
            createdAt: { $gte: since },
            "youtubeMeta.youtubeUrl": meta.youtubeUrl,
        })
            .select("_id")
            .lean();
        if (dup) {
            return {
                ok: false,
                status: 429,
                code: "DUPLICATE_YOUTUBE",
                message: "You already shared this YouTube link recently.",
            };
        }
        return { ok: true };
    }

    if (postType === "mcq") {
        const question = String(mcq?.question || "").trim();
        if (!question || question.length < 3) {
            return { ok: false, status: 400, message: "MCQ question is too short." };
        }
        if (hasRepeatSpam(question)) {
            return { ok: false, status: 400, code: "SPAM_CONTENT", message: "Invalid MCQ content." };
        }
        const since = new Date(Date.now() - DUPLICATE_WINDOW_MS);
        const dup = await Post.findOne({
            author: userId,
            isDeleted: false,
            type: "mcq",
            createdAt: { $gte: since },
            "mcq.question": question,
        })
            .select("_id")
            .lean();
        if (dup) {
            return {
                ok: false,
                status: 429,
                code: "DUPLICATE_MCQ",
                message: "You already posted this question. Wait a few minutes.",
            };
        }
        return { ok: true };
    }

    if (!bodyText) {
        return { ok: false, status: 400, message: "Post text is required." };
    }
    if (bodyText.length < 2) {
        return { ok: false, status: 400, message: "Post text is too short." };
    }
    if (countUrls(bodyText) > MAX_URLS_IN_TEXT) {
        return {
            ok: false,
            status: 400,
            code: "SPAM_LINKS",
            message: `Too many links (max ${MAX_URLS_IN_TEXT}).`,
        };
    }
    if (hasRepeatSpam(bodyText) || isShoutSpam(bodyText)) {
        return {
            ok: false,
            status: 400,
            code: "SPAM_CONTENT",
            message: "Post looks like spam. Please write meaningful content.",
        };
    }

    const since = new Date(Date.now() - DUPLICATE_WINDOW_MS);
    const dup = await Post.findOne({
        author: userId,
        isDeleted: false,
        createdAt: { $gte: since },
        text: bodyText,
    })
        .select("_id")
        .lean();
    if (dup) {
        return {
            ok: false,
            status: 429,
            code: "DUPLICATE_POST",
            message: "Duplicate post — wait before posting the same text again.",
        };
    }

    return { ok: true };
}
