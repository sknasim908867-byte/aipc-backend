/**
 * Admin AI Engine — cascade monitor (AiProviderConfig)
 * GET  /admin/ai-engine
 * PUT  /admin/ai-engine/reorder
 * PATCH /admin/ai-engine/:id  — toggle isActive (temporary disable)
 *
 * AI Health & Key Management:
 * GET  /admin/ai/health        — live-test all 4 providers
 * GET  /admin/ai/keys          — view configured keys (masked)
 * PUT  /admin/ai/keys          — update keys at runtime (no restart needed)
 * GET  /admin/ai/token-stats   — per-provider token usage from Redis
 * POST /admin/ai/token-stats/reset — reset token counters
 */

import mongoose from 'mongoose';
import AiProviderConfig from '../models/AiProviderConfig.js';
import { defaultTutorModelForProviderKey } from '../config/aiConfig.js';
import { gatewayMetaForProviderName, normProviderKey } from '../config/aiProviderGatewayMeta.js';
import {
    getAiKeyStatus, getAiKeysSummary, saveAiKeys, MANAGED_KEY_NAMES,
} from '../services/aiKeyManager.js';
import {
    getAiTokenStats, resetAiTokenStats,
} from '../services/aiTokenTracker.js';

function isObjectId(id) {
    return mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === String(id);
}

function formatProviderRow(p, idx) {
    const gateway = gatewayMetaForProviderName(p.providerName);
    const nk = normProviderKey(p.providerName);
    const tutorModelStored = (p.tutorModel || '').trim();
    const effectiveTutorModel =
        tutorModelStored || defaultTutorModelForProviderKey(nk) || gateway.model;

    return {
        id: String(p._id),
        providerName: p.providerName,
        order: p.order,
        rank: idx + 1,
        isActive: p.isActive,
        tutorModel: p.tutorModel || '',
        effectiveTutorModel,
        errorCount: p.errorCount ?? 0,
        reportCount: p.reportCount ?? 0,
        updatedAt: p.updatedAt,
        gateway: { ...gateway, effectiveTutorModel },
    };
}

/**
 * GET /admin/ai-engine
 * All providers sorted by cascade order (order ascending).
 */
