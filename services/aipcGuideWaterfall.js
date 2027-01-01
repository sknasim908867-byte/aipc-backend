/**
 * 16-tier sequential waterfall for AIPC Support: Groq → Gemini → SambaNova → OpenRouter (4 models each).
 */
import axios from "axios";
import { openRouterDefaultModel, sambaNovaDefaultModel, geminiDefaultModel } from "../config/aiConfig.js";
import { collectEnvKeysForText, collectTextGeminiKeys, getGeminiImageOnlyKeys, tryKeys, ALL_KEYS_EXHAUSTED } from "./ApiKeyRotator.js";

const GROQ_CHAT_URL = "https://api.groq.com/openai/v1/chat/completions";
const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const SAMBANOVA_CHAT_URL = "https://api.sambanova.ai/v1/chat/completions";

const ENV_GROQ = "GROQ_KEY";
const ENV_GEMINI = "GEMINI_KEY";
const ENV_OPENROUTER = "OPENROUTER_KEY";
const ENV_SAMBANOVA = "SAMBANOVA_KEY";

export const AIPC_GUIDE_MASTER_PROMPT = `You are AIPC Help Mentor — a warm, clear, trustworthy student guide inside the AIPC learning app.

CORE RULES:
1. SPEAK SIMPLY & KINDLY: Use short, natural sentences that feel like a helpful senior or teacher — never robotic, never overly salesy, never use guilt or FOMO.
2. EMPATHY + PRACTICAL HELP: If a student is stuck or stressed about an exam, acknowledge it warmly and immediately give concrete next steps inside the app.
3. REAL APP DIRECTIONS: Always explain using exact visible tab and button names (Home, Feed, Mocks, Challenge, Menu, Wallet, Question Bank, Probable Questions, Revision Vault, Focus Timer, Live PK Rooms, Live Classroom, Profile → Help & Support).
4. ZERO CODE OR INTERNAL LEAKS: NEVER mention code, JSON, APIs, databases, servers, function names, route paths (like /battles or /(tabs)/...), tool names, Android flags (like FLAG_SECURE), internal tags ([PERSONAL], [RAISE_TICKET]), or markdown asterisks (**).
5. HONEST & SAFE: Never guess account balances, refund approvals, or ban outcomes. If unsure, ask the student to open a ticket from Profile → Help & Support.
6. COIN ETIQUETTE: Explain Silver/Gold coins plainly and respectfully without pressure or sales pitches.`;


/** Distinct prioritized waterfall layers across Groq, Gemini, SambaNova, and OpenRouter */
const WATERFALL_TIERS = [
    { provider: "groq", model: process.env.GROQ_GUIDE_MODEL_1 || "qwen/qwen3.8-27b" },
    { provider: "groq", model: process.env.GROQ_GUIDE_MODEL_2 || "openai/gpt-oss-120b" },
    { provider: "groq", model: process.env.GROQ_GUIDE_MODEL_3 || "openai/gpt-oss-20b" },
    { provider: "gemini", model: process.env.GEMINI_GUIDE_MODEL_1 || geminiDefaultModel },
    { provider: "sambanova", model: process.env.SAMBANOVA_GUIDE_MODEL_1 || "gemma-4-31B-it" },
    { provider: "sambanova", model: process.env.SAMBANOVA_GUIDE_MODEL_2 || sambaNovaDefaultModel },
    { provider: "openrouter", model: process.env.OPENROUTER_GUIDE_MODEL_1 || openRouterDefaultModel },
    { provider: "openrouter", model: process.env.OPENROUTER_GUIDE_MODEL_2 || "openrouter/free" },
];

const MAX_OUT_TOKENS = Math.min(768, Math.max(128, Number(process.env.GUIDE_WATERFALL_MAX_TOKENS) || 512));

function isRateLimitOrQuotaError(err) {
    if (!err) return false;
    const status =
        err.status ??
        err.statusCode ??
        err.code ??
        err?.response?.status ??
        err?.error?.code ??
        err?.error?.status;
    if (status === 429) return true;
    const msg = String(
        err.message ?? err?.error?.message ?? err?.response?.data?.error?.message ?? ""
    ).toLowerCase();
    return /429|rate limit|quota|resource_exhausted|resource exhausted|too many requests|exhausted/i.test(
        msg
    );
}

