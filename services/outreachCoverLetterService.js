/**
 * ============================================================
 * Outreach Cover Letter Service — 4-Tier AI Fallback
 * ============================================================
 * Author  : Nasim Bhay
 * Used by : Placement Officer / AI Job Outreach email drafts.
 *           Call generateEmailDraftText(prompt) to get a draft.
 *
 * Cascade : Groq → Gemini → OpenRouter → SambaNova
 * Keys    : Single-key aliases (GROQ_API_KEY, GEMINI_API_KEY,
 *           OPENROUTER_API_KEY, SAMBANOVA_API_KEY) — no per-key
 *           rotation here, each alias is a clean single identity.
 *
 * On 429 or any error per provider:
 *   → logs "[AI Waterfall] Provider failed, failing over to next provider"
 *   → continues outer loop to next tier
 *   → throws only when all 4 tiers are exhausted
 * ============================================================
 */

import axios from "axios";
import {
    groqApiKey,
    geminiApiKey,
    openRouterApiKey,
    openRouterDefaultModel,
    sambaNovaApiKey,
    sambaNovaDefaultModel,
} from "../config/aiConfig.js";

const GROQ_CHAT_URL  = "https://api.groq.com/openai/v1/chat/completions";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const SAMBANOVA_URL  = "https://api.sambanova.ai/v1/chat/completions";
const GEMINI_BASE    = "https://generativelanguage.googleapis.com/v1beta/models";

// Per-provider model defaults (override via PLACEMENT_*_MODEL env vars)
const GROQ_MODEL       = process.env.PLACEMENT_GROQ_MODEL       || "llama-3.1-8b-instant";
const GEMINI_MODEL     = process.env.PLACEMENT_GEMINI_MODEL     || "gemini-2.0-flash";
const OPENROUTER_MODEL = process.env.PLACEMENT_OPENROUTER_MODEL || openRouterDefaultModel;
const SAMBANOVA_MODEL  = process.env.PLACEMENT_SAMBANOVA_MODEL  || sambaNovaDefaultModel;

const MAX_TOKENS    = Math.min(1024, Math.max(128, Number(process.env.PLACEMENT_MAX_TOKENS) || 600));
const FETCH_TIMEOUT = 25_000; // ms

// ── Rate-limit / quota detection ──────────────────────────────────────────────
function isRateLimitError(err) {
    if (!err) return false;
    const status = err?.status ?? err?.statusCode ?? err?.response?.status;
    if (status === 429) return true;
    return /429|rate.?limit|quota|resource_exhausted|too.?many.?requests/i.test(
        String(err?.message || ""),
    );
}

