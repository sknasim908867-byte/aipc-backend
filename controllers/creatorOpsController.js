import mongoose from 'mongoose';
import Creator, { CreatorMembership } from '../models/Creator.js';
import CreatorExam from '../models/CreatorExam.js';
import CreatorExamResult from '../models/CreatorExamResult.js';
import CreatorAnnouncement from '../models/CreatorAnnouncement.js';
import CreatorReport from '../models/CreatorReport.js';
import CreatorMessage from '../models/CreatorMessage.js';
import CreatorEvent from '../models/CreatorEvent.js';
import CreatorAutomation, { CreatorAutomationLog } from '../models/CreatorAutomation.js';
import TeacherPlaylist from '../models/TeacherPlaylist.js';
import CreatorClass from '../models/CreatorClass.js';
import CreatorMaterial from '../models/CreatorMaterial.js';
import { CreatorEarningLedger, CreatorEnrollment } from '../models/CreatorCommerce.js';
import User from '../models/userModel.js';
import {
    assertCreatorCanPublish,
    buildCreatorQuotaSnapshot,
    consumePushQuota,
    getCreatorPlatformConfig,
    sendBrandedCreatorBroadcast,
    sendPersonalCreatorMessage,
} from '../services/creatorPlatformService.js';
import {
    getOrCreateCreatorAutomation,
    getCreatorAutomationSegments,
    runCreatorAutomationTick,
    triggerExamAutomationAction,
} from '../services/creatorAutomationService.js';

// ======================================================================================
// 📈 FULL COACHING TRACKER & ANALYTICS
// ======================================================================================

