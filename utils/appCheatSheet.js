const ROUTE_LABELS = {
    "/home": "Home",
    "/feed": "Feed",
    "/exams": "Mocks",
    "/mock-test": "Create Mock Test",
    "/probable-questions": "Probable Questions",
    "/question-bank": "Question Bank",
    "/mock-hub": "My Custom Banks",
    "/ai-generator": "AI Question Generator",
    "/creator-hub": "Creator's Hub",
    "/study-journey": "Study Journey",
    "/mistakes": "Revision Vault",
    "/pomodoro": "Focus Timer",
    "/analytics": "Growth Analytics",
    "/results": "Past Results",
    "/challenges": "Challenges",
    "/battles": "Live PK Rooms",
    "/classroom": "Live Classroom",
    "/kbc": "Quiz Ladder (KBC)",
    "/rapid-fire": "Rapid Fire",
    "/ai-tutor": "AI Study Tutor",
    "/wallet": "Wallet",
    "/buy-gold": "Buy Gold",
    "/referrals": "Refer & Earn",
    "/profile": "Profile",
    "/edit-profile": "Edit Profile",
    "/notifications": "Notifications",
    "/support": "Help Tickets",
    "/ai-support": "AI Help Chat",
    "/settings": "Voice Settings",
    "/notification-settings": "Notification Settings",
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
            "App Guide daily free limit",
            "You get 10 free App Guide AI answers each IST day (resets at 12:00 AM IST). After that, each extra answer costs 2 Silver.",
            {
                keywords: ["guide", "support", "ai", "free", "daily", "silver", "cost", "reset", "ist"],
                screenHints: ["support", "guide", "wallet"],
                actionText: "Go to Wallet",
                route: "/wallet",
            }
        ),
        createRule(
            "personal-guide-cost",
            "economy_rules",
            "Coins explained (Gold vs Silver)",
            "Silver coins are free study coins you earn by watching short ads or daily rewards — use them for extra AI help, question generation, unlocks, and live rooms. Gold coins are premium coins (bought or earned in daily rewards) that unlock premium perks or can be swapped to Silver at 1 Gold = 10 Silver inside Wallet.",
            {
                keywords: ["gold", "silver", "coin", "coins", "swap", "convert", "difference", "wallet", "free"],
                screenHints: ["wallet", "home"],
                actionText: "Open Wallet",
                route: "/wallet",
            }
        ),
        createRule(
            "rewarded-ads-silver",
            "economy_rules",
            "Free Silver from short ads",
            "Watch a short rewarded ad in Wallet to earn 10 Silver (up to 10 times a day). Daily Check-in and Gold ads also give bonus coins.",
            {
                keywords: ["ad", "ads", "reward", "rewarded", "silver", "earn", "daily", "check-in", "coins", "wallet"],
                screenHints: ["wallet", "home"],
                actionText: "Open Wallet",
                route: "/wallet",
            }
        ),
        createRule(
            "student-ai-mcq-pricing",
            "economy_rules",
            "Student AI Question Generator limits",
            "Students get 10 free AI-generated questions every IST day in Mocks → AI Generator. Extra questions cost Silver coins (rounded neatly per question batch). Educators using Creator Studio have separate studio limits.",
            {
                keywords: ["ai generator", "generate", "mcq", "free", "limit", "student", "questions", "cost"],
                screenHints: ["ai-generator", "exams", "mocks"],
                actionText: "Open AI Generator",
                route: "/ai-generator",
            }
        ),
        createRule(
            "unlock-exam-cost",
            "economy_rules",
            "Question bank & challenge unlock",
            "If a premium question bank or challenge-linked test is locked, unlocking it costs 5 Silver (or 0.05 Gold) once.",
            {
                keywords: ["unlock", "exam", "bank", "challenge", "silver", "gold", "open", "locked"],
                screenHints: ["challenges", "question-bank", "exams"],
                actionText: "Open Wallet",
                route: "/wallet",
            }
        ),
    ],
    beginner_study_tools: [
        createRule(
            "probable-questions",
            "beginner_study_tools",
            "Probable Questions for any exam",
            "Open Mocks → Probable Questions to practice high-probability questions tailored to your exam. You can search 280+ Indian exams or choose Other to type any custom exam name, pick a subject and difficulty, read instant explanations, save weak ones to Revision Vault, or tap Ask AI Tutor.",
            {
                keywords: ["probable", "expected", "important", "predicted", "guess", "likely", "exam questions"],
                screenHints: ["probable-questions", "exams", "mocks"],
                actionText: "Open Probable Questions",
                route: "/probable-questions",
            }
        ),
        createRule(
            "revision-mistake-vault",
            "beginner_study_tools",
            "Revision Vault & Flashcards",
            "Open Mocks → Revision Vault (or Menu → Revision Vault) to review your saved wrong questions offline. Switch between List view and Flashcards (Cards) view to test yourself, tap Got It once mastered, or tap AI Tutor for a simple explanation.",
            {
                keywords: ["revision", "mistake", "vault", "flashcard", "flashcards", "wrong", "saved", "review"],
                screenHints: ["mistakes", "exams", "study-journey"],
                actionText: "Open Revision Vault",
                route: "/mistakes",
            }
        ),
        createRule(
            "pomodoro-focus-timer",
            "beginner_study_tools",
            "Offline Focus Timer (Pomodoro)",
            "Open Mocks → Focus Timer (or Menu → Focus Timer) for distraction-free study sessions (15m/3m, 25m/5m, or 50m/10m study & break). It works offline, keeps your screen awake, and saves your daily studied minutes into Study Journey.",
            {
                keywords: ["pomodoro", "focus", "timer", "study timer", "break", "offline", "minutes"],
                screenHints: ["pomodoro", "exams", "study-journey"],
                actionText: "Open Focus Timer",
                route: "/pomodoro",
            }
        ),
        createRule(
            "other-custom-exam",
            "beginner_study_tools",
            "Choosing an Other (custom) exam",
            "If your exam is not listed, choose Other and type your exact exam name. You can do this during Onboarding, in Menu → Profile → Edit Profile, in Probable Questions, and in the 1v1 Duel or Live PK Room creator.",
            {
                keywords: ["other", "custom", "exam not listed", "my exam", "add exam", "change exam", "target exam"],
                screenHints: ["profile", "edit-profile", "probable-questions"],
                actionText: "Edit Profile",
                route: "/edit-profile",
            }
        ),
        createRule(
            "results-vs-analytics",
            "beginner_study_tools",
            "Past Results vs Growth Analytics",
            "Past Results (inside Mocks) lists your finished tests, scores, solutions, and the Create Challenge button. Growth Analytics (inside Mocks) shows charts of your score trends, weak subjects, time spent, and detailed solution breakdowns.",
            {
                keywords: ["result", "results", "past results", "analytics", "charts", "score", "progress", "history"],
                screenHints: ["results", "analytics", "exams"],
                actionText: "Open Past Results",
                route: "/results",
            }
        ),
        createRule(
            "creators-hub-guide",
            "beginner_study_tools",
            "Creator's Hub (Coaching & YouTubers)",
            "Open Mocks → Creator's Hub and enter your teacher's or coaching centre's Creator Code to join their branded live exams, notices, events, leaderboards, and exam issue reporting.",
            {
                keywords: ["creator", "creators hub", "coaching", "code", "youtuber", "teacher", "institute"],
                screenHints: ["creator-hub", "exams"],
                actionText: "Open Creator's Hub",
                route: "/creator-hub",
            }
        ),
    ],
    pk_battle_rules: [
        createRule(
            "pk-modes-explained",
            "pk_battle_rules",
            "3 Battle modes explained simply",
            "AIPC has three fun ways to compete: (1) Live PK Voice Rooms (Challenge → Live PK Rooms): join or host live quiz rooms with voice seats; (2) 1v1 Instant Duel (inside Live PK Rooms): play 5 rapid questions anytime for free against an AI practice rival; (3) Friend Bank Duel (Challenge → PK Battle tab): pick a question bank and challenge a friend you follow asynchronously.",
            {
                keywords: ["pk", "battle", "duel", "live room", "voice room", "mode", "difference", "1v1", "friend"],
                screenHints: ["battles", "challenges"],
                actionText: "Open Live PK Rooms",
                route: "/battles",
            }
        ),
        createRule(
            "pk-request-rules",
            "pk_battle_rules",
            "Sending a PK request",
            "You cannot challenge yourself, and only one pending request can exist between the same two players at a time. To find someone in Friend Bank Duel, follow them from Feed first.",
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
        createRule(
            "pk-unlock-study-game",
            "pk_battle_rules",
            "Unlocking PK Battle (Study = Game)",
            "Solve 10 real MCQs today from mocks, question bank, or Study Journey — then PK Battle and live duels unlock on the dashboard. This is real prep progress, not fake XP.",
            {
                keywords: ["pk", "unlock", "10 mcq", "study journey", "study game", "dashboard", "daily"],
                screenHints: ["battles", "pk", "home", "studyjourney"],
                actionText: "Open PK Battles",
                route: "/battles",
            }
        ),
        createRule(
            "pk-quiz-timer",
            "pk_battle_rules",
            "PK quiz round timer",
            "Each live PK quiz question runs on a 15-second server timer. Answers lock when time ends; correct answers are revealed after the round.",
            {
                keywords: ["pk", "timer", "15 seconds", "quiz", "round", "time"],
                screenHints: ["battles", "pk", "live"],
                actionText: "Open PK Battles",
                route: "/battles",
            }
        ),
    ],
    ai_tutor_rules: [
        createRule(
            "ai-tutor-voice",
            "ai_tutor_rules",
            "AI Study Tutor explanations",
            "Open Menu → AI Study Tutor (or tap Ask AI Tutor after any mock test, Probable Question, or Revision Vault card) to get a clear, step-by-step explanation with examples and memory tricks. Tap Listen to hear it read aloud in your chosen language.",
            {
                keywords: ["ai tutor", "tutor", "doubt", "voice", "listen", "tts", "speak", "explain", "hindi", "bengali", "bangla"],
                screenHints: ["ai-tutor", "exams", "question-bank", "pk", "analytics", "mistakes"],
                actionText: "Open AI Study Tutor",
                route: "/ai-tutor",
            }
        ),
        createRule(
            "ai-tutor-languages",
            "ai_tutor_rules",
            "AI Tutor language choice",
            "AI Tutor can reply and speak in English, Hindi, Bengali, Tamil, Telugu, Marathi, Gujarati, Kannada, Malayalam, Punjabi, Odia, Assamese, Urdu, and more — pick your language inside Menu → Preferences → AI Tutor Language or Voice Settings.",
            {
                keywords: ["language", "hindi", "bengali", "tamil", "telugu", "regional", "bangla", "marathi"],
                screenHints: ["support", "settings", "profile"],
                actionText: "Open Voice Settings",
                route: "/settings",
            }
        ),
        createRule(
            "kbc-quiz-ladder",
            "ai_tutor_rules",
            "Daily Quiz Ladder (KBC) rules",
            "Daily GK and Quiz Ladder give 15 questions per IST day with safe zones at Q5, Q10, and Q15, plus lifelines like 50:50, Audience Help, and AI Hint. Your final score and answers unlock after you submit.",
            {
                keywords: ["kbc", "quiz ladder", "daily gk", "lifeline", "50:50", "gang help", "ai hint", "gold"],
                screenHints: ["home", "kbc", "quiz"],
                actionText: "Open Quiz Ladder",
                route: "/kbc",
            }
        ),
        createRule(
            "study-journey-pk-unlock",
            "ai_tutor_rules",
            "Study Journey and daily streak",
            "Study Journey tracks your daily question goal, study minutes (from Focus Timer), timetable, reminders, Revision Vault, and 24-hour friend duels. Completing 10 practice questions in a day also unlocks live PK battles.",
            {
                keywords: ["study journey", "streak", "daily target", "pk unlock", "10 mcq", "duel", "timetable"],
                screenHints: ["home", "study-journey", "battles"],
                actionText: "Open Study Journey",
                route: "/study-journey",
            }
        ),
        createRule(
            "exam-challenge-friend",
            "ai_tutor_rules",
            "Create a Challenge from a past result",
            "To challenge friends with the same test: finish a mock test, then go to Mocks → Past Results (or Challenge → + Create), pick your result, choose Free or Paid entry, set the duration (1–30 days), and share the link!",
            {
                keywords: ["challenge", "friend", "invite", "create challenge", "mock link", "past result", "rematch"],
                screenHints: ["challenges", "results", "exams"],
                actionText: "Open Past Results",
                route: "/results",
            }
        ),
        createRule(
            "ai-customer-support",
            "ai_tutor_rules",
            "Human help & Support Tickets",
            "For payment issues, refunds, account access, or bugs that didn't fix themselves, open Menu → Help & Support → Help Tickets to submit a ticket (target reply within 5 days), or email support@aipcportal.in.",
            {
                keywords: ["customer support", "support", "faq", "help", "ticket", "human", "assistant", "refund"],
                screenHints: ["support", "menu", "profile"],
                actionText: "Open Help Tickets",
                route: "/support",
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
            "If a Live Study Classroom or Live PK Room disconnects, re-enter right away — staying disconnected for more than 60 seconds during an active paid battle can trigger a penalty.",
            {
                keywords: ["live", "room", "classroom", "disconnect", "rejoin", "pk", "penalty"],
                screenHints: ["classroom", "battles", "pk"],
                actionText: "Open Live Classroom",
                route: "/classroom",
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
    if (/\b(tutor|voice|listen|kbc|quiz ladder|ai hint|explain)\b/.test(normalizedQuery) && rule.category === "ai_tutor_rules") {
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
