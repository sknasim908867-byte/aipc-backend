import mongoose from 'mongoose';

/**
 * Atomic, Idempotent Teacher Commerce & Audit Ledger Models
 *  1. CreatorEnrollment     — grants student access to a paid playlist/class/material/exam
 *  2. CreatorOrder          — server-authoritative Razorpay order record
 *  3. CreatorEarningLedger  — immutable per-sale financial split + 30-day settlement lock
 *  4. CreatorPayoutRequest  — teacher withdrawal request (min ₹500, 5% withdrawal fee, 16-20 business days)
 *  5. CreatorActivityAlert  — real-time teacher bell alerts
 */

const ITEM_TYPES = ['playlist', 'class', 'material', 'exam'];

const creatorEnrollmentSchema = new mongoose.Schema(
    {
        userId: { type: String, required: true, index: true },
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', required: true, index: true },
        creatorCode: { type: String, required: true, uppercase: true, trim: true },
        itemType: { type: String, enum: ITEM_TYPES, required: true },
        itemId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
        itemTitle: { type: String, default: '' },
        orderId: { type: String, default: '' },
        paymentId: { type: String, default: '' },
        amountPaidPaise: { type: Number, default: 0, min: 0 },
        grantedAt: { type: Date, default: Date.now },
    },
    { timestamps: true }
);
creatorEnrollmentSchema.index({ userId: 1, itemType: 1, itemId: 1 }, { unique: true });
creatorEnrollmentSchema.index({ userId: 1, creatorId: 1 });
creatorEnrollmentSchema.index({ creatorId: 1, itemType: 1 });

const creatorOrderSchema = new mongoose.Schema(
    {
        orderId: { type: String, required: true, unique: true, index: true },
        userId: { type: String, required: true, index: true },
        studentName: { type: String, default: '' },
        studentEmail: { type: String, default: '' },
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', required: true, index: true },
        creatorCode: { type: String, required: true, uppercase: true, trim: true },
        itemType: { type: String, enum: ITEM_TYPES, required: true },
        itemId: { type: mongoose.Schema.Types.ObjectId, required: true },
        itemTitle: { type: String, required: true },
        grossAmountPaise: { type: Number, required: true, min: 100 },
        currency: { type: String, default: 'INR' },
        status: { type: String, enum: ['created', 'paid', 'failed'], default: 'created', index: true },
        razorpayPaymentId: { type: String },
        paidAt: { type: Date, default: null },
        source: { type: String, default: '' },
    },
    { timestamps: true }
);
creatorOrderSchema.index(
    { razorpayPaymentId: 1 },
    { unique: true, partialFilterExpression: { razorpayPaymentId: { $type: 'string', $gt: '' } } }
);
creatorOrderSchema.index({ userId: 1, itemType: 1, itemId: 1, status: 1 });
creatorOrderSchema.index({ creatorId: 1, createdAt: -1 });

const creatorEarningLedgerSchema = new mongoose.Schema(
    {
        orderId: { type: String, required: true, unique: true, index: true },
        razorpayPaymentId: { type: String, default: '', index: true },
        studentId: { type: String, required: true, index: true },
        studentName: { type: String, default: '' },
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', required: true, index: true },
        creatorCode: { type: String, required: true, uppercase: true, trim: true, index: true },
        itemType: { type: String, enum: ITEM_TYPES, required: true },
        itemId: { type: mongoose.Schema.Types.ObjectId, required: true },
        itemTitle: { type: String, required: true },

        // Exact integer paise split (zero floating-point drift)
        grossAmountPaise: { type: Number, required: true },
        razorpayFeePaise: { type: Number, required: true },
        gstOnGatewayPaise: { type: Number, required: true },
        gstOnSalePaise: { type: Number, default: 0 },
        netAfterGatewayPaise: { type: Number, required: true },
        milestoneTierName: { type: String, required: true },
        platformFeePct: { type: Number, required: true },
        platformFeePaise: { type: Number, required: true },
        gstOnPlatformFeePaise: { type: Number, required: true },
        teacherEarningPaise: { type: Number, required: true },

        // 30-day settlement hold + Admin verification tracking
        settlementReleaseAt: { type: Date, default: null, index: true },
        settledAt: { type: Date, default: null },
        adminVerifyStatus: {
            type: String,
            enum: ['pending', 'verified', 'held'],
            default: 'pending',
            index: true,
        },
        dispatchedStatus: {
            type: String,
            enum: ['locked', 'settling', 'available', 'paid'],
            default: 'locked',
            index: true,
        },
        adminNote: { type: String, default: '', maxlength: 400 },
        verifiedBy: { type: String, default: '' },
        verifiedAt: { type: Date, default: null },
    },
    { timestamps: true }
);
creatorEarningLedgerSchema.index({ creatorId: 1, createdAt: -1 });
creatorEarningLedgerSchema.index({ adminVerifyStatus: 1, dispatchedStatus: 1, settlementReleaseAt: 1 });
creatorEarningLedgerSchema.index({ creatorId: 1, dispatchedStatus: 1, adminVerifyStatus: 1, settlementReleaseAt: 1 });
creatorEarningLedgerSchema.index({ itemType: 1, itemId: 1, studentId: 1 });

