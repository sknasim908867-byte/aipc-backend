/**
 * Unified AI activity for admin — tutor calls, MCQ generation, push AI costs.
 * GET /admin/ai-activity/summary?hours=24
 * GET /admin/ai-activity/users?hours=168&page=1&limit=50&q=
 * GET /admin/ai-activity/users/:id?hours=168
 */
import mongoose from 'mongoose';
import AiTutorUsageLog from '../models/AiTutorUsageLog.js';
import AiMcqGenerationLog from '../models/AiMcqGenerationLog.js';
import User from '../models/userModel.js';
import { getPushAiUsageStats } from '../services/pushAiUsageTracker.js';

const MAX_HOURS = 4320;

function hoursParam(req) {
    const h = parseInt(String(req.query.hours || '24'), 10);
    return !isNaN(h) && h > 0 && h <= MAX_HOURS ? h : 24;
}

function resolveUserFilter(id) {
    const raw = String(id || '').trim();
    if (!raw) return null;
    if (mongoose.Types.ObjectId.isValid(raw) && String(new mongoose.Types.ObjectId(raw)) === raw) {
        return { _id: new mongoose.Types.ObjectId(raw) };
    }
    return { $or: [{ userId: raw }, { email: raw.toLowerCase() }] };
}

/**
 * GET /admin/ai-activity/summary
 */
