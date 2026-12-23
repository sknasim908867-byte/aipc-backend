import Creator, { CreatorMembership } from '../models/Creator.js';
import CreatorExam from '../models/CreatorExam.js';
import CreatorExamResult from '../models/CreatorExamResult.js';
import CreatorAnnouncement from '../models/CreatorAnnouncement.js';
import CreatorEvent from '../models/CreatorEvent.js';
import CreatorAutomation, { CreatorAutomationLog } from '../models/CreatorAutomation.js';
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

    // 6. Inactive Student Nudge (once per IST day per creator when enabled)
    const nudgeAutos = await CreatorAutomation.find({
        creatorId: { $in: creatorIds },
        'autoInactiveNudge.enabled': true,
        'autoInactiveNudge.lastRunDayKey': { $ne: dayKey },
    }).lean();
    for (const auto of nudgeAutos) {
        const creator = creatorMap.get(String(auto.creatorId));
        if (!creator) continue;
        const inactiveDays = Number(auto.autoInactiveNudge?.inactiveDays || 7);
        const cutoff = new Date(now.getTime() - inactiveDays * 24 * 60 * 60 * 1000);
        const [members, recentAttempts] = await Promise.all([
            CreatorMembership.find({ creatorId: creator._id, joinedAt: { $lte: cutoff } }).populate('studentId', 'name email').lean(),
            CreatorExamResult.distinct('studentId', { creatorId: creator._id, submittedAt: { $gte: cutoff } }),
        ]);
        const activeSet = new Set(recentAttempts.map(String));
        const inactiveMembers = members.filter((m) => {
            const sid = m.studentId && typeof m.studentId === 'object' ? String(m.studentId._id) : String(m.studentId);
            return !activeSet.has(sid);
        }).slice(0, 50); // Cap per daily run to protect 1GB VPS & avoid spam

        let sent = 0;
        let pushed = 0;
        for (const m of inactiveMembers) {
            const u = m.studentId && typeof m.studentId === 'object' ? m.studentId : null;
            const sid = u ? String(u._id) : String(m.studentId);
            const name = u?.name || 'Student';
            const msg = await sendPersonalCreatorMessage({
                creator,
                studentId: sid,
                studentName: name,
                studentEmail: u?.email || '',
                subject: auto.autoInactiveNudge.subject || 'We miss you in class!',
                body: applyTemplate(auto.autoInactiveNudge.message, {
                    studentName: name,
                    orgName: creator.channelName || creator.name || 'Institute',
                }),
                type: 'nudge',
                senderRole: 'automation',
                sendPush: Boolean(auto.autoInactiveNudge.sendPush),
                sentBy: 'Automation',
            });
            sent += 1;
            if (msg?.pushSent) pushed += 1;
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
                triggerSummary: `Nudged ${sent} inactive student(s) (${inactiveDays}+ days)`,
                targetCount: sent,
                pushSentCount: pushed,
            });
        }
    }

    return summary;
}
