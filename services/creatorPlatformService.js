import Creator, { CreatorMembership } from '../models/Creator.js';
import CreatorAnnouncement from '../models/CreatorAnnouncement.js';
import CreatorMessage from '../models/CreatorMessage.js';
import CreatorExamResult from '../models/CreatorExamResult.js';
import CreatorPlatformConfig, { DEFAULT_CREATOR_LIMITS } from '../models/CreatorPlatformConfig.js';
import User from '../models/userModel.js';
import {
    collectFcmTokensFromLeanUser,
    sendMulticastPush,
    sendPushNotification,
} from './pushNotification.js';

let _cachedConfig = null;
let _cachedConfigAt = 0;
const CONFIG_CACHE_MS = 30_000;

export function getIstDayKey(date = new Date()) {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).format(date);
}

export function getIstMonthKey(date = new Date()) {
    return getIstDayKey(date).slice(0, 7);
}

export async function getCreatorPlatformConfig(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && _cachedConfig && now - _cachedConfigAt < CONFIG_CACHE_MS) {
        return _cachedConfig;
    }
    let cfg = await CreatorPlatformConfig.findOne({ key: 'default' }).lean();
    if (!cfg) {
        cfg = await CreatorPlatformConfig.findOneAndUpdate(
            { key: 'default' },
            { $setOnInsert: { key: 'default', defaultLimits: DEFAULT_CREATOR_LIMITS } },
            { new: true, upsert: true, lean: true }
        );
    }
    _cachedConfig = cfg;
    _cachedConfigAt = now;
    return cfg;
}

export function invalidateCreatorPlatformConfigCache() {
    _cachedConfig = null;
    _cachedConfigAt = 0;
}

export function resolveCreatorLimits(creator, config) {
    const defaults = { ...DEFAULT_CREATOR_LIMITS, ...(config?.defaultLimits || {}) };
    const overrides = creator?.limits || {};
    const out = {};
    for (const key of Object.keys(DEFAULT_CREATOR_LIMITS)) {
        const val = overrides[key];
        out[key] = val === null || val === undefined ? defaults[key] : val;
    }
    return out;
}

export function buildCreatorQuotaSnapshot(creator, config) {
    const limits = resolveCreatorLimits(creator, config);
    const dayKey = getIstDayKey();
    const monthKey = getIstMonthKey();
    const u = creator?.usage || {};

    const pushSentToday = u.pushDayKey === dayKey ? Number(u.pushSentToday || 0) : 0;
    const pushSentMonth = u.pushMonthKey === monthKey ? Number(u.pushSentMonth || 0) : 0;
    const aiQuestionsToday = u.aiDayKey === dayKey ? Number(u.aiQuestionsToday || 0) : 0;
    const aiQuestionsMonth = u.aiMonthKey === monthKey ? Number(u.aiQuestionsMonth || 0) : 0;

    return {
        limits,
        usage: {
            pushSentToday,
            pushSentMonth,
            totalPushSent: Number(u.totalPushSent || 0),
            aiQuestionsToday,
            aiQuestionsMonth,
            totalAiQuestions: Number(u.totalAiQuestions || 0),
            totalReportsReceived: Number(u.totalReportsReceived || 0),
        },
        remaining: {
            pushToday: Math.max(0, limits.dailyPushLimit - pushSentToday),
            pushMonth: Math.max(0, limits.monthlyPushLimit - pushSentMonth),
            aiQuestionsToday: Math.max(0, limits.dailyAiQuestionLimit - aiQuestionsToday),
            aiQuestionsMonth: Math.max(0, limits.monthlyAiQuestionLimit - aiQuestionsMonth),
        },
        dayKey,
        monthKey,
        approvalStatus: creator?.approvalStatus || 'approved',
        statusReason: creator?.statusReason || '',
    };
}

export function assertCreatorCanPublish(creator, limits, actionLabel = 'perform this action') {
    const status = creator?.approvalStatus || 'approved';
    if (creator?.isActive === false || status === 'blocked') {
        return {
            ok: false,
            status: 403,
            message: creator?.statusReason
                ? `Account blocked: ${creator.statusReason}`
                : 'Your Creator Studio account is blocked by admin.',
        };
    }
    if (status === 'hold') {
        return {
            ok: false,
            status: 403,
            message: creator?.statusReason
                ? `Account on hold: ${creator.statusReason}`
                : `Your account is temporarily on hold by admin and cannot ${actionLabel}.`,
        };
    }
    if (status === 'pending') {
        return {
            ok: false,
            status: 403,
            message: `Your institution/channel is pending admin approval. You cannot ${actionLabel} until approved.`,
        };
    }
    if (limits && actionLabel === 'publish live exams' && limits.canGoLive === false) {
        return {
            ok: false,
            status: 403,
            message: 'Live exam publishing is currently disabled for your studio by admin.',
        };
    }
    return { ok: true };
}