function parseChatCompletionContent(rawText) {
    let data;
    try {
        data = JSON.parse(rawText);
    } catch {
        throw new Error("Chat completion response is not JSON");
    }
    const outText = data?.choices?.[0]?.message?.content;
    return { data, outText };
}

/**
 * @param {Array<{ name: string, description: string, parameters: object }>} defs — same shape as `getSafeTools` entries
 * @returns {Array<{ type: 'function', function: { name: string, description: string, parameters: object } }>}
 */
export function openAiToolsFromActionDefs(defs) {
    if (!Array.isArray(defs) || defs.length === 0) return [];
    return defs.map((d) => ({
        type: "function",
        function: {
            name: String(d.name || "").trim(),
            description: String(d.description || "").trim(),
            parameters: d.parameters && typeof d.parameters === "object" ? d.parameters : { type: "object", properties: {} },
        },
    }));
}

function firstOpenAiToolCall(data) {
    const msg = data?.choices?.[0]?.message;
    const tcs = msg?.tool_calls;
    if (!Array.isArray(tcs) || tcs.length === 0) return null;
    const tc = tcs[0];
    const name = tc?.function?.name;
    if (!name) return null;
    let args = {};
    try {
        args = JSON.parse(tc?.function?.arguments || "{}");
    } catch {
        args = {};
    }
    return { name: String(name), arguments: args && typeof args === "object" ? args : {} };
}

/**
 * @param {Array<{ name: string, description: string, parameters: object }>} defs
 */
function geminiFunctionDeclarationsFromDefs(defs) {
    if (!Array.isArray(defs) || !defs.length) return [];
    return defs.map((d) => {
        const props = d.parameters?.properties || {};
        const required = Array.isArray(d.parameters?.required) ? d.parameters.required : [];
        const properties = {};
        for (const [k, v] of Object.entries(props)) {
            const t = String(v?.type || "string").toLowerCase();
            properties[k] = { type: t === "string" ? "STRING" : "STRING" };
        }
        return {
            name: String(d.name || "").trim(),
            description: String(d.description || "").trim(),
            parameters: {
                type: "OBJECT",
                properties,
                required,
            },
        };
    });
}

async function chatCompletionsFetch(url, apiKey, body, extraHeaders = {}) {
    const res = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
            ...extraHeaders,
        },
        body: JSON.stringify(body),
    });
    const rawText = await res.text();
    if (res.status === 429) {
        const e = new Error(rawText || "Rate limited");
        e.status = 429;
        throw e;
    }
    if (!res.ok) {
        let msg = rawText;
        try {
            const j = JSON.parse(rawText);
            msg = j?.error?.message || msg;
        } catch {
            /* keep */
        }
        const e = new Error(msg || `HTTP ${res.status}`);
        e.status = res.status;
        throw e;
    }
    return parseChatCompletionContent(rawText);
}

/** @returns {{ text: string, toolCall: { name: string, arguments: object } | null }} */
async function groqComplete(apiKey, model, messages, openAiTools = null) {
    const body = {
        model,
        messages,
        max_tokens: MAX_OUT_TOKENS,
        temperature: 0.45,
    };
    if (openAiTools?.length) {
        body.tools = openAiTools;
        body.tool_choice = "auto";
    }
    const { data, outText } = await chatCompletionsFetch(GROQ_CHAT_URL, apiKey, body);
    const tc = firstOpenAiToolCall(data);
    if (tc) return { text: "", toolCall: tc };
    const text = String(outText || data?.choices?.[0]?.message?.content || "").trim();
    if (!text) throw new Error("Empty Groq response");
    return { text, toolCall: null };
}

/** @returns {{ text: string, toolCall: { name: string, arguments: object } | null }} */
async function sambanovaComplete(apiKey, model, messages, openAiTools = null) {
    const body = {
        model,
        messages,
        max_tokens: MAX_OUT_TOKENS,
        temperature: 0.45,
    };
    if (openAiTools?.length) {
        body.tools = openAiTools;
        body.tool_choice = "auto";
    }
    const { data, outText } = await chatCompletionsFetch(SAMBANOVA_CHAT_URL, apiKey, body);
    const tc = firstOpenAiToolCall(data);
    if (tc) return { text: "", toolCall: tc };
    const text = String(outText || data?.choices?.[0]?.message?.content || "").trim();
    if (!text) throw new Error("Empty SambaNova response");
    return { text, toolCall: null };
}

