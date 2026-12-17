/**
 * Fetch latest exam-related facts from the internet — low token, accurate.
 * Waterfall: Gemini + Google Search → DuckDuckGo snippets + Groq extract → safe fallback.
 */
import axios from "axios";
import { collectEnvKeysForText, collectTextGeminiKeys, tryKeys } from "./ApiKeyRotator.js";
import { getRedisClient, REDIS_CONFIG } from "../config/redis.js";
import { HOOK_ANGLES } from "./dailyExamPushCopy.js";
import { trackPushBriefCall } from "./pushAiUsageTracker.js";

const log = (...a) => console.log("[ExamInternet]", ...a);

const SEARCH_MODELS = ["gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-flash-lite"];
const CACHE_TTL = 86400;

function examCacheKey(examName, dateKey) {
    const slug = String(examName || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .slice(0, 60);
    return `${REDIS_CONFIG.KEY_PREFIX}exam_brief:${dateKey}:${slug}`;
}

function isJunkNewsTitle(title, examName, query) {
    const t = String(title || "").trim();
    if (!t || t.length < 18) return true;
    const lower = t.toLowerCase();
    if (/bingnews|news search|^bing /i.test(lower)) return true;
    if (/notification india$/i.test(lower)) return true;
    if (/admit card notification india$/i.test(lower)) return true;
    if (/exam date result syllabus 2026$/i.test(lower)) return true;
    if (/recruitment notification 2026$/i.test(lower) && t.length < 50) return true;
    const qLower = String(query || "").trim().toLowerCase();
    if (qLower && (lower === qLower || lower.startsWith(qLower))) return true;
    const examLower = String(examName || "").trim().toLowerCase();
    if (examLower && lower === examLower) return true;
    if (examLower && lower === `${examLower} admit card notification india`) return true;
    return false;
}

function isLowQualityHook(text) {
    const t = String(text || "").trim();
    if (!t || t.length < 20) return true;
    const lower = t.toLowerCase();
    return (
        /notification india$/i.test(lower) ||
        /admit card notification india/i.test(lower) ||
        /exam date result syllabus 2026/i.test(lower)
    );
}

function isBriefPayloadLowQuality(payload) {
    const provider = String(payload?.provider || "");
    if (provider === "static") return true;
    const hooks = payload?.hookVariants || [];
    if (!hooks.length) return true;
    const bad = hooks.filter((v) => isLowQualityHook(v?.hook || v?.headline)).length;
    return bad >= Math.ceil(hooks.length * 0.6);
}

function parseJsonBlock(raw) {
    if (!raw) return null;
    const m = raw.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (!m) return null;
    try {
        return JSON.parse(m[0]);
    } catch {
        return null;
    }
}

function normalizeFacts(parsed, examName) {
    const list = Array.isArray(parsed) ? parsed : parsed?.facts;
    if (!Array.isArray(list) || !list.length) return null;

    const out = [];
    const usedAngles = new Set();
    for (const row of list) {
        const angle = String(row.angle || row.type || "mock").toLowerCase().slice(0, 32);
        const fact = String(row.fact || row.hook || row.text || "").trim();
        if (!fact || fact.length < 8 || isLowQualityHook(fact)) continue;
        if (usedAngles.has(angle)) continue;
        usedAngles.add(angle);
        const normalizedAngle = HOOK_ANGLES.includes(angle) ? angle : "mock";
        out.push({
            angle: normalizedAngle,
            headline: String(row.headline || fact).slice(0, 120),
            hook: fact.slice(0, 280),
            sourceHint: String(row.sourceHint || row.source || "").slice(0, 80),
        });
        if (out.length >= 5) break;
    }
    return out.length ? out : null;
}

function extractGroundingSnippets(data) {
    const chunks = [];
    const meta = data?.candidates?.[0]?.groundingMetadata;
    const supports = meta?.groundingSupports || meta?.grounding_supports || [];
    const web = meta?.webSearchQueries || meta?.web_search_queries || [];
    if (web.length) chunks.push(`Queries: ${web.join("; ")}`);
    for (const s of supports) {
        const seg = s?.segment?.text || s?.text;
        if (seg) chunks.push(String(seg).slice(0, 200));
    }
    return chunks.filter(Boolean).join("\n");
}

function buildSearchPrompt(examName, dateKey) {
    return `Today is ${dateKey} (India IST).
Search the web for the latest OFFICIAL or widely reported updates about Indian competitive exam: "${examName}".
Focus: admit card release, exam date, application deadline, result, syllabus change, answer key.
Use ONLY information you find via search — do NOT invent dates or links.
Return ONLY compact JSON (no markdown):
{"verified":true,"facts":[{"angle":"admit|mock|syllabus|result|motivation|deadline|revision","headline":"max 12 words","fact":"max 26 words with specific detail","sourceHint":"short source name"}]}
Include 4-5 facts with DIFFERENT angles. If search finds nothing reliable: {"verified":false,"facts":[]}`;
}

async function geminiGoogleSearch(prompt, apiKey, model) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const toolVariants = [{ google_search: {} }, { googleSearch: {} }];
    let lastErr;
    for (const tools of toolVariants) {
        try {
            const res = await axios.post(
                url,
                {
                    contents: [{ parts: [{ text: prompt }] }],
                    tools: [tools],
                    generationConfig: { maxOutputTokens: 380, temperature: 0.08 },
                },
                { timeout: 55000, headers: { "Content-Type": "application/json" } },
            );
            const parts = res.data?.candidates?.[0]?.content?.parts || [];
            let text = "";
            for (const p of parts) {
                if (p.text) text += p.text;
            }
            const grounding = extractGroundingSnippets(res.data);
            if (text.trim()) return { text: text.trim(), grounding };
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr || new Error("Gemini search empty");
}

async function fetchViaGeminiSearch(examName, dateKey) {
    const keys = collectTextGeminiKeys();
    if (!keys.length) return null;

    const prompt = buildSearchPrompt(examName, dateKey);
    for (const model of SEARCH_MODELS) {
        try {
            const result = await tryKeys(keys, (key) => geminiGoogleSearch(prompt, key, model));
            const raw = typeof result === "string" ? result : result?.text;
            const parsed = parseJsonBlock(raw);
            const variants = normalizeFacts(parsed, examName);
            if (variants?.length) {
                const hasGrounding = Boolean(result?.grounding?.length);
                return {
                    variants,
                    provider: `gemini_search:${model}`,
                    verified: parsed?.verified !== false && hasGrounding,
                };
            }
        } catch (err) {
            log(`Gemini search ${model}: ${err?.response?.data?.error?.message || err.message}`);
        }
    }
    return null;
}

/** Bing News RSS — free, real headlines (low token input for Groq). */
async function fetchBingNewsSnippets(examName) {
    const short = String(examName || "").replace(/^railway\s*/i, "RRB ").trim();
    const queries = [
        `${short} admit card 2026`,
        `${short} exam date result 2026`,
        `${short} notification ssc.gov.in`,
        `${examName} latest update India`,
    ];
    const seen = new Set();
    const titles = new Set();
    for (const q of [...new Set(queries)]) {
        if (seen.has(q)) continue;
        seen.add(q);
        try {
            const res = await axios.get("https://www.bing.com/news/search", {
                params: { q, format: "rss" },
                timeout: 14000,
                headers: { "User-Agent": "AIPC-ExamBrief/1.0 (educational)" },
            });
            const raw = String(res.data || "");
            const matches = raw.match(/<title>(?:<!\[CDATA\[)?([^<\]]+?)(?:\]\]>)?<\/title>/gi) || [];
            for (const m of matches) {
                const t = m
                    .replace(/<\/?title>/gi, "")
                    .replace(/<!\[CDATA\[|\]\]>/g, "")
                    .trim();
                if (isJunkNewsTitle(t, examName, q)) continue;
                titles.add(t.slice(0, 220));
                if (titles.size >= 10) break;
            }
        } catch (err) {
            log(`Bing news "${q}": ${err.message}`);
        }
        if (titles.size >= 5) break;
    }
    return [...titles].join("\n");
}

/** Free lightweight web snippets (no API key). */
async function fetchDuckDuckGoSnippets(examName) {
    const q = `${examName} exam latest notification admit card date India`;
    try {
        const res = await axios.get("https://api.duckduckgo.com/", {
            params: { q, format: "json", no_html: 1, skip_disambig: 1 },
            timeout: 12000,
            headers: { "User-Agent": "AIPC-ExamBrief/1.0" },
        });
        const chunks = [];
        if (res.data?.AbstractText) {
            chunks.push(`Summary: ${String(res.data.AbstractText).slice(0, 400)}`);
        }
        if (res.data?.Heading) chunks.push(`Topic: ${res.data.Heading}`);
        const topics = res.data?.RelatedTopics || [];
        for (const t of topics) {
            if (t.Text) chunks.push(String(t.Text).slice(0, 220));
            if (chunks.length >= 6) break;
            if (Array.isArray(t.Topics)) {
                for (const sub of t.Topics) {
                    if (sub.Text) chunks.push(String(sub.Text).slice(0, 200));
                    if (chunks.length >= 6) break;
                }
            }
        }
        return chunks.filter(Boolean).join("\n");
    } catch (err) {
        log(`DuckDuckGo: ${err.message}`);
        return "";
    }
}

async function extractFactsFromSnippets(examName, dateKey, snippets) {
    if (!snippets || snippets.length < 20) return null;

    const prompt = `Exam:"${examName}" Date:${dateKey}
Web snippets (ONLY use these, do not invent):
"""
${snippets.slice(0, 1800)}
"""
Extract 4-5 push notification facts. Return ONLY JSON:
{"verified":true,"facts":[{"angle":"admit|mock|syllabus|result|deadline|revision","headline":"max 12 words","fact":"max 26 words from snippets","sourceHint":"source"}]}`;

    const extractors = [
        {
            name: "groq",
            fn: (key) =>
                axios.post(
                    "https://api.groq.com/openai/v1/chat/completions",
                    {
                        model: "llama-3.1-8b-instant",
                        messages: [{ role: "user", content: prompt }],
                        max_tokens: 1500,
                        temperature: 0.1,
                        response_format: { type: "json_object" },
                    },
                    { headers: { Authorization: `Bearer ${key}` }, timeout: 20000 },
                ).then((r) => r.data.choices?.[0]?.message?.content?.trim()),
            root: "GROQ_KEY",
        },
        {
            name: "openrouter",
            fn: (key) =>
                axios.post(
                    "https://openrouter.ai/api/v1/chat/completions",
                    {
                        model: "mistralai/mistral-7b-instruct",
                        messages: [{ role: "user", content: prompt }],
                        max_tokens: 1500,
                        temperature: 0.1,
                        response_format: { type: "json_object" },
                    },
                    {
                        headers: {
                            Authorization: `Bearer ${key}`,
                            "HTTP-Referer": "https://aipcportal.in",
                        },
                        timeout: 22000,
                    },
                ).then((r) => r.data.choices?.[0]?.message?.content?.trim()),
            root: "OPENROUTER_KEY",
        },
        {
            name: "gemini",
            fn: (key) => {
                const model = (process.env.GEMINI_DEFAULT_MODEL || "gemini-2.0-flash").trim();
                return axios.post(
                    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
                    {
                        contents: [{ parts: [{ text: prompt }] }],
                        generationConfig: { maxOutputTokens: 1500, temperature: 0.1 },
                    },
                    { timeout: 25000 },
                ).then((r) => r.data.candidates?.[0]?.content?.parts?.[0]?.text?.trim());
            },
            root: "GEMINI_KEY",
        },
    ];

    for (const { name, fn, root } of extractors) {
        const keys = root === "GEMINI_KEY" ? collectTextGeminiKeys() : collectEnvKeysForText(root);
        if (!keys.length) continue;
        try {
            const raw = await tryKeys(keys, fn);
            const parsed = parseJsonBlock(raw);
            const variants = normalizeFacts(parsed, examName);
            if (variants?.length) {
                return { variants, provider: `bing_news+${name}`, verified: true };
            }
        } catch (err) {
            log(`${name} extract: ${err?.response?.data?.error?.message || err.message}`);
        }
    }
    return null;
}

function headlinesToVariants(examName, snippets) {
    const lines = String(snippets || "")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 18 && !isLowQualityHook(l));
    if (!lines.length) return null;

    const angles = ["admit", "deadline", "syllabus", "result", "mock"];
    return lines.slice(0, 5).map((line, i) => ({
        angle: angles[i % angles.length],
        headline: line.slice(0, 120),
        hook: line.slice(0, 280),
        sourceHint: "news",
    }));
}

