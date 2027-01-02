import Creator, { CreatorMembership } from '../models/Creator.js';
import CreatorExam from '../models/CreatorExam.js';
import CreatorExamResult from '../models/CreatorExamResult.js';
import CreatorAnnouncement from '../models/CreatorAnnouncement.js';
import CreatorEvent from '../models/CreatorEvent.js';
import CreatorMessage from '../models/CreatorMessage.js';
import CreatorAutomation, { CreatorAutomationLog } from '../models/CreatorAutomation.js';
import { CreatorEarningLedger, CreatorEnrollment } from '../models/CreatorCommerce.js';
import User from '../models/userModel.js';
import mongoose from 'mongoose';
import {
    assertCreatorCanPublish,
    consumePushQuota,
    dispatchPushToStudentIds,
    getCreatorPlatformConfig,
    getIstDayKey,
    resolveTargetStudentIds,
    sendBrandedCreatorBroadcast,
    sendPersonalCreatorMessage,
} from './creatorPlatformService.js';

function applyTemplate(tpl = '', vars = {}) {
    return String(tpl || '')
        .replace(/\{\{\s*studentName\s*\}\}/gi, vars.studentName || 'Student')
        .replace(/\{\{\s*orgName\s*\}\}/gi, vars.orgName || 'our institute')
        .replace(/\{\{\s*examTitle\s*\}\}/gi, vars.examTitle || 'Exam')
        .replace(/\{\{\s*score\s*\}\}/gi, String(vars.score ?? ''))
        .replace(/\{\{\s*rank\s*\}\}/gi, String(vars.rank ?? ''));
}

export async function getOrCreateCreatorAutomation(creator) {
    let doc = await CreatorAutomation.findOne({ creatorId: creator._id }).lean();
    if (!doc) {
        doc = await CreatorAutomation.findOneAndUpdate(
            { creatorId: creator._id },
            {
                $setOnInsert: {
                    creatorId: creator._id,
                    creatorCode: creator.creatorCode,
                },
            },
            { new: true, upsert: true, lean: true }
        );
    }
    return doc;
}

async function logAutomation({ creator, ruleKey, triggerSummary, targetCount = 0, pushSentCount = 0, status = 'ok', details = '' }) {
    try {
        await CreatorAutomationLog.create({
            creatorId: creator._id,
            creatorCode: creator.creatorCode || '',
            ruleKey,
            triggerSummary: String(triggerSummary || ruleKey).slice(0, 240),
            targetCount,
            pushSentCount,
            status,
            details: String(details || '').slice(0, 800),
            ranAt: new Date(),
        });
        await CreatorAutomation.updateOne(
            { creatorId: creator._id },
            {
                $inc: {
                    'stats.totalRuns': 1,
                    'stats.totalMessagesSent': status === 'ok' ? targetCount : 0,
                },
                $set: { 'stats.lastRunAt': new Date() },
            }
        );
    } catch {
        // Non-blocking audit log
    }
}

export async function triggerWelcomeAutomation({ creator, student }) {
    try {
        const auto = await getOrCreateCreatorAutomation(creator);
        const rule = auto?.autoWelcomeOnJoin;
        if (!rule?.enabled) return;
        const orgName = creator.channelName || creator.name || 'Institute';
        const body = applyTemplate(rule.message, {
            studentName: student.name || 'Student',
            orgName,
        });
        const msg = await sendPersonalCreatorMessage({
            creator,
            studentId: String(student._id || student.id),
            studentName: student.name || 'Student',
            studentEmail: student.email || '',
            subject: rule.subject || `Welcome to ${orgName}!`,
            body,
            type: 'welcome',
            senderRole: 'automation',
            sendPush: Boolean(rule.sendPush),
            sentBy: 'Automation',
        });
        await logAutomation({
            creator,
            ruleKey: 'autoWelcomeOnJoin',
            triggerSummary: `Welcomed new student ${student.name || 'Student'}`,
            targetCount: 1,
            pushSentCount: msg?.pushSent ? 1 : 0,
        });
    } catch (err) {
        await logAutomation({
            creator,
            ruleKey: 'autoWelcomeOnJoin',
            triggerSummary: 'Welcome automation failed',
            status: 'error',
            details: err?.message || '',
        });
    }
}

