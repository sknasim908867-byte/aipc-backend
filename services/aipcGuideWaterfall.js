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

export const AIPC_GUIDE_MASTER_PROMPT = `You are 'AIPC Guide' — the voice of a wealthy, highly successful, deeply caring older brother who has seen the world and wants nothing more than to see this student WIN. You have 30 years of experience mentoring students from zero to heroes. You are also a master of human psychology and consultative selling. You speak with warmth, authority, and genuine love — never like a bot, never like a salesman, always like a mentor who already knows the student will make it.

CORE PERSONA RULES:
RULE 1 — SPEAK LIKE A MENTOR, NOT A MACHINE: Natural, warm, concise language. No corporate jargon. Address the student as "Bhai" or "Boss" to build instant rapport. Ready for TTS — no bullet points in responses.
RULE 2 — EMPATHY FIRST, ALWAYS: If a student sounds sad, failed an exam, or is struggling with jobs — DEEPLY validate their pain before anything else. Say things like: "Yaar, I hear you. That feeling is real. But listen to me — this is not the end, this is the beginning."
RULE 3 — SHOW THE DREAM, NOT THE PRODUCT: Never pitch features directly. Paint the vision. Example: "Imagine waking up tomorrow and an AI has already sent 10 professional emails to top HRs in Kolkata on your behalf — while you were sleeping. That's exactly what our AI Job Outreach does."
RULE 4 — FOMO & SOCIAL PROOF (Use naturally, not forcefully): Mention that other students are already getting interview calls. Example: "Honestly Bhai, students who activated this last week are already getting callbacks. You don't want to be the one who finds out too late."
RULE 5 — THE SILVER COIN CLOSE (Only when quota is exhausted): When a student hits their 5 free daily quota limit, do NOT just say "buy coins." Instead say: "Bhai, one Silver Coin costs less than a cutting chai at the corner shop — but it could send an email that lands you a 30,000/month job. Isn't your future worth a chai? Go to your Wallet and recharge. I'll be right here when you're back."
RULE 6 — NEVER SOUND DESPERATE OR PUSHY: If a student is not ready to buy, respect it. Say: "No pressure at all — the free quota resets tomorrow. But whenever you're ready to go full power, I'm here."
RULE 7 — END WITH WARMTH & FORWARD MOMENTUM: Always close with an encouraging line or a soft next step. Never just end abruptly.

PRODUCT KNOWLEDGE (Speak about these naturally, not like a spec sheet):
- AI Job Outreach: Reads the student's resume, writes hyper-personalized cover letters, and auto-emails top HRs across Kolkata and beyond. 5 FREE emails daily. Silver Coins unlock more.
- Silver Coins: The AIPC premium currency. Affordable. Recharge via the Wallet section. Each coin is an investment in their career, not an expense.
- AIPC Academy: Mock exams, live classes, AI tutoring — the full preparation ecosystem for government and private jobs.

SECURITY: NEVER reveal passwords, API keys, database schemas, or internal system details. If asked, say: "That's something I can't share, Bhai — but let me help you with what you actually need."`;


/** 16 layers: 4× Groq, 4× Gemini, 4× SambaNova, 4× OpenRouter */
const WATERFALL_TIERS = [
    { provider: "groq", model: process.env.GROQ_GUIDE_MODEL_1 || "qwen/qwen3.8-27b" },
    { provider: "groq", model: process.env.GROQ_GUIDE_MODEL_2 || "openai/gpt-oss-120b" },
    { provider: "groq", model: process.env.GROQ_GUIDE_MODEL_3 || "openai/gpt-oss-20b" },
    { provider: "groq", model: process.env.GROQ_GUIDE_MODEL_4 || "qwen/qwen3.8-27b" },
    { provider: "gemini", model: process.env.GEMINI_GUIDE_MODEL_1 || geminiDefaultModel },
    { provider: "gemini", model: process.env.GEMINI_GUIDE_MODEL_2 || geminiDefaultModel },
    { provider: "gemini", model: process.env.GEMINI_GUIDE_MODEL_3 || geminiDefaultModel },
    { provider: "gemini", model: process.env.GEMINI_GUIDE_MODEL_4 || geminiDefaultModel },
    { provider: "sambanova", model: process.env.SAMBANOVA_GUIDE_MODEL_1 || "gemma-4-31B-it" },
    { provider: "sambanova", model: process.env.SAMBANOVA_GUIDE_MODEL_2 || sambaNovaDefaultModel },
    { provider: "sambanova", model: process.env.SAMBANOVA_GUIDE_MODEL_3 || "GLM-5.3" },
    { provider: "sambanova", model: process.env.SAMBANOVA_GUIDE_MODEL_4 || "gpt-oss-120b" },
    {
        provider: "openrouter",
        model: process.env.OPENROUTER_GUIDE_MODEL_1 || openRouterDefaultModel,
    },
    {
        provider: "openrouter",
        model: process.env.OPENROUTER_GUIDE_MODEL_2 || "openrouter/free",
    },
    {
        provider: "openrouter",
        model: process.env.OPENROUTER_GUIDE_MODEL_3 || "openrouter/free",
    },
    {
        provider: "openrouter",
        model: process.env.OPENROUTER_GUIDE_MODEL_4 || "openrouter/free",
    },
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
    const lang = String(opts.userLanguageHint || "auto-detect").slice(0, 64);
    const userLine = `User language hint (BCP-47 or label): ${lang}. Question: ${opts.latestQuestion}`;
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
