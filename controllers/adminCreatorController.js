import crypto from 'crypto';
import mongoose from 'mongoose';
import Creator, { CreatorMembership } from '../models/Creator.js';
import CreatorExam from '../models/CreatorExam.js';
import CreatorExamResult from '../models/CreatorExamResult.js';
import CreatorAnnouncement from '../models/CreatorAnnouncement.js';
import CreatorReport from '../models/CreatorReport.js';
import CreatorPlatformConfig, { DEFAULT_CREATOR_LIMITS } from '../models/CreatorPlatformConfig.js';
import { CreatorEarningLedger } from '../models/CreatorCommerce.js';
import {
    evaluateAndReleaseSettledEarnings,
    notifyTeacherActivity,
} from '../services/creatorMilestoneService.js';
import sendEmail from '../utils/sendEmail.js';
import {
    buildCreatorQuotaSnapshot,
    getCreatorPlatformConfig,
    invalidateCreatorPlatformConfigCache,
} from '../services/creatorPlatformService.js';

const CREATOR_PORTAL_URL = (process.env.CREATOR_PORTAL_URL || 'https://aipc-creator.aipcportal.in').replace(/\/+$/, '');

function sanitizeCreator(c) {
    if (!c) return null;
    const obj = typeof c.toObject === 'function' ? c.toObject() : { ...c };
    delete obj.password;
    delete obj.resetPasswordTokenHash;
    delete obj.resetPasswordExpiresAt;
    return obj;
}

// ======================================================================================
// 📊 ADMIN OVERVIEW & ENGAGEMENT ANALYTICS
// ======================================================================================

export async function getAdminCreatorsOverview(req, res) {
    try {
        const config = await getCreatorPlatformConfig();
        const since7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

        const [
            statusCounts,
            orgTypeCounts,
            totalExams,
            liveExams,
            totalStudents,
            totalAttempts,
            totalAnnouncements,
            reportCounts,
            usageAgg,
            recentAttemptsDaily,
            topCreators,
        ] = await Promise.all([
            Creator.aggregate([{ $group: { _id: { $ifNull: ['$approvalStatus', 'approved'] }, count: { $sum: 1 } } }]),
            Creator.aggregate([{ $group: { _id: { $ifNull: ['$orgType', 'coaching'] }, count: { $sum: 1 } } }]),
            CreatorExam.countDocuments(),
            CreatorExam.countDocuments({ status: 'LIVE' }),
            CreatorMembership.countDocuments(),
            CreatorExamResult.countDocuments(),
            CreatorAnnouncement.countDocuments(),
            CreatorReport.aggregate([{ $group: { _id: '$workflowStatus', count: { $sum: 1 } } }]),
            Creator.aggregate([
                {
                    $group: {
                        _id: null,
                        totalPushSent: { $sum: { $ifNull: ['$usage.totalPushSent', 0] } },
                        totalAiQuestions: { $sum: { $ifNull: ['$usage.totalAiQuestions', 0] } },
                        verifiedCreators: { $sum: { $cond: ['$isVerified', 1, 0] } },
                    },
                },
            ]),
            CreatorExamResult.aggregate([
                { $match: { submittedAt: { $gte: since7d } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$submittedAt', timezone: 'Asia/Kolkata' } },
                        attempts: { $sum: 1 },
                        avgPercentage: { $avg: '$percentage' },
                    },
                },
                { $sort: { _id: 1 } },
            ]),
            Creator.find()
                .select('name channelName creatorCode orgType approvalStatus isVerified stats usage lastActiveAt')
                .sort({ 'stats.totalAttempts': -1, 'stats.totalStudents': -1 })
                .limit(8)
                .lean(),
        ]);

        const statusMap = Object.fromEntries(statusCounts.map((s) => [s._id, s.count]));
        const reportMap = Object.fromEntries(reportCounts.map((r) => [r._id, r.count]));
        const totalCreators = statusCounts.reduce((s, x) => s + x.count, 0);
        const uAgg = usageAgg[0] || { totalPushSent: 0, totalAiQuestions: 0, verifiedCreators: 0 };

        return res.json({
            success: true,
            kpis: {
                totalCreators,
                pendingCreators: statusMap.pending || 0,
                approvedCreators: statusMap.approved || 0,
                holdCreators: statusMap.hold || 0,
                blockedCreators: statusMap.blocked || 0,
                verifiedCreators: uAgg.verifiedCreators || 0,
                totalStudents,
                totalExams,
                liveExams,
                totalAttempts,
                totalAnnouncements,
                totalPushSent: uAgg.totalPushSent || 0,
                totalAiQuestions: uAgg.totalAiQuestions || 0,
                openReports: reportMap.open || 0,
                awaitingAdminFinal: reportMap.awaiting_admin_final || 0,
                finalizedReports: reportMap.finalized || 0,
            },
            orgTypeBreakdown: orgTypeCounts.map((x) => ({ orgType: x._id, count: x.count })),
            dailyAttempts: recentAttemptsDaily.map((d) => ({
                date: d._id,
                attempts: d.attempts,
                avgPercentage: Math.round((d.avgPercentage || 0) * 10) / 10,
            })),
            topCreators,
            config,
        });
    } catch (err) {
        console.error('❌ [ADMIN CREATORS OVERVIEW] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load creator overview.' });
    }
}