const creatorPayoutRequestSchema = new mongoose.Schema(
    {
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', required: true, index: true },
        creatorCode: { type: String, required: true, uppercase: true, trim: true },
        amountPaise: { type: Number, required: true, min: 10000 }, // gross wallet amount requested
        withdrawalFeePct: { type: Number, default: 5 },
        withdrawalFeePaise: { type: Number, default: 0 },
        gstOnWithdrawalFeePaise: { type: Number, default: 0 },
        netPayoutPaise: { type: Number, default: 0 },
        expectedPayoutMinAt: { type: Date, default: null },
        expectedPayoutMaxAt: { type: Date, default: null },
        schedule: { type: String, enum: ['weekly', 'monthly'], default: 'monthly' },
        status: {
            type: String,
            enum: ['requested', 'processing', 'paid', 'rejected'],
            default: 'requested',
            index: true,
        },
        kycSnapshotMasked: {
            fullName: { type: String, default: '' },
            aadhaarMasked: { type: String, default: '' },
            panMasked: { type: String, default: '' },
            bankAccountMasked: { type: String, default: '' },
            bankIfsc: { type: String, default: '' },
            bankName: { type: String, default: '' },
            upiId: { type: String, default: '' },
        },
        utrReference: { type: String, default: '', trim: true, maxlength: 80 },
        adminNote: { type: String, default: '', trim: true, maxlength: 400 },
        processedBy: { type: String, default: '' },
        processedAt: { type: Date, default: null },
    },
    { timestamps: true }
);
creatorPayoutRequestSchema.index({ creatorId: 1, createdAt: -1 });
creatorPayoutRequestSchema.index({ status: 1, createdAt: -1 });

const creatorActivityAlertSchema = new mongoose.Schema(
    {
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', required: true, index: true },
        type: {
            type: String,
            enum: ['playlist', 'new_student', 'sale', 'doubt', 'payout', 'milestone', 'kyc', 'settlement', 'report', 'review_moderation'],
            required: true,
            index: true,
        },
        title: { type: String, required: true, maxlength: 140 },
        message: { type: String, required: true, maxlength: 500 },
        meta: { type: mongoose.Schema.Types.Mixed, default: {} },
        isRead: { type: Boolean, default: false, index: true },
    },
    { timestamps: true }
);
creatorActivityAlertSchema.index({ creatorId: 1, createdAt: -1 });

const creatorContentViewSchema = new mongoose.Schema(
    {
        creatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Creator', required: true, index: true },
        itemType: { type: String, enum: ['playlist', 'class', 'material'], required: true },
        itemId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
        itemTitle: { type: String, default: '', maxlength: 180 },
        userId: { type: String, required: true, index: true },
        viewerName: { type: String, default: 'Student', maxlength: 60 },
        isFree: { type: Boolean, default: true, index: true },
        viewCount: { type: Number, default: 1, min: 1 },
        firstViewedAt: { type: Date, default: Date.now },
        lastViewedAt: { type: Date, default: Date.now, index: true },
    },
    { timestamps: true }
);
creatorContentViewSchema.index({ itemType: 1, itemId: 1, userId: 1 }, { unique: true });
creatorContentViewSchema.index({ creatorId: 1, lastViewedAt: -1 });
creatorContentViewSchema.index({ creatorId: 1, isFree: 1, lastViewedAt: -1 });

export const CreatorEnrollment =
    mongoose.models.CreatorEnrollment ||
    mongoose.model('CreatorEnrollment', creatorEnrollmentSchema);

export const CreatorOrder =
    mongoose.models.CreatorOrder ||
    mongoose.model('CreatorOrder', creatorOrderSchema);

export const CreatorEarningLedger =
    mongoose.models.CreatorEarningLedger ||
    mongoose.model('CreatorEarningLedger', creatorEarningLedgerSchema);

export const CreatorPayoutRequest =
    mongoose.models.CreatorPayoutRequest ||
    mongoose.model('CreatorPayoutRequest', creatorPayoutRequestSchema);

export const CreatorActivityAlert =
    mongoose.models.CreatorActivityAlert ||
    mongoose.model('CreatorActivityAlert', creatorActivityAlertSchema);

export const CreatorContentView =
    mongoose.models.CreatorContentView ||
    mongoose.model('CreatorContentView', creatorContentViewSchema);