function staticFallback(examName) {
    const exam = String(examName || "Exam").trim();
    return [
        {
            angle: "admit",
            headline: `${exam} — check official updates`,
            hook: `${exam} admit card / notification updates are tracked daily — practice on AIPC meanwhile.`,
            sourceHint: "AIPC",
        },
        {
            angle: "mock",
            headline: `${exam} daily mock on AIPC`,
            hook: `Start a timed mock for ${exam} today — same MCQ pattern builds exam speed.`,
            sourceHint: "AIPC",
        },
        {
            angle: "deadline",
            headline: `${exam} — don't miss dates`,
            hook: `Application or exam dates change fast for ${exam}. Open AIPC and stay in practice mode.`,
            sourceHint: "AIPC",
        },
    ];
}

/**
 * @returns {Promise<{ hookVariants, provider, verified, snippetsLen? }>}
 */
export async function fetchExamInternetBrief(examName, dateKey) {
    const exam = String(examName || "").trim();
    if (!exam) {
        return { hookVariants: staticFallback("Exam"), provider: "static", verified: false };
    }

    try {
        const r = getRedisClient("high_frequency");
        if (r?.status === "ready") {
            const cached = await r.get(examCacheKey(exam, dateKey));
            if (cached) {
                const parsed = JSON.parse(cached);
                if (parsed?.hookVariants?.length && !isBriefPayloadLowQuality(parsed)) {
                    log(`Cache hit ${exam}`);
                    trackPushBriefCall({ provider: parsed.provider || "cache", cached: true, success: true });
                    return parsed;
                }
            }
        }
    } catch { /* ignore */ }

    let result = null;

    // 1. Bing news first — free, no tokens
    let snippets = await fetchBingNewsSnippets(exam);
    const bingVariants = headlinesToVariants(exam, snippets);
    if (bingVariants?.length >= 3) {
        result = { variants: bingVariants, provider: "bing_news", verified: true };
        trackPushBriefCall({ provider: "bing_news", free: true, success: true });
    } else {
        if (snippets.length < 40) {
            snippets = [snippets, await fetchDuckDuckGoSnippets(exam)].filter(Boolean).join("\n");
        }
        const rawVariants = headlinesToVariants(exam, snippets);
        if (rawVariants?.length >= 2) {
            result = { variants: rawVariants, provider: "bing_news+raw", verified: true };
            trackPushBriefCall({ provider: "bing_news+raw", free: true, success: true });
        }

        // Free Gemini text keys only — never GEMINI_IMAGE_KEY / GEMINI_PAID_KEY
        if (!result?.variants?.length) {
            result = await fetchViaGeminiSearch(exam, dateKey);
            if (result?.variants?.length) {
                trackPushBriefCall({ provider: result.provider || "gemini_search", success: true, free: true });
            }
        }
    }

    if (!result?.variants?.length) {
        log(`Fallback static for ${exam}`);
        result = { hookVariants: staticFallback(exam), provider: "static", verified: false };
        trackPushBriefCall({ provider: "static", free: true, success: false });
    }

    const payload = {
        hookVariants: result.variants || result.hookVariants,
        provider: result.provider || "unknown",
        verified: result.verified !== false,
        fetchedAt: new Date().toISOString(),
    };

    try {
        const r = getRedisClient("high_frequency");
        if (r?.status === "ready") {
            await r.setex(examCacheKey(exam, dateKey), CACHE_TTL, JSON.stringify(payload));
        }
    } catch { /* ignore */ }

    log(`Brief ${exam} via ${payload.provider} verified=${payload.verified} n=${payload.hookVariants.length}`);
    return payload;
}

export { isBriefPayloadLowQuality, isLowQualityHook };
