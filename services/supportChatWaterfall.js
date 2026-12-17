/**
 * ============================================================
 * Support Chat Waterfall — 8-Tier AI Fallback
 * ============================================================
 * Author  : Nasim Bhay
 * Order   : Gemini (1st) → Groq (2nd) → SambaNova (3rd) → OpenRouter (4th)
 *           2 models per provider = 8 tiers total.
 *
 * Keys    : Shared with AI Tutor (GEMINI_KEY_*, GROQ_KEY_*, etc.)
 *           Key rotation on 429 within each tier via ApiKeyRotator.tryKeys().
 *
 * Models  : Overridable via SUPPORT_CHAT_* env vars (see config/aiConfig.js).
 *           Falls back to sane production defaults if vars are commented out.
 *
 * Separate from aipcGuideWaterfall.js so the app guide and support chat
 * can have independent cascade orders and model configs.
 * ============================================================
 */

import axios from "axios";
import { tryKeys, ALL_KEYS_EXHAUSTED, collectTextGeminiKeys } from "./ApiKeyRotator.js";
import {
    groqKeys,
    sambaNovaKeys,
    openRouterKeys,
    supportChatModels,
    supportChatMaxTokens,
    openRouterHttpReferer,
    openRouterXTitle,
} from "../config/aiConfig.js";
import { trackAiCall, trackAiError, estimateTokens } from "./aiTokenTracker.js";

const GROQ_CHAT_URL  = "https://api.groq.com/openai/v1/chat/completions";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const SAMBANOVA_URL  = "https://api.sambanova.ai/v1/chat/completions";
const GEMINI_BASE    = "https://generativelanguage.googleapis.com/v1beta/models";
const SUPPORT_CHAT_FETCH_TIMEOUT_MS = 15_000;

// ── 8-tier tier list (built at call time so hot-reload picks up env changes) ──
function buildSupportTiers() {
    return [
        { provider: "gemini",     model: supportChatModels.gemini[0]     },
        { provider: "gemini",     model: supportChatModels.gemini[1]     },
        { provider: "groq",       model: supportChatModels.groq[0]       },
        { provider: "groq",       model: supportChatModels.groq[1]       },
        { provider: "sambanova",  model: supportChatModels.sambanova[0]  },
        { provider: "sambanova",  model: supportChatModels.sambanova[1]  },
        { provider: "openrouter", model: supportChatModels.openrouter[0] },
        { provider: "openrouter", model: supportChatModels.openrouter[1] },
    ];
}

// ── Rate-limit / quota detection ──────────────────────────────────────────────
function isRateLimitError(err) {
    if (!err) return false;
    const status = err?.status ?? err?.statusCode ?? err?.response?.status;
    if (status === 429) return true;
    return /429|rate.?limit|quota|resource_exhausted|too.?many.?requests/i.test(
        String(err?.message || ""),
    );
}

// ── Generic OpenAI-compatible chat fetch (Groq / SambaNova / OpenRouter) ──────
async function chatFetch(url, apiKey, body, extraHeaders = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SUPPORT_CHAT_FETCH_TIMEOUT_MS);
    let res;
    try {
        res = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey}`,
                ...extraHeaders,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
    } catch (err) {
        if (err?.name === "AbortError") {
            const e = new Error(`Request timed out after ${SUPPORT_CHAT_FETCH_TIMEOUT_MS}ms`);
            e.status = 408;
            throw e;
        }
        throw err;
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

// ── Per-provider wrappers ─────────────────────────────────────────────────────

async function groqComplete(apiKey, model, messages) {
    return chatFetch(GROQ_CHAT_URL, apiKey, {
        model,
        messages,
        max_tokens: supportChatMaxTokens,
        temperature: 0.45,
    });
}

async function sambaNovaComplete(apiKey, model, messages) {
    return chatFetch(SAMBANOVA_URL, apiKey, {
        model,
        messages,
        max_tokens: supportChatMaxTokens,
        temperature: 0.45,
    });
}

async function openRouterComplete(apiKey, model, messages) {
    return chatFetch(OPENROUTER_URL, apiKey, {
        model,
        messages,
        max_tokens: supportChatMaxTokens,
        temperature: 0.45,
    }, {
        "HTTP-Referer": openRouterHttpReferer,
        "X-Title": openRouterXTitle,
    });
}

async function geminiComplete(apiKey, model, systemText, contents) {
    const url = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`;
    let data;
    try {
        const res = await axios.post(
            `${url}?key=${apiKey}`,
            {
                systemInstruction: { parts: [{ text: systemText }] },
                contents,
                generationConfig: {
                    maxOutputTokens: supportChatMaxTokens,
                    temperature: 0.4,
                },
            },
            { headers: { "Content-Type": "application/json" }, timeout: 30000 },
        );
        data = res.data;
    } catch (axErr) {
        const status = axErr?.response?.status;
        if (status === 429) {
            const e = new Error(
                axErr?.response?.data?.error?.message || "Gemini rate limited (429)"
            );
            e.status = 429;
            throw e;
        }
        throw axErr;
    }
    // Gemini can return a 200 with an error body on quota exhaustion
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
    if (!text) throw new Error(`Gemini (${model}) returned an empty response`);
    return text;
}

// ── Message shape builders ────────────────────────────────────────────────────