export async function getCreatorTracker(req, res) {
    try {
        const creatorId = req.creator._id;
        const oid = new mongoose.Types.ObjectId(creatorId);
        const now = Date.now();
        const since7d = new Date(now - 7 * 24 * 60 * 60 * 1000);
        const since14d = new Date(now - 14 * 24 * 60 * 60 * 1000);
        const since30d = new Date(now - 30 * 24 * 60 * 60 * 1000);

        const [
            members,
            studentAgg,
            dailyAttempts,
            dailyJoins,
            examTracker,
            announcements,
            events,
            automation,
            autoLogs,
            dmCount,
            unreadFromStudents,
            openReports,
            enrollments,
            ledgerPaidAgg,
            playlistsCount,
            paidPlaylistsCount,
            classesCount,
            paidClassesCount,
            materialsCount,
            paidMaterialsCount,
        ] = await Promise.all([
            CreatorMembership.find({ creatorId })
                .populate('studentId', 'name email photoUrl phone')
                .sort({ joinedAt: -1 })
                .limit(500)
                .lean(),
            CreatorExamResult.aggregate([
                { $match: { creatorId: oid } },
                {
                    $group: {
                        _id: '$studentId',
                        attempts: { $sum: 1 },
                        avgPercentage: { $avg: '$percentage' },
                        bestPercentage: { $max: '$percentage' },
                        avgAccuracy: { $avg: '$accuracy' },
                        passedCount: { $sum: { $cond: ['$passed', 1, 0] } },
                        lastAttemptAt: { $max: '$submittedAt' },
                        studentName: { $last: '$studentName' },
                        studentEmail: { $last: '$studentEmail' },
                    },
                },
            ]),
            CreatorExamResult.aggregate([
                { $match: { creatorId: oid, submittedAt: { $gte: since14d } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$submittedAt', timezone: 'Asia/Kolkata' } },
                        attempts: { $sum: 1 },
                        avgPct: { $avg: '$percentage' },
                    },
                },
                { $sort: { _id: 1 } },
            ]),
            CreatorMembership.aggregate([
                { $match: { creatorId: oid, joinedAt: { $gte: since14d } } },
                {
                    $group: {
                        _id: { $dateToString: { format: '%Y-%m-%d', date: '$joinedAt', timezone: 'Asia/Kolkata' } },
                        joins: { $sum: 1 },
                    },
                },
                { $sort: { _id: 1 } },
            ]),
            CreatorExam.find({ creatorId })
                .select('title subject status totalQuestions durationMinutes scheduledAt endsAt isPaid priceInr stats')
                .sort({ createdAt: -1 })
                .limit(30)
                .lean(),
            CreatorAnnouncement.find({ creatorId })
                .sort({ createdAt: -1 })
                .limit(30)
                .lean(),
            CreatorEvent.find({ creatorId })
                .sort({ startAt: -1 })
                .limit(20)
                .lean(),
            getOrCreateCreatorAutomation(req.creator),
            CreatorAutomationLog.find({ creatorId })
                .sort({ ranAt: -1 })
                .limit(20)
                .lean(),
            CreatorMessage.countDocuments({ creatorId }),
            CreatorMessage.countDocuments({ creatorId, senderRole: 'student', readByCreatorAt: null }),
            CreatorReport.countDocuments({ creatorId, workflowStatus: { $ne: 'finalized' } }),
            CreatorEnrollment.find({ creatorId }).select('userId itemType itemId itemTitle priceInr').lean(),
            CreatorEarningLedger.aggregate([
                { $match: { creatorId: oid } },
                {
                    $group: {
                        _id: '$studentId',
                        ordersCount: { $sum: 1 },
                        spentPaise: { $sum: '$grossAmountPaise' },
                        items: { $addToSet: '$itemTitle' },
                    },
                },
            ]),
            TeacherPlaylist.countDocuments({ creatorId, status: { $ne: 'archived' } }),
            TeacherPlaylist.countDocuments({ creatorId, isFree: false, status: { $ne: 'archived' } }),
            CreatorClass.countDocuments({ creatorId, status: { $ne: 'archived' } }),
            CreatorClass.countDocuments({ creatorId, isFree: false, status: { $ne: 'archived' } }),
            CreatorMaterial.countDocuments({ creatorId, status: { $ne: 'archived' } }),
            CreatorMaterial.countDocuments({ creatorId, isFree: false, status: { $ne: 'archived' } }),
        ]);

        const stMap = new Map(studentAgg.map((s) => [String(s._id), s]));
        const paidLedgerMap = new Map(ledgerPaidAgg.map((l) => [String(l._id), l]));
        const enrolledByStudent = new Map();
        for (const enr of enrollments) {
            const uid = String(enr.userId);
            if (!enrolledByStudent.has(uid)) enrolledByStudent.set(uid, []);
            enrolledByStudent.get(uid).push(enr.itemTitle || enr.itemType);
        }

        let active7d = 0;
        let active30d = 0;
        let inactiveCount = 0;
        let atRiskCount = 0;
        let paidStudentsCount = 0;
        const studentsList = members.map((m) => {
            const u = m.studentId && typeof m.studentId === 'object' ? m.studentId : null;
            const sid = u ? String(u._id) : String(m.studentId);
            const st = stMap.get(sid);
            const paidInfo = paidLedgerMap.get(sid);
            const enrTitles = enrolledByStudent.get(sid) || [];
            const isPaidBuyer = Boolean((paidInfo && paidInfo.ordersCount > 0) || enrTitles.length > 0);
            if (isPaidBuyer) paidStudentsCount += 1;
            const last = st?.lastAttemptAt ? new Date(st.lastAttemptAt) : null;
            const isActive7 = last && last >= since7d;
            const isActive30 = last && last >= since30d;
            const avgPct = Math.round((st?.avgPercentage || 0) * 10) / 10;
            if (isActive7) active7d += 1;
            if (isActive30) active30d += 1;
            if (!isActive7) inactiveCount += 1;
            const atRisk = (st?.attempts || 0) > 0 && avgPct < 45;
            if (atRisk) atRiskCount += 1;
            return {
                studentId: sid,
                name: u?.name || st?.studentName || 'Student',
                email: u?.email || st?.studentEmail || '',
                phone: u?.phone || '',
                joinedAt: m.joinedAt,
                attempts: st?.attempts || 0,
                avgPercentage: avgPct,
                bestPercentage: Math.round((st?.bestPercentage || 0) * 10) / 10,
                avgAccuracy: Math.round((st?.avgAccuracy || 0) * 10) / 10,
                lastAttemptAt: st?.lastAttemptAt || null,
                engagement: isActive7 ? 'active' : isActive30 ? 'cooling' : 'inactive',
                atRisk,
                isPaidBuyer,
                paidOrdersCount: paidInfo?.ordersCount || enrTitles.length || 0,
                totalSpentInr: Math.round((paidInfo?.spentPaise || 0) / 100),
                purchasedItems: paidInfo?.items?.length ? paidInfo.items : enrTitles,
            };
        });

        const topPerformers = [...studentsList]
            .filter((s) => s.attempts > 0)
            .sort((a, b) => b.avgPercentage - a.avgPercentage || b.attempts - a.attempts)
            .slice(0, 8);
        const atRiskStudents = [...studentsList]
            .filter((s) => s.atRisk || s.engagement === 'inactive')
            .slice(0, 12);

        // Subject accuracy across recent exam results
        const subjectAgg = await CreatorExamResult.aggregate([
            { $match: { creatorId: oid } },
            { $unwind: '$analytics.subjectBreakdown' },
            {
                $group: {
                    _id: '$analytics.subjectBreakdown.subject',
                    accuracy: { $avg: '$analytics.subjectBreakdown.accuracy' },
                    correct: { $sum: '$analytics.subjectBreakdown.correct' },
                    wrong: { $sum: '$analytics.subjectBreakdown.wrong' },
                },
            },
            { $sort: { accuracy: 1 } },
            { $limit: 10 },
        ]);

        const notificationStats = announcements.map((a) => ({
            _id: a._id,
            title: a.title,
            type: a.type,
            audience: a.audience || 'all',
            status: a.status || 'sent',
            scheduledFor: a.scheduledFor,
            recipientsCount: a.recipientsCount || 0,
            pushSentCount: a.pushSentCount || 0,
            readCount: Array.isArray(a.readByStudentIds) ? a.readByStudentIds.length : 0,
            readRate:
                a.recipientsCount > 0
                    ? Math.round((((a.readByStudentIds || []).length) / a.recipientsCount) * 100)
                    : 0,
            createdAt: a.createdAt,
        }));

        const totalRecipients = notificationStats.reduce((s, n) => s + n.recipientsCount, 0);
        const totalReads = notificationStats.reduce((s, n) => s + n.readCount, 0);
        const eventRsvpTotal = events.reduce((s, ev) => s + (ev.rsvps?.length || 0), 0);
        const eventAttendedTotal = events.reduce(
            (s, ev) => s + (ev.rsvps || []).filter((r) => r.attended).length,
            0
        );

        const totalPaidOrders = ledgerPaidAgg.reduce((acc, l) => acc + (l.ordersCount || 0), 0);
        const grossSalesInr = Math.round(ledgerPaidAgg.reduce((acc, l) => acc + (l.spentPaise || 0), 0) / 100);
        const freeOnlyStudents = Math.max(0, members.length - paidStudentsCount);
        const conversionRatePct = members.length > 0 ? Math.round((paidStudentsCount / members.length) * 1000) / 10 : 0;

        return res.json({
            success: true,
            creatorBranding: {
                channelName: req.creator.channelName || req.creator.name,
                creatorCode: req.creator.creatorCode,
                avatarUrl: req.creator.avatarUrl || '',
                brandColor: req.creator.brandColor || '#4f46e5',
                orgType: req.creator.orgType || 'coaching',
                isVerified: Boolean(req.creator.isVerified),
                whatsappNumber: req.creator.whatsappNumber || '',
                whatsappGroupUrl: req.creator.whatsappGroupUrl || '',
            },
            summary: {
                totalStudents: members.length,
                freeOnlyStudents,
                paidStudentsCount,
                conversionRatePct,
                totalPaidOrders,
                grossSalesInr,
                contentCounts: {
                    playlists: playlistsCount,
                    paidPlaylists: paidPlaylistsCount,
                    classes: classesCount,
                    paidClasses: paidClassesCount,
                    materials: materialsCount,
                    paidMaterials: paidMaterialsCount,
                    exams: examTracker.length,
                    paidExams: examTracker.filter((e) => e.isPaid).length,
                },
                active7d,
                active30d,
                inactiveCount,
                atRiskCount,
                dmCount,
                unreadFromStudents,
                openReports,
                totalBroadcasts: announcements.length,
                scheduledBroadcasts: announcements.filter((a) => a.status === 'scheduled').length,
                avgNotificationReadRate: totalRecipients > 0 ? Math.round((totalReads / totalRecipients) * 100) : 0,
                totalEvents: events.length,
                upcomingEvents: events.filter((e) => e.status === 'scheduled' && new Date(e.startAt) >= new Date()).length,
                eventRsvpTotal,
                eventAttendedTotal,
                automationRuns: automation?.stats?.totalRuns || 0,
                automationMessages: automation?.stats?.totalMessagesSent || 0,
            },
            dailyAttempts: dailyAttempts.map((d) => ({
                date: d._id,
                attempts: d.attempts,
                avgPct: Math.round((d.avgPct || 0) * 10) / 10,
            })),
            dailyJoins: dailyJoins.map((d) => ({ date: d._id, joins: d.joins })),
            subjectAccuracy: subjectAgg.map((s) => ({
                subject: s._id || 'General',
                accuracy: Math.round((s.accuracy || 0) * 10) / 10,
                correct: s.correct,
                wrong: s.wrong,
            })),
            topPerformers,
            atRiskStudents,
            students: studentsList,
            exams: examTracker,
            notificationStats,
            recentAutomationLogs: autoLogs,
        });
    } catch (err) {
        console.error('❌ [CREATOR TRACKER] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load tracker analytics.' });
    }
}