export async function consumePushQuota(creator, config) {
    const snap = buildCreatorQuotaSnapshot(creator, config);
    if (snap.limits.canSendPush === false) {
        return {
            ok: false,
            status: 403,
            message: 'Push notifications are currently disabled for your studio by admin.',
        };
    }
    if (snap.usage.pushSentToday >= snap.limits.dailyPushLimit) {
        return {
            ok: false,
            status: 429,
            message: `Daily push notification limit reached (${snap.limits.dailyPushLimit}/day). Contact admin to increase your limit.`,
        };
    }
    if (snap.usage.pushSentMonth >= snap.limits.monthlyPushLimit) {
        return {
            ok: false,
            status: 429,
            message: `Monthly push notification limit reached (${snap.limits.monthlyPushLimit}/month). Contact admin to increase your limit.`,
        };
    }

    await Creator.updateOne(
        { _id: creator._id },
        {
            $set: {
                'usage.pushDayKey': snap.dayKey,
                'usage.pushSentToday': snap.usage.pushSentToday + 1,
                'usage.pushMonthKey': snap.monthKey,
                'usage.pushSentMonth': snap.usage.pushSentMonth + 1,
            },
            $inc: { 'usage.totalPushSent': 1 },
        }
    );

    return { ok: true, snap };
}

export async function consumeAiQuestionQuota(creator, config, requestedCount) {
    const snap = buildCreatorQuotaSnapshot(creator, config);
    if (snap.limits.canUseAiGenerator === false) {
        return {
            ok: false,
            status: 403,
            message: 'AI Question Generator is disabled for your studio by admin.',
        };
    }
    const n = Math.max(1, Number(requestedCount) || 1);
    if (snap.usage.aiQuestionsToday + n > snap.limits.dailyAiQuestionLimit) {
        return {
            ok: false,
            status: 429,
            message: `Daily AI question limit exceeded (${snap.usage.aiQuestionsToday}/${snap.limits.dailyAiQuestionLimit} used today; requested ${n}).`,
        };
    }
    if (snap.usage.aiQuestionsMonth + n > snap.limits.monthlyAiQuestionLimit) {
        return {
            ok: false,
            status: 429,
            message: `Monthly AI question limit exceeded (${snap.usage.aiQuestionsMonth}/${snap.limits.monthlyAiQuestionLimit} used this month; requested ${n}).`,
        };
    }

    return { ok: true, snap };
}

export async function recordAiQuestionsGenerated(creator, count) {
    const n = Math.max(0, Number(count) || 0);
    if (!n) return;
    const dayKey = getIstDayKey();
    const monthKey = getIstMonthKey();
    const fresh = await Creator.findById(creator._id).select('usage').lean();
    const u = fresh?.usage || {};
    const nextToday = (u.aiDayKey === dayKey ? Number(u.aiQuestionsToday || 0) : 0) + n;
    const nextMonth = (u.aiMonthKey === monthKey ? Number(u.aiQuestionsMonth || 0) : 0) + n;

    await Creator.updateOne(
        { _id: creator._id },
        {
            $set: {
                'usage.aiDayKey': dayKey,
                'usage.aiQuestionsToday': nextToday,
                'usage.aiMonthKey': monthKey,
                'usage.aiQuestionsMonth': nextMonth,
            },
            $inc: { 'usage.totalAiQuestions': n },
        }
    );
}

