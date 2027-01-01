/**
 * Complete AIPC Portal Customer Care Knowledge Base (mirrored from live-server
 * so `app-guide/ask` on main backend answers everything accurately too).
 */

export const SUPPORT_CONTACT_EMAIL = "avideostatus@gmail.com";
export const SUPPORT_WEB_EMAIL = "support@aipcportal.in";
export const SUPPORT_SLA_DAYS = 5;

export const SUPPORT_KNOWLEDGE_ARTICLES = [
  {
    id: "kb-tcs-exam-lock",
    title: "TCS iON Exam Lock & CBT Interface",
    keywords: [
      "tcs", "ion", "lock", "fullscreen", "full screen", "screen pin", "pinning",
      "flag_secure", "screenshot", "violation", "auto submit", "autosubmit",
      "tab switch", "blur", "calculator", "question paper", "instructions",
      "section lock", "marked for review", "palette", "font", "bilingual",
      "exam dichi", "lock system", "kaj korche na", "kaj hocha na", "back button",
    ],
    body:
      "AIPC exams (on the website and Android app) run in a distraction-free, full-screen CBT mode.\n" +
      "• Web: Fullscreen opens when the exam starts, and switching tabs or leaving fullscreen triggers a warning.\n" +
      "• Android App: Screenshots and recording are blocked, the screen stays awake, and leaving the app triggers a warning.\n" +
      "• 3-Warning Auto-Submit: Leaving the exam screen 3 times automatically submits your test to keep exams fair.\n" +
      "• Exam tools: Built-in Calculator, Question Paper view, Section Timer, font-size toggle (A-/A/A+), EN/HI toggle, and colour-coded question status palette.",
  },
  {
    id: "kb-creator-hub-branding",
    title: "Creator Hub & Coaching Branding (Logo & Name)",
    keywords: [
      "creator", "coaching", "institute", "school", "college", "youtuber", "youtube",
      "channel", "logo", "avatar", "brand", "branding", "creator code", "join code",
      "hub", "live exam", "creator portal", "studio", "excel", "csv", "smart text", "pdf",
    ],
    body:
      "• Students: Open Mocks → Creator's Hub → enter your teacher's Creator Code to join, view notices/events, take live exams, and check leaderboards.\n" +
      "• Branding: Coaching/school/YouTube channel name and logo appear automatically on exam screens, scorecards, leaderboards, and PDF reports.\n" +
      "• Educators (aipc-creator.aipcportal.in): Upload your logo in Settings, create exams manually or via CSV/Excel/PDF/text/AI Generator, publish live, and send updates.",
  },
  {
    id: "kb-creator-ai-limits",
    title: "Creator AI Question Generator Limits & Quotas",
    keywords: [
      "limit", "quota", "ai limit", "ai question", "ai generator", "creator limit",
      "daily limit", "monthly limit", "per request", "cooldown", "blocked",
      "disabled", "reset", "ist", "increase limit", "push limit", "lagau", "koto",
    ],
    body:
      "• Daily and monthly AI Question Generator quotas reset automatically at 12:00 AM IST.\n" +
      "• Failed requests automatically refund used quota.\n" +
      "• Even at the limit, educators can add unlimited questions manually or by importing PDF, CSV, Excel, or text — or contact AIPC Admin to raise the limit.",
  },
  {
    id: "kb-mocks-results",
    title: "Mock Tests, Question Banks & Results",
    keywords: [
      "mock", "test", "exam", "quiz", "result", "score", "rank", "percentile",
      "sync", "missing result", "history", "question bank", "negative marking", "nta", "pdf",
    ],
    body:
      "• Start mocks from Exams / Mock Test tab or Question Banks → Create Mock.\n" +
      "• NTA rules evaluate Answered & Marked for Review.\n" +
      "• Results save to Result History; wait 30–60s and refresh if sync is slow.\n" +
      "• Share PDF reports with Creator branding directly from Results.",
  },
  {
    id: "kb-wallet-coins",
    title: "Wallet, Silver Coins, Gold Coins & Recharge",
    keywords: [
      "wallet", "silver", "gold", "coin", "coins", "balance", "recharge", "ads",
      "reward", "earn", "buy gold", "gold store", "taka", "rupee", "koto", "kivabe",
    ],
    body:
      "• Silver Coins power premium AI features (AI Tutor heavy use, extra AI Job Outreach, Support Agent); refill via Watch Ads or Wallet Recharge.\n" +
      "• Gold Coins power separate perks, Gold Store, lucky spin, and special challenges.\n" +
      "• If a payment was deducted and coins didn't arrive after 15 min, open a ticket with transaction/order ID.",
  },
  {
    id: "kb-pk-live-kbc",
    title: "PK Battles, Live Rooms, KBC Ladder & Rapid Fire",
    keywords: [
      "pk", "battle", "arena", "live room", "classroom", "mic", "audio", "rapid fire",
      "kbc", "ladder", "lifeline", "50:50", "daily gk", "current affairs",
    ],
    body:
      "• PK Battle: +10 correct, +5 Fastest Finger, 15s timer. Solve ~10 real MCQs today to unlock.\n" +
      "• Live Rooms: Enable Microphone permission in Android Settings if audio fails.\n" +
      "• Daily Quiz Ladder (KBC): 15 MCQs/day IST, safe zones, lifelines (50:50, Gang Help, AI Hint).",
  },
  {
    id: "kb-study-tools-beginner",
    title: "Probable Questions, Revision Vault, Focus Timer & Other Exam",
    keywords: [
      "probable", "expected", "important", "revision", "mistake", "vault",
      "flashcard", "flashcards", "pomodoro", "focus", "timer", "other exam",
      "custom exam", "not listed", "analytics", "past results",
    ],
    body:
      "• Probable Questions (Mocks → Probable Questions): High-probability practice MCQs for 280+ Indian exams or any custom Other exam. Tap Save to Vault or Ask AI Tutor on any question.\n" +
      "• Revision Vault (Mocks → Revision Vault): Saved wrong questions that work offline. Switch between List and Cards (flashcard flip) mode, tap Got It once mastered, or tap AI Tutor.\n" +
      "• Focus Timer (Mocks → Focus Timer): Offline study & break timer (15m/3m, 25m/5m, 50m/10m) that logs minutes into Study Journey.\n" +
      "• Other Custom Exam: Pick Other and type your exam name in Onboarding, Menu → Profile → Edit Profile, Probable Questions, 1v1 Duel, or Live PK setup.\n" +
      "• Past Results vs Growth Analytics (Mocks): Past Results shows finished tests & Create Challenge; Growth Analytics shows charts & weak topics.",
  },
  {
    id: "kb-tutor-journey-outreach",
    title: "AI Study Tutor, Study Journey, Battle Modes & Challenges",
    keywords: [
      "ai tutor", "tutor", "voice", "tts", "bangla", "bengali", "hindi", "tamil",
      "study journey", "streak", "duel", "challenge", "pk", "live room", "1v1",
      "leaderboard", "xp", "referral", "invite", "gold", "silver", "swap",
    ],
    body:
      "• AI Study Tutor (Menu → AI Study Tutor): Step-by-step explanations with examples, memory tricks, and Listen aloud voice in Hindi, Bengali, English, Tamil, Telugu, Marathi, etc.\n" +
      "• 3 Battle Modes: Live PK Voice Rooms (Challenge → Live PK Rooms), free 1v1 Instant Duel (vs AI practice rival), and Friend Bank Duel (Challenge → PK Battle tab).\n" +
      "• Study Journey: Daily question target, streak, timetable, Focus Timer minutes, Revision Vault, and 24h friend duels.\n" +
      "• Create Challenge: Finish a test → Mocks → Past Results → create a Free or Paid challenge link (1–30 days) for friends.",
  },
  {
    id: "kb-login-troubleshoot-support",
    title: "Login/OTP, Crash Fixes, Tickets & Human Support",
    keywords: [
      "login", "otp", "sms", "password", "reset", "google", "suspended", "ban",
      "appeal", "crash", "freeze", "loading", "black screen", "error", "bug",
      "update", "cache", "refund", "ticket", "human", "agent", "email", "contact",
    ],
    body:
      `• OTP: Wait 60s, check SMS spam/DND, toggle Airplane Mode, verify phone number, or use Google Sign-In.\n` +
      `• Crash/Freeze: Update app, check internet, Android Settings → Apps → AIPC → Clear Cache → Force Stop → restart phone.\n` +
      `• Human Support & Tickets: Menu → Help & Support → Help Tickets (goal: reply within ${SUPPORT_SLA_DAYS} days). Email: ${SUPPORT_CONTACT_EMAIL}.`,
  },
];

export function retrieveMainBackendSupportKnowledge(query, { maxArticles = 4, maxChars = 3000 } = {}) {
  const q = String(query || "").toLowerCase().trim();
  const tokens = q.split(/[\s,?.!:/()\-_+]+/).filter((t) => t.length >= 2);
  const scored = SUPPORT_KNOWLEDGE_ARTICLES.map((article) => {
    let score = 0;
    for (const kw of article.keywords) {
      if (q.includes(kw)) score += kw.includes(" ") ? 4 : 2.5;
    }
    const hay = `${article.title} ${article.body}`.toLowerCase();
    for (const tok of tokens) {
      if (hay.includes(tok)) score += 0.5;
    }
    return { article, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const hits = scored.filter((x) => x.score >= 2).slice(0, maxArticles);
  const chosen = hits.length ? hits.map((x) => x.article) : SUPPORT_KNOWLEDGE_ARTICLES.slice(0, 4);
  let out = "";
  for (const a of chosen) {
    const chunk = `### ${a.title}\n${a.body}\n\n`;
    if (out.length + chunk.length > maxChars && out.length > 0) break;
    out += chunk;
  }
  return out.trim();
}
