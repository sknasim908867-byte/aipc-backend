/**
 * GET /admin/ai-mcq/summary?hours=24
 * GET /admin/ai-mcq/users?hours=168&page=1&limit=50
 */
import AiMcqGenerationLog from '../models/AiMcqGenerationLog.js';

const MAX_HOURS = 4320;

function hoursParam(req) {
  const h = parseInt(String(req.query.hours || '24'), 10);
  return !isNaN(h) && h > 0 && h <= MAX_HOURS ? h : 24;
}

export async function getAiMcqUsageSummary(req, res) {
  try {
    const hours = hoursParam(req);
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);

    const [totals, byLanguage, byUser, recent, timeline] = await Promise.all([
      AiMcqGenerationLog.aggregate([
        { $match: { createdAt: { $gte: since }, success: true } },
        {
          $group: {
            _id: null,
            generations: { $sum: 1 },
            requestedQuestions: { $sum: '$requestedQuestions' },
            deliveredQuestions: { $sum: '$deliveredQuestions' },
            silverCharged: { $sum: '$silverCharged' },
            estimatedTokens: { $sum: '$estimatedTokens' },
            partialCount: { $sum: { $cond: ['$partial', 1, 0] } },
          },
        },
      ]),
      AiMcqGenerationLog.aggregate([
        { $match: { createdAt: { $gte: since }, success: true } },
        {
          $group: {
            _id: '$outputLanguage',
            generations: { $sum: 1 },
            deliveredQuestions: { $sum: '$deliveredQuestions' },
            estimatedTokens: { $sum: '$estimatedTokens' },
          },
        },
        { $sort: { generations: -1 } },
        { $limit: 20 },
      ]),
      AiMcqGenerationLog.aggregate([
        { $match: { createdAt: { $gte: since }, success: true, userId: { $exists: true, $ne: null } } },
        {
          $group: {
            _id: '$userId',
            generations: { $sum: 1 },
            requestedQuestions: { $sum: '$requestedQuestions' },
            deliveredQuestions: { $sum: '$deliveredQuestions' },
            silverCharged: { $sum: '$silverCharged' },
            estimatedTokens: { $sum: '$estimatedTokens' },
            partialCount: { $sum: { $cond: ['$partial', 1, 0] } },
            lastAt: { $max: '$createdAt' },
            languages: { $addToSet: '$outputLanguage' },
          },
        },
        { $sort: { deliveredQuestions: -1, generations: -1 } },
        { $limit: 50 },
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
            preferredLanguage: '$_u.preferredLanguage',
            generations: 1,
            requestedQuestions: 1,
            deliveredQuestions: 1,
            silverCharged: 1,
            estimatedTokens: 1,
            partialCount: 1,
            lastAt: 1,
            languages: 1,
          },
        },
      ]),
      AiMcqGenerationLog.find({ createdAt: { $gte: since } })
        .sort({ createdAt: -1 })
        .limit(80)
        .select('userId targetExam subject outputLanguage requestedQuestions deliveredQuestions silverCharged estimatedTokens partial success createdAt pipeline')
        .populate('userId', 'name email userId preferredLanguage')
        .lean(),
      AiMcqGenerationLog.aggregate([
        { $match: { createdAt: { $gte: since }, success: true } },
        {
          $group: {
            _id: {
              y: { $year: '$createdAt' },
              m: { $month: '$createdAt' },
              d: { $dayOfMonth: '$createdAt' },
              h: { $hour: '$createdAt' },
            },
            generations: { $sum: 1 },
            deliveredQuestions: { $sum: '$deliveredQuestions' },
            estimatedTokens: { $sum: '$estimatedTokens' },
          },
        },
        { $sort: { '_id.y': 1, '_id.m': 1, '_id.d': 1, '_id.h': 1 } },
        { $limit: 168 },
      ]),
    ]);

    const t = totals[0] || {};

    return res.json({
      success: true,
      hours,
      totals: {
        generations: t.generations || 0,
        requestedQuestions: t.requestedQuestions || 0,
        deliveredQuestions: t.deliveredQuestions || 0,
        silverCharged: t.silverCharged || 0,
        estimatedTokens: t.estimatedTokens || 0,
        partialCount: t.partialCount || 0,
      },
      byLanguage: byLanguage.map((r) => ({
        language: r._id || 'Unknown',
        generations: r.generations,
        deliveredQuestions: r.deliveredQuestions,
        estimatedTokens: r.estimatedTokens,
      })),
      byUser,
      recent,
      timeline: timeline.map((row) => ({
        at: new Date(Date.UTC(row._id.y, row._id.m - 1, row._id.d, row._id.h)).toISOString(),
        generations: row.generations,
        deliveredQuestions: row.deliveredQuestions,
        estimatedTokens: row.estimatedTokens,
      })),
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
  }
}
