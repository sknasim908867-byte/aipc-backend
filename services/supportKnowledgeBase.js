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
      "AIPC exams (web aipcportal.in & Android app) use a TCS iON Digital Zone–style locked CBT interface.\n" +
      "• Web Lock: Fullscreen lock, tab-switch & blur detection, copy/paste/right-click/DevTools/PrintScreen blocking, browser Back lock, reload warning.\n" +
      "• Android Lock: Native FLAG_SECURE (blocks screenshots/recording), KEEP_SCREEN_ON, sticky immersive bars, optional Screen Pinning, split-screen/blur detection, hardware Back lock.\n" +
      "• 3-Violation Auto-Submit: Warnings at 1/3 and 2/3; reaching 3/3 auto-submits with status AUTO_SUBMITTED.\n" +
      "• Features: Candidate verification → scroll-gated Instructions → 5 status shapes (with numeric Answered & Marked for Review), Section-Lock confirmation, Scientific Calculator, Question Paper viewer, A-/A/A+ font size, EN/HI toggle.",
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
      "• Students: Open Creator's Hub (/creators-hub or app tab) → enter Creator Code to join → view notices, events, messages, take TCS-locked live exams, see results & leaderboard, report issues.\n" +
      "• Branding: Coaching/school/YouTube channel Name & Logo appear on Candidate Info, Instructions, Exam Header, Submit Modal, Result Scorecard, Leaderboard, and PDF reports.\n" +
      "• Creators (aipc-creator.aipcportal.in): Upload Logo (auto-compressed WebP) or paste URL in Settings, build exams via Manual/CSV/Excel/Smart Text/PDF/AI Generator, publish LIVE, send branded pushes.",
  },
  {
    id: "kb-creator-ai-limits",
    title: "Creator AI Question Generator Limits & Quotas",
    keywords: [
      "limit", "quota", "ai limit", "ai question", "ai generator", "creator limit",
      "daily limit", "monthly limit", "per request", "cooldown", "429", "blocked",
      "disabled", "reset", "ist", "increase limit", "push limit", "lagau", "koto",
    ],
    body:
      "• Default AI Quotas (reset 12 AM IST): 40 AI Qs/day, 400 AI Qs/month, max 15 Qs per request, 8 AI calls/day, 8-second cooldown.\n" +
      "• Atomic enforcement prevents parallel tabs from bypassing limits; failed calls refund quota automatically; partial responses refund unused question slots.\n" +
      "• Other defaults: 50 exams, 10 live exams, 200 Qs/exam, 5,000 students, 5 push/day, 60 push/month. Admin can adjust limits per studio.",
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
    id: "kb-tutor-journey-outreach",
    title: "AI Tutor, Study Journey, Challenges & Job Outreach",
    keywords: [
      "ai tutor", "tutor", "voice", "tts", "bangla", "bengali", "hindi", "tamil",
      "study journey", "streak", "duel", "challenge", "group", "leaderboard", "xp",
      "outreach", "hr", "resume", "cv", "job", "referral", "invite",
    ],
    body:
      "• AI Tutor: Streams text + optional TTS voice in Hindi, Bengali, English, Tamil, Telugu, Marathi, etc.\n" +
      "• Study Journey: Daily MCQ target, streak, 24h friend duels (app), challenge links from mock results.\n" +
      "• AI Job Outreach: Drafts HR emails from profile/skills (5 free/day; extra via Silver Coins).",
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
      `• Human Support & Tickets: Profile → Help & Support → Open a ticket (goal: ${SUPPORT_SLA_DAYS}-day resolve). Email: ${SUPPORT_CONTACT_EMAIL} or ${SUPPORT_WEB_EMAIL}. Ban appeals: appeals@aipcportal.in.`,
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