export async function getCreatorStudentProgress(req, res) {
    try {
        const creatorId = req.creator._id;
        const oid = new mongoose.Types.ObjectId(creatorId);
        const studentId = String(req.params.studentId || '').trim();
        if (!studentId) return res.status(400).json({ success: false, message: 'Invalid student ID.' });

        const [membership, results, messages, events, reports, ledgerPurchases, enrollments] = await Promise.all([
            CreatorMembership.findOne({ creatorId, studentId }).lean(),
            CreatorExamResult.find({ creatorId, studentId })
                .select('examId examTitle studentName studentEmail score totalMarks percentage accuracy passed rank totalParticipants timeTakenSeconds submittedAt analytics')
                .sort({ submittedAt: -1 })
                .limit(50)
                .lean(),
            CreatorMessage.find({ creatorId, studentId })
                .sort({ createdAt: -1 })
                .limit(30)
                .lean(),
            CreatorEvent.find({ creatorId, 'rsvps.studentId': studentId })
                .select('title eventType startAt status rsvps')
                .sort({ startAt: -1 })
                .limit(20)
                .lean(),
            CreatorReport.find({ creatorId, studentId })
                .sort({ createdAt: -1 })
                .limit(15)
                .lean(),
            CreatorEarningLedger.find({ creatorId: oid, studentId })
                .select('orderId itemType itemTitle grossAmountPaise teacherEarningPaise adminVerifyStatus dispatchedStatus createdAt')
                .sort({ createdAt: -1 })
                .limit(50)
                .lean()
                .catch(() => []),
            CreatorEnrollment.find({ creatorId: oid, userId: studentId })
                .select('itemType itemId itemTitle amountPaidPaise createdAt')
                .sort({ createdAt: -1 })
                .limit(50)
                .lean()
                .catch(() => []),
        ]);

        // IDOR Guard: only allow teacher to view PII for students linked to THIS teacher
        const hasRelationship = Boolean(
            membership || results.length || messages.length || events.length || reports.length || ledgerPurchases.length || enrollments.length
        );
        if (!hasRelationship) {
            return res.status(403).json({
                success: false,
                message: 'This student is not enrolled with your institute.',
            });
        }

        const user = mongoose.isValidObjectId(studentId)
            ? await User.findById(studentId).select('name email phone photoUrl targetExam targetExams').lean()
            : null;

        const eventHistory = events.map((ev) => {
            const mine = (ev.rsvps || []).find((r) => r.studentId === studentId);
            return {
                _id: ev._id,
                title: ev.title,
                eventType: ev.eventType,
                startAt: ev.startAt,
                rsvpStatus: mine?.status || 'going',
                attended: Boolean(mine?.attended),
            };
        });

        const purchases = ledgerPurchases.length
            ? ledgerPurchases.map((l) => ({
                  id: String(l._id),
                  orderId: l.orderId || '',
                  itemType: l.itemType || 'course',
                  itemTitle: l.itemTitle || 'Paid Item',
                  amountInr: Math.round((l.grossAmountPaise || 0) / 100),
                  status: l.dispatchedStatus || l.adminVerifyStatus || 'paid',
                  purchasedAt: l.createdAt,
              }))
            : enrollments.map((e) => ({
                  id: String(e._id),
                  orderId: '',
                  itemType: e.itemType || 'course',
                  itemTitle: e.itemTitle || 'Enrolled Item',
                  amountInr: Math.round((e.amountPaidPaise || 0) / 100),
                  status: (e.amountPaidPaise || 0) > 0 ? 'enrolled' : 'free',
                  purchasedAt: e.createdAt,
              }));

        const totalSpentInr = purchases.reduce((s, p) => s + (p.amountInr || 0), 0);
        const attempts = results.length;
        const avgPct = attempts ? Math.round((results.reduce((s, r) => s + Number(r.percentage || 0), 0) / attempts) * 10) / 10 : 0;
        const bestPct = attempts ? Math.round(Math.max(...results.map((r) => Number(r.percentage || 0))) * 10) / 10 : 0;
        const avgAcc = attempts ? Math.round((results.reduce((s, r) => s + Number(r.accuracy || 0), 0) / attempts) * 10) / 10 : 0;
        const performanceBadge =
            attempts === 0 ? 'Inactive' : avgPct >= 75 ? 'Top Performer' : avgPct >= 45 ? 'Good' : 'Needs Help';

        return res.json({
            success: true,
            student: {
                studentId,
                name: user?.name || results[0]?.studentName || 'Student',
                email: user?.email || results[0]?.studentEmail || '',
                phone: user?.phone || '',
                photoUrl: user?.photoUrl || '',
                targetExam: user?.targetExam || (Array.isArray(user?.targetExams) ? user.targetExams[0] : '') || '',
                joinedAt: membership?.joinedAt || null,
                performanceBadge,
                totalSpentInr,
                isPaidBuyer: totalSpentInr > 0 || purchases.length > 0,
            },
            summary: { attempts, avgPct, bestPct, avgAcc, totalSpentInr, ordersCount: purchases.length },
            purchases,
            results,
            messages,
            eventHistory,
            reports,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load student progress.' });
    }
}

// ======================================================================================
// 💬 PERSONAL DIRECT MESSAGES (1-TO-1 COACHING ↔ STUDENT)
// ======================================================================================

export async function listCreatorMessageThreads(req, res) {
    try {
        const creatorId = new mongoose.Types.ObjectId(req.creator._id);
        const threads = await CreatorMessage.aggregate([
            { $match: { creatorId } },
            { $sort: { createdAt: -1 } },
            {
                $group: {
                    _id: '$studentId',
                    studentName: { $first: '$studentName' },
                    studentEmail: { $first: '$studentEmail' },
                    lastMessage: { $first: '$body' },
                    lastSubject: { $first: '$subject' },
                    lastSenderRole: { $first: '$senderRole' },
                    lastAt: { $first: '$createdAt' },
                    totalMessages: { $sum: 1 },
                    unreadCount: {
                        $sum: {
                            $cond: [
                                { $and: [{ $eq: ['$senderRole', 'student'] }, { $eq: ['$readByCreatorAt', null] }] },
                                1,
                                0,
                            ],
                        },
                    },
                },
            },
            { $sort: { lastAt: -1 } },
            { $limit: 100 },
        ]);
        return res.json({ success: true, threads });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load message threads.' });
    }
}

export async function getCreatorMessageThread(req, res) {
    try {
        const creatorId = req.creator._id;
        const studentId = String(req.params.studentId || '').trim();
        const messages = await CreatorMessage.find({ creatorId, studentId })
            .sort({ createdAt: 1 })
            .limit(150)
            .lean();
        await CreatorMessage.updateMany(
            { creatorId, studentId, senderRole: 'student', readByCreatorAt: null },
            { $set: { readByCreatorAt: new Date() } }
        );
        return res.json({ success: true, messages });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load conversation.' });
    }
}

export async function sendCreatorPersonalMessage(req, res) {
    try {
        const { studentIds, studentId, subject, body, sendPush = true } = req.body || {};
        const cleanBody = String(body || '').trim();
        if (cleanBody.length < 2) {
            return res.status(400).json({ success: false, message: 'Message cannot be empty.' });
        }

        const targets = Array.isArray(studentIds) && studentIds.length
            ? [...new Set(studentIds.map(String).filter(Boolean))].slice(0, 100)
            : studentId
            ? [String(studentId)]
            : [];
        if (!targets.length) {
            return res.status(400).json({ success: false, message: 'Select at least one student.' });
        }

        const config = await getCreatorPlatformConfig();
        const freshCreator = await Creator.findById(req.creator._id).lean();
        const gate = assertCreatorCanPublish(freshCreator || req.creator, null, 'send personal messages');
        if (!gate.ok) return res.status(gate.status).json({ success: false, message: gate.message });

        let pushQuotaOk = Boolean(sendPush);
        if (sendPush) {
            const q = await consumePushQuota(freshCreator || req.creator, config);
            if (!q.ok) pushQuotaOk = false; // still deliver in-app DM cleanly
        }

        const users = await User.find({ _id: { $in: targets.filter((id) => mongoose.isValidObjectId(id)) } })
            .select('name email')
            .lean();
        const userMap = new Map(users.map((u) => [String(u._id), u]));

        const sent = [];
        let pushedCount = 0;
        for (const sid of targets) {
            const u = userMap.get(sid);
            const m = await sendPersonalCreatorMessage({
                creator: freshCreator || req.creator,
                studentId: sid,
                studentName: u?.name || 'Student',
                studentEmail: u?.email || '',
                subject: String(subject || '').trim(),
                body: cleanBody,
                type: 'direct',
                senderRole: 'creator',
                sendPush: pushQuotaOk,
                sentBy: req.creator.name || req.creator.channelName,
            });
            sent.push(m);
            if (m?.pushSent) pushedCount += 1;
        }

        return res.status(201).json({
            success: true,
            message: `Personal message sent to ${sent.length} student(s)${pushedCount ? ` (${pushedCount} push delivered)` : ''}.`,
            messages: sent,
            quotas: buildCreatorQuotaSnapshot(await Creator.findById(req.creator._id).lean(), config),
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Failed to send personal message.' });
    }
}

// ======================================================================================
// 🤖 CREATOR AUTOMATION RULES & RUN HISTORY
// ======================================================================================

export async function getCreatorAutomation(req, res) {
    try {
        const [automation, logs] = await Promise.all([
            getOrCreateCreatorAutomation(req.creator),
            CreatorAutomationLog.find({ creatorId: req.creator._id })
                .sort({ ranAt: -1 })
                .limit(50)
                .lean(),
        ]);
        return res.json({ success: true, automation, logs });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load automation settings.' });
    }
}

export async function updateCreatorAutomation(req, res) {
    try {
        await getOrCreateCreatorAutomation(req.creator);
        const body = req.body || {};
        const set = {};
        const boolKeys = [
            'autoWelcomeOnJoin.enabled',
            'autoWelcomeOnJoin.sendPush',
            'autoExamLiveNotify.enabled',
            'autoExamLiveNotify.sendPush',
            'autoExamSchedule.enabled',
            'autoExamSchedule.autoStart',
            'autoExamSchedule.autoEnd',
            'autoExamReminder.enabled',
            'autoExamReminder.sendPush',
            'autoResultCongrats.enabled',
            'autoResultCongrats.sendScoreSummary',
            'autoResultCongrats.sendPush',
            'autoEventReminder.enabled',
            'autoEventReminder.sendPush',
            'autoInactiveNudge.enabled',
            'autoInactiveNudge.sendPush',
            'autoLowScoreNudge.enabled',
            'autoLowScoreNudge.sendPush',
            'autoFreeToPaidFollowUp.enabled',
            'autoFreeToPaidFollowUp.sendPush',
            'autoWeeklyProgressDigest.enabled',
            'autoWeeklyProgressDigest.sendPush',
        ];
        for (const path of boolKeys) {
            const [g, k] = path.split('.');
            if (body[g] && typeof body[g][k] === 'boolean') {
                set[path] = body[g][k];
            }
        }
        const strKeys = [
            ['autoWelcomeOnJoin', 'subject', 140],
            ['autoWelcomeOnJoin', 'message', 1000],
            ['autoInactiveNudge', 'subject', 140],
            ['autoInactiveNudge', 'message', 1000],
            ['autoLowScoreNudge', 'subject', 140],
            ['autoLowScoreNudge', 'message', 1000],
            ['autoFreeToPaidFollowUp', 'subject', 140],
            ['autoFreeToPaidFollowUp', 'message', 1000],
            ['autoWeeklyProgressDigest', 'subject', 140],
            ['autoWeeklyProgressDigest', 'message', 1000],
        ];
        for (const [g, k, max] of strKeys) {
            if (body[g] && body[g][k] !== undefined) {
                set[`${g}.${k}`] = String(body[g][k]).trim().slice(0, max);
            }
        }
        const numKeys = [
            ['autoExamReminder', 'minutesBefore', 5, 1440],
            ['autoResultCongrats', 'topN', 1, 20],
            ['autoEventReminder', 'defaultMinutesBefore', 5, 1440],
            ['autoInactiveNudge', 'inactiveDays', 2, 60],
            ['autoInactiveNudge', 'dailyBatchCap', 10, 2000],
            ['autoLowScoreNudge', 'thresholdPct', 10, 80],
            ['autoFreeToPaidFollowUp', 'minDaysSinceJoin', 1, 30],
            ['autoFreeToPaidFollowUp', 'dailyBatchCap', 10, 2000],
            ['autoWeeklyProgressDigest', 'dayOfWeek', 0, 6],
        ];
        for (const [g, k, mn, mx] of numKeys) {
            if (body[g] && body[g][k] !== undefined) {
                set[`${g}.${k}`] = Math.max(mn, Math.min(mx, Math.floor(Number(body[g][k]) || mn)));
            }
        }

        const automation = await CreatorAutomation.findOneAndUpdate(
            { creatorId: req.creator._id },
            { $set: set },
            { new: true, upsert: true }
        ).lean();

        return res.json({ success: true, message: 'Automation rules saved!', automation });
    } catch (err) {
        return res.status(400).json({ success: false, message: err?.message || 'Failed to save automation.' });
    }
}

export async function runCreatorAutomationNow(req, res) {
    try {
        const result = await runCreatorAutomationTick({ onlyCreatorId: req.creator._id });
        const logs = await CreatorAutomationLog.find({ creatorId: req.creator._id })
            .sort({ ranAt: -1 })
            .limit(50)
            .lean();
        return res.json({
            success: true,
            message: 'Automation cycle completed!',
            result,
            logs,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Automation run failed.' });
    }
}

export async function getCreatorAutomationSegmentsHandler(req, res) {
    try {
        const segments = await getCreatorAutomationSegments(req.creator._id);
        return res.json({ success: true, segments });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load audience segments.' });
    }
}

export async function triggerExamAutomationHandler(req, res) {
    try {
        const examId = req.params.examId;
        if (!mongoose.isValidObjectId(examId)) {
            return res.status(400).json({ success: false, message: 'Invalid exam ID.' });
        }
        const exam = await CreatorExam.findOne({ _id: examId, creatorId: req.creator._id }).lean();
        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }
        const action = String(req.body?.action || 'announce_live').trim();
        const targetSegment = String(req.body?.targetSegment || 'all').trim();
        const customMessage = String(req.body?.customMessage || '').trim().slice(0, 1000);
        const sendPush = Boolean(req.body?.sendPush);

        const result = await triggerExamAutomationAction({
            creator: req.creator,
            exam,
            action,
            targetSegment,
            customMessage,
            sendPush,
        });
        return res.json({
            success: true,
            message: `Automation sent to ${result.sent} student(s)${result.pushSent ? ` (${result.pushSent} push)` : ''}!`,
            result,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Exam automation failed.' });
    }
}

// ======================================================================================
// 📅 EVENTS / LIVE CLASSES / WEBINARS / PTM / SCHEDULE
// ======================================================================================

export async function listCreatorEvents(req, res) {
    try {
        const events = await CreatorEvent.find({ creatorId: req.creator._id })
            .sort({ startAt: -1 })
            .limit(100)
            .lean();
        return res.json({ success: true, events });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load events.' });
    }
}

export async function createCreatorEvent(req, res) {
    try {
        const {
            title,
            description,
            eventType,
            batchName,
            startAt,
            endAt,
            meetingUrl,
            location,
            notifyOnCreate = true,
            remindBeforeMinutes = 30,
        } = req.body || {};

        if (!title || String(title).trim().length < 3 || !startAt) {
            return res.status(400).json({ success: false, message: 'Event title and start date/time are required.' });
        }
        const parsedStart = new Date(startAt);
        if (Number.isNaN(parsedStart.getTime())) {
            return res.status(400).json({ success: false, message: 'Invalid start date/time.' });
        }

        const config = await getCreatorPlatformConfig();
        const freshCreator = await Creator.findById(req.creator._id).lean();
        const gate = assertCreatorCanPublish(freshCreator || req.creator, null, 'create events');
        if (!gate.ok) return res.status(gate.status).json({ success: false, message: gate.message });

        const event = await CreatorEvent.create({
            creatorId: req.creator._id,
            creatorCode: req.creator.creatorCode,
            orgName: req.creator.channelName || req.creator.name || 'Institute',
            orgType: req.creator.orgType || 'coaching',
            brandColor: req.creator.brandColor || '#6366f1',
            title: String(title).trim().slice(0, 160),
            description: String(description || '').trim().slice(0, 2000),
            eventType: [
                'live_class',
                'webinar',
                'doubt_session',
                'workshop',
                'exam_schedule',
                'ptm',
                'holiday',
                'other',
            ].includes(eventType)
                ? eventType
                : 'live_class',
            batchName: String(batchName || '').trim(),
            startAt: parsedStart,
            endAt: endAt ? new Date(endAt) : null,
            meetingUrl: String(meetingUrl || '').trim(),
            location: String(location || '').trim(),
            notifyOnCreate: Boolean(notifyOnCreate),
            remindBeforeMinutes: Math.max(0, Math.min(1440, Number(remindBeforeMinutes) || 30)),
            createdBy: req.creator.name || req.creator.channelName,
        });

        let notified = false;
        if (notifyOnCreate) {
            const q = await consumePushQuota(freshCreator || req.creator, config);
            await sendBrandedCreatorBroadcast({
                creator: freshCreator || req.creator,
                title: `New Event: ${event.title}`,
                message: `${event.eventType.replace(/_/g, ' ')} on ${parsedStart.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}. RSVP inside Creator's Hub!`,
                type: 'event',
                targetBatch: event.batchName,
                eventId: event._id,
                sendPush: Boolean(q.ok),
            }).catch(() => {});
            notified = Boolean(q.ok);
        }

        return res.status(201).json({
            success: true,
            message: notified ? 'Event created and students notified!' : 'Event created!',
            event,
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: err?.message || 'Failed to create event.' });
    }
}

export async function updateCreatorEvent(req, res) {
    try {
        const event = await CreatorEvent.findOne({ _id: req.params.eventId, creatorId: req.creator._id });
        if (!event) return res.status(404).json({ success: false, message: 'Event not found.' });

        const fields = ['title', 'description', 'eventType', 'batchName', 'meetingUrl', 'location', 'remindBeforeMinutes', 'status'];
        for (const f of fields) {
            if (req.body?.[f] !== undefined) event[f] = req.body[f];
        }
        if (req.body?.startAt) event.startAt = new Date(req.body.startAt);
        if (req.body?.endAt !== undefined) event.endAt = req.body.endAt ? new Date(req.body.endAt) : null;
        await event.save();
        return res.json({ success: true, message: 'Event updated.', event });
    } catch (err) {
        return res.status(400).json({ success: false, message: err?.message || 'Failed to update event.' });
    }
}

export async function deleteCreatorEvent(req, res) {
    try {
        const deleted = await CreatorEvent.findOneAndDelete({ _id: req.params.eventId, creatorId: req.creator._id });
        if (!deleted) return res.status(404).json({ success: false, message: 'Event not found.' });
        return res.json({ success: true, message: 'Event deleted.' });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Failed to delete event.' });
    }
}

export async function remindCreatorEvent(req, res) {
    try {
        const event = await CreatorEvent.findOne({ _id: req.params.eventId, creatorId: req.creator._id }).lean();
        if (!event) return res.status(404).json({ success: false, message: 'Event not found.' });

        const config = await getCreatorPlatformConfig();
        const freshCreator = await Creator.findById(req.creator._id).lean();
        const q = await consumePushQuota(freshCreator || req.creator, config);
        if (!q.ok) return res.status(q.status).json({ success: false, message: q.message });

        const ann = await sendBrandedCreatorBroadcast({
            creator: freshCreator || req.creator,
            title: `Reminder: ${event.title}`,
            message: event.description || `Starting ${new Date(event.startAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}. Open Creator's Hub to join!`,
            type: 'event',
            targetBatch: event.batchName,
            eventId: event._id,
            sendPush: true,
        });
        await CreatorEvent.updateOne({ _id: event._id }, { $set: { reminderSentAt: new Date() } });
        return res.json({
            success: true,
            message: `Reminder sent to ${ann.recipientsCount} student(s) (${ann.pushSentCount} push delivered).`,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Failed to send reminder.' });
    }
}

export async function markCreatorEventAttendance(req, res) {
    try {
        const { studentId, attended } = req.body || {};
        const event = await CreatorEvent.findOne({ _id: req.params.eventId, creatorId: req.creator._id });
        if (!event) return res.status(404).json({ success: false, message: 'Event not found.' });
        const idx = event.rsvps.findIndex((r) => String(r.studentId) === String(studentId));
        if (idx < 0) return res.status(404).json({ success: false, message: 'Student RSVP not found.' });
        event.rsvps[idx].attended = Boolean(attended);
        event.rsvps[idx].attendedAt = attended ? new Date() : null;
        await event.save();
        return res.json({ success: true, event });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Failed to update attendance.' });
    }
}

// ======================================================================================
// 📱 STUDENT APP & WEB HUB — EVENTS, RSVP, PERSONAL MESSAGES, READ RECEIPTS
// ======================================================================================

export async function appGetCreatorEvents(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const creatorCode = String(req.query?.creatorCode || '').toUpperCase().trim();
        let creatorIds = [];
        if (creatorCode) {
            const c = await Creator.findOne({ creatorCode }).select('_id').lean();
            if (c) creatorIds = [c._id];
        } else {
            const memberships = await CreatorMembership.find({ studentId }).select('creatorId').lean();
            creatorIds = memberships.map((m) => m.creatorId);
        }
        if (!creatorIds.length) return res.json({ success: true, events: [] });

        const raw = await CreatorEvent.find({
            creatorId: { $in: creatorIds },
            status: { $ne: 'cancelled' },
        })
            .sort({ startAt: 1 })
            .limit(50)
            .lean();

        const events = raw.map((ev) => {
            const myRsvp = (ev.rsvps || []).find((r) => r.studentId === studentId) || null;
            return {
                ...ev,
                rsvpCount: (ev.rsvps || []).length,
                myRsvp,
                rsvps: undefined, // keep payload lean for students
            };
        });
        return res.json({ success: true, events });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load events.' });
    }
}

export async function appRsvpCreatorEvent(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const status = req.body?.status === 'interested' ? 'interested' : 'going';
        const event = await CreatorEvent.findById(req.params.eventId);
        if (!event) return res.status(404).json({ success: false, message: 'Event not found.' });

        const idx = event.rsvps.findIndex((r) => r.studentId === studentId);
        if (idx >= 0) {
            event.rsvps[idx].status = status;
        } else {
            event.rsvps.push({
                studentId,
                studentName: req.user.name || 'Student',
                studentEmail: req.user.email || '',
                status,
                rsvpAt: new Date(),
            });
        }
        await event.save();
        return res.json({
            success: true,
            message: `Marked as "${status}" for ${event.title}!`,
            rsvpCount: event.rsvps.length,
            myStatus: status,
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Failed to save RSVP.' });
    }
}

export async function appGetStudentCreatorMessages(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const messages = await CreatorMessage.find({ studentId })
            .sort({ createdAt: -1 })
            .limit(100)
            .lean();
        return res.json({ success: true, messages });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load messages.' });
    }
}

export async function appSendStudentMessageToCreator(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const { creatorCode, creatorId, subject, body } = req.body || {};
        const cleanBody = String(body || '').trim();
        if (cleanBody.length < 2) {
            return res.status(400).json({ success: false, message: 'Message cannot be empty.' });
        }
        let creator = null;
        if (creatorId && mongoose.isValidObjectId(creatorId)) {
            creator = await Creator.findById(creatorId).select('name channelName creatorCode brandColor').lean();
        } else if (creatorCode) {
            creator = await Creator.findOne({ creatorCode: String(creatorCode).toUpperCase().trim() })
                .select('name channelName creatorCode brandColor')
                .lean();
        }
        if (!creator) return res.status(404).json({ success: false, message: 'Institute / creator not found.' });

        const msg = await sendPersonalCreatorMessage({
            creator,
            studentId,
            studentName: req.user.name || 'Student',
            studentEmail: req.user.email || '',
            subject: String(subject || '').trim(),
            body: cleanBody,
            type: 'direct',
            senderRole: 'student',
            sendPush: false,
            sentBy: req.user.name || 'Student',
        });
        return res.status(201).json({ success: true, message: 'Message sent to institute!', data: msg });
    } catch (err) {
        return res.status(400).json({ success: false, message: err?.message || 'Failed to send message.' });
    }
}

export async function appMarkCreatorMessagesRead(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const creatorId = req.params.creatorId;
        const filter = { studentId, readByStudentAt: null };
        if (creatorId && creatorId !== 'all' && mongoose.isValidObjectId(creatorId)) {
            filter.creatorId = creatorId;
        }
        await CreatorMessage.updateMany(filter, { $set: { readByStudentAt: new Date() } });
        return res.json({ success: true });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Failed to mark read.' });
    }
}

export async function appMarkAnnouncementRead(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        await CreatorAnnouncement.updateOne(
            { _id: req.params.announcementId },
            { $addToSet: { readByStudentIds: studentId } }
        );
        return res.json({ success: true });
    } catch (err) {
        return res.status(400).json({ success: false, message: 'Failed to mark notice read.' });
    }
}

// ======================================================================================
// 🛡️ ADMIN PANEL — PLATFORM-WIDE CREATOR ECOSYSTEM TRACKER
// ======================================================================================

export async function getAdminCreatorsTracker(req, res) {
    try {
        const [
            totalMessages,
            studentMessages,
            automationMessages,
            totalEvents,
            upcomingEvents,
            liveEvents,
            scheduledBroadcasts,
            totalBroadcasts,
            automationRuns,
            automationErrors,
            recentEvents,
            recentBroadcasts,
            recentAutoLogs,
        ] = await Promise.all([
            CreatorMessage.countDocuments(),
            CreatorMessage.countDocuments({ senderRole: 'student' }),
            CreatorMessage.countDocuments({ senderRole: 'automation' }),
            CreatorEvent.countDocuments(),
            CreatorEvent.countDocuments({ status: 'scheduled', startAt: { $gte: new Date() } }),
            CreatorEvent.countDocuments({ status: 'live' }),
            CreatorAnnouncement.countDocuments({ status: 'scheduled' }),
            CreatorAnnouncement.countDocuments(),
            CreatorAutomationLog.countDocuments(),
            CreatorAutomationLog.countDocuments({ status: 'error' }),
            CreatorEvent.find()
                .select('orgName creatorCode title eventType startAt status rsvps')
                .sort({ startAt: -1 })
                .limit(20)
                .lean(),
            CreatorAnnouncement.find()
                .select('orgName creatorCode title type audience status scheduledFor recipientsCount pushSentCount readByStudentIds createdAt')
                .sort({ createdAt: -1 })
                .limit(25)
                .lean(),
            CreatorAutomationLog.find()
                .sort({ ranAt: -1 })
                .limit(30)
                .lean(),
        ]);

        const totalRecipients = recentBroadcasts.reduce((s, b) => s + (b.recipientsCount || 0), 0);
        const totalReads = recentBroadcasts.reduce((s, b) => s + (b.readByStudentIds?.length || 0), 0);

        return res.json({
            success: true,
            kpis: {
                totalMessages,
                studentMessages,
                automationMessages,
                totalEvents,
                upcomingEvents,
                liveEvents,
                totalBroadcasts,
                scheduledBroadcasts,
                avgReadRate: totalRecipients > 0 ? Math.round((totalReads / totalRecipients) * 100) : 0,
                automationRuns,
                automationErrors,
            },
            recentEvents: recentEvents.map((e) => ({
                ...e,
                rsvpCount: e.rsvps?.length || 0,
                attendedCount: (e.rsvps || []).filter((r) => r.attended).length,
                rsvps: undefined,
            })),
            recentBroadcasts: recentBroadcasts.map((b) => ({
                ...b,
                readCount: b.readByStudentIds?.length || 0,
                readByStudentIds: undefined,
            })),
            recentAutoLogs,
        });
    } catch (err) {
        console.error('❌ [ADMIN CREATOR TRACKER] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load creator ecosystem tracker.' });
    }
}
