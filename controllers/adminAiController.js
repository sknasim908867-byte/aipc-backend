/**
 * Admin AI Engine — cascade monitor (AiProviderConfig)
 * GET  /admin/ai-engine
 * PUT  /admin/ai-engine/reorder
 * PATCH /admin/ai-engine/:id  — toggle isActive (temporary disable)
 */

import mongoose from 'mongoose';
import AiProviderConfig from '../models/AiProviderConfig.js';
import { gatewayMetaForProviderName } from '../config/aiProviderGatewayMeta.js';

function isObjectId(id) {
    return mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === String(id);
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

        const providers = rows.map((p, idx) => ({
            id: String(p._id),
            providerName: p.providerName,
            order: p.order,
            rank: idx + 1,
            isActive: p.isActive,
            errorCount: p.errorCount ?? 0,
            reportCount: p.reportCount ?? 0,
            updatedAt: p.updatedAt,
            gateway: gatewayMetaForProviderName(p.providerName),
        }));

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

        const out = providers.map((p, idx) => ({
            id: String(p._id),
            providerName: p.providerName,
            order: p.order,
            rank: idx + 1,
            isActive: p.isActive,
            errorCount: p.errorCount ?? 0,
            reportCount: p.reportCount ?? 0,
            updatedAt: p.updatedAt,
            gateway: gatewayMetaForProviderName(p.providerName),
        }));

        return res.json({ success: true, providers: out });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * PATCH /admin/ai-engine/:id
 * Body: { isActive: boolean }
 */
export const patchAiEngineProvider = async (req, res) => {
    try {
        const { id } = req.params;
        if (!isObjectId(id)) {
            return res.status(400).json({ success: false, message: 'Invalid provider id.' });
        }

        const { isActive } = req.body || {};
        if (typeof isActive !== 'boolean') {
            return res.status(400).json({ success: false, message: 'Body must include boolean isActive.' });
        }

        const updated = await AiProviderConfig.findOneAndUpdate(
            { _id: id },
            { $set: { isActive } },
            { new: true, lean: true }
        );

        if (!updated) {
            return res.status(404).json({ success: false, message: 'Provider not found.' });
        }

        return res.json({
            success: true,
            provider: {
                id: String(updated._id),
                providerName: updated.providerName,
                order: updated.order,
                isActive: updated.isActive,
                errorCount: updated.errorCount ?? 0,
                reportCount: updated.reportCount ?? 0,
                updatedAt: updated.updatedAt,
                gateway: gatewayMetaForProviderName(updated.providerName),
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};