// ── Shared: AbortController-guarded fetch for OpenAI-compat endpoints ─────────
async function chatFetch(url, apiKey, body, extraHeaders = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
    let res;
    try {
        res = await fetch(url, {
            method: "POST",
            signal: controller.signal,
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey}`,
                ...extraHeaders,
            },
            body: JSON.stringify(body),
        });
    } catch (fetchErr) {
        if (fetchErr?.name === "AbortError") {
            const e = new Error(`Outreach AI: request timed out after ${FETCH_TIMEOUT}ms`);
            e.status = 408;
            throw e;
        }
        throw fetchErr;
    } finally {
        clearTimeout(timer);
    }

    const rawText = await res.text();
    if (res.status === 429) {
        const e = new Error(rawText || "Rate limited (429)");
        e.status = 429;
        throw e;
    }
    if (!res.ok) {
        let msg = rawText;
        try { const j = JSON.parse(rawText); msg = j?.error?.message || msg; } catch { /* keep */ }
        const e = new Error(msg || `HTTP ${res.status}`);
        e.status = res.status;
        throw e;
    }
    let data;
    try { data = JSON.parse(rawText); } catch { throw new Error("Provider response is not JSON"); }
    const text = String(data?.choices?.[0]?.message?.content || "").trim();
    if (!text) throw new Error("Empty completion from provider");
    return text;
}

// ── Provider: Groq ────────────────────────────────────────────────────────────
async function callGroq(apiKey, prompt) {
    console.info(`[AI Waterfall] 🔄 Placement/Groq — model: ${GROQ_MODEL}`);
    return chatFetch(GROQ_CHAT_URL, apiKey, {
        model: GROQ_MODEL,
        messages: [{ role: "user", content: prompt }],
        max_tokens: MAX_TOKENS,
        temperature: 0.7,
    });
}

// ── Provider: Gemini ──────────────────────────────────────────────────────────
async function callGemini(apiKey, prompt) {
    console.info(`[AI Waterfall] 🔄 Placement/Gemini — model: ${GEMINI_MODEL}`);
    const url = `${GEMINI_BASE}/${encodeURIComponent(GEMINI_MODEL)}:generateContent`;
    let data;
    try {
        const response = await axios.post(
            `${url}?key=${apiKey}`,
            {
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { maxOutputTokens: MAX_TOKENS, temperature: 0.7 },
            },
            { headers: { "Content-Type": "application/json" }, timeout: FETCH_TIMEOUT },
        );
        data = response.data;
    } catch (axErr) {
        const status = axErr?.response?.status;
        if (status === 429) {
            const e = new Error(
                axErr?.response?.data?.error?.message || "Gemini rate limited (429)",
            );
            e.status = 429;
            throw e;
        }
        throw axErr;
    }
    // Gemini can return HTTP 200 with an error payload on quota exhaustion
    if (data?.error?.code === 429 || data?.error?.status === "RESOURCE_EXHAUSTED") {
        const e = new Error(data.error.message || "Gemini quota exhausted");
        e.status = 429;
        throw e;
    }
    const text = (data?.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text)
        .filter(Boolean)
        .join("")
        .trim();
    if (!text) throw new Error(`Gemini (${GEMINI_MODEL}) returned an empty response`);
    return text;
}

// ── Provider: OpenRouter ──────────────────────────────────────────────────────
async function callOpenRouter(apiKey, prompt) {
    console.info(`[AI Waterfall] 🔄 Placement/OpenRouter — model: ${OPENROUTER_MODEL}`);
    return chatFetch(OPENROUTER_URL, apiKey, {
        model: OPENROUTER_MODEL,
        messages: [{ role: "user", content: prompt }],
        max_tokens: MAX_TOKENS,
        temperature: 0.7,
    }, {
        "HTTP-Referer": process.env.OPENROUTER_HTTP_REFERER || "https://aipcportal.in",
        "X-Title": "AIPC Placement Officer",
    });
}

// ── Provider: SambaNova ───────────────────────────────────────────────────────
async function callSambaNova(apiKey, prompt) {
    console.info(`[AI Waterfall] 🔄 Placement/SambaNova — model: ${SAMBANOVA_MODEL}`);
    return chatFetch(SAMBANOVA_URL, apiKey, {
        model: SAMBANOVA_MODEL,
        messages: [{ role: "user", content: prompt }],
        max_tokens: MAX_TOKENS,
        temperature: 0.7,
    });
}

// ── 4-Tier Cascade definition ─────────────────────────────────────────────────
// Keys are resolved lazily so .env is always read at call time.
const PLACEMENT_TIERS = [
    { label: "Groq",       getKey: () => groqApiKey,       call: callGroq       },
    { label: "Gemini",     getKey: () => geminiApiKey,     call: callGemini     },
    { label: "OpenRouter", getKey: () => openRouterApiKey, call: callOpenRouter },
    { label: "SambaNova",  getKey: () => sambaNovaApiKey,  call: callSambaNova  },
];

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Generate an outreach cover-letter / email draft using a 4-tier AI fallback.
 *
 * Cascade: Groq (GROQ_API_KEY) → Gemini → OpenRouter → SambaNova.
 * On 429 or any error per provider, logs a warning and continues to the next.
 *
 * @param {string} prompt  — The fully-built prompt (include resume, job desc, etc.)
 * @returns {Promise<{ text: string, provider: string }>}
 *   text     — The generated email/cover-letter draft.
 *   provider — Which provider ultimately succeeded (e.g. "Groq", "Gemini", …).
 */
export async function generateEmailDraftText(prompt) {
    if (!prompt || typeof prompt !== "string" || !prompt.trim()) {
        throw new Error("generateEmailDraftText: a non-empty prompt is required");
    }

    const cleanPrompt = prompt.trim();
    const errors = [];

    for (const tier of PLACEMENT_TIERS) {
        const apiKey = tier.getKey();

        if (!apiKey) {
            console.info(`[AI Waterfall] ⏭️  Placement/${tier.label} — key not configured (${tier.label.toUpperCase()}_API_KEY missing), skipping.`);
            continue;
        }

        try {
            const text = await tier.call(apiKey, cleanPrompt);
            console.info(`[AI Waterfall] ✅ Placement/${tier.label} — succeeded (${text.length} chars).`);
            return { text, provider: tier.label };
        } catch (err) {
            const brief = err?.message || String(err);
            if (isRateLimitError(err)) {
                console.warn(
                    `[AI Waterfall] ⚠️  Placement/${tier.label} — rate limited (429). Failing over to next provider.`,
                );
            } else {
                console.warn(
                    `[AI Waterfall] ⚠️  Placement/${tier.label} failed: ${brief}. Failing over to next provider.`,
                );
            }
            errors.push(`${tier.label}: ${brief}`);
        }
    }

    throw new Error(
        errors.length
            ? `Placement Officer AI exhausted all providers. ${errors.join(" | ")}`
            : "Placement Officer AI: no provider keys are configured. Set GROQ_API_KEY in .env.",
    );
}

/**
 * Helper: build a cover-letter prompt from structured inputs.
 * Import and use this if you want a consistent prompt format.
 *
 * @param {{ resumeText: string, jobTitle: string, companyName: string, jobDescription?: string, hrName?: string, tone?: string }} params
 * @returns {string}
 */
export function buildCoverLetterPrompt({ resumeText, jobTitle, companyName, jobDescription, hrName, tone }) {
    const recipientLine = hrName ? `Recipient: ${hrName}` : "Recipient: Hiring Manager";
    const toneDesc      = tone  || "professional yet warm";
    const jdSection     = jobDescription
        ? `\n\nJOB DESCRIPTION:\n${String(jobDescription).slice(0, 2000)}`
        : "";

    return `You are an expert career coach and professional email writer. Write a highly personalized, compelling cover-letter / outreach email for the following candidate applying to a job.

${recipientLine}
Company: ${companyName}
Role: ${jobTitle}
Tone: ${toneDesc}

CANDIDATE RESUME / PROFILE:
${String(resumeText || "").slice(0, 3000)}${jdSection}

INSTRUCTIONS:
- Keep it under 250 words.
- Open with a genuine, personalized hook (reference the company or role).
- Highlight 2–3 specific strengths from the resume that match the role.
- Close with a confident but humble call-to-action.
- Output ONLY the email body (no subject line, no markdown, no extra commentary).`;
}
