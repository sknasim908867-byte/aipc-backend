/**
 * Student dashboard summary + Redis-backed multilingual AI motivation quotes.
 */
import Result from "../models/resultModel.js";
import redis from "../config/redis.js";
import { AI_MOTIVATION_REDIS_KEY } from "../cron/generateMotivation.js";
import {
    getCachedResultsDashboard,
    setCachedResultsDashboard,
} from "../services/dashboardResponseCache.js";

const SUPPORTED_LANG = new Set(["hi", "bn", "ta", "te"]);

function resolveLangCode(headerVal, profileVal) {
    const raw = (headerVal || profileVal || "hi-IN").toString().trim();
    const base = raw.split(/[-_]/)[0].toLowerCase();
    if (SUPPORTED_LANG.has(base)) return base;
    return "hi";
}

function firstName(displayName) {
    if (!displayName || typeof displayName !== "string") return "Friend";
    const t = displayName.trim().split(/\s+/)[0];
    return t || "Friend";
}

function personalizeBucket(bucket, name) {
    const out = { not_started: [], in_progress: [], completed: [] };
    if (!bucket || typeof bucket !== "object") return out;
    for (const k of ["not_started", "in_progress", "completed"]) {
        const arr = bucket[k];
        if (!Array.isArray(arr)) continue;
        out[k] = arr.map((s) => `${name}, ${String(s).trim()}`).filter(Boolean);
    }
    return out;
}

/**
 * GET /api/v1/results/dashboard
 * Headers: x-user-language (BCP-47, e.g. hi-IN)
 * Body of user profile: optional req.user.preferredAiLanguage if added later
 */
export const getStudentDashboard = async (req, res) => {
    try {
        const studentId = req.user._id.toString();
        const headerLang =
            req.headers["x-user-language"] ||
            req.headers["x-user-lang"] ||
            req.headers["X-User-Language"];
        const profileLang = req.user?.preferredAiLanguage;
        const langCode = resolveLangCode(headerLang, profileLang);

        const cached = await getCachedResultsDashboard(studentId, langCode);
        if (cached) {
            return res.json(cached);
        }

        const history = await Result.find({ studentId })
            .sort({ submittedAt: -1 })
            .limit(50)
            .select("examTitle score.total score.accuracy timeTakenSeconds submittedAt bankId")
            .lean();

        let motivationQuotes = {
            lang: langCode,
            not_started: [],
            in_progress: [],
            completed: [],
        };

        try {
            const raw = await redis.get(AI_MOTIVATION_REDIS_KEY);
            if (raw) {
                const doc = JSON.parse(raw);
                const quotesRoot = doc.quotes || doc;
                const bucket = quotesRoot[langCode] || quotesRoot.hi || {};
                const nm = firstName(req.user?.name);
                motivationQuotes = {
                    lang: langCode,
                    ...personalizeBucket(bucket, nm),
                };
            }
        } catch (cacheErr) {
            console.warn("[dashboard] motivation cache read failed:", cacheErr?.message || cacheErr);
        }

        const payload = {
            success: true,
            history,
            motivationQuotes,
        };
        await setCachedResultsDashboard(studentId, langCode, payload);
        res.json(payload);
    } catch (e) {
        res.status(500).json({ error: "Dashboard Error" });
    }
};