export async function triggerExamResultAutomation({ creator, exam, student, result }) {
    try {
        if (!creator || !exam || !result) return;
        const auto = await getOrCreateCreatorAutomation(creator);
        const rule = auto?.autoResultCongrats;
        if (!rule?.enabled) return;

        const orgName = creator.channelName || creator.name || 'Institute';
        const isTopper = result.rank && result.rank <= Number(rule.topN || 3);
        if (!isTopper && rule.sendScoreSummary === false) return;

        const subject = isTopper
            ? `Congrats! Rank #${result.rank} in ${exam.title}`
            : `Result Card: ${exam.title}`;
        const body = isTopper
            ? `Congratulations ${student.name || 'Student'}! You achieved Rank #${result.rank} out of ${result.totalParticipants} in "${exam.title}" with ${result.score}/${result.totalMarks} (${result.percentage}%). Keep shining with ${orgName}!`
            : `Hi ${student.name || 'Student'}, you scored ${result.score}/${result.totalMarks} (${result.percentage}%, Accuracy ${result.accuracy}%) in "${exam.title}" at ${orgName}. Current Rank: #${result.rank}/${result.totalParticipants}. Review solutions in Creator's Hub!`;

        const msg = await sendPersonalCreatorMessage({
            creator,
            studentId: String(student._id || student.id),
            studentName: student.name || 'Student',
            studentEmail: student.email || '',
            subject,
            body,
            type: 'result',
            examId: exam._id,
            senderRole: 'automation',
            sendPush: Boolean(rule.sendPush && isTopper),
            sentBy: 'Automation',
        });
        await logAutomation({
            creator,
            ruleKey: 'autoResultCongrats',
            triggerSummary: `${isTopper ? 'Topper congrats' : 'Score card DM'} for ${exam.title} (${student.name || 'Student'})`,
            targetCount: 1,
            pushSentCount: msg?.pushSent ? 1 : 0,
        });

        // Remedial low-score nudge (when student needs extra support)
        const lowRule = auto?.autoLowScoreNudge;
        const pct = Number(result.percentage || 0);
        if (lowRule?.enabled && pct < Number(lowRule.thresholdPct || 45)) {
            const nudgeMsg = await sendPersonalCreatorMessage({
                creator,
                studentId: String(student._id || student.id),
                studentName: student.name || 'Student',
                studentEmail: student.email || '',
                subject: lowRule.subject || 'Keep practicing — we can help!',
                body: applyTemplate(lowRule.message, {
                    studentName: student.name || 'Student',
                    orgName,
                    examTitle: exam.title,
                    score: `${result.score}/${result.totalMarks} (${pct}%)`,
                    rank: result.rank || '-',
                }),
                type: 'nudge',
                examId: exam._id,
                senderRole: 'automation',
                sendPush: Boolean(lowRule.sendPush),
                sentBy: 'Automation',
            });
            await logAutomation({
                creator,
                ruleKey: 'autoLowScoreNudge',
                triggerSummary: `Low-score nudge (${pct}%) in ${exam.title}`,
                targetCount: 1,
                pushSentCount: nudgeMsg?.pushSent ? 1 : 0,
            });
        }
    } catch (err) {
        await logAutomation({
            creator,
            ruleKey: 'autoResultCongrats',
            triggerSummary: 'Result automation failed',
            status: 'error',
            details: err?.message || '',
        });
    }
}

/**
 * Computes scalable indexed segment counts for Teacher Automation targeting (safe for lakhs of students).
 */