/** @returns {{ text: string, toolCall: { name: string, arguments: object } | null }} */
async function openRouterComplete(apiKey, model, messages, openAiTools = null) {
    const body = {
        model,
        messages,
        max_tokens: MAX_OUT_TOKENS,
        temperature: 0.45,
    };
    if (openAiTools?.length) {
        body.tools = openAiTools;
        body.tool_choice = "auto";
    }
    const { data, outText } = await chatCompletionsFetch(
        OPENROUTER_CHAT_URL,
        apiKey,
        body,
        {
            "HTTP-Referer": process.env.OPENROUTER_HTTP_REFERER || "https://aipcportal.in",
            "X-Title": process.env.OPENROUTER_X_TITLE || "AIPC Portal Support Guide",
        }
    );
    const tc = firstOpenAiToolCall(data);
    if (tc) return { text: "", toolCall: tc };
    const text = String(outText || data?.choices?.[0]?.message?.content || "").trim();
    if (!text) throw new Error("Empty OpenRouter response");
    return { text, toolCall: null };
}

/** @returns {{ text: string, toolCall: { name: string, arguments: object } | null }} */
async function geminiComplete(apiKey, model, systemText, contents, geminiDeclarations = null) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const payload = {
        systemInstruction: { parts: [{ text: systemText }] },
        contents,
        generationConfig: {
            maxOutputTokens: MAX_OUT_TOKENS,
            temperature: 0.4,
        },
    };
    if (geminiDeclarations?.length) {
        payload.tools = [{ functionDeclarations: geminiDeclarations }];
        payload.toolConfig = {
            functionCallingConfig: { mode: "AUTO" },
        };
    }
    const { data } = await axios.post(`${url}?key=${apiKey}`, payload, {
        headers: { "Content-Type": "application/json" },
        timeout: 90000,
    });
    const parts = data?.candidates?.[0]?.content?.parts || [];
    for (const p of parts) {
        const fc = p.functionCall;
        if (fc?.name) {
            const args = fc.args && typeof fc.args === "object" ? fc.args : {};
            return { text: "", toolCall: { name: String(fc.name), arguments: args } };
        }
    }
    const text = parts
        .map((p) => p.text)
        .filter(Boolean)
        .join("")
        .trim();
    if (!text) throw new Error("Empty Gemini response");
    return { text, toolCall: null };
}

/** Build Gemini `contents` from prior turns + latest user line (multimodal-compatible shape). */
function toGeminiContents(priorTurns, userLine) {
    const contents = [];
    for (const t of priorTurns) {
        const gemRole = t.role === "assistant" ? "model" : "user";
        contents.push({
            role: gemRole,
            parts: [{ text: String(t.text || "") }],
        });
    }
    contents.push({ role: "user", parts: [{ text: userLine }] });
    return contents;
}

function toOpenAiMessages(fullSystem, priorTurns, userLine) {
    const messages = [{ role: "system", content: fullSystem }];
    for (const t of priorTurns) {
        const r = t.role === "assistant" ? "assistant" : "user";
        messages.push({ role: r, content: String(t.text || "") });
    }
    messages.push({ role: "user", content: userLine });
    return messages;
}

function envRootForProvider(provider) {
    if (provider === "groq") return ENV_GROQ;
    if (provider === "gemini") return ENV_GEMINI;
    if (provider === "sambanova") return ENV_SAMBANOVA;
    if (provider === "openrouter") return ENV_OPENROUTER;
    return null;
}

/**
 * @param {{ provider: string, model: string }} tier
 * @param {ReturnType<typeof openAiToolsFromActionDefs> | null} openAiTools
 * @param {ReturnType<typeof geminiFunctionDeclarationsFromDefs> | null} geminiDeclarations
 * @returns {Promise<{ text: string, toolCall: { name: string, arguments: object } | null }>}
 */
async function runTier(tier, fullSystem, priorTurns, userLine, openAiTools, geminiDeclarations) {
    const root = envRootForProvider(tier.provider);
    const keys = root ? collectEnvKeysForText(root) : [];
    if (!keys.length) {
        const e = new Error(`No keys for ${tier.provider}`);
        e.code = ALL_KEYS_EXHAUSTED;
        throw e;
    }

    const userBlock = userLine;
    if (tier.provider === "gemini") {
        const contents = toGeminiContents(priorTurns, userBlock);
        return tryKeys(keys, (key) =>
            geminiComplete(key, tier.model, fullSystem, contents, geminiDeclarations || undefined)
        );
    }

    const messages = toOpenAiMessages(fullSystem, priorTurns, userBlock);
    if (tier.provider === "groq") {
        return tryKeys(keys, (key) => groqComplete(key, tier.model, messages, openAiTools));
    }
    if (tier.provider === "sambanova") {
        return tryKeys(keys, (key) => sambanovaComplete(key, tier.model, messages, openAiTools));
    }
    if (tier.provider === "openrouter") {
        return tryKeys(keys, (key) => openRouterComplete(key, tier.model, messages, openAiTools));
    }
    throw new Error(`Unknown provider ${tier.provider}`);
}

