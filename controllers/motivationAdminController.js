/**
 * Motivation Admin Controller
 * ─────────────────────────────
 * Endpoints:
 *   GET  /api/v1/admin/motivation/stats            → DB stats + low combos
 *   POST /api/v1/admin/motivation/bulk-generate    → trigger AI bulk generation
 *   GET  /api/v1/admin/motivation/scripts          → list/filter scripts
 *   PATCH /api/v1/admin/motivation/scripts/:id     → approve/reject/edit
 */

import MotivationScript, { MOTIVATION_SITUATIONS, MOTIVATION_PERSONAS } from '../models/MotivationScript.js';
import {
    bulkGenerate,
    getMotivationStats,
    generateAndSave,
    refreshRedisCache,
} from '../services/motivationGenerator.js';

// ── GET /admin/motivation/stats ───────────────────────────────────────────────
export const adminGetMotivationStats = async (req, res) => {
    try {
        const stats = await getMotivationStats();
        return res.json({ success: true, ...stats });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};

// ── POST /admin/motivation/bulk-generate ──────────────────────────────────────
export const adminBulkGenerate = async (req, res) => {
    const {
        situations  = MOTIVATION_SITUATIONS,
        languages   = ['english', 'hindi', 'bengali', 'tamil', 'telugu', 'kannada',
                       'malayalam', 'marathi', 'gujarati', 'punjabi', 'odia', 'urdu',
                       'nepali', 'assamese', 'bhojpuri', 'awadhi'],
        personas    = MOTIVATION_PERSONAS,
        delayMs     = 2000,
        countPerCombo = 8,
    } = req.body;

    // Validate inputs
    const invalidSit = situations.filter(s => !MOTIVATION_SITUATIONS.includes(s));
    if (invalidSit.length) {
        return res.status(400).json({ success: false, error: `Unknown situations: ${invalidSit.join(', ')}` });
    }
    const invalidPer = personas.filter(p => !MOTIVATION_PERSONAS.includes(p));
    if (invalidPer.length) {
        return res.status(400).json({ success: false, error: `Unknown personas: ${invalidPer.join(', ')}` });
    }

    // Fire and forget — don't await; just return 202
    const totalExpected = situations.length * languages.length * personas.length;
    console.log(`[MotivAdmin] Bulk generate triggered: ${totalExpected} combos`);

    bulkGenerate({ situations, languages, personas, delayMs, countPerCombo })
        .then(r => console.log(`[MotivAdmin] Bulk done: ${r.attempted} combos`))
        .catch(e => console.error('[MotivAdmin] Bulk error:', e.message));

    return res.status(202).json({
        success: true,
        message: `Bulk generation started for up to ${totalExpected} combinations.`,
        params: { situations, languages: languages.length, personas, delayMs, countPerCombo },
    });
};

// ── GET /admin/motivation/scripts ─────────────────────────────────────────────
export const adminListMotivationScripts = async (req, res) => {
    try {
        const {
            situation, language, persona,
            approved,
            page = 1, limit = 50,
        } = req.query;

        const filter = {};
        if (situation) filter.situation = situation;
        if (language)  filter.language  = String(language).toLowerCase();
        if (persona)   filter.persona   = persona;
        if (approved !== undefined) filter.approved = approved === 'true';

        const skip  = (Number(page) - 1) * Number(limit);
        const total = await MotivationScript.countDocuments(filter);
        const docs  = await MotivationScript.find(filter)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(Number(limit))
            .lean();

        return res.json({
            success: true,
            total,
            page: Number(page),
            pages: Math.ceil(total / Number(limit)),
            data: docs,
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};

// ── PATCH /admin/motivation/scripts/:id ──────────────────────────────────────
export const adminPatchMotivationScript = async (req, res) => {
    try {
        const { id } = req.params;
        const { approved, text } = req.body;

        const update = {};
        if (approved !== undefined) update.approved = Boolean(approved);
        if (text && typeof text === 'string') update.text = text.trim();

        if (!Object.keys(update).length) {
            return res.status(400).json({ success: false, error: 'No valid fields to update.' });
        }

        const doc = await MotivationScript.findByIdAndUpdate(id, update, { new: true }).lean();
        if (!doc) return res.status(404).json({ success: false, error: 'Script not found.' });

        // Refresh Redis cache for this combo
        await refreshRedisCache(doc.situation, doc.language, doc.persona).catch(() => {});

        return res.json({ success: true, data: doc });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
};