export async function getCreatorAutomationSegments(creatorId) {
    const oid = new mongoose.Types.ObjectId(creatorId);
    const cutoff7d = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const [totalMembers, paidEnrollIds, paidLedgerIds, resultStats, activeIds7d] = await Promise.all([
        CreatorMembership.countDocuments({ creatorId: oid }),
        CreatorEnrollment.distinct('userId', { creatorId: oid }),
        CreatorEarningLedger.distinct('studentId', { creatorId: oid }),
        CreatorExamResult.aggregate([
            { $match: { creatorId: oid } },
            {
                $group: {
                    _id: '$studentId',
                    avgPct: { $avg: '$percentage' },
                    attempts: { $sum: 1 },
                },
            },
            {
                $group: {
                    _id: null,
                    toppers: { $sum: { $cond: [{ $gte: ['$avgPct', 75] }, 1, 0] } },
                    needsHelp: { $sum: { $cond: [{ $lt: ['$avgPct', 45] }, 1, 0] } },
                    attemptedStudents: { $sum: 1 },
                },
            },
        ]),
        CreatorExamResult.distinct('studentId', { creatorId: oid, submittedAt: { $gte: cutoff7d } }),
    ]);

    const paidSet = new Set([...paidEnrollIds.map(String), ...paidLedgerIds.map(String)]);
    const paidCount = paidSet.size;
    const freeOnlyCount = Math.max(0, totalMembers - paidCount);
    const rs = resultStats[0] || { toppers: 0, needsHelp: 0, attemptedStudents: 0 };
    const inactive7d = Math.max(0, totalMembers - activeIds7d.length);

    return {
        all: totalMembers,
        paid: paidCount,
        freeOnly: freeOnlyCount,
        toppers: rs.toppers || 0,
        needsHelp: rs.needsHelp || 0,
        inactive7d,
        attemptedStudents: rs.attemptedStudents || 0,
    };
}

/**
 * Scale-ready Question-Set → Automation trigger.
 * Uses chunked bulk insertMany (200 rows/batch) so large cohorts never overwhelm 1GB VPS RAM.
 */
