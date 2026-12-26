import crypto from 'crypto';
import mongoose from 'mongoose';
import Creator, { CreatorMembership } from '../models/Creator.js';
import CreatorExam from '../models/CreatorExam.js';
import CreatorAnnouncement from '../models/CreatorAnnouncement.js';
import CreatorReport from '../models/CreatorReport.js';
import sendEmail from '../utils/sendEmail.js';
import {
    assertCreatorCanPublish,
    buildCreatorQuotaSnapshot,
    consumePushQuota,
    getCreatorPlatformConfig,
    reserveAiQuestionQuotaAtomic,
    sendBrandedCreatorBroadcast,
    settleAiQuestionQuota,
} from '../services/creatorPlatformService.js';
import { generateCreatorQuestionsFromPrompt } from '../services/creatorAiQuestionService.js';

const CREATOR_PORTAL_URL = (process.env.CREATOR_PORTAL_URL || 'https://aipc-creator.aipcportal.in').replace(/\/+$/, '');

// ======================================================================================
// 🔐 CREATOR PASSWORD RESET (SELF-SERVICE)
// ======================================================================================

export async function forgotCreatorPassword(req, res) {
    try {
        const normalizedEmail = String(req.body?.email || '').toLowerCase().trim();
        if (!normalizedEmail) {
            return res.status(400).json({ success: false, message: 'Email address is required.' });
        }

        const creator = await Creator.findOne({ email: normalizedEmail });
        // Always return generic success message to prevent email enumeration
        if (!creator) {
            return res.json({
                success: true,
                message: 'If a Creator Studio account exists for this email, a reset link has been sent.',
            });
        }

        const rawToken = crypto.randomBytes(24).toString('hex');
        const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

        creator.resetPasswordTokenHash = tokenHash;
        creator.resetPasswordExpiresAt = new Date(Date.now() + 30 * 60 * 1000);
        await creator.save({ validateBeforeSave: false });

        const resetLink = `${CREATOR_PORTAL_URL}/login?resetToken=${encodeURIComponent(rawToken)}&email=${encodeURIComponent(normalizedEmail)}`;

        try {
            await sendEmail({
                email: normalizedEmail,
                subject: `Reset your ${creator.channelName || 'AIPC Creator Studio'} password`,
                message: `Hi ${creator.name || 'Educator'},\n\nUse the link below to reset your Creator Studio password (valid for 30 minutes):\n${resetLink}\n\nIf you did not request this, ignore this email.`,
                html: `
                    <div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#0f172a;color:#e2e8f0;border-radius:16px;">
                        <h2 style="margin:0 0 8px;color:#fff;">Password Reset Request</h2>
                        <p style="font-size:14px;line-height:1.6;">Hi <strong>${creator.name || 'Educator'}</strong>,</p>
                        <p style="font-size:14px;line-height:1.6;">Click the button below to reset your password for <strong>${creator.channelName || 'AIPC Creator Studio'}</strong>. This link expires in 30 minutes.</p>
                        <p style="margin:24px 0;">
                            <a href="${resetLink}" style="display:inline-block;background:#6366f1;color:#fff;text-decoration:none;padding:12px 24px;border-radius:10px;font-weight:700;">Reset Password</a>
                        </p>
                        <p style="font-size:12px;color:#94a3b8;word-break:break-all;">Or copy this link: ${resetLink}</p>
                    </div>
                `,
            });
        } catch (mailErr) {
            console.error('❌ [CREATOR FORGOT PW] email error:', mailErr?.message || mailErr);
            return res.status(503).json({
                success: false,
                message: 'Could not send reset email right now. Ask AIPC Admin to reset your password.',
            });
        }

        return res.json({
            success: true,
            message: 'Password reset link sent to your email (valid for 30 minutes).',
        });
    } catch (err) {
        console.error('❌ [CREATOR FORGOT PW] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to process password reset request.' });
    }
}

export async function resetCreatorPassword(req, res) {
    try {
        const email = String(req.body?.email || '').toLowerCase().trim();
        const token = String(req.body?.token || '').trim();
        const newPassword = String(req.body?.newPassword || '');

        if (!email || !token || newPassword.length < 6) {
            return res.status(400).json({
                success: false,
                message: 'Valid email, reset token, and new password (min 6 characters) are required.',
            });
        }

        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
        const creator = await Creator.findOne({
            email,
            resetPasswordTokenHash: tokenHash,
            resetPasswordExpiresAt: { $gt: new Date() },
        }).select('+resetPasswordTokenHash +resetPasswordExpiresAt');

        if (!creator) {
            return res.status(400).json({
                success: false,
                message: 'Reset link is invalid or expired. Please request a new one.',
            });
        }

        creator.password = newPassword;
        creator.authSource = 'local';
        creator.resetPasswordTokenHash = '';
        creator.resetPasswordExpiresAt = null;
        await creator.save();

        return res.json({
            success: true,
            message: 'Password reset successful! You can now sign in with your new password.',
        });
    } catch (err) {
        console.error('❌ [CREATOR RESET PW] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to reset password.' });
    }
}

