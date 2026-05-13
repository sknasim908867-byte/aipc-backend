const ROUTE_LABELS = {
    "/home": "Home",
    "/feed": "Feed",
    "/exams": "Mocks",
    "/wallet": "Wallet",
    "/profile": "Profile",
    "/live-rooms": "Live Rooms",
    "/challenges": "Challenges",
    "/battles": "PK Battles",
    "/question-bank": "Question Bank",
    "/mock-hub": "Mock Hub",
    "/support": "AI Support",
    "/settings": "Settings",
};

function createRule(id, category, title, rule, opts = {}) {
    return {
        id,
        category,
        title,
        rule,
        keywords: Array.isArray(opts.keywords) ? opts.keywords : [],
        screenHints: Array.isArray(opts.screenHints) ? opts.screenHints : [],
        actionText: opts.actionText || null,
        route: ROUTE_LABELS[opts.route] ? opts.route : null,
    };
}

export const SAFE_GUIDE_ROUTES = Object.keys(ROUTE_LABELS);

export const APP_CHEAT_SHEET = {
    economy_rules: [
        createRule(
            "guide-ai-daily-free",
            "economy_rules",
            "Guide AI daily free limit",
            "You get 10 free App Guide AI answers each UTC day. After that, each extra answer costs 1 Silver.",
            {
                keywords: ["guide", "support", "ai", "jinn", "free", "daily", "silver", "cost"],
                screenHints: ["support", "guide", "wallet"],
                actionText: "Go to Wallet",
                route: "/wallet",
            }
        ),
        createRule(
            "personal-guide-cost",
            "economy_rules",
            "Personal insights pricing",
            "Personalized AI answers use your free personal queries first. When those are finished, each personal answer costs 1 Silver.",
            {
                keywords: ["personal", "query", "insight", "silver", "cost", "limit"],
                screenHints: ["support", "profile", "wallet"],
                actionText: "Go to Wallet",
                route: "/wallet",
            }
        ),
        createRule(
            "rewarded-ads-silver",
            "economy_rules",
            "Rewarded ads for Silver",
            "A completed rewarded ad gives 10 Silver, and you can earn that reward up to 10 times in a day.",
            {
                keywords: ["ad", "ads", "reward", "rewarded", "silver", "earn", "coins", "wallet"],
                screenHints: ["wallet"],
                actionText: "Open Wallet",
                route: "/wallet",
            }
        ),
        createRule(
            "unlock-exam-cost",
            "economy_rules",
            "Challenge exam unlock",
            "If a challenge-linked exam is not already unlocked for you, opening it can cost 5 Silver.",
            {
                keywords: ["unlock", "exam", "challenge", "silver", "open", "locked"],
                screenHints: ["challenges", "question-bank", "exams"],
                actionText: "Open Wallet",
                route: "/wallet",
            }
        ),
        createRule(
            "jinn-feature-costs",
            "economy_rules",
            "Jinn feature pricing",
            "Most Jinn features cost 1 or 2 Silver depending on the feature, while some premium experiences are reserved for Premium or VIP users.",
            {
                keywords: ["jinn", "silver", "premium", "vip", "feature", "cost"],
                screenHints: ["support", "wallet"],
                actionText: "Go to Wallet",
                route: "/wallet",
            }
        ),
    ],
    pk_battle_rules: [
        createRule(
            "pk-request-rules",
            "pk_battle_rules",
            "Sending a PK request",
            "You cannot challenge yourself, and only one pending PK request can exist between the same two players at a time.",
            {
                keywords: ["pk", "battle", "challenge", "pending", "request", "opponent"],
                screenHints: ["battles", "pk", "pklobby"],
                actionText: "Open PK Battles",
                route: "/battles",
            }
        ),
        createRule(
            "pk-accept-decline",
            "pk_battle_rules",
            "Who can accept or decline",
            "Only the challenged player can accept or decline a pending PK request.",
            {
                keywords: ["pk", "accept", "decline", "pending", "opponent"],
                screenHints: ["battles", "pk"],
                actionText: "Open PK Battles",
                route: "/battles",
            }
        ),
        createRule(
            "pk-request-expiry",
            "pk_battle_rules",
            "Pending request expiry",
            "Pending PK requests do not stay forever. If nobody responds in time, they expire automatically.",
            {
                keywords: ["pk", "expire", "expires", "pending", "request", "time"],
                screenHints: ["battles", "pk"],
                actionText: "Open PK Battles",
                route: "/battles",
            }
        ),
        createRule(
            "pk-quiz-scoring",
            "pk_battle_rules",
            "Live PK quiz scoring",
            "In live PK quiz rounds, a correct answer gives 10 points and the first correct answer gets an extra 5-point speed bonus.",
            {
                keywords: ["pk", "score", "points", "correct", "bonus", "fastest", "quiz"],
                screenHints: ["battles", "pk", "live"],
                actionText: "Open PK Battles",
                route: "/battles",
            }
        ),
        createRule(
            "pk-disconnect-penalty",
            "pk_battle_rules",
            "Leaving an active PK",
            "Leaving or staying disconnected during an active PK can trigger a 20 Silver penalty after the short grace window ends.",
            {
                keywords: ["pk", "disconnect", "leave", "penalty", "silver", "exit"],
                screenHints: ["battles", "pk"],
                actionText: "Open PK Battles",
                route: "/battles",
            }
        ),
    ],
    challenge_modes: [
        createRule(
            "challenge-free-vs-paid",
            "challenge_modes",
            "Challenge types",
            "Challenges can be free or paid. Paid challenges require an entry fee and can offer rank-based coin prizes.",
            {
                keywords: ["challenge", "free", "paid", "entry fee", "prize"],
                screenHints: ["challenges"],
                actionText: "Open Challenges",
                route: "/challenges",
            }
        ),
        createRule(
            "challenge-ranking",
            "challenge_modes",
            "Challenge ranking order",
            "Challenge leaderboards rank players by higher score first, then fewer wrong answers, then lower time taken.",
            {
                keywords: ["challenge", "rank", "leaderboard", "score", "wrong answers", "time"],
                screenHints: ["challenges", "leaderboard"],
                actionText: "Open Challenges",
                route: "/challenges",
            }
        ),
        createRule(
            "challenge-duration-window",
            "challenge_modes",
            "Challenge duration window",
            "A challenge can run from 1 day up to 30 days.",
            {
                keywords: ["challenge", "duration", "days", "expire", "expiry"],
                screenHints: ["challenges"],
                actionText: "Open Challenges",
                route: "/challenges",
            }
        ),
        createRule(
            "challenge-third-plus-fee",
            "challenge_modes",
            "Creating many challenges in one day",
            "You can create up to 2 challenges in a day for free. From the 3rd challenge onward, you need at least 5 Silver to create more.",
            {
                keywords: ["challenge", "create", "daily", "silver", "fee", "3rd", "third"],
                screenHints: ["challenges", "wallet"],
                actionText: "Go to Wallet",
                route: "/wallet",
            }
        ),
        createRule(
            "challenge-publish-window",
            "challenge_modes",
            "Challenge publish timing",
            "A future challenge publish time must be scheduled within the next 7 days, not farther out and not in the past.",
            {
                keywords: ["challenge", "publish", "schedule", "7 days", "future", "past"],
                screenHints: ["challenges"],
                actionText: "Open Challenges",
                route: "/challenges",
            }
        ),
        createRule(
            "challenge-join-rules",
            "challenge_modes",
            "Joining a challenge",
            "You cannot join an inactive, expired, or full challenge. If you already joined, the app should take you back into that challenge instead of charging you again.",
            {
                keywords: ["challenge", "join", "full", "expired", "inactive", "already joined"],
                screenHints: ["challenges"],
                actionText: "Open Challenges",
                route: "/challenges",
            }
        ),
        createRule(
            "challenge-paid-entry",
            "challenge_modes",
            "Paid challenge entry fee",
            "Joining a paid challenge deducts the listed Silver or Gold entry fee. If the challenge fills up during your join attempt, that entry fee is refunded.",
            {
                keywords: ["challenge", "paid", "entry", "fee", "refund", "silver", "gold"],
                screenHints: ["challenges", "wallet"],
                actionText: "Open Challenges",
                route: "/challenges",
            }
        ),
    ],
    live_exam_rules: [
        createRule(
            "live-exam-statuses",
            "live_exam_rules",
            "Live and published exams",
            "Some exams are always-on published mocks, while live-event exams start together for everyone at the scheduled time.",
            {
                keywords: ["live exam", "live test", "published", "mock", "scheduled", "start together"],
                screenHints: ["exams", "live", "livetest"],
                actionText: "Open Mocks",
                route: "/exams",
            }
        ),
        createRule(
            "exam-access-types",
            "live_exam_rules",
            "Exam access types",
            "An exam can be free, premium, paid, private, invite-only, or batch-restricted depending on how it was set up.",
            {
                keywords: ["exam", "access", "free", "premium", "paid", "private", "invite"],
                screenHints: ["exams", "live-rooms"],
                actionText: "Open Mocks",
                route: "/exams",
            }
        ),
        createRule(
            "exam-marking-policy",
            "live_exam_rules",
            "Marking and review rules",
            "Live exams can use negative marking, result visibility settings, review rules, and marked-for-review scoring rules chosen by the exam setup.",
            {
                keywords: ["negative marking", "review", "results", "marked for review", "exam rules"],
                screenHints: ["exams", "livetest"],
                actionText: "Open Mocks",
                route: "/exams",
            }
        ),
        createRule(
            "exam-proctoring-rules",
            "live_exam_rules",
            "Exam security settings",
            "Some exams may require stricter rules such as fullscreen mode, device restrictions, or proctoring settings.",
            {
                keywords: ["fullscreen", "proctor", "device", "restriction", "exam security"],
                screenHints: ["exams", "livetest", "settings"],
                actionText: "Open Mocks",
                route: "/exams",
            }
        ),
        createRule(
            "exam-emotional-support-only",
            "live_exam_rules",
            "Support during an active exam",
            "During an active exam, AI support should help you stay calm and continue the test, not reveal answers or help you cheat.",
            {
                keywords: ["panic", "stress", "exam", "help", "answer", "cheat", "support"],
                screenHints: ["exams", "livetest", "support"],
                actionText: "Open AI Support",
                route: "/support",
            }
        ),
    ],
    troubleshooting_steps: [
        createRule(
            "wallet-top-up",
            "troubleshooting_steps",
            "Need more coins",
            "If a feature says you need more Silver or Gold, first check your Wallet balance and recharge or earn more before retrying.",
            {
                keywords: ["wallet", "silver", "gold", "coins", "balance", "top up", "recharge"],
                screenHints: ["wallet", "support"],
                actionText: "Go to Wallet",
                route: "/wallet",
            }
        ),
        createRule(
            "challenge-expired",
            "troubleshooting_steps",
            "Challenge unavailable",
            "If a challenge cannot be joined, check whether it has already expired, filled up, or become inactive.",
            {
                keywords: ["challenge", "join", "expired", "full", "inactive", "not working"],
                screenHints: ["challenges"],
                actionText: "Open Challenges",
                route: "/challenges",
            }
        ),
        createRule(
            "pk-pending-state",
            "troubleshooting_steps",
            "PK request stuck",
            "If a PK battle looks stuck, confirm whether the request is still pending, already accepted, or has already expired.",
            {
                keywords: ["pk", "battle", "stuck", "pending", "accepted", "expired"],
                screenHints: ["battles", "pk"],
                actionText: "Open PK Battles",
                route: "/battles",
            }
        ),
        createRule(
            "live-room-rejoin",
            "troubleshooting_steps",
            "Live room rejoin guidance",
            "If a live room or live PK disconnects, re-enter quickly because long disconnects during an active battle can trigger a penalty.",
            {
                keywords: ["live", "room", "disconnect", "rejoin", "pk", "penalty"],
                screenHints: ["live-rooms", "battles", "pk"],
                actionText: "Open Live Rooms",
                route: "/live-rooms",
            }
        ),
        createRule(
            "support-escalation",
            "troubleshooting_steps",
            "When the guide is unsure",
            "If the App Guide cannot safely confirm a fix from the known help rules, it should be honest, avoid guessing, and guide the student to the most relevant screen or support flow.",
            {
                keywords: ["not working", "error", "bug", "issue", "support", "stuck"],
                screenHints: ["support"],
                actionText: "Open AI Support",
                route: "/support",
            }
        ),
    ],
};