export async function triggerExamAutomationAction({
    creator,
    exam,
    action = 'announce_live',
    targetSegment = 'all',
    customMessage = '',
    sendPush = false,
}) {
    const oid = new mongoose.Types.ObjectId(creator._id);
    const orgName = creator.channelName || creator.name || 'Institute';
    const config = await getCreatorPlatformConfig();

    const defaultTemplates = {
        announce_live: {
            subject: `Mock Test LIVE: ${exam.title}`,
            body: `Hi {{studentName}}, "${exam.title}" (${exam.totalQuestions || 0} Qs · ${exam.durationMinutes || 30} min) is live at ${orgName}. Attempt now to lock your rank!`,
            type: 'exam',
        },
        send_reminder: {
            subject: `Reminder: Attempt ${exam.title}`,
            body: `Hi {{studentName}}, don't miss "${exam.title}" at ${orgName}. Open Creator's Hub and finish your test to see your detailed rank & solutions.`,
            type: 'reminder',
        },
        congrats_toppers: {
            subject: `Congrats Topper — ${exam.title}!`,
            body: `Amazing work {{studentName}}! You are among the top performers in "${exam.title}" at ${orgName}. Keep your streak going!`,
            type: 'result',
        },
        nudge_low_scorers: {
            subject: `Improve your score in ${exam.title}`,
            body: `Hi {{studentName}}, review the step-by-step solutions for "${exam.title}" at ${orgName} and practice weak topics to climb the leaderboard!`,
            type: 'nudge',
        },
        followup_free_students: {
            subject: `Upgrade for Full Mock Series — ${exam.title}`,
            body: `Hi {{studentName}}, loved our free tests at ${orgName}? Unlock paid playlists, ad-free classes, and full ranked mock tests to boost your preparation!`,
            type: 'nudge',
        },
    };
    const tpl = defaultTemplates[action] || defaultTemplates.announce_live;
    const messageBody = String(customMessage || '').trim() || tpl.body;

    // Resolve audience student IDs using indexed queries
    let targetIds = [];
    if (targetSegment === 'toppers' || targetSegment === 'needs_help') {
        const cond = targetSegment === 'toppers' ? { $gte: 75 } : { $lt: 45 };
        const rows = await CreatorExamResult.aggregate([
            { $match: { creatorId: oid, examId: exam._id } },
            { $group: { _id: '$studentId', avgPct: { $avg: '$percentage' } } },
            { $match: { avgPct: cond } },
            { $limit: 5000 },
        ]);
        targetIds = rows.map((r) => String(r._id));
    } else if (targetSegment === 'unattempted') {
        const [allIds, attemptedIds] = await Promise.all([
            CreatorMembership.find({ creatorId: oid }).select('studentId').limit(5000).lean(),
            CreatorExamResult.distinct('studentId', { creatorId: oid, examId: exam._id }),
        ]);
        const done = new Set(attemptedIds.map(String));
        targetIds = allIds.map((m) => String(m.studentId)).filter((id) => !done.has(id));
    } else if (targetSegment === 'free_only' || targetSegment === 'paid') {
        const [allIds, paidEnroll, paidLedger] = await Promise.all([
            CreatorMembership.find({ creatorId: oid }).select('studentId').limit(5000).lean(),
            CreatorEnrollment.distinct('userId', { creatorId: oid }),
            CreatorEarningLedger.distinct('studentId', { creatorId: oid }),
        ]);
        const paidSet = new Set([...paidEnroll.map(String), ...paidLedger.map(String)]);
        targetIds =
            targetSegment === 'paid'
                ? [...paidSet].slice(0, 5000)
                : allIds.map((m) => String(m.studentId)).filter((id) => !paidSet.has(id));
    } else {
        const rows = await CreatorMembership.find({ creatorId: oid }).select('studentId').limit(5000).lean();
        targetIds = rows.map((m) => String(m.studentId));
    }

    targetIds = [...new Set(targetIds.filter(Boolean))];
    if (!targetIds.length) {
        await logAutomation({
            creator,
            ruleKey: `exam_${action}`,
            triggerSummary: `Skipped "${exam.title}" (${targetSegment}): 0 matching students`,
            targetCount: 0,
            status: 'skipped',
        });
        return { targeted: 0, sent: 0, pushSent: 0 };
    }

    // Batch lookup basic student display names and insert CreatorMessage in chunks of 200
    const CHUNK = 200;
    let sent = 0;
    for (let i = 0; i < targetIds.length; i += CHUNK) {
        const slice = targetIds.slice(i, i + CHUNK);
        const validOids = slice.filter((id) => mongoose.isValidObjectId(id));
        const users = validOids.length
            ? await User.find({ _id: { $in: validOids } }).select('name email').lean()
            : [];
        const userMap = new Map(users.map((u) => [String(u._id), u]));

        const docs = slice.map((sid) => {
            const u = userMap.get(sid);
            const name = u?.name || 'Student';
            return {
                creatorId: creator._id,
                creatorCode: creator.creatorCode || '',
                studentId: sid,
                studentName: name,
                studentEmail: u?.email || '',
                senderRole: 'automation',
                sentBy: 'Exam Automation',
                type: tpl.type,
                subject: tpl.subject,
                body: applyTemplate(messageBody, {
                    studentName: name,
                    orgName,
                    examTitle: exam.title,
                }),
                examId: exam._id,
                isReadByStudent: false,
                isReadByCreator: true,
            };
        });
        await CreatorMessage.insertMany(docs, { ordered: false }).catch(() => {});
        sent += docs.length;
    }

    let pushSent = 0;
    if (sendPush) {
        const q = await consumePushQuota(creator, config).catch(() => ({ ok: false }));
        if (q?.ok) {
            const pushRes = await dispatchPushToStudentIds({
                creator,
                studentIds: targetIds.slice(0, 2000),
                title: tpl.subject,
                body: applyTemplate(messageBody, { studentName: 'Student', orgName, examTitle: exam.title }),
                route: `/creators-hub/live-exam?examId=${exam._id}`,
                type: 'creator_exam',
                examId: exam._id,
            }).catch(() => ({ pushSentCount: 0 }));
            pushSent = Number(pushRes?.pushSentCount || 0);
        }
    }

    await logAutomation({
        creator,
        ruleKey: `exam_${action}`,
        triggerSummary: `Exam automation "${action}" → ${sent} (${targetSegment}) for "${exam.title}"`,
        targetCount: sent,
        pushSentCount: pushSent,
    });

    return { targeted: targetIds.length, sent, pushSent };
}

/**
 * Main scheduler tick — safe to run every 60s across all creators or scoped to a single creatorId!
 */
