import mongoose from 'mongoose';

const creatorReportSchema = new mongoose.Schema(
    {
        creatorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Creator',
            required: true,
            index: true,
        },
        creatorCode: {
            type: String,
            required: true,
            uppercase: true,
            trim: true,
            index: true,
        },
        creatorChannelName: {
            type: String,
            default: '',
            trim: true,
        },
        reporterRole: {
            type: String,
            enum: ['student', 'teacher'],
            default: 'student',
            index: true,
        },
        itemType: {
            type: String,
            enum: ['general', 'exam', 'playlist', 'class', 'material', 'payout'],
            default: 'general',
        },
        itemId: {
            type: mongoose.Schema.Types.ObjectId,
            default: null,
        },
        itemTitle: {
            type: String,
            default: '',
            trim: true,
        },
        examId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'CreatorExam',
            default: null,
        },
        examTitle: {
            type: String,
            default: '',
            trim: true,
        },
        questionId: {
            type: String,
            default: '',
            trim: true,
        },
        questionText: {
            type: String,
            default: '',
            trim: true,
            maxlength: [1000, 'Question snippet too long'],
        },
        studentId: {
            type: String,
            ref: 'User',
            required: true,
            index: true,
        },
        studentName: {
            type: String,
            default: 'Student',
            trim: true,
        },
        studentEmail: {
            type: String,
            default: '',
            trim: true,
        },
        category: {
            type: String,
            enum: [
                'wrong_question',
                'wrong_answer',
                'exam_issue',
                'coaching_conduct',
                'payment_fraud',
                'content_mismatch',
                'missing_class',
                'student_piracy',
                'student_abuse',
                'other',
            ],
            default: 'wrong_question',
        },
        fraudFlags: {
            escrowFreezeApplied: { type: Boolean, default: false },
            heldLedgerIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'CreatorEarningLedger' }],
            hasVerifiedEnrollment: { type: Boolean, default: false },
            studentAccessBlocked: { type: Boolean, default: false },
        },
        severity: {
            type: String,
            enum: ['low', 'medium', 'high'],
            default: 'medium',
        },
        description: {
            type: String,
            required: [true, 'Report description is required'],
            trim: true,
            minlength: [5, 'Please describe the issue (at least 5 characters).'],
            maxlength: [2000, 'Description cannot exceed 2000 characters'],
        },
        // Step 1: Coaching Center / Creator review
        creatorStatus: {
            type: String,
            enum: ['pending', 'acknowledged', 'fixed', 'disputed'],
            default: 'pending',
        },
        creatorNote: {
            type: String,
            default: '',
            trim: true,
            maxlength: [1500, 'Creator note cannot exceed 1500 characters'],
        },
        creatorReviewedAt: {
            type: Date,
            default: null,
        },
        creatorReviewedBy: {
            type: String,
            default: '',
        },
        // Step 2: Platform Admin final ruling (dual-admin finalization)
        adminStatus: {
            type: String,
            enum: ['pending', 'approved_fix', 'action_taken', 'dismissed'],
            default: 'pending',
        },
        adminNote: {
            type: String,
            default: '',
            trim: true,
            maxlength: [1500, 'Admin note cannot exceed 1500 characters'],
        },
        adminFinalAction: {
            type: String,
            enum: ['none', 'warning', 'hold_creator', 'block_creator', 'end_exam', 'release_escrow_hold'],
            default: 'none',
        },
        adminReviewedAt: {
            type: Date,
            default: null,
        },
        adminReviewedBy: {
            type: String,
            default: '',
        },
        workflowStatus: {
            type: String,
            enum: ['open', 'awaiting_admin_final', 'finalized'],
            default: 'open',
            index: true,
        },
        finalizedAt: {
            type: Date,
            default: null,
        },
    },
    { timestamps: true }
);

creatorReportSchema.index({ creatorId: 1, createdAt: -1 });
creatorReportSchema.index({ workflowStatus: 1, createdAt: -1 });

const CreatorReport =
    mongoose.models.CreatorReport || mongoose.model('CreatorReport', creatorReportSchema);

export default CreatorReport;