export async function resolveTargetStudentIds({ creatorId, audience = 'all', targetBatch = '' }) {
    const memberships = await CreatorMembership.find({ creatorId })
        .select('studentId joinedAt')
        .lean();
    const allIds = [...new Set(memberships.map((m) => String(m.studentId)).filter(Boolean))];
    if (!allIds.length || audience === 'all') return allIds;

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const results = await CreatorExamResult.aggregate([
        { $match: { creatorId } },
        {
            $group: {
                _id: '$studentId',
                attempts: { $sum: 1 },
                avgPct: { $avg: '$percentage' },
                lastAttemptAt: { $max: '$submittedAt' },
            },
        },
    ]);
    const statsByStudent = new Map(results.map((r) => [String(r._id), r]));

    if (audience === 'active') {
        return allIds.filter((sid) => {
            const st = statsByStudent.get(sid);
            return st && st.lastAttemptAt && new Date(st.lastAttemptAt) >= sevenDaysAgo;
        });
    }
    if (audience === 'inactive') {
        return allIds.filter((sid) => {
            const st = statsByStudent.get(sid);
            return !st || !st.lastAttemptAt || new Date(st.lastAttemptAt) < sevenDaysAgo;
        });
    }
    if (audience === 'toppers') {
        return allIds.filter((sid) => {
            const st = statsByStudent.get(sid);
            return st && st.avgPct >= 75;
        });
    }
    if (audience === 'low_scorers') {
        return allIds.filter((sid) => {
            const st = statsByStudent.get(sid);
            return st && st.attempts > 0 && st.avgPct < 45;
        });
    }
    // For 'batch', fall back to all members unless membership has batch metadata
    return allIds;
}

export async function sendPersonalCreatorMessage({
    creator,
    studentId,
    studentName = 'Student',
    studentEmail = '',
    subject = '',
    body,
    type = 'direct',
    examId = null,
    senderRole = 'creator',
    sendPush = true,
    sentBy = '',
}) {
    const orgName = String(creator?.channelName || creator?.name || 'Creator Studio').trim();
    const cleanBody = String(body || '').trim().slice(0, 2500);
    const cleanSubject = String(subject || '').trim().slice(0, 140);
    const sid = String(studentId || '').trim();
    if (!sid || !cleanBody) throw new Error('Student and message body are required.');

    let pushSent = false;
    if (sendPush && senderRole !== 'student') {
        try {
            const u = await User.findById(sid).select('fcmToken fcmTokens').lean();
            const tokens = u ? collectFcmTokensFromLeanUser(u) : [];
            if (tokens.length > 0) {
                const payload = {
                    title: `${orgName}${cleanSubject ? ` • ${cleanSubject}` : ''}`.slice(0, 120),
                    body: cleanBody.slice(0, 220),
                    type: 'creator_personal_message',
                    route: `/creators-hub?tab=messages&code=${creator.creatorCode}`,
                    creatorCode: String(creator.creatorCode || ''),
                    orgName,
                };
                if (tokens.length === 1) {
                    await sendPushNotification(tokens[0], payload);
                } else {
                    await sendMulticastPush(tokens, payload);
                }
                pushSent = true;
            }
        } catch (err) {
            console.warn('[CreatorDM] FCM error:', err?.message || err);
        }
    }

    const msg = await CreatorMessage.create({
        creatorId: creator._id,
        creatorCode: creator.creatorCode,
        orgName,
        brandColor: creator.brandColor || '#6366f1',
        studentId: sid,
        studentName: String(studentName || 'Student').trim(),
        studentEmail: String(studentEmail || '').trim(),
        senderRole,
        subject: cleanSubject,
        body: cleanBody,
        type,
        examId: examId || null,
        pushSent,
        readByCreatorAt: senderRole === 'creator' || senderRole === 'automation' ? new Date() : null,
        readByStudentAt: senderRole === 'student' ? new Date() : null,
        sentBy: sentBy || (senderRole === 'automation' ? 'Automation' : creator.name || orgName),
    });

    return msg;
}