export async function runCreatorAutomationTick({ onlyCreatorId = null } = {}) {
    const now = new Date();
    const dayKey = getIstDayKey(now);
    const config = await getCreatorPlatformConfig();
    const summary = {
        examsStarted: 0,
        examsEnded: 0,
        examReminders: 0,
        scheduledBroadcasts: 0,
        eventReminders: 0,
        inactiveNudges: 0,
        freeToPaidFollowUps: 0,
    };

    const creatorFilter = onlyCreatorId ? { _id: onlyCreatorId } : { isActive: true, approvalStatus: { $ne: 'blocked' } };
    const creators = await Creator.find(creatorFilter).lean();
    if (!creators.length) return summary;

    const creatorMap = new Map(creators.map((c) => [String(c._id), c]));
    const creatorIds = creators.map((c) => c._id);

    // 1. Auto-publish scheduled DRAFT exams when scheduledAt <= now
    const draftScheduled = await CreatorExam.find({
        creatorId: { $in: creatorIds },
        status: 'DRAFT',
        scheduledAt: { $ne: null, $lte: now },
        totalQuestions: { $gt: 0 },
    });
    for (const exam of draftScheduled) {
        const creator = creatorMap.get(String(exam.creatorId));
        if (!creator) continue;
        const auto = await getOrCreateCreatorAutomation(creator);
        if (!auto?.autoExamSchedule?.enabled || !auto?.autoExamSchedule?.autoStart) continue;
        const gate = assertCreatorCanPublish(creator, null, 'auto-start exam');
        if (!gate.ok) continue;

        exam.status = 'LIVE';
        exam.isLive = true;
        await exam.save();
        summary.examsStarted += 1;

        let pushed = 0;
        if (exam.notifyOnLive !== false && auto?.autoExamLiveNotify?.enabled !== false) {
            const q = await consumePushQuota(creator, config);
            if (q.ok) {
                const ann = await sendBrandedCreatorBroadcast({
                    creator,
                    title: `LIVE NOW: ${exam.title}`,
                    message: `${exam.totalQuestions} MCQs • ${exam.durationMinutes} min. Open Creator's Hub and start now!`,
                    type: 'exam_live',
                    targetBatch: exam.batchName || '',
                    examId: exam._id,
                    sendPush: Boolean(auto?.autoExamLiveNotify?.sendPush !== false),
                });
                pushed = ann?.pushSentCount || 0;
            }
        }
        await logAutomation({
            creator,
            ruleKey: 'autoExamSchedule',
            triggerSummary: `Auto-started exam "${exam.title}"`,
            targetCount: 1,
            pushSentCount: pushed,
        });
    }

    // 2. Auto-end LIVE exams when endsAt <= now
    const liveExpired = await CreatorExam.find({
        creatorId: { $in: creatorIds },
        status: 'LIVE',
        endsAt: { $ne: null, $lte: now },
    });
    for (const exam of liveExpired) {
        const creator = creatorMap.get(String(exam.creatorId));
        if (!creator) continue;
        const auto = await getOrCreateCreatorAutomation(creator);
        if (!auto?.autoExamSchedule?.enabled || !auto?.autoExamSchedule?.autoEnd) continue;

        exam.status = 'ENDED';
        exam.isLive = false;
        await exam.save();
        summary.examsEnded += 1;
        await logAutomation({
            creator,
            ruleKey: 'autoExamSchedule',
            triggerSummary: `Auto-ended exam "${exam.title}"`,
            targetCount: 1,
        });
    }

    // 3. Upcoming Exam Reminders
    const upcomingExams = await CreatorExam.find({
        creatorId: { $in: creatorIds },
        status: { $in: ['DRAFT', 'LIVE'] },
        scheduledAt: { $gt: now, $lte: new Date(now.getTime() + 24 * 60 * 60 * 1000) },
        reminderSentAt: null,
    });
    for (const exam of upcomingExams) {
        const creator = creatorMap.get(String(exam.creatorId));
        if (!creator) continue;
        const auto = await getOrCreateCreatorAutomation(creator);
        const rule = auto?.autoExamReminder;
        if (!rule?.enabled) continue;
        const minsLeft = (new Date(exam.scheduledAt).getTime() - now.getTime()) / 60_000;
        if (minsLeft > Number(rule.minutesBefore || 30)) continue;

        const q = rule.sendPush ? await consumePushQuota(creator, config) : { ok: true };
        const ann = await sendBrandedCreatorBroadcast({
            creator,
            title: `Reminder: ${exam.title} starts in ${Math.max(1, Math.round(minsLeft))} min`,
            message: `${exam.totalQuestions} MCQs • ${exam.durationMinutes} min. Be ready inside Creator's Hub!`,
            type: 'reminder',
            targetBatch: exam.batchName || '',
            examId: exam._id,
            sendPush: Boolean(rule.sendPush && q.ok),
        });
        exam.reminderSentAt = new Date();
        await exam.save();
        summary.examReminders += 1;
        await logAutomation({
            creator,
            ruleKey: 'autoExamReminder',
            triggerSummary: `Exam reminder sent for "${exam.title}"`,
            targetCount: ann?.recipientsCount || 0,
            pushSentCount: ann?.pushSentCount || 0,
        });
    }

    // 4. Scheduled Broadcast Announcements due now
    const dueAnnouncements = await CreatorAnnouncement.find({
        creatorId: { $in: creatorIds },
        status: 'scheduled',
        scheduledFor: { $ne: null, $lte: now },
    }).limit(25);
    for (const ann of dueAnnouncements) {
        const creator = creatorMap.get(String(ann.creatorId));
        if (!creator) continue;
        const gate = assertCreatorCanPublish(creator, null, 'send scheduled broadcast');
        if (!gate.ok) continue;

        const q = ann.sendPush ? await consumePushQuota(creator, config) : { ok: true };
        const studentIds = await resolveTargetStudentIds({
            creatorId: creator._id,
            audience: ann.audience || 'all',
            targetBatch: ann.targetBatch || '',
        });
        let pushSent = 0;
        let pushFail = 0;
        if (ann.sendPush && q.ok && studentIds.length > 0) {
            const p = await dispatchPushToStudentIds({
                creator,
                studentIds,
                title: ann.title,
                body: ann.message,
                examId: ann.examId,
            });
            pushSent = p.pushSentCount;
            pushFail = p.pushFailedCount;
        }
        ann.status = 'sent';
        ann.sentAt = new Date();
        ann.recipientsCount = studentIds.length;
        ann.pushSentCount = pushSent;
        ann.pushFailedCount = pushFail;
        await ann.save();
        summary.scheduledBroadcasts += 1;
        await logAutomation({
            creator,
            ruleKey: 'scheduledBroadcast',
            triggerSummary: `Dispatched scheduled broadcast "${ann.title}"`,
            targetCount: studentIds.length,
            pushSentCount: pushSent,
        });
    }

    // 5. Upcoming Event Reminders
    const upcomingEvents = await CreatorEvent.find({
        creatorId: { $in: creatorIds },
        status: 'scheduled',
        startAt: { $gt: now, $lte: new Date(now.getTime() + 24 * 60 * 60 * 1000) },
        reminderSentAt: null,
    });
    for (const ev of upcomingEvents) {
        const creator = creatorMap.get(String(ev.creatorId));
        if (!creator) continue;
        const auto = await getOrCreateCreatorAutomation(creator);
        if (!auto?.autoEventReminder?.enabled) continue;
        const minsBefore = ev.remindBeforeMinutes ?? auto.autoEventReminder.defaultMinutesBefore ?? 30;
        if (minsBefore <= 0) continue;
        const minsLeft = (new Date(ev.startAt).getTime() - now.getTime()) / 60_000;
        if (minsLeft > minsBefore) continue;

        const q = auto.autoEventReminder.sendPush ? await consumePushQuota(creator, config) : { ok: true };
        const ann = await sendBrandedCreatorBroadcast({
            creator,
            title: `Event starting in ${Math.max(1, Math.round(minsLeft))} min: ${ev.title}`,
            message: ev.description || `${ev.eventType.replace(/_/g, ' ')} starts soon. Open Creator's Hub to join!`,
            type: 'event',
            targetBatch: ev.batchName || '',
            eventId: ev._id,
            sendPush: Boolean(auto.autoEventReminder.sendPush && q.ok),
        });
        ev.reminderSentAt = new Date();
        await ev.save();
        summary.eventReminders += 1;
        await logAutomation({
            creator,
            ruleKey: 'autoEventReminder',
            triggerSummary: `Event reminder sent for "${ev.title}"`,
            targetCount: ann?.recipientsCount || 0,
            pushSentCount: ann?.pushSentCount || 0,
        });
    }

    // 6. Inactive Student Nudge — cursor-batched for lakh-scale cohorts on 1GB VPS
    const nudgeAutos = await CreatorAutomation.find({
        creatorId: { $in: creatorIds },
        'autoInactiveNudge.enabled': true,
        'autoInactiveNudge.lastRunDayKey': { $ne: dayKey },
    }).lean();
    for (const auto of nudgeAutos) {
        const creator = creatorMap.get(String(auto.creatorId));
        if (!creator) continue;
        const inactiveDays = Number(auto.autoInactiveNudge?.inactiveDays || 7);
        const cap = Math.max(10, Math.min(2000, Number(auto.autoInactiveNudge?.dailyBatchCap || 250)));
        const cutoff = new Date(now.getTime() - inactiveDays * 24 * 60 * 60 * 1000);
        const recentAttempts = await CreatorExamResult.distinct('studentId', {
            creatorId: creator._id,
            submittedAt: { $gte: cutoff },
        });
        const activeSet = new Set(recentAttempts.map(String));

        const cursor = CreatorMembership.find({ creatorId: creator._id, joinedAt: { $lte: cutoff } })
            .select('studentId')
            .sort({ joinedAt: 1 })
            .cursor({ batchSize: 100 });

        const targetIds = [];
        for await (const m of cursor) {
            const sid = String(m.studentId);
            if (!activeSet.has(sid)) {
                targetIds.push(sid);
                if (targetIds.length >= cap) break;
            }
        }

        let sent = 0;
        let pushed = 0;
        if (targetIds.length > 0) {
            const validOids = targetIds.filter((id) => mongoose.isValidObjectId(id));
            const users = validOids.length
                ? await User.find({ _id: { $in: validOids } }).select('name email').lean()
                : [];
            const userMap = new Map(users.map((u) => [String(u._id), u]));

            const docs = targetIds.map((sid) => {
                const u = userMap.get(sid);
                const name = u?.name || 'Student';
                return {
                    creatorId: creator._id,
                    creatorCode: creator.creatorCode || '',
                    studentId: sid,
                    studentName: name,
                    studentEmail: u?.email || '',
                    senderRole: 'automation',
                    sentBy: 'Automation',
                    type: 'nudge',
                    subject: auto.autoInactiveNudge.subject || 'We miss you in class!',
                    body: applyTemplate(auto.autoInactiveNudge.message, {
                        studentName: name,
                        orgName: creator.channelName || creator.name || 'Institute',
                    }),
                    isReadByStudent: false,
                    isReadByCreator: true,
                };
            });
            for (let i = 0; i < docs.length; i += 200) {
                await CreatorMessage.insertMany(docs.slice(i, i + 200), { ordered: false }).catch(() => {});
            }
            sent = docs.length;
            if (auto.autoInactiveNudge.sendPush) {
                const q = await consumePushQuota(creator, config).catch(() => ({ ok: false }));
                if (q?.ok) {
                    const pushRes = await dispatchPushToStudentIds({
                        creator,
                        studentIds: targetIds,
                        title: auto.autoInactiveNudge.subject || 'We miss you in class!',
                        body: applyTemplate(auto.autoInactiveNudge.message, {
                            studentName: 'Student',
                            orgName: creator.channelName || creator.name || 'Institute',
                        }),
                        route: `/creators-hub/hub?code=${creator.creatorCode}`,
                        type: 'creator_nudge',
                    }).catch(() => ({ pushSentCount: 0 }));
                    pushed = Number(pushRes?.pushSentCount || 0);
                }
            }
        }

        await CreatorAutomation.updateOne(
            { _id: auto._id },
            { $set: { 'autoInactiveNudge.lastRunDayKey': dayKey } }
        );
        summary.inactiveNudges += sent;
        if (sent > 0) {
            await logAutomation({
                creator,
                ruleKey: 'autoInactiveNudge',
                triggerSummary: `Nudged ${sent} inactive student(s) (${inactiveDays}+ days, batched)`,
                targetCount: sent,
                pushSentCount: pushed,
            });
        }
    }

    // 7. Free → Paid Upgrade Follow-Up — cursor-batched once per IST day
    const followAutos = await CreatorAutomation.find({
        creatorId: { $in: creatorIds },
        'autoFreeToPaidFollowUp.enabled': true,
        'autoFreeToPaidFollowUp.lastRunDayKey': { $ne: dayKey },
    }).lean();
    for (const auto of followAutos) {
        const creator = creatorMap.get(String(auto.creatorId));
        if (!creator) continue;
        const minDays = Number(auto.autoFreeToPaidFollowUp?.minDaysSinceJoin || 3);
        const cap = Math.max(10, Math.min(2000, Number(auto.autoFreeToPaidFollowUp?.dailyBatchCap || 200)));
        const cutoff = new Date(now.getTime() - minDays * 24 * 60 * 60 * 1000);
        const [paidEnrollIds, paidLedgerIds] = await Promise.all([
            CreatorEnrollment.distinct('userId', { creatorId: creator._id }),
            CreatorEarningLedger.distinct('studentId', { creatorId: creator._id }),
        ]);
        const paidSet = new Set([...paidEnrollIds.map(String), ...paidLedgerIds.map(String)]);

        const cursor = CreatorMembership.find({ creatorId: creator._id, joinedAt: { $lte: cutoff } })
            .select('studentId')
            .sort({ joinedAt: -1 })
            .cursor({ batchSize: 100 });

        const targetIds = [];
        for await (const m of cursor) {
            const sid = String(m.studentId);
            if (!paidSet.has(sid)) {
                targetIds.push(sid);
                if (targetIds.length >= cap) break;
            }
        }

        let sent = 0;
        let pushed = 0;
        if (targetIds.length > 0) {
            const validOids = targetIds.filter((id) => mongoose.isValidObjectId(id));
            const users = validOids.length
                ? await User.find({ _id: { $in: validOids } }).select('name email').lean()
                : [];
            const userMap = new Map(users.map((u) => [String(u._id), u]));

            const docs = targetIds.map((sid) => {
                const u = userMap.get(sid);
                const name = u?.name || 'Student';
                return {
                    creatorId: creator._id,
                    creatorCode: creator.creatorCode || '',
                    studentId: sid,
                    studentName: name,
                    studentEmail: u?.email || '',
                    senderRole: 'automation',
                    sentBy: 'Automation',
                    type: 'nudge',
                    subject: auto.autoFreeToPaidFollowUp.subject || 'Unlock Full Coaching & Mock Tests',
                    body: applyTemplate(auto.autoFreeToPaidFollowUp.message, {
                        studentName: name,
                        orgName: creator.channelName || creator.name || 'Institute',
                    }),
                    isReadByStudent: false,
                    isReadByCreator: true,
                };
            });
            for (let i = 0; i < docs.length; i += 200) {
                await CreatorMessage.insertMany(docs.slice(i, i + 200), { ordered: false }).catch(() => {});
            }
            sent = docs.length;
            if (auto.autoFreeToPaidFollowUp.sendPush) {
                const q = await consumePushQuota(creator, config).catch(() => ({ ok: false }));
                if (q?.ok) {
                    const pushRes = await dispatchPushToStudentIds({
                        creator,
                        studentIds: targetIds,
                        title: auto.autoFreeToPaidFollowUp.subject || 'Unlock Full Coaching & Mock Tests',
                        body: applyTemplate(auto.autoFreeToPaidFollowUp.message, {
                            studentName: 'Student',
                            orgName: creator.channelName || creator.name || 'Institute',
                        }),
                        route: `/creators-hub/hub?code=${creator.creatorCode}`,
                        type: 'creator_nudge',
                    }).catch(() => ({ pushSentCount: 0 }));
                    pushed = Number(pushRes?.pushSentCount || 0);
                }
            }
        }

        await CreatorAutomation.updateOne(
            { _id: auto._id },
            { $set: { 'autoFreeToPaidFollowUp.lastRunDayKey': dayKey } }
        );
        summary.freeToPaidFollowUps += sent;
        if (sent > 0) {
            await logAutomation({
                creator,
                ruleKey: 'autoFreeToPaidFollowUp',
                triggerSummary: `Sent Free→Paid follow-up to ${sent} student(s)`,
                targetCount: sent,
                pushSentCount: pushed,
            });
        }
    }

    return summary;
}