// ======================================================================================
// 🏫 LIST & INSPECT CREATORS / COACHING CENTERS / SCHOOLS / YOUTUBERS
// ======================================================================================

export async function listAdminCreators(req, res) {
    try {
        const config = await getCreatorPlatformConfig();
        const search = String(req.query?.search || '').trim();
        const status = String(req.query?.status || '').trim();
        const orgType = String(req.query?.orgType || '').trim();
        const page = Math.max(1, Number(req.query?.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(req.query?.limit) || 30));

        const filter = {};
        if (['pending', 'approved', 'hold', 'blocked'].includes(status)) {
            filter.approvalStatus = status;
        }
        if (['coaching', 'school', 'college', 'youtuber', 'educator'].includes(orgType)) {
            filter.orgType = orgType;
        }
        if (search) {
            const safe = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(safe, 'i');
            filter.$or = [
                { name: rx },
                { channelName: rx },
                { email: rx },
                { creatorCode: rx },
                { phone: rx },
            ];
        }

        const [creators, total] = await Promise.all([
            Creator.find(filter)
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
            Creator.countDocuments(filter),
        ]);

        const ids = creators.map((c) => c._id);
        const [examAgg, memberAgg, attemptAgg, openReportAgg, annAgg] = ids.length
            ? await Promise.all([
                  CreatorExam.aggregate([
                      { $match: { creatorId: { $in: ids } } },
                      {
                          $group: {
                              _id: '$creatorId',
                              totalExams: { $sum: 1 },
                              liveExams: { $sum: { $cond: [{ $eq: ['$status', 'LIVE'] }, 1, 0] } },
                              totalQuestions: { $sum: { $ifNull: ['$totalQuestions', 0] } },
                          },
                      },
                  ]),
                  CreatorMembership.aggregate([
                      { $match: { creatorId: { $in: ids } } },
                      { $group: { _id: '$creatorId', students: { $sum: 1 } } },
                  ]),
                  CreatorExamResult.aggregate([
                      { $match: { creatorId: { $in: ids } } },
                      {
                          $group: {
                              _id: '$creatorId',
                              attempts: { $sum: 1 },
                              avgPercentage: { $avg: '$percentage' },
                          },
                      },
                  ]),
                  CreatorReport.aggregate([
                      { $match: { creatorId: { $in: ids }, workflowStatus: { $ne: 'finalized' } } },
                      { $group: { _id: '$creatorId', openReports: { $sum: 1 } } },
                  ]),
                  CreatorAnnouncement.aggregate([
                      { $match: { creatorId: { $in: ids } } },
                      { $group: { _id: '$creatorId', announcements: { $sum: 1 } } },
                  ]),
              ])
            : [[], [], [], [], []];

        const mapBy = (arr) => new Map(arr.map((x) => [String(x._id), x]));
        const exM = mapBy(examAgg);
        const memM = mapBy(memberAgg);
        const attM = mapBy(attemptAgg);
        const repM = mapBy(openReportAgg);
        const annM = mapBy(annAgg);

        const enriched = creators.map((c) => {
            const k = String(c._id);
            const ex = exM.get(k);
            const mem = memM.get(k);
            const att = attM.get(k);
            const rep = repM.get(k);
            const ann = annM.get(k);
            return {
                ...sanitizeCreator(c),
                liveStats: {
                    totalExams: ex?.totalExams || 0,
                    liveExams: ex?.liveExams || 0,
                    totalQuestions: ex?.totalQuestions || 0,
                    students: mem?.students || 0,
                    attempts: att?.attempts || 0,
                    avgPercentage: Math.round((att?.avgPercentage || 0) * 10) / 10,
                    openReports: rep?.openReports || 0,
                    announcements: ann?.announcements || 0,
                },
                quotas: buildCreatorQuotaSnapshot(c, config),
            };
        });

        return res.json({
            success: true,
            creators: enriched,
            pagination: { total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) },
        });
    } catch (err) {
        console.error('❌ [ADMIN CREATORS LIST] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load creators.' });
    }
}