// ======================================================================================
// 📊 QUOTAS & LIMITS
// ======================================================================================

export async function getCreatorQuotas(req, res) {
    try {
        const config = await getCreatorPlatformConfig();
        const freshCreator = await Creator.findById(req.creator._id).lean();
        const quotas = buildCreatorQuotaSnapshot(freshCreator || req.creator, config);
        return res.json({
            success: true,
            quotas,
            platformNotice: config?.globalNotice || '',
            maintenanceMode: Boolean(config?.maintenanceMode),
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load quotas.' });
    }
}

// ======================================================================================
// 🤖 DIRECT AI PROMPT QUESTION GENERATOR (GEMINI / CHATGPT)
// ======================================================================================

export async function aiGenerateExamQuestions(req, res) {
    try {
        const exam = await CreatorExam.findOne({
            _id: req.params.examId,
            creatorId: req.creator._id,
        });
        if (!exam) {
            return res.status(404).json({ success: false, message: 'Exam not found.' });
        }

        const config = await getCreatorPlatformConfig();
        const freshCreator = await Creator.findById(req.creator._id).lean();
        const gate = assertCreatorCanPublish(freshCreator || req.creator, null, 'use AI question generation');
        if (!gate.ok) {
            return res.status(gate.status).json({ success: false, message: gate.message });
        }

        const count = Math.max(1, Math.min(30, Math.floor(Number(req.body?.count) || 10)));
        const prompt = String(req.body?.prompt || '').trim();
        const difficulty = ['Easy', 'Medium', 'Hard'].includes(req.body?.difficulty)
            ? req.body.difficulty
            : 'Medium';
        const language = String(req.body?.language || 'English').trim().slice(0, 40);
        const subject = String(req.body?.subject || exam.subject || 'General').trim();
        const provider = String(req.body?.provider || 'auto').trim().toLowerCase();
        const autoSave = Boolean(req.body?.autoSave);

        if (prompt.length < 8) {
            return res.status(400).json({
                success: false,
                message: 'Please enter a topic/prompt of at least 8 characters (e.g. "10 SSC Polity MCQs on Fundamental Rights").',
            });
        }

        const preSnap = buildCreatorQuotaSnapshot(freshCreator || req.creator, config);
        const maxQ = preSnap.limits.maxQuestionsPerExam;
        if (autoSave && exam.questions.length + count > maxQ) {
            return res.status(400).json({
                success: false,
                message: `This exam can have at most ${maxQ} questions (currently ${exam.questions.length}).`,
                quotas: preSnap,
            });
        }

        const quotaCheck = await reserveAiQuestionQuotaAtomic(freshCreator || req.creator, config, count);
        if (!quotaCheck.ok) {
            return res.status(quotaCheck.status).json({
                success: false,
                errorCode: quotaCheck.errorCode || 'AI_QUOTA_EXCEEDED',
                message: quotaCheck.message,
                quotas: quotaCheck.snap,
            });
        }

        let questions = [];
        let providerUsed = 'Auto AI';
        try {
            const genRes = await generateCreatorQuestionsFromPrompt({
                userPrompt: prompt,
                count,
                difficulty,
                language,
                subject,
                provider,
                examTitle: exam.title,
                orgName: freshCreator?.channelName || req.creator.channelName,
            });
            questions = genRes.questions || [];
            providerUsed = genRes.providerUsed || 'Auto AI';
            await settleAiQuestionQuota(quotaCheck.reservation, questions.length, {
                refundRequest: questions.length === 0,
            });
        } catch (genErr) {
            await settleAiQuestionQuota(quotaCheck.reservation, 0, { refundRequest: true }).catch(() => {});
            throw genErr;
        }

        let updatedExam = null;
        if (autoSave) {
            exam.questions.push(...questions);
            if (!exam.source || exam.source === 'manual') exam.source = 'ai';
            await exam.save();
            updatedExam = exam;
        }

        const afterCreator = await Creator.findById(req.creator._id).lean();
        return res.json({
            success: true,
            message: autoSave
                ? `Generated & added ${questions.length} question(s) using ${providerUsed}.`
                : `Generated ${questions.length} question(s) using ${providerUsed}. Review and click "Add Selected".`,
            providerUsed,
            questions,
            exam: updatedExam,
            quotas: buildCreatorQuotaSnapshot(afterCreator || req.creator, config),
        });
    } catch (err) {
        console.error('❌ [CREATOR AI GEN] error:', err?.message || err);
        return res.status(400).json({
            success: false,
            message: err?.message || 'AI question generation failed.',
        });
    }
}

// ======================================================================================
// 🔔 BRANDED PUSH NOTIFICATIONS & MESSAGES (IN COLLEGE/COACHING/CHANNEL NAME)
// ======================================================================================

export async function listCreatorNotifications(req, res) {
    try {
        const config = await getCreatorPlatformConfig();
        const [announcements, freshCreator, totalStudents] = await Promise.all([
            CreatorAnnouncement.find({ creatorId: req.creator._id })
                .sort({ createdAt: -1 })
                .limit(60)
                .lean(),
            Creator.findById(req.creator._id).lean(),
            CreatorMembership.countDocuments({ creatorId: req.creator._id }),
        ]);

        return res.json({
            success: true,
            announcements: announcements.map((a) => {
                const readCount = Array.isArray(a.readByStudentIds) ? a.readByStudentIds.length : 0;
                const readRate = a.recipientsCount > 0 ? Math.round((readCount / a.recipientsCount) * 100) : 0;
                return { ...a, readCount, readRate };
            }),
            totalStudents,
            quotas: buildCreatorQuotaSnapshot(freshCreator || req.creator, config),
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load notifications.' });
    }
}

export async function sendCreatorNotification(req, res) {
    try {
        const title = String(req.body?.title || '').trim();
        const message = String(req.body?.message || '').trim();
        const type = ['announcement', 'exam_live', 'schedule', 'result', 'reminder', 'message', 'event'].includes(req.body?.type)
            ? req.body.type
            : 'announcement';
        const audience = ['all', 'batch', 'active', 'inactive', 'toppers', 'low_scorers'].includes(req.body?.audience)
            ? req.body.audience
            : 'all';
        const targetBatch = String(req.body?.targetBatch || '').trim();
        const examId = req.body?.examId && mongoose.isValidObjectId(req.body.examId) ? req.body.examId : null;
        const scheduledFor = req.body?.scheduledFor || null;
        const isScheduled = Boolean(
            scheduledFor &&
                !Number.isNaN(new Date(scheduledFor).getTime()) &&
                new Date(scheduledFor).getTime() > Date.now() + 30_000
        );
        const sendPush = req.body?.sendPush !== false;

        if (title.length < 3 || message.length < 5) {
            return res.status(400).json({
                success: false,
                message: 'Title (min 3 chars) and message (min 5 chars) are required.',
            });
        }

        const config = await getCreatorPlatformConfig();
        const freshCreator = await Creator.findById(req.creator._id).lean();
        const gate = assertCreatorCanPublish(freshCreator || req.creator, null, 'send notifications to students');
        if (!gate.ok) {
            return res.status(gate.status).json({ success: false, message: gate.message });
        }

        if (sendPush && !isScheduled) {
            const quotaRes = await consumePushQuota(freshCreator || req.creator, config);
            if (!quotaRes.ok) {
                return res.status(quotaRes.status).json({ success: false, message: quotaRes.message });
            }
        }

        const announcement = await sendBrandedCreatorBroadcast({
            creator: freshCreator || req.creator,
            title,
            message,
            type,
            audience,
            targetBatch,
            examId,
            scheduledFor,
            sendPush,
        });

        const afterCreator = await Creator.findById(req.creator._id).lean();
        return res.status(201).json({
            success: true,
            message: isScheduled
                ? `Broadcast scheduled for ${new Date(scheduledFor).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}!`
                : sendPush
                ? `Sent under "${(freshCreator || req.creator).channelName}" to ${announcement.recipientsCount} student(s) (${announcement.pushSentCount} push delivered).`
                : `Posted message to ${announcement.recipientsCount} student(s).`,
            announcement,
            quotas: buildCreatorQuotaSnapshot(afterCreator || req.creator, config),
        });
    } catch (err) {
        console.error('❌ [CREATOR NOTIFICATION] error:', err);
        return res.status(500).json({ success: false, message: err?.message || 'Failed to send notification.' });
    }
}

// ======================================================================================
// 🚨 STUDENT REPORTS — STEP 1: COACHING CENTER / CREATOR REVIEW
// ======================================================================================

export async function listCreatorReports(req, res) {
    try {
        const filter = { creatorId: req.creator._id };
        const status = String(req.query?.status || '').trim();
        if (['open', 'awaiting_admin_final', 'finalized'].includes(status)) {
            filter.workflowStatus = status;
        }
        const reports = await CreatorReport.find(filter)
            .sort({ createdAt: -1 })
            .limit(100)
            .lean();

        return res.json({ success: true, reports });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load student reports.' });
    }
}

export async function reviewCreatorReport(req, res) {
    try {
        const report = await CreatorReport.findOne({
            _id: req.params.reportId,
            creatorId: req.creator._id,
        });
        if (!report) {
            return res.status(404).json({ success: false, message: 'Report not found.' });
        }
        if (report.workflowStatus === 'finalized') {
            return res.status(409).json({
                success: false,
                message: 'This report has already been finalized by Platform Admin.',
            });
        }

        const creatorStatus = ['acknowledged', 'fixed', 'disputed'].includes(req.body?.creatorStatus)
            ? req.body.creatorStatus
            : 'acknowledged';
        const creatorNote = String(req.body?.creatorNote || '').trim();
        if (!creatorNote) {
            return res.status(400).json({
                success: false,
                message: 'Please write your response / action taken so Platform Admin can finalize this report.',
            });
        }

        report.creatorStatus = creatorStatus;
        report.creatorNote = creatorNote.slice(0, 1500);
        report.creatorReviewedAt = new Date();
        report.creatorReviewedBy = req.creator.name || req.creator.channelName;
        report.workflowStatus = 'awaiting_admin_final';
        await report.save();

        return res.json({
            success: true,
            message: 'Review submitted! Sent to AIPC Platform Admin for final decision.',
            report,
        });
    } catch (err) {
        return res.status(400).json({ success: false, message: err?.message || 'Failed to submit review.' });
    }
}

// ======================================================================================
// 📱 STUDENT APP & WEB HUB — ANNOUNCEMENTS & DUAL-ADMIN REPORT SUBMISSION
// ======================================================================================

export async function appGetStudentCreatorNotifications(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const memberships = await CreatorMembership.find({ studentId })
            .select('creatorId')
            .lean();
        const creatorIds = memberships.map((m) => m.creatorId);
        if (!creatorIds.length) {
            return res.json({ success: true, announcements: [] });
        }

        const announcements = await CreatorAnnouncement.find({ creatorId: { $in: creatorIds } })
            .sort({ createdAt: -1 })
            .limit(40)
            .lean();

        return res.json({ success: true, announcements });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load creator notifications.' });
    }
}

export async function appSubmitCreatorReport(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const {
            creatorCode,
            creatorId,
            examId,
            questionId,
            questionText,
            category,
            severity,
            description,
        } = req.body || {};

        const cleanDesc = String(description || '').trim();
        if (cleanDesc.length < 5) {
            return res.status(400).json({
                success: false,
                message: 'Please describe the issue in at least 5 characters.',
            });
        }

        let creator = null;
        if (creatorId && mongoose.isValidObjectId(creatorId)) {
            creator = await Creator.findById(creatorId).select('name channelName creatorCode').lean();
        } else if (creatorCode) {
            creator = await Creator.findOne({
                creatorCode: String(creatorCode).toUpperCase().trim(),
            })
                .select('name channelName creatorCode')
                .lean();
        }

        let exam = null;
        if (examId && mongoose.isValidObjectId(examId)) {
            exam = await CreatorExam.findById(examId).select('title creatorId creatorCode').lean();
            if (!creator && exam) {
                creator = await Creator.findById(exam.creatorId).select('name channelName creatorCode').lean();
            }
        }

        if (!creator) {
            return res.status(404).json({
                success: false,
                message: 'Could not find the coaching center / creator for this report.',
            });
        }

        const report = await CreatorReport.create({
            creatorId: creator._id,
            creatorCode: creator.creatorCode,
            creatorChannelName: creator.channelName || creator.name || '',
            examId: exam?._id || null,
            examTitle: exam?.title || '',
            questionId: String(questionId || '').trim(),
            questionText: String(questionText || '').trim().slice(0, 1000),
            studentId,
            studentName: req.user.name || 'Student',
            studentEmail: req.user.email || '',
            category: ['wrong_question', 'wrong_answer', 'exam_issue', 'coaching_conduct', 'payment_fraud', 'other'].includes(category)
                ? category
                : 'wrong_question',
            severity: ['low', 'medium', 'high'].includes(severity) ? severity : 'medium',
            description: cleanDesc.slice(0, 2000),
            workflowStatus: 'open',
        });

        await Creator.updateOne(
            { _id: creator._id },
            { $inc: { 'usage.totalReportsReceived': 1 } }
        ).catch(() => {});

        return res.status(201).json({
            success: true,
            message: `Report submitted to ${creator.channelName || 'the creator'} and AIPC Admin. Both will review it before final resolution.`,
            report,
        });
    } catch (err) {
        console.error('❌ [APP CREATOR REPORT] error:', err);
        return res.status(400).json({ success: false, message: err?.message || 'Failed to submit report.' });
    }
}

export async function appGetMyCreatorReports(req, res) {
    try {
        const studentId = String(req.user.id || req.user._id);
        const reports = await CreatorReport.find({ studentId })
            .sort({ createdAt: -1 })
            .limit(40)
            .lean();

        return res.json({ success: true, reports });
    } catch (err) {
        return res.status(500).json({ success: false, message: 'Failed to load your reports.' });
    }
}