const FLAT_RULES = Object.values(APP_CHEAT_SHEET).flat();

function normalizeText(value) {
    return String(value || "")
        .toLowerCase()
        .replace(/[^a-z0-9/+\s-]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function queryTokens(value) {
    return normalizeText(value)
        .split(" ")
        .filter((token) => token.length >= 3);
}

function scoreRule(rule, query, currentScreen) {
    const normalizedQuery = normalizeText(query);
    const normalizedScreen = normalizeText(currentScreen);
    const haystack = normalizeText(
        [rule.title, rule.rule, rule.keywords.join(" "), rule.screenHints.join(" "), rule.category].join(" ")
    );

    let score = 0;
    for (const token of queryTokens(normalizedQuery)) {
        if (haystack.includes(token)) score += 4;
        if (rule.keywords.some((keyword) => normalizeText(keyword).includes(token))) score += 3;
        if (rule.screenHints.some((hint) => normalizeText(hint).includes(token))) score += 2;
    }

    if (normalizedQuery && normalizeText(rule.title).includes(normalizedQuery)) score += 8;
    if (normalizedQuery && normalizeText(rule.rule).includes(normalizedQuery)) score += 6;

    if (normalizedScreen) {
        if (rule.screenHints.some((hint) => normalizedScreen.includes(normalizeText(hint)))) score += 5;
        if (normalizeText(rule.category).includes(normalizedScreen)) score += 2;
    }

    if (/\b(wallet|silver|gold|coin|balance|reward)\b/.test(normalizedQuery) && rule.category === "economy_rules") {
        score += 4;
    }
    if (/\b(pk|battle|duel|opponent)\b/.test(normalizedQuery) && rule.category === "pk_battle_rules") {
        score += 4;
    }
    if (/\b(challenge|leaderboard|prize|entry)\b/.test(normalizedQuery) && rule.category === "challenge_modes") {
        score += 4;
    }
    if (/\b(live|exam|mock|negative|proctor)\b/.test(normalizedQuery) && rule.category === "live_exam_rules") {
        score += 4;
    }
    if (/\b(stuck|issue|error|problem|not working|trouble)\b/.test(normalizedQuery) && rule.category === "troubleshooting_steps") {
        score += 4;
    }

    return score;
}

export function searchAppCheatSheet(query, currentScreen = "", maxResults = 8) {
    const scored = FLAT_RULES
        .map((rule) => ({ rule, score: scoreRule(rule, query, currentScreen) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.rule.title.localeCompare(b.rule.title))
        .slice(0, Math.max(1, maxResults));

    if (scored.length > 0) {
        return scored.map((entry) => entry.rule);
    }

    return APP_CHEAT_SHEET.troubleshooting_steps.slice(0, Math.max(1, Math.min(3, maxResults)));
}

export function buildGuideCheatSheetContext(query, currentScreen = "", maxResults = 8) {
    const matches = searchAppCheatSheet(query, currentScreen, maxResults);
    const lines = matches.map((rule, index) => {
        const actionLine =
            rule.actionText && rule.route
                ? ` Suggested action: ${rule.actionText} -> ${rule.route}.`
                : "";
        return `${index + 1}. [${rule.category}] ${rule.title}: ${rule.rule}${actionLine}`;
    });

    return {
        matches,
        contextText: [
            `Current screen context: ${String(currentScreen || "unknown").trim() || "unknown"}.`,
            "Approved in-app routes:",
            ...SAFE_GUIDE_ROUTES.map((route) => `- ${route}: ${ROUTE_LABELS[route]}`),
            "Matched help rules:",
            ...lines,
        ].join("\n"),
    };
}