export async function getAdminCreatorDetail(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, message: 'Invalid creator ID.' });
        }
        const config = await getCreatorPlatformConfig();
        const creator = await Creator.findById(req.params.id).lean();
        if (!creator) {
            return res.status(404).json({ success: false, message: 'Creator not found.' });
        }

        const [exams, announcements, reports, studentCount, attemptCount] = await Promise.all([
            CreatorExam.find({ creatorId: creator._id })
                .select('-questions')
                .sort({ createdAt: -1 })
                .limit(25)
                .lean(),
            CreatorAnnouncement.find({ creatorId: creator._id })
                .sort({ createdAt: -1 })
                .limit(20)
                .lean(),
            CreatorReport.find({ creatorId: creator._id })
                .sort({ createdAt: -1 })
                .limit(25)
                .lean(),
            CreatorMembership.countDocuments({ creatorId: creator._id }),
            CreatorExamResult.countDocuments({ creatorId: creator._id }),
        ]);

        return res.json({
            success: true,
            creator: sanitizeCreator(creator),
            quotas: buildCreatorQuotaSnapshot(creator, config),
            engagement: { studentCount, attemptCount, examsCount: exams.length },
            exams,
            announcements,
            reports,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load creator detail.' });
    }
}

// ======================================================================================
// 🛡️ APPROVAL / HOLD / BLOCK / VERIFY
// ======================================================================================

export async function updateAdminCreatorStatus(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, message: 'Invalid creator ID.' });
        }
        const { approvalStatus, statusReason, isVerified } = req.body || {};
        const updates = {};

        if (approvalStatus !== undefined) {
            if (!['pending', 'approved', 'hold', 'blocked'].includes(approvalStatus)) {
                return res.status(400).json({ success: false, message: 'Invalid approvalStatus.' });
            }
            updates.approvalStatus = approvalStatus;
            updates.isActive = approvalStatus !== 'blocked';
            if (approvalStatus === 'approved') {
                updates.approvedAt = new Date();
                updates.approvedBy = req.user?.email || req.user?.name || 'Admin';
            }
        }
        if (statusReason !== undefined) {
            updates.statusReason = String(statusReason || '').trim().slice(0, 500);
        }
        if (typeof isVerified === 'boolean') {
            updates.isVerified = isVerified;
        }

        const updated = await Creator.findByIdAndUpdate(
            req.params.id,
            { $set: updates },
            { new: true }
        ).lean();

        if (!updated) {
            return res.status(404).json({ success: false, message: 'Creator not found.' });
        }

        // If blocked or held, optionally pause LIVE exams only when explicitly requested
        if (req.body?.pauseLiveExams && ['hold', 'blocked'].includes(approvalStatus)) {
            await CreatorExam.updateMany(
                { creatorId: updated._id, status: 'LIVE' },
                { $set: { status: 'DRAFT', isLive: false } }
            );
        }

        return res.json({
            success: true,
            message: `Creator status updated (${updated.approvalStatus}).`,
            creator: sanitizeCreator(updated),
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Failed to update status.' });
    }
}

// ======================================================================================
// 📏 PER-CREATOR LIMITATIONS & FEATURE TOGGLES
// ======================================================================================

export async function updateAdminCreatorLimits(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, message: 'Invalid creator ID.' });
        }

        const rawLimits = req.body?.limits || req.body || {};
        const numFields = [
            'maxExams',
            'maxLiveExams',
            'maxQuestionsPerExam',
            'maxStudents',
            'dailyPushLimit',
            'monthlyPushLimit',
            'dailyAiQuestionLimit',
            'monthlyAiQuestionLimit',
            'maxAiQuestionsPerRequest',
            'dailyAiRequestLimit',
        ];
        const boolFields = ['canSendPush', 'canUseAiGenerator', 'canGoLive'];
        const setObj = {};

        for (const f of numFields) {
            if (Object.prototype.hasOwnProperty.call(rawLimits, f)) {
                const v = rawLimits[f];
                setObj[`limits.${f}`] = v === null || v === '' ? null : Math.max(0, Math.floor(Number(v) || 0));
            }
        }
        for (const f of boolFields) {
            if (Object.prototype.hasOwnProperty.call(rawLimits, f)) {
                const v = rawLimits[f];
                setObj[`limits.${f}`] = v === null || v === '' ? null : Boolean(v);
            }
        }

        const updated = await Creator.findByIdAndUpdate(
            req.params.id,
            { $set: setObj },
            { new: true }
        ).lean();

        if (!updated) {
            return res.status(404).json({ success: false, message: 'Creator not found.' });
        }

        const config = await getCreatorPlatformConfig();
        return res.json({
            success: true,
            message: 'Creator limits updated.',
            creator: sanitizeCreator(updated),
            quotas: buildCreatorQuotaSnapshot(updated, config),
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to update limits.' });
    }
}

