import mongoose from 'mongoose';
import QuestionReport from '../models/QuestionReport.js';
import QuestionBank from '../models/QuestionBank.js';
import User from '../models/userModel.js';
import { sendPushNotification } from '../services/pushNotification.js';

function findQuestionSnapshot(bank, questionIdStr) {
    const id = String(questionIdStr);
    const match = (q) => q && (String(q._id) === id || String(q.id) === id);
    for (const q of bank.questions || []) {
        if (match(q)) return q;
    }
    for (const sec of bank.sections || []) {
        for (const q of sec.questions || []) {
            if (match(q)) return q;
        }
    }
    return null;
}

/**
 * POST /api/v1/reports/question
 */
export const submitQuestionReport = async (req, res) => {
    try {
        const { questionId, bankId, issueDescription } = req.body || {};
        const uid = req.user?.id || req.user?._id;
        if (!uid) {
            return res.status(401).json({ success: false, message: 'Not authorized.' });
        }
        const qid = typeof questionId === 'string' ? questionId.trim() : String(questionId || '').trim();
        if (!qid) {
            return res.status(400).json({ success: false, message: 'questionId is required.' });
        }
        if (!bankId || !mongoose.isValidObjectId(String(bankId))) {
            return res.status(400).json({ success: false, message: 'Valid bankId is required.' });
        }
        const desc = typeof issueDescription === 'string' ? issueDescription.trim() : '';
        if (!desc || desc.length < 3) {
            return res.status(400).json({ success: false, message: 'issueDescription must be at least 3 characters.' });
        }

        const exists = await QuestionBank.exists({ _id: bankId });
        if (!exists) {
            return res.status(404).json({ success: false, message: 'Question bank not found.' });
        }

        const doc = await QuestionReport.create({
            questionId: qid.slice(0, 128),
            bankId,
            userId: uid,
            issueDescription: desc.slice(0, 4000),
        });

        return res.status(201).json({
            success: true,
            reportId: doc._id,
            message: 'Report submitted.',
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
};

/**
 * GET /api/v1/admin/reports
 */
export const listAdminQuestionReports = async (req, res) => {
    try {
        const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit), 10) || 50));
        const reports = await QuestionReport.find()
            .sort({ createdAt: -1 })
            .limit(limit)
            .populate('userId', 'name email')
            .populate('bankId', 'title slug')
            .lean();

        const bankIds = [
            ...new Set(
                reports
                    .map((r) => {
                        const b = r.bankId;
                        if (!b) return null;
                        return String(b._id ?? b);
                    })
                    .filter(Boolean),
            ),
        ];
        const banks =
            bankIds.length > 0
                ? await QuestionBank.find({ _id: { $in: bankIds } })
                      .select(
                          'title slug questions._id questions.text questions.type questions.topic sections.questions._id sections.questions.text sections.questions.type sections.questions.topic',
                      )
                      .lean()
                : [];
        const bankMap = new Map(banks.map((b) => [String(b._id), b]));

        const enriched = reports.map((r) => {
            const bRef = r.bankId;
            const bid = bRef ? String(bRef._id ?? bRef) : null;
            const bank = bid ? bankMap.get(bid) : null;
            const qSnap = bank ? findQuestionSnapshot(bank, r.questionId) : null;
            let questionPreview = null;
            if (qSnap) {
                questionPreview = {
                    _id: qSnap._id,
                    text: typeof qSnap.text === 'string' ? qSnap.text.slice(0, 500) : String(qSnap.text || '').slice(0, 500),
                    type: qSnap.type,
                    topic: qSnap.topic,
                };
            }
            return {
                ...r,
                questionDetails: questionPreview,
            };
        });

        return res.json({ success: true, count: enriched.length, reports: enriched });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
};

const REPORT_STATUSES = ['Pending', 'Resolved'];

/**
 * PATCH /api/v1/admin/reports/:id
 * Body: { adminReply?: string, status?: 'Pending' | 'Resolved' }
 * Sends push when adminReply is provided and non-empty.
 */
export const patchAdminQuestionReport = async (req, res) => {
    try {
        const { id } = req.params;
        const { adminReply, status } = req.body || {};

        if (!mongoose.isValidObjectId(String(id))) {
            return res.status(400).json({ success: false, message: 'Invalid report id.' });
        }

        const report = await QuestionReport.findById(id);
        if (!report) {
            return res.status(404).json({ success: false, message: 'Report not found.' });
        }

        let shouldNotify = false;
        const replyInBody = adminReply !== undefined;
        const trimmedReply = replyInBody ? String(adminReply || '').trim().slice(0, 2000) : '';

        if (replyInBody) {
            report.adminReply = trimmedReply;
            shouldNotify = trimmedReply.length > 0;
        }

        if (status !== undefined) {
            const s = String(status);
            if (!REPORT_STATUSES.includes(s)) {
                return res.status(400).json({ success: false, message: 'Invalid status.' });
            }
            report.status = s;
        }

        await report.save();

        if (shouldNotify) {
            const user = await User.findById(report.userId).select('fcmToken').lean();
            if (user?.fcmToken) {
                const body =
                    trimmedReply.length > 160 ? `${trimmedReply.slice(0, 160)}…` : trimmedReply;
                await sendPushNotification(user.fcmToken, {
                    title: 'Question report: reply from team',
                    body,
                    link: '/notifications',
                    type: 'system',
                }).catch(() => {});
            }
        }

        const populated = await QuestionReport.findById(report._id)
            .populate('userId', 'name email')
            .populate('bankId', 'title slug')
            .lean();

        return res.json({ success: true, report: populated });
    } catch (err) {
        return res.status(500).json({ success: false, message: err?.message || 'Server error.' });
    }
};
