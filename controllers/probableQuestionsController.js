import crypto from "crypto";
import redis, { isRedisReady } from "../config/redis.js";
import { getExamIntelligence, buildSharpMcqContextText } from "../services/examIntelligenceService.js";
import { executeChatPromptForJsonArray } from "../services/aiGenerationService.js";

const CACHE_TTL_SEC = 30 * 60;
const LRU_MAX = 150;
const memoryCache = new Map();

function cleanExamLabel(raw) {
  return String(raw || "")
    .replace(/^others:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function cleanText(raw, maxLen = 600) {
  return String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*/gi, "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function lruGet(key) {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_SEC * 1000) {
    memoryCache.delete(key);
    return null;
  }
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry.value;
}

function lruSet(key, value) {
  if (memoryCache.size >= LRU_MAX) {
    const oldest = memoryCache.keys().next().value;
    memoryCache.delete(oldest);
  }
  memoryCache.set(key, { value, ts: Date.now() });
}

function normalizeQuestionItem(raw, idx, fallbackTopic = "Core Syllabus") {
  if (!raw || typeof raw !== "object") return null;
  const question = cleanText(raw.question || raw.questionText || raw.text || "", 700);
  if (question.length < 12) return null;

  const optsRaw = Array.isArray(raw.options) ? raw.options : [];
  const options = optsRaw
    .map((o) => cleanText(typeof o === "string" ? o : o?.text || "", 260))
    .filter(Boolean)
    .slice(0, 4);
  if (options.length < 4) return null;

  let correctIndex = -1;
  if (Number.isInteger(raw.correctIndex) && raw.correctIndex >= 0 && raw.correctIndex < options.length) {
    correctIndex = raw.correctIndex;
  } else if (Number.isInteger(raw.correctAnswer) && raw.correctAnswer >= 0 && raw.correctAnswer < options.length) {
    correctIndex = raw.correctAnswer;
  } else if (typeof raw.correctAnswer === "string") {
    const trimmed = raw.correctAnswer.trim().toUpperCase();
    const letterIdx = ["A", "B", "C", "D"].indexOf(trimmed);
    if (letterIdx >= 0 && letterIdx < options.length) correctIndex = letterIdx;
  }
  if (correctIndex < 0) return null;

  const rawTag = cleanText(raw.probabilityTag || raw.priority || "High", 32).toLowerCase();
  const probabilityTag = rawTag.includes("trend")
    ? "Trending"
    : rawTag.includes("core") || rawTag.includes("backup")
      ? "Core"
      : "High";

  return {
    id: `prob_${idx}_${crypto.createHash("sha1").update(question).digest("hex").slice(0, 10)}`,
    question,
    options,
    correctIndex,
    explanation: cleanText(raw.explanation || "", 900) || "Review the core concept behind the correct option.",
    topic: cleanText(raw.topic || fallbackTopic, 80) || fallbackTopic,
    probabilityTag,
    examTip: cleanText(raw.examTip || "", 240),
  };
}

function buildProbablePrompt({ exam, subject, count, difficulty, language, intelSummary }) {
  const subjLine = subject ? `Subject / Section focus: ${subject}.` : "Cover the highest-weightage sections of this exam.";
  const intelBlock = intelSummary
    ? `\nPAST-PAPER & SYLLABUS PATTERNS:\n${intelSummary.slice(0, 2200)}\n`
    : "";

  return [
    `You are a senior Indian competitive exam paper setter preparing the most probable practice questions for: ${exam}.`,
    subjLine,
    `Difficulty: ${difficulty}. Language for questions and explanations: ${language}.`,
    `Generate EXACTLY ${count} high-probability, exam-realistic MCQs that a serious student MUST practice before sitting for ${exam}.`,
    intelBlock,
    "QUALITY RULES:",
    "- Each question must be factually accurate, unambiguous, and match the real exam style and difficulty.",
    "- Provide 4 plausible options with exactly ONE correct answer.",
    "- Explanations must be clear, student-friendly, and plain text (no markdown asterisks, no code).",
    "- Add a short `topic` name, a `probabilityTag` (\"High\", \"Trending\", or \"Core\"), and a crisp 1-line `examTip`.",
    "- Do NOT repeat the same topic more than twice unless the subject is narrow.",
    "OUTPUT FORMAT: Return ONLY a valid JSON array (no markdown fences, no commentary) where each item has:",
    '{"question":"...","options":["A text","B text","C text","D text"],"correctAnswer":0,"explanation":"...","topic":"...","probabilityTag":"High","examTip":"..."}',
  ].join("\n");
}

/**
 * POST /api/v1/ai/probable-questions
 * Body: { targetExam?, subject?, count?, difficulty?, language?, refresh? }
 */
export async function generateProbableQuestionsHandler(req, res) {
  try {
    const body = req.body || {};
    const fallbackExam = req.user?.targetExams?.[0] || req.user?.profile?.targetExam || "General Competitive Exam";
    const exam = cleanExamLabel(body.targetExam || fallbackExam) || "General Competitive Exam";
    const subject = cleanText(body.subject || "", 80);
    const count = Math.min(15, Math.max(5, Number.parseInt(body.count, 10) || 10));
    const difficultyRaw = cleanText(body.difficulty || "moderate", 24).toLowerCase();
    const difficulty = ["easy", "moderate", "hard", "mixed"].includes(difficultyRaw) ? difficultyRaw : "moderate";
    const language = cleanText(body.language || req.headers["x-user-language"] || "English", 40) || "English";
    const forceRefresh = body.refresh === true;

    const cacheKey = `aipc:probable:v1:${crypto
      .createHash("sha256")
      .update(`${exam.toLowerCase()}|${subject.toLowerCase()}|${count}|${difficulty}|${language.toLowerCase()}`)
      .digest("hex")
      .slice(0, 28)}`;

    if (!forceRefresh) {
      const memHit = lruGet(cacheKey);
      if (memHit) {
        return res.json({ success: true, cached: true, ...memHit });
      }
      if (isRedisReady()) {
        try {
          const rawCached = await redis.get(cacheKey);
          if (rawCached) {
            const parsed = JSON.parse(rawCached);
            lruSet(cacheKey, parsed);
            return res.json({ success: true, cached: true, ...parsed });
          }
        } catch {
          /* fall through to fresh generation */
        }
      }
    }

    let intelligence = null;
    let intelSummary = "";
    try {
      intelligence = await getExamIntelligence(exam, subject || "General");
      if (intelligence) {
        intelSummary = typeof buildSharpMcqContextText === "function"
          ? String(buildSharpMcqContextText({ targetExam: exam, subject: subject || "General" }, intelligence) || "")
          : "";
      }
    } catch {
      /* custom/unlisted exams continue safely without blocking */
    }

    const prompt = buildProbablePrompt({
      exam,
      subject,
      count,
      difficulty,
      language,
      intelSummary,
    });

    const rawItems = await executeChatPromptForJsonArray(prompt, count);
    const items = Array.isArray(rawItems) ? rawItems : [];
    const fallbackTopic = intelligence?.hotTopics?.[0] || subject || exam;
    const questions = items
      .map((item, idx) => normalizeQuestionItem(item, idx, fallbackTopic))
      .filter(Boolean)
      .slice(0, count);

    if (!questions.length) {
      return res.status(502).json({
        success: false,
        message: "Could not prepare probable questions right now. Please try again in a moment.",
      });
    }

    const payload = {
      targetExam: exam,
      subject: subject || "All Subjects",
      difficulty,
      language,
      questions,
      intelligence: intelligence
        ? {
            examName: intelligence.examName || exam,
            board: intelligence.board || "",
            hotTopics: Array.isArray(intelligence.hotTopics) ? intelligence.hotTopics.slice(0, 8) : [],
            trendingTopics: Array.isArray(intelligence.trendingTopics) ? intelligence.trendingTopics.slice(0, 6) : [],
            pyqYearSpan: intelligence.pyqYearSpan || "",
          }
        : null,
      disclaimer: "AI-predicted high-probability practice questions based on exam syllabus & topic trends.",
      generatedAt: new Date().toISOString(),
    };

    lruSet(cacheKey, payload);
    if (isRedisReady()) {
      void redis.set(cacheKey, JSON.stringify(payload), "EX", CACHE_TTL_SEC).catch(() => {});
    }

    return res.json({ success: true, cached: false, ...payload });
  } catch (err) {
    console.error("[probableQuestionsController]", err?.message || err);
    return res.status(500).json({
      success: false,
      message: "Something went wrong while generating probable questions. Please try again.",
    });
  }
}