// ======================================================================================
// 🔑 ADMIN PASSWORD RESET FOR CREATOR
// ======================================================================================

export async function resetAdminCreatorPassword(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ success: false, message: 'Invalid creator ID.' });
        }
        const creator = await Creator.findById(req.params.id);
        if (!creator) {
            return res.status(404).json({ success: false, message: 'Creator not found.' });
        }

        if (req.body?.sendEmailLink) {
            const rawToken = crypto.randomBytes(24).toString('hex');
            const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
            creator.resetPasswordTokenHash = tokenHash;
            creator.resetPasswordExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
            await creator.save({ validateBeforeSave: false });

            const resetLink = `${CREATOR_PORTAL_URL}/login?resetToken=${encodeURIComponent(rawToken)}&email=${encodeURIComponent(creator.email)}`;
            await sendEmail({
                email: creator.email,
                subject: `Admin Password Reset — ${creator.channelName || 'AIPC Creator Studio'}`,
                message: `An AIPC Admin triggered a password reset for your Creator Studio.\nReset link (valid 60 min): ${resetLink}`,
            });
            return res.json({ success: true, message: `Password reset email sent to ${creator.email}.` });
        }

        const customPw = String(req.body?.newPassword || '').trim();
        const generated = !customPw;
        const tempPassword = customPw || `AIPC@${crypto.randomBytes(4).toString('hex')}`;
        if (tempPassword.length < 6) {
            return res.status(400).json({ success: false, message: 'Password must be at least 6 characters.' });
        }

        creator.password = tempPassword;
        creator.authSource = 'local';
        creator.resetPasswordTokenHash = '';
        creator.resetPasswordExpiresAt = null;
        await creator.save();

        return res.json({
            success: true,
            message: generated
                ? 'Temporary password generated. Share it securely with the creator.'
                : 'Creator password updated successfully.',
            ...(generated ? { tempPassword } : {}),
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Failed to reset password.' });
    }
}

// ======================================================================================
// 🚨 DUAL-ADMIN STUDENT REPORT QUEUE — STEP 2: PLATFORM ADMIN FINAL DECISION
// ======================================================================================

export async function listAdminCreatorReports(req, res) {
    try {
        const filter = {};
        const status = String(req.query?.status || '').trim();
        if (['open', 'awaiting_admin_final', 'finalized'].includes(status)) {
            filter.workflowStatus = status;
        }
        const search = String(req.query?.search || '').trim();
        if (search) {
            const safe = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(safe, 'i');
            filter.$or = [
                { creatorChannelName: rx },
                { creatorCode: rx },
                { studentName: rx },
                { examTitle: rx },
                { description: rx },
            ];
        }

        const reports = await CreatorReport.find(filter)
            .sort({ createdAt: -1 })
            .limit(150)
            .lean();

        return res.json({ success: true, reports });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load creator reports.' });
    }
}