export async function dispatchPushToStudentIds({ creator, studentIds, title, body, route, type = 'creator_broadcast', examId = null }) {
    const orgName = String(creator?.channelName || creator?.name || 'Creator Studio').trim();
    let pushSentCount = 0;
    let pushFailedCount = 0;
    if (!studentIds.length) return { pushSentCount, pushFailedCount };

    const allTokens = new Set();
    const CHUNK = 500;
    for (let i = 0; i < studentIds.length; i += CHUNK) {
        const slice = studentIds.slice(i, i + CHUNK);
        const users = await User.find({ _id: { $in: slice } })
            .select('fcmToken fcmTokens')
            .lean();
        for (const u of users) {
            for (const tok of collectFcmTokensFromLeanUser(u)) {
                allTokens.add(tok);
            }
        }
    }

    const tokensArr = [...allTokens];
    const pushTitle = String(title || '').toLowerCase().includes(orgName.toLowerCase())
        ? String(title)
        : `${orgName} • ${title}`;

    const payload = {
        title: pushTitle.slice(0, 120),
        body: String(body || '').slice(0, 220),
        type,
        route: route || (examId ? `/creators-hub/live-exam?examId=${examId}` : `/creators-hub/hub?code=${creator.creatorCode}`),
        creatorCode: String(creator.creatorCode || ''),
        orgName,
        examId: examId ? String(examId) : '',
        badge: orgName,
    };

    const FCM_CHUNK = 450;
    for (let i = 0; i < tokensArr.length; i += FCM_CHUNK) {
        const batch = tokensArr.slice(i, i + FCM_CHUNK);
        try {
            if (batch.length === 1) {
                await sendPushNotification(batch[0], payload);
                pushSentCount += 1;
            } else {
                const res = await sendMulticastPush(batch, payload);
                if (res && typeof res.successCount === 'number') {
                    pushSentCount += res.successCount;
                    pushFailedCount += Number(res.failureCount || 0);
                } else {
                    pushSentCount += batch.length;
                }
            }
        } catch (err) {
            console.warn('[CreatorBroadcast] FCM chunk error:', err?.message || err);
            pushFailedCount += batch.length;
        }
    }
    return { pushSentCount, pushFailedCount };
}

/**
 * Create a branded in-app announcement AND optionally send FCM push notifications
 * branded with the coaching center / school / college / YouTube channel name!
 * Supports audience targeting (all | batch | active | inactive | toppers | low_scorers)
 * and optional future scheduling via scheduledFor.
 */
export async function sendBrandedCreatorBroadcast({
    creator,
    title,
    message,
    type = 'announcement',
    audience = 'all',
    targetBatch = '',
    examId = null,
    eventId = null,
    scheduledFor = null,
    sendPush = true,
}) {
    const orgName = String(creator?.channelName || creator?.name || 'Creator Studio').trim();
    const cleanTitle = String(title || '').trim().slice(0, 160);
    const cleanMessage = String(message || '').trim().slice(0, 2000);
    const validAudience = ['all', 'batch', 'active', 'inactive', 'toppers', 'low_scorers'].includes(audience)
        ? audience
        : 'all';

    const schedDate = scheduledFor ? new Date(scheduledFor) : null;
    const isFuture = schedDate && !Number.isNaN(schedDate.getTime()) && schedDate.getTime() > Date.now() + 30_000;

    if (isFuture) {
        return CreatorAnnouncement.create({
            creatorId: creator._id,
            creatorCode: creator.creatorCode,
            orgName,
            orgType: creator.orgType || 'coaching',
            brandColor: creator.brandColor || '#6366f1',
            avatarUrl: creator.avatarUrl || '',
            title: cleanTitle,
            message: cleanMessage,
            type,
            audience: validAudience,
            targetBatch: String(targetBatch || '').trim(),
            examId: examId || null,
            eventId: eventId || null,
            status: 'scheduled',
            scheduledFor: schedDate,
            sentAt: null,
            sendPush: Boolean(sendPush),
            recipientsCount: 0,
            pushSentCount: 0,
            pushFailedCount: 0,
            sentBy: creator.name || orgName,
        });
    }

    const studentIds = await resolveTargetStudentIds({
        creatorId: creator._id,
        audience: validAudience,
        targetBatch,
    });

    let pushSentCount = 0;
    let pushFailedCount = 0;
    if (sendPush && studentIds.length > 0) {
        const res = await dispatchPushToStudentIds({
            creator,
            studentIds,
            title: cleanTitle,
            body: cleanMessage,
            examId,
            type: 'creator_broadcast',
        });
        pushSentCount = res.pushSentCount;
        pushFailedCount = res.pushFailedCount;
    }

    return CreatorAnnouncement.create({
        creatorId: creator._id,
        creatorCode: creator.creatorCode,
        orgName,
        orgType: creator.orgType || 'coaching',
        brandColor: creator.brandColor || '#6366f1',
        avatarUrl: creator.avatarUrl || '',
        title: cleanTitle,
        message: cleanMessage,
        type,
        audience: validAudience,
        targetBatch: String(targetBatch || '').trim(),
        examId: examId || null,
        eventId: eventId || null,
        status: 'sent',
        scheduledFor: null,
        sentAt: new Date(),
        sendPush: Boolean(sendPush),
        recipientsCount: studentIds.length,
        pushSentCount,
        pushFailedCount,
        sentBy: creator.name || orgName,
    });
}