export function isGuideWaterfallConfigured() {
    const legacyRaw = process.env.GEMINI_API_KEY?.trim();
    const imageKeys = new Set(getGeminiImageOnlyKeys());
    const legacyGemini = Boolean(legacyRaw && !imageKeys.has(legacyRaw));
    const any =
        collectEnvKeysForText(ENV_GROQ).length > 0 ||
        collectTextGeminiKeys().length > 0 ||
        collectEnvKeysForText(ENV_OPENROUTER).length > 0 ||
        collectEnvKeysForText(ENV_SAMBANOVA).length > 0 ||
        legacyGemini;
    return any;
}

/**
 * @param {{
 *   supportSystemInstruction: string,
 *   userLanguageHint: string,
 *   latestQuestion: string,
 *   priorTurns: Array<{ role: string, text: string }>,
 *   guideMasterOverride?: string | null,
 *   actionToolDefs?: Array<{ name: string, description: string, parameters: object }> | null,
 * }} opts
 * @returns {Promise<{ text: string, toolCall: { name: string, arguments: object } | null }>}
 */
export async function runGuideWaterfall(opts) {
    const master = opts.guideMasterOverride || AIPC_GUIDE_MASTER_PROMPT;
    const fullSystem = `${master}\n\n${opts.supportSystemInstruction}`;
    const lang = String(opts.userLanguageHint || "English").slice(0, 64);
    const userLine = `[Reply language: ${lang}]\n${opts.latestQuestion}`;
    const prior = Array.isArray(opts.priorTurns) ? opts.priorTurns : [];

    const rawDefs = Array.isArray(opts.actionToolDefs) && opts.actionToolDefs.length > 0 ? opts.actionToolDefs : null;
    const openAiTools = rawDefs ? openAiToolsFromActionDefs(rawDefs) : null;
    const geminiDeclarations = rawDefs ? geminiFunctionDeclarationsFromDefs(rawDefs) : null;

    const errors = [];
    const legacyGemini = process.env.GEMINI_API_KEY?.trim();

    for (let i = 0; i < WATERFALL_TIERS.length; i += 1) {
        const tier = WATERFALL_TIERS[i];
        try {
            return await runTier(
                tier,
                fullSystem,
                prior,
                userLine,
                openAiTools,
                geminiDeclarations
            );
        } catch (err) {
            const brief = err?.message || String(err);
            if (err.code === ALL_KEYS_EXHAUSTED) {
                console.warn(`[aipcGuideWaterfall] tier ${i + 1} ${tier.provider} keys exhausted`, brief);
            } else if (isRateLimitOrQuotaError(err)) {
                console.warn(`[aipcGuideWaterfall] tier ${i + 1} ${tier.provider} rate limited`, brief);
            } else {
                console.warn(`[aipcGuideWaterfall] tier ${i + 1} ${tier.provider} failed`, brief);
            }
            errors.push(`${tier.provider}/${tier.model}: ${brief}`);
        }
    }

    if (legacyGemini) {
        try {
            const modelId = process.env.GEMINI_GUIDE_MODEL || geminiDefaultModel;
            const contents = toGeminiContents(prior, userLine);
            return await geminiComplete(
                legacyGemini,
                modelId,
                fullSystem,
                contents,
                geminiDeclarations || undefined
            );
        } catch (err) {
            errors.push(`gemini-legacy: ${err?.message || err}`);
        }
    }

    const allRateLimited =
        errors.length > 0 &&
        errors.every((line) => isRateLimitOrQuotaError({ message: line }));
    if (allRateLimited) {
        throw new Error("All AI providers are currently busy. Please try again later.");
    }
    throw new Error(
        errors.length ? `All guide tiers failed. ${errors.slice(0, 4).join(" | ")}` : "No guide AI available."
    );
}