export async function getAiActivitySummary(req, res) {
    try {
        const hours = hoursParam(req);
        const since = new Date(Date.now() - hours * 60 * 60 * 1000);
        const pushDays = Math.min(Math.max(Math.ceil(hours / 24), 1), 30);

        const [tutorTotals, mcqTotals, pushAi, mcqDistinct] = await Promise.all([
            AiTutorUsageLog.aggregate([
                { $match: { createdAt: { $gte: since } } },
                {
                    $group: {
                        _id: null,
                        calls: { $sum: 1 },
                        totalTokens: { $sum: { $ifNull: ['$totalTokens', 0] } },
                        uniqueUsers: { $addToSet: '$userId' },
                    },
                },
            ]),
            AiMcqGenerationLog.aggregate([
                { $match: { createdAt: { $gte: since }, success: true } },
                {
                    $group: {
                        _id: null,
                        generations: { $sum: 1 },
                        deliveredQuestions: { $sum: '$deliveredQuestions' },
                        estimatedTokens: { $sum: '$estimatedTokens' },
                        silverCharged: { $sum: '$silverCharged' },
                    },
                },
            ]),
            getPushAiUsageStats(pushDays).catch(() => null),
            AiMcqGenerationLog.distinct('userId', { createdAt: { $gte: since }, success: true }),
        ]);

        const t = tutorTotals[0] || {};
        const m = mcqTotals[0] || {};
        const tutorUserIds = new Set((t.uniqueUsers || []).filter(Boolean).map(String));
        const allActive = new Set([...tutorUserIds]);
        mcqDistinct.forEach((id) => allActive.add(String(id)));

        return res.json({
            success: true,
            hours,
            since: since.toISOString(),
            tutor: {
                calls: t.calls || 0,
                totalTokens: Math.round(t.totalTokens || 0),
                uniqueUsers: tutorUserIds.size,
            },
            mcq: {
                generations: m.generations || 0,
                deliveredQuestions: m.deliveredQuestions || 0,
                estimatedTokens: m.estimatedTokens || 0,
                silverCharged: m.silverCharged || 0,
                uniqueUsers: mcqDistinct.length,
            },
            pushAi: pushAi
                ? {
                      days: pushAi.days,
                      totals: pushAi.totals,
                      daily: pushAi.daily?.slice(0, 14) || [],
                  }
                : null,
            uniqueUsersAnyAi: allActive.size,
            activeTutorUsers: tutorUserIds.size,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
}

/**
 * GET /admin/ai-activity/users — combined per-user rollup (searchable)
 */
export async function getAiActivityUsers(req, res) {
    try {
        const hours = hoursParam(req);
        const since = new Date(Date.now() - hours * 60 * 60 * 1000);
        const page = Math.max(parseInt(String(req.query.page || '1'), 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(String(req.query.limit || '50'), 10) || 50, 1), 100);
        const q = String(req.query.q || '').trim().toLowerCase();

        let userIdFilter = null;
        if (q) {
            const users = await User.find({
                $or: [
                    { userId: { $regex: q, $options: 'i' } },
                    { name: { $regex: q, $options: 'i' } },
                    { email: { $regex: q, $options: 'i' } },
                ],
            })
                .select('_id')
                .limit(200)
                .lean();
            userIdFilter = users.map((u) => u._id);
            if (!userIdFilter.length) {
                return res.json({
                    success: true,
                    hours,
                    users: [],
                    pagination: { page, limit, total: 0, totalPages: 0 },
                });
            }
        }

        const matchBase = { createdAt: { $gte: since }, userId: { $exists: true, $ne: null } };
        if (userIdFilter) matchBase.userId = { $in: userIdFilter };

        const [tutorByUser, mcqByUser] = await Promise.all([
            AiTutorUsageLog.aggregate([
                { $match: matchBase },
                {
                    $group: {
                        _id: '$userId',
                        tutorCalls: { $sum: 1 },
                        tutorTokens: { $sum: { $ifNull: ['$totalTokens', 0] } },
                        lastTutorAt: { $max: '$createdAt' },
                    },
                },
            ]),
            AiMcqGenerationLog.aggregate([
                { $match: { ...matchBase, success: true } },
                {
                    $group: {
                        _id: '$userId',
                        mcqGenerations: { $sum: 1 },
                        mcqQuestions: { $sum: '$deliveredQuestions' },
                        mcqTokens: { $sum: '$estimatedTokens' },
                        mcqSilver: { $sum: '$silverCharged' },
                        lastMcqAt: { $max: '$createdAt' },
                    },
                },
            ]),
        ]);

        const merged = new Map();
        for (const row of tutorByUser) {
            merged.set(String(row._id), {
                mongoUserId: row._id,
                tutorCalls: row.tutorCalls,
                tutorTokens: Math.round(row.tutorTokens || 0),
                lastTutorAt: row.lastTutorAt,
                mcqGenerations: 0,
                mcqQuestions: 0,
                mcqTokens: 0,
                mcqSilver: 0,
                lastMcqAt: null,
            });
        }
        for (const row of mcqByUser) {
            const key = String(row._id);
            const existing = merged.get(key) || {
                mongoUserId: row._id,
                tutorCalls: 0,
                tutorTokens: 0,
                lastTutorAt: null,
            };
            merged.set(key, {
                ...existing,
                mcqGenerations: row.mcqGenerations,
                mcqQuestions: row.mcqQuestions,
                mcqTokens: row.mcqTokens || 0,
                mcqSilver: row.mcqSilver || 0,
                lastMcqAt: row.lastMcqAt,
            });
        }

        let rows = [...merged.values()].map((r) => ({
            ...r,
            totalTokens: (r.tutorTokens || 0) + (r.mcqTokens || 0),
            totalActions: (r.tutorCalls || 0) + (r.mcqGenerations || 0),
            lastActivityAt: [r.lastTutorAt, r.lastMcqAt]
                .filter(Boolean)
                .sort((a, b) => new Date(b) - new Date(a))[0] || null,
        }));

        rows.sort(
            (a, b) =>
                (b.totalTokens - a.totalTokens) ||
                (b.totalActions - a.totalActions) ||
                (new Date(b.lastActivityAt || 0) - new Date(a.lastActivityAt || 0)),
        );

        const total = rows.length;
        const skip = (page - 1) * limit;
        const pageRows = rows.slice(skip, skip + limit);

        const userIds = pageRows.map((r) => r.mongoUserId);
        const userDocs = await User.find({ _id: { $in: userIds } })
            .select('name email userId photoUrl preferredLanguage')
            .lean();
        const userMap = Object.fromEntries(userDocs.map((u) => [String(u._id), u]));

        const users = pageRows.map((r) => {
            const u = userMap[String(r.mongoUserId)] || {};
            return {
                ...r,
                name: u.name || null,
                email: u.email || null,
                publicUserId: u.userId || null,
                photoUrl: u.photoUrl || null,
                preferredLanguage: u.preferredLanguage || null,
            };
        });

        return res.json({
            success: true,
            hours,
            users,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
}

/**
 * GET /admin/ai-activity/users/:id — single user AI timeline
 */
export async function getAiActivityUserDetail(req, res) {
    try {
        const hours = hoursParam(req);
        const since = new Date(Date.now() - hours * 60 * 60 * 1000);
        const filter = resolveUserFilter(req.params.id);
        if (!filter) {
            return res.status(400).json({ success: false, message: 'Invalid user id.' });
        }

        const user = await User.findOne(filter)
            .select('name email userId photoUrl preferredLanguage wallet silver gold')
            .lean();
        if (!user) {
            return res.status(404).json({ success: false, message: 'User not found.' });
        }

        const uid = user._id;

        const [tutorTotals, mcqTotals, recentTutor, recentMcq] = await Promise.all([
            AiTutorUsageLog.aggregate([
                { $match: { userId: uid, createdAt: { $gte: since } } },
                {
                    $group: {
                        _id: null,
                        calls: { $sum: 1 },
                        totalTokens: { $sum: { $ifNull: ['$totalTokens', 0] } },
                    },
                },
            ]),
            AiMcqGenerationLog.aggregate([
                { $match: { userId: uid, createdAt: { $gte: since }, success: true } },
                {
                    $group: {
                        _id: null,
                        generations: { $sum: 1 },
                        deliveredQuestions: { $sum: '$deliveredQuestions' },
                        estimatedTokens: { $sum: '$estimatedTokens' },
                        silverCharged: { $sum: '$silverCharged' },
                    },
                },
            ]),
            AiTutorUsageLog.find({ userId: uid, createdAt: { $gte: since } })
                .sort({ createdAt: -1 })
                .limit(40)
                .select('provider model totalTokens estimated latencyMs keySlot createdAt')
                .lean(),
            AiMcqGenerationLog.find({ userId: uid, createdAt: { $gte: since } })
                .sort({ createdAt: -1 })
                .limit(40)
                .select(
                    'targetExam subject outputLanguage requestedQuestions deliveredQuestions silverCharged estimatedTokens partial success pipeline createdAt',
                )
                .lean(),
        ]);

        const tt = tutorTotals[0] || {};
        const mt = mcqTotals[0] || {};

        return res.json({
            success: true,
            hours,
            user: {
                mongoUserId: uid,
                publicUserId: user.userId,
                name: user.name,
                email: user.email,
                photoUrl: user.photoUrl,
                preferredLanguage: user.preferredLanguage,
                silver: user.silver ?? user.wallet?.silver ?? 0,
                gold: user.gold ?? user.wallet?.gold ?? 0,
            },
            totals: {
                tutorCalls: tt.calls || 0,
                tutorTokens: Math.round(tt.totalTokens || 0),
                mcqGenerations: mt.generations || 0,
                mcqQuestions: mt.deliveredQuestions || 0,
                mcqTokens: mt.estimatedTokens || 0,
                mcqSilver: mt.silverCharged || 0,
                combinedTokens: Math.round((tt.totalTokens || 0) + (mt.estimatedTokens || 0)),
            },
            recentTutor,
            recentMcq,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
}
