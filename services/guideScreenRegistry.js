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
    "mock-test",
    "mock-tests",
    "active-exams",
    "wallet",
    "watch-ads",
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
    "pk-arena",
    "pk-battle",
    "bank",
    "create-bank",
    "upload-questions",
    "ai-generator",
    "create-questions",
    "question-generator",
    "creator-hub",
    "creators-hub",
    "creator",
    "student-hub",
    "leaderboard",
    "classroom",
    "hall-of-fame",
    "halloffame",
    "result-history",
    "resulthistory",
    "results",
    "kbc",
    "kbc-exam",
    "quiz-ladder",
    "rapid-fire",
    "rapidfire",
    "study-journey",
    "studyjourney",
    "outreach",
    "assistant",
    "ai-assistant",
    "settings",
    "assistant-settings",
    "notification-settings",
    "analytics",
    "stats",
    "ai-tutor",
    "tutor",
    "buy-gold",
    "gold",
    "gold-store",
    "shop",
    "ai-support",
    "support",
    "customer-support",
    "help-support",
    "help",
    "ai-support-chat",
    "agent-mode",
    "question-bank",
    "mock-hub",
    "hub",
    "probable-questions",
    "probable",
    "expected-questions",
    "mistakes",
    "mistake-vault",
    "revision-vault",
    "flashcards",
    "pomodoro",
    "focus-timer",
    "referrals",
    "refer",
    "edit-profile",
    "profile-edit",
    "classroom-lobby",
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
    "home, feed, mocks, mock-test, probable-questions, question-bank, ai-generator, creators-hub, study-journey, mistakes, pomodoro, analytics, result-history, challenges, battles, classroom, kbc, rapid-fire, ai-tutor, wallet, buy-gold, referrals, profile, edit-profile, menu, notifications, support, ai-support-chat, settings, notification-settings";