export const getAiEngine = async (req, res) => {
    try {
        const rows = await AiProviderConfig.find({})
            .sort({ order: 1, providerName: 1 })
            .lean();

        const providers = rows.map((p, idx) => formatProviderRow(p, idx));

        return res.json({ success: true, providers });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * PUT /admin/ai-engine/reorder
 * Body: { items: [{ id: string, order: number }, ...] }
 * Applies orders; normalizes to dense 1..n by sort order of submitted `order` values.
 */
export const reorderAiEngine = async (req, res) => {
    try {
        const { items } = req.body || {};
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({
                success: false,
                message: 'Expected body.items as a non-empty array of { id, order }.',
            });
        }

        for (const row of items) {
            if (!row || typeof row.id !== 'string' || !isObjectId(row.id)) {
                return res.status(400).json({ success: false, message: 'Each item needs a valid Mongo id string.' });
            }
            const o = Number(row.order);
            if (!Number.isFinite(o) || o < 1) {
                return res.status(400).json({ success: false, message: 'Each item needs order >= 1.' });
            }
        }

        const sorted = [...items].sort((a, b) => a.order - b.order);
        const dense = sorted.map((row, i) => ({ id: row.id, order: i + 1 }));

        const ids = dense.map((d) => d.id);
        const oids = ids.map((id) => new mongoose.Types.ObjectId(id));
        const [total, existing] = await Promise.all([
            AiProviderConfig.countDocuments(),
            AiProviderConfig.find({ _id: { $in: oids } }).select('_id').lean(),
        ]);
        if (items.length !== total) {
            return res.status(400).json({
                success: false,
                message: `Expected ${total} provider row(s) in items; got ${items.length}.`,
            });
        }
        if (existing.length !== ids.length) {
            return res.status(400).json({
                success: false,
                message: 'One or more provider ids were not found.',
            });
        }

        const bulk = dense.map((d) => ({
            updateOne: {
                filter: { _id: new mongoose.Types.ObjectId(d.id) },
                update: { $set: { order: d.order } },
            },
        }));

        await AiProviderConfig.bulkWrite(bulk, { ordered: true });

        const providers = await AiProviderConfig.find({})
            .sort({ order: 1, providerName: 1 })
            .lean();

        const out = providers.map((p, idx) => formatProviderRow(p, idx));

        return res.json({ success: true, providers: out });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * PATCH /admin/ai-engine/:id
 * Body: { isActive?: boolean, tutorModel?: string } — at least one field required.
 *       Empty tutorModel clears the per-provider override (legacy env defaults apply).
 */
export const patchAiEngineProvider = async (req, res) => {
    try {
        const { id } = req.params;
        if (!isObjectId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid provider id.' });
        }

        const body = req.body || {};
        const hasActive = typeof body.isActive === 'boolean';
        const hasTutorModel = Object.prototype.hasOwnProperty.call(body, 'tutorModel');
        if (!hasActive && !hasTutorModel) {
            return res.status(400).json({
                success: false,
                message: 'Provide isActive (boolean) and/or tutorModel (string).',
            });
        }

        const $set = {};
        if (hasActive) $set.isActive = body.isActive;
        if (hasTutorModel) {
            const raw = body.tutorModel;
            if (raw === null || raw === undefined) {
                $set.tutorModel = '';
            } else if (typeof raw === 'string') {
                $set.tutorModel = raw.trim().slice(0, 120);
            } else {
                return res.status(400).json({ success: false, message: 'tutorModel must be a string.' });
            }
        }

        const updated = await AiProviderConfig.findOneAndUpdate({ _id: id }, { $set }, { new: true, lean: true });

        if (!updated) {
            return res.status(404).json({ success: false, message: 'Provider not found.' });
        }

        const rows = await AiProviderConfig.find({}).sort({ order: 1, providerName: 1 }).lean();
        const idx = rows.findIndex((r) => String(r._id) === String(updated._id));

        return res.json({
            success: true,
            provider: formatProviderRow(updated, idx >= 0 ? idx : 0),
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── AI Key Management ──────────────────────────────────────────────────────────

/** GET /admin/ai/keys — show all key slots (masked). */
export const getAiKeys = (_req, res) => {
    res.json({
        success:     true,
        byProvider:  getAiKeysSummary(),
        allSlots:    getAiKeyStatus(),
        managedVars: MANAGED_KEY_NAMES,
        timestamp:   new Date().toISOString(),
    });
};

/**
 * PUT /admin/ai/keys
 * Body: { GROQ_KEY_1: "gsk_...", GEMINI_KEY_1: "AIza...", ... }
 * Empty string → clears the key.  Updates process.env + Redis immediately.
 */
export const putAiKeys = async (req, res) => {
    try {
        const saved = await saveAiKeys(req.body || {});
        res.json({
            success:   true,
            message:   `${saved} AI key slot(s) updated. Live immediately — no restart needed.`,
            current:   getAiKeysSummary(),
            timestamp: new Date().toISOString(),
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ── AI Token Stats ─────────────────────────────────────────────────────────────

/** GET /admin/ai/token-stats?days=7 */
export const getAiTokenStatsHandler = async (req, res) => {
    try {
        const d = parseInt(String(req.query.days || '7'), 10);
        const stats = await getAiTokenStats(!isNaN(d) && d > 0 && d <= 90 ? d : 7);
        res.json({ success: true, ...stats });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/** POST /admin/ai/token-stats/reset  Body: { provider?: string } */
export const resetAiTokenStatsHandler = async (req, res) => {
    try {
        const { provider } = req.body || {};
        await resetAiTokenStats(provider || undefined);
        res.json({
            success:   true,
            message:   provider ? `Reset token stats for: ${provider}` : 'All AI token stats reset.',
            timestamp: new Date().toISOString(),
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

// ── AI Health Check ────────────────────────────────────────────────────────────

const HC_TIMEOUT_MS = 12_000;
const HC_MESSAGE    = 'Reply with exactly one word: OK';

async function pingOpenAi(url, apiKey, model, extraHeaders = {}) {
    const t0  = Date.now();
    const res = await fetch(url, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, ...extraHeaders },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: HC_MESSAGE }], max_tokens: 5, temperature: 0 }),
        signal: AbortSignal.timeout(HC_TIMEOUT_MS),
    });
    const latency = Date.now() - t0;
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body?.error?.message || `HTTP ${res.status}`), { status: res.status });
    return { reply: (body?.choices?.[0]?.message?.content || '').trim(), latency };
}

async function pingGemini(apiKey, model) {
    const t0  = Date.now();
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const res = await fetch(url, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: HC_MESSAGE }] }],
            generationConfig: { maxOutputTokens: 5, temperature: 0 },
        }),
        signal: AbortSignal.timeout(HC_TIMEOUT_MS),
    });
    const latency = Date.now() - t0;
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(body?.error?.message || `HTTP ${res.status}`), { status: res.status });
    const reply = (body?.candidates?.[0]?.content?.parts ?? []).map((p) => p.text).join('').trim();
    return { reply, latency };
}

/**
 * GET /admin/ai/health
 * Live-tests the first configured key of each provider simultaneously.
 */
export const getAiHealth = async (_req, res) => {
    const providers = [
        { name: 'groq',       envVar: 'GROQ_KEY_1',       model: process.env.GROQ_TUTOR_MODEL || 'llama-3.3-70b-versatile',           url: 'https://api.groq.com/openai/v1/chat/completions' },
        { name: 'gemini',     envVar: 'GEMINI_KEY_1',     model: process.env.GEMINI_DEFAULT_MODEL || 'gemini-2.0-flash',               url: null },
        { name: 'openrouter', envVar: 'OPENROUTER_KEY_1', model: process.env.OPENROUTER_DEFAULT_MODEL || 'meta-llama/llama-3.1-8b-instruct', url: 'https://openrouter.ai/api/v1/chat/completions' },
        { name: 'sambanova',  envVar: 'SAMBANOVA_KEY_1',  model: process.env.SAMBANOVA_DEFAULT_MODEL || 'Meta-Llama-3.3-70B-Instruct',  url: 'https://api.sambanova.ai/v1/chat/completions' },
    ];

    const results = {};

    await Promise.all(providers.map(async ({ name, envVar, model, url }) => {
        const key = (process.env[envVar] || '').trim();
        if (!key) {
            results[name] = { status: 'no_key', model, error: 'No API key configured', latency: null };
            return;
        }
        try {
            const data = name === 'gemini'
                ? await pingGemini(key, model)
                : await pingOpenAi(url, key, model,
                    name === 'openrouter'
                        ? { 'HTTP-Referer': 'https://aipcportal.in', 'X-Title': 'AIPC Health Check' }
                        : {}
                  );
            // Count all configured keys for this provider
            const keyCount = [1, 2, 3, 4].filter((n) => process.env[`${envVar.replace('_1', `_${n}`)}`]?.trim()).length;
            results[name] = { status: 'ok', model, reply: data.reply, latency: data.latency, keyCount };
        } catch (err) {
            results[name] = { status: 'error', model, error: err?.message || String(err), httpStatus: err?.status ?? null, latency: null };
        }
    }));

    const allOk = Object.values(results).every((r) => r.status === 'ok');
    const anyOk = Object.values(results).some((r) => r.status === 'ok');

    res.json({
        success:   true,
        overall:   allOk ? 'all_ok' : anyOk ? 'partial' : 'all_failed',
        providers: results,
        timestamp: new Date().toISOString(),
    });
};
