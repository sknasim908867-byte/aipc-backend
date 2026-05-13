/**
 * Canonical app-guide navigation targets — must stay aligned with
 * aipc-app/utils/guideNavigateMap.js (resolveGuideScreenPath).
 */
const ALLOWED = new Set([
    "home",
    "index",
    "dashboard",
    "feed",
    "mocks",
    "exams",
    "mock",
    "wallet",
    "profile",
    "menu",
    "more",
    "notifications",
    "live-rooms",
    "liverooms",
    "live",
    "messages",
    "groups",
    "challenges",
    "challenge",
    "battles",
    "bank",
    "leaderboard",
    "classroom",
    "hall-of-fame",
    "halloffame",
    "result-history",
    "resulthistory",
    "assistant",
    "settings",
    "analytics",
    "ai-tutor",
    "tutor",
    "buy-gold",
    "gold",
    "gold-store",
    "ai-support",
    "support",
    "ai-support-chat",
    "question-bank",
    "mock-hub",
    "hub",
]);

/**
 * @param {string} raw — LLM tool argument screenName
 * @returns {string | null} canonical key for the app mapper, or null if unknown
 */
export function normalizeGuideScreenName(raw) {
    const key = String(raw || "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, "-")
        .replace(/_/g, "-");
    if (!key) return null;
    if (ALLOWED.has(key)) return key;
    const compact = key.replace(/-/g, "");
    for (const a of ALLOWED) {
        if (a.replace(/-/g, "") === compact) return a;
    }
    return null;
}

/** Short list for omniscient system prompt (discourages hallucinated routes). */
export const GUIDE_SCREEN_NAMES_HINT =
    "home, feed, mocks, exams, wallet, profile, menu, notifications, live-rooms, messages, groups, challenges, battles, bank, leaderboard, classroom, hall-of-fame, result-history, assistant, settings, analytics, ai-tutor, buy-gold, ai-support-chat, question-bank";
