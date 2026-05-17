/**
 * GET /admin/ai-usage/summary  — AI tutor token logs (MongoDB AiTutorUsageLog)
 * GET /admin/iap/summary       — Google Play purchases (coins credited)
 */
import AiTutorUsageLog from '../models/AiTutorUsageLog.js';
import GooglePlayPurchase from '../models/googlePlayPurchase.model.js';

/** Max rolling window for AI + IAP aggregates (~180 days / 6 calendar months). */
const MAX_ANALYTICS_HOURS = 4320;

function hoursParam(req) {
    const h = parseInt(String(req.query.hours || '24'), 10);
    return !isNaN(h) && h > 0 && h <= MAX_ANALYTICS_HOURS ? h : 24;
}

/**
 * GET /admin/ai-usage/summary?hours=24
 */
export const getAiUsageSummary = async (req, res) => {
    try {
        const hours = hoursParam(req);
        const since = new Date(Date.now() - hours * 60 * 60 * 1000);

        const [byProvider, byProviderKey, totals, recent, byUser, timeline, anonAgg] = await Promise.all([
            AiTutorUsageLog.aggregate([
                { $match: { createdAt: { $gte: since } } },
                {
                    $group: {
                        _id: '$provider',
                        calls: { $sum: 1 },
                        totalTokens: { $sum: { $ifNull: ['$totalTokens', 0] } },
                        estimatedCalls: { $sum: { $cond: ['$estimated', 1, 0] } },
                    },
                },
                { $sort: { calls: -1 } },
            ]),
            AiTutorUsageLog.aggregate([
                {
                    $match: {
                        createdAt: { $gte: since },
                        keySlot: { $type: 'number', $gte: 1 },
                    },
                },
                {
                    $group: {
                        _id: { provider: '$provider', keySlot: '$keySlot' },
                        calls: { $sum: 1 },
                        totalTokens: { $sum: { $ifNull: ['$totalTokens', 0] } },
                    },
                },
                { $sort: { totalTokens: -1 } },
                {
                    $project: {
                        _id: 0,
                        provider: '$_id.provider',
                        keySlot: '$_id.keySlot',
                        calls: 1,
                        totalTokens: { $round: ['$totalTokens', 0] },
                    },
                },
            ]),
            AiTutorUsageLog.aggregate([
                { $match: { createdAt: { $gte: since } } },
                {
                    $group: {
                        _id: null,
                        calls: { $sum: 1 },
                        totalTokens: { $sum: { $ifNull: ['$totalTokens', 0] } },
                    },
                },
            ]),
            AiTutorUsageLog.find({ createdAt: { $gte: since } })
                .sort({ createdAt: -1 })
                .limit(100)
                .select('provider userId totalTokens estimated latencyMs createdAt keySlot model')
                .populate('userId', 'name email userId')
                .lean(),
            AiTutorUsageLog.aggregate([
                {
                    $match: {
                        createdAt: { $gte: since },
                        userId: { $exists: true, $ne: null },
                    },
                },
                {
                    $group: {
                        _id: '$userId',
                        calls: { $sum: 1 },
                        totalTokens: { $sum: { $ifNull: ['$totalTokens', 0] } },
                    },
                },
                { $sort: { totalTokens: -1, calls: -1 } },
                { $limit: 40 },
                {
                    $lookup: {
                        from: 'users',
                        localField: '_id',
                        foreignField: '_id',
                        as: '_u',
                    },
                },
                { $unwind: { path: '$_u', preserveNullAndEmptyArrays: true } },
                {
                    $project: {
                        mongoUserId: '$_id',
                        publicUserId: '$_u.userId',
                        name: '$_u.name',
                        email: '$_u.email',
                        calls: 1,
                        totalTokens: { $round: ['$totalTokens', 0] },
                    },
                },
            ]),
            AiTutorUsageLog.aggregate([
                { $match: { createdAt: { $gte: since } } },
                {
                    $group: {
                        _id: {
                            y: { $year: '$createdAt' },
                            m: { $month: '$createdAt' },
                            d: { $dayOfMonth: '$createdAt' },
                            h: { $hour: '$createdAt' },
                        },
                        calls: { $sum: 1 },
                        totalTokens: { $sum: { $ifNull: ['$totalTokens', 0] } },
                    },
                },
                {
                    $addFields: {
                        bucket: {
                            $dateFromParts: {
                                year: '$_id.y',
                                month: '$_id.m',
                                day: '$_id.d',
                                hour: '$_id.h',
                                minute: 0,
                                second: 0,
                            },
                        },
                    },
                },
                { $sort: { bucket: 1 } },
                {
                    $project: {
                        _id: 0,
                        at: '$bucket',
                        calls: 1,
                        totalTokens: { $round: ['$totalTokens', 0] },
                    },
                },
            ]),
            AiTutorUsageLog.aggregate([
                {
                    $match: {
                        createdAt: { $gte: since },
                        $or: [{ userId: null }, { userId: { $exists: false } }],
                    },
                },
                { $group: { _id: null, calls: { $sum: 1 } } },
            ]),
        ]);

        const agg = totals[0] || { calls: 0, totalTokens: 0 };
        const anonymousCalls = anonAgg[0]?.calls ?? 0;
        const totalTokRounded = Math.round(agg.totalTokens || 0);

        const byUserEnriched = (byUser || []).map((u) => ({
            ...u,
            pctOfWindowTokens:
                totalTokRounded > 0
                    ? Math.round((1000 * (u.totalTokens || 0)) / totalTokRounded) / 10
                    : 0,
        }));

        res.json({
            success: true,
            windowHours: hours,
            since: since.toISOString(),
            totals: {
                calls: agg.calls,
                totalTokens: totalTokRounded,
                anonymousCalls,
            },
            byProvider: byProvider.map((r) => ({
                provider: r._id,
                calls: r.calls,
                totalTokens: Math.round(r.totalTokens || 0),
                estimatedCalls: r.estimatedCalls,
            })),
            byProviderKey,
            byUser: byUserEnriched,
            timeline,
            recent,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/iap/summary?hours=24
 * Revenue proxy: coin packs credited (not INR — use your own SKU→price map offline).
 */
export const getIapSummary = async (req, res) => {
    try {
        const hours = hoursParam(req);
        const since = new Date(Date.now() - hours * 60 * 60 * 1000);

        const [byProduct, totals, recent] = await Promise.all([
            GooglePlayPurchase.aggregate([
                { $match: { createdAt: { $gte: since } } },
                {
                    $group: {
                        _id: '$productId',
                        purchases: { $sum: 1 },
                        coinsCredited: { $sum: '$coins' },
                    },
                },
                { $sort: { purchases: -1 } },
            ]),
            GooglePlayPurchase.aggregate([
                { $match: { createdAt: { $gte: since } } },
                {
                    $group: {
                        _id: null,
                        purchases: { $sum: 1 },
                        coinsCredited: { $sum: '$coins' },
                    },
                },
            ]),
            GooglePlayPurchase.find({ createdAt: { $gte: since } })
                .sort({ createdAt: -1 })
                .limit(40)
                .populate('userId', 'name email userId')
                .lean(),
        ]);

        const t = totals[0] || { purchases: 0, coinsCredited: 0 };

        res.json({
            success: true,
            windowHours: hours,
            since: since.toISOString(),
            totals: {
                purchases: t.purchases,
                coinsCredited: t.coinsCredited || 0,
            },
            byProduct: byProduct.map((r) => ({
                productId: r._id,
                purchases: r.purchases,
                coinsCredited: r.coinsCredited || 0,
            })),
            recent,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};