export async function finalizeAdminCreatorReport(req, res) {
    try {
        const report = await CreatorReport.findById(req.params.reportId);
        if (!report) {
            return res.status(404).json({ success: false, message: 'Report not found.' });
        }

        const adminStatus = ['approved_fix', 'action_taken', 'dismissed'].includes(req.body?.adminStatus)
            ? req.body.adminStatus
            : 'approved_fix';
        const adminFinalAction = [
            'none',
            'warning',
            'hold_creator',
            'block_creator',
            'end_exam',
            'release_escrow_hold',
        ].includes(req.body?.adminFinalAction)
            ? req.body.adminFinalAction
            : 'none';
        const adminNote = String(req.body?.adminNote || '').trim().slice(0, 1500);

        report.adminStatus = adminStatus;
        report.adminFinalAction = adminFinalAction;
        report.adminNote = adminNote;
        report.adminReviewedAt = new Date();
        report.adminReviewedBy = req.user?.email || req.user?.name || 'Platform Admin';
        report.workflowStatus = 'finalized';
        report.finalizedAt = new Date();
        await report.save();

        // Execute optional enforcement action atomically
        if (adminFinalAction === 'hold_creator') {
            await Creator.updateOne(
                { _id: report.creatorId },
                {
                    $set: {
                        approvalStatus: 'hold',
                        statusReason: adminNote || `Held due to student report #${String(report._id).slice(-6)}`,
                    },
                }
            );
        } else if (adminFinalAction === 'block_creator') {
            await Creator.updateOne(
                { _id: report.creatorId },
                {
                    $set: {
                        approvalStatus: 'blocked',
                        isActive: false,
                        statusReason: adminNote || `Blocked due to student report #${String(report._id).slice(-6)}`,
                    },
                }
            );
        } else if (adminFinalAction === 'end_exam' && report.examId) {
            await CreatorExam.updateOne(
                { _id: report.examId },
                { $set: { status: 'ENDED', isLive: false } }
            );
        } else if (adminFinalAction === 'release_escrow_hold' && (report.fraudFlags?.heldLedgerIds || []).length > 0) {
            await CreatorEarningLedger.updateMany(
                { _id: { $in: report.fraudFlags.heldLedgerIds }, adminVerifyStatus: 'held' },
                {
                    $set: {
                        adminVerifyStatus: 'verified',
                        verifiedBy: String(req.user?.email || 'Admin'),
                        verifiedAt: new Date(),
                        adminNote: adminNote || 'Escrow hold released after report review.',
                    },
                }
            );
            report.fraudFlags.escrowFreezeApplied = false;
            await report.save();
            await evaluateAndReleaseSettledEarnings({
                creatorId: report.creatorId,
                skipCooldown: true,
            }).catch(() => {});
        }

        void notifyTeacherActivity({
            creatorId: report.creatorId,
            type: 'report',
            title: `Admin Ruling on Report (${adminStatus.replace(/_/g, ' ')})`,
            message: adminNote || `Platform Admin finalized report #${String(report._id).slice(-6)} with action: ${adminFinalAction}.`,
        });

        return res.json({
            success: true,
            message: 'Final decision recorded and report closed.',
            report,
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: err?.message || 'Failed to finalize report.' });
    }
}

// ======================================================================================
// ⚙️ GLOBAL CREATOR PLATFORM CONFIG (DEFAULT LIMITS & APPROVAL GATE)
// ======================================================================================

export async function getAdminCreatorConfig(req, res) {
    try {
        const config = await getCreatorPlatformConfig(true);
        return res.json({ success: true, config });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load creator config.' });
    }
}

export async function putAdminCreatorConfig(req, res) {
    try {
        const body = req.body || {};
        const updates = { updatedBy: req.user?.email || req.user?.name || 'Admin' };

        if (typeof body.requireApprovalForNew === 'boolean') {
            updates.requireApprovalForNew = body.requireApprovalForNew;
        }
        if (typeof body.maintenanceMode === 'boolean') {
            updates.maintenanceMode = body.maintenanceMode;
        }
        if (body.globalNotice !== undefined) {
            updates.globalNotice = String(body.globalNotice || '').trim().slice(0, 1000);
        }
        if (body.defaultLimits && typeof body.defaultLimits === 'object') {
            const numFields = [
                'maxExams',
                'maxLiveExams',
                'maxQuestionsPerExam',
                'maxStudents',
                'dailyPushLimit',
                'monthlyPushLimit',
                'dailyAiQuestionLimit',
                'monthlyAiQuestionLimit',
                'maxAiQuestionsPerRequest',
                'dailyAiRequestLimit',
            ];
            for (const f of numFields) {
                if (body.defaultLimits[f] !== undefined) {
                    updates[`defaultLimits.${f}`] = Math.max(
                        0,
                        Math.floor(Number(body.defaultLimits[f]) || 0)
                    );
                }
            }
            for (const f of ['canSendPush', 'canUseAiGenerator', 'canGoLive']) {
                if (body.defaultLimits[f] !== undefined) {
                    updates[`defaultLimits.${f}`] = Boolean(body.defaultLimits[f]);
                }
            }
        }

        const updated = await CreatorPlatformConfig.findOneAndUpdate(
            { key: 'default' },
            { $set: updates, $setOnInsert: { key: 'default' } },
            { new: true, upsert: true, lean: true }
        );
        invalidateCreatorPlatformConfigCache();
        return res.json({
            success: true,
            message: 'Creator platform settings saved.',
            config: { ...updated, defaultLimits: { ...DEFAULT_CREATOR_LIMITS, ...(updated.defaultLimits || {}) } },
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to save creator settings.' });
    }
}