function toOpenAiMessages(systemText, priorTurns, userLine) {
    const messages = [{ role: "system", content: systemText }];
    for (const t of priorTurns) {
        messages.push({
            role: t.role === "assistant" ? "assistant" : "user",
            content: String(t.text || ""),
        });
    }
    messages.push({ role: "user", content: userLine });
    return messages;
}

function toGeminiContents(priorTurns, userLine) {
    const contents = [];
    for (const t of priorTurns) {
        contents.push({
            role: t.role === "assistant" ? "model" : "user",
            parts: [{ text: String(t.text || "") }],
        });
    }
    contents.push({ role: "user", parts: [{ text: userLine }] });
    return contents;
}

// ── Key pool per provider ─────────────────────────────────────────────────────
function keysForProvider(provider) {
    if (provider === "gemini")     return collectTextGeminiKeys();
    if (provider === "groq")       return groqKeys;
    if (provider === "sambanova")  return sambaNovaKeys;
    if (provider === "openrouter") return openRouterKeys;
    return [];
}

// ── Inner loop: try every key for this provider/model ─────────────────────────
async function runTier(tier, systemText, priorTurns, userLine) {
    const keys = keysForProvider(tier.provider);
    if (!keys.length) {
        const e = new Error(`[SupportChat] No keys configured for provider: ${tier.provider}`);
        e.code = ALL_KEYS_EXHAUSTED;
        throw e;
    }

    if (tier.provider === "gemini") {
        const contents = toGeminiContents(priorTurns, userLine);
        return tryKeys(keys, (key) => geminiComplete(key, tier.model, systemText, contents));
    }

    const messages = toOpenAiMessages(systemText, priorTurns, userLine);
    if (tier.provider === "groq")       return tryKeys(keys, (key) => groqComplete(key, tier.model, messages));
    if (tier.provider === "sambanova")  return tryKeys(keys, (key) => sambaNovaComplete(key, tier.model, messages));
    if (tier.provider === "openrouter") return tryKeys(keys, (key) => openRouterComplete(key, tier.model, messages));
    throw new Error(`[SupportChat] Unknown provider: ${tier.provider}`);
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Returns true if at least one provider has keys configured.
 */
export function isSupportChatConfigured() {
    return (
        collectTextGeminiKeys().length > 0 ||
        groqKeys.length   > 0 ||
        sambaNovaKeys.length  > 0 ||
        openRouterKeys.length > 0
    );
}

/**
 * Runs the 8-tier Support Chat waterfall.
 * Cascade: Gemini → Groq → SambaNova → OpenRouter (2 models each).
 * Within each tier, all configured keys are tried on 429 before failing over.
 *
 * Returns the same { text, toolCall } shape as runGuideWaterfall so it can
 * be used as a drop-in replacement inside aipcGuideService.js.
 *
 * @param {{
 *   supportSystemInstruction: string,
 *   userLanguageHint: string,
 *   latestQuestion: string,
 *   priorTurns: Array<{ role: string, text: string }>,
 *   guideMasterOverride?: string | null,
 * }} opts
 * @returns {Promise<{ text: string, toolCall: null }>}
 */
export async function runSupportChatWaterfall(opts) {
    const master     = opts.guideMasterOverride || "";
    const sysInstr   = opts.supportSystemInstruction || "";
    const systemText = master ? `${master}\n\n${sysInstr}` : sysInstr;
    const lang       = String(opts.userLanguageHint || "auto-detect").slice(0, 64);
    const userLine   = `User language hint (BCP-47 or label): ${lang}. Question: ${opts.latestQuestion}`;
    const prior      = Array.isArray(opts.priorTurns) ? opts.priorTurns : [];

    const tiers  = buildSupportTiers();
    const errors = [];

    for (let i = 0; i < tiers.length; i += 1) {
        const tier = tiers[i];
        try {
            console.info(
                `[AI Waterfall] 🔄 SupportChat tier ${i + 1}/${tiers.length}: ${tier.provider}/${tier.model}`,
            );
            const text = await runTier(tier, systemText, prior, userLine);
            console.info(
                `[AI Waterfall] ✅ SupportChat succeeded — ${tier.provider}/${tier.model} (${text.length} chars)`,
            );
            trackAiCall({
                provider: tier.provider, model: tier.model,
                promptTokens: estimateTokens(systemText + userLine),
                completionText: text,
            }).catch(() => {});
            return { text, toolCall: null };
        } catch (err) {
            const brief = err?.message || String(err);
            trackAiError(tier.provider).catch(() => {});
            if (err.code === ALL_KEYS_EXHAUSTED) {
                console.warn(
                    `[AI Waterfall] ⚠️  SupportChat tier ${i + 1} ${tier.provider} — all keys exhausted, failing over to next provider.`,
                );
            } else if (isRateLimitError(err)) {
                console.warn(
                    `[AI Waterfall] ⚠️  SupportChat tier ${i + 1} ${tier.provider} — rate limited (429), failing over to next provider.`,
                );
            } else {
                console.warn(
                    `[AI Waterfall] ⚠️  SupportChat tier ${i + 1} ${tier.provider} failed: ${brief}. Failing over to next provider.`,
                );
            }
            errors.push(`${tier.provider}/${tier.model}: ${brief}`);
        }
    }

    throw new Error(
        errors.length
            ? `Support Chat: all ${tiers.length} tiers exhausted. ${errors.slice(0, 4).join(" | ")}`
            : "Support Chat: no AI provider keys are configured.",
    );
}
