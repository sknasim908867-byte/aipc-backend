import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';

function buildBaseCode(channelName = '') {
    const cleaned = String(channelName)
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 6);
    const prefix = cleaned.length >= 3 ? cleaned : 'AIPC';
    const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    return `${prefix}${suffix}`;
}

const creatorSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, 'Creator name is required'],
            trim: true,
            minlength: [2, 'Name must be at least 2 characters'],
            maxlength: [100, 'Name cannot exceed 100 characters'],
        },
        email: {
            type: String,
            required: [true, 'Email is required'],
            unique: true,
            trim: true,
            lowercase: true,
            match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Please provide a valid email address'],
        },
        password: {
            type: String,
            required: [true, 'Password is required'],
            minlength: [6, 'Password must be at least 6 characters'],
            select: false,
        },
        channelName: {
            type: String,
            required: [true, 'Channel or coaching name is required'],
            trim: true,
            minlength: [2, 'Channel name must be at least 2 characters'],
            maxlength: [120, 'Channel name cannot exceed 120 characters'],
        },
        bio: {
            type: String,
            default: '',
            trim: true,
            maxlength: [1000, 'Bio cannot exceed 1000 characters'],
        },
        avatarUrl: {
            type: String,
            default: '',
            trim: true,
        },
        youtubeUrl: {
            type: String,
            default: '',
            trim: true,
        },
        telegramUrl: {
            type: String,
            default: '',
            trim: true,
        },
        phone: {
            type: String,
            default: '',
            trim: true,
        },
        whatsappNumber: {
            type: String,
            default: '',
            trim: true,
        },
        whatsappGroupUrl: {
            type: String,
            default: '',
            trim: true,
        },
        category: {
            type: String,
            default: 'General',
            trim: true,
        },
        orgType: {
            type: String,
            enum: ['coaching', 'school', 'college', 'youtuber', 'educator'],
            default: 'coaching',
        },
        tagline: {
            type: String,
            default: '',
            trim: true,
            maxlength: [160, 'Tagline cannot exceed 160 characters'],
        },
        defaultExamInstructions: {
            type: String,
            default: '',
            trim: true,
            maxlength: [3000, 'Default exam instructions cannot exceed 3000 characters'],
        },
        brandColor: {
            type: String,
            default: '#6366f1',
            trim: true,
        },
        address: {
            type: String,
            default: '',
            trim: true,
            maxlength: [300, 'Address cannot exceed 300 characters'],
        },
        websiteUrl: {
            type: String,
            default: '',
            trim: true,
        },
        batches: {
            type: [String],
            default: [],
        },
        subjects: {
            type: [String],
            default: [],
        },
        languages: {
            type: [String],
            default: [],
        },
        examTags: {
            type: [String],
            default: [],
        },
        bonusPaused: {
            type: Boolean,
            default: false,
        },
        bonusPausedReason: {
            type: String,
            default: '',
            trim: true,
            maxlength: [400, 'Bonus pause reason cannot exceed 400 characters'],
        },
        ratingStats: {
            average: { type: Number, default: 0, min: 0, max: 5 },
            count: { type: Number, default: 0, min: 0 },
            distribution: {
                1: { type: Number, default: 0 },
                2: { type: Number, default: 0 },
                3: { type: Number, default: 0 },
                4: { type: Number, default: 0 },
                5: { type: Number, default: 0 },
            },
            updatedAt: { type: Date, default: null },
        },
        creatorCode: {
            type: String,
            unique: true,
            uppercase: true,
            trim: true,
            index: true,
        },
        role: {
            type: String,
            default: 'creator',
            immutable: true,
        },
        authSource: {
            type: String,
            enum: ['local', 'google'],
            default: 'local',
        },
        googleId: {
            type: String,
            default: '',
            trim: true,
            index: true,
        },
        approvalStatus: {
            type: String,
            enum: ['pending', 'approved', 'hold', 'blocked'],
            default: 'approved',
            index: true,
        },
        statusReason: {
            type: String,
            default: '',
            trim: true,
            maxlength: [500, 'Status reason cannot exceed 500 characters'],
        },
        approvedAt: {
            type: Date,
            default: null,
        },
        approvedBy: {
            type: String,
            default: '',
        },
        lastLoginAt: {
            type: Date,
            default: null,
        },
        lastActiveAt: {
            type: Date,
            default: null,
        },
        resetPasswordTokenHash: {
            type: String,
            default: '',
            select: false,
        },
        resetPasswordExpiresAt: {
            type: Date,
            default: null,
            select: false,
        },
        limits: {
            maxExams: { type: Number, default: null },
            maxLiveExams: { type: Number, default: null },
            maxQuestionsPerExam: { type: Number, default: null },
            maxStudents: { type: Number, default: null },
            dailyPushLimit: { type: Number, default: null },
            monthlyPushLimit: { type: Number, default: null },
            dailyAiQuestionLimit: { type: Number, default: null },
            monthlyAiQuestionLimit: { type: Number, default: null },
            maxAiQuestionsPerRequest: { type: Number, default: null },
            dailyAiRequestLimit: { type: Number, default: null },
            canSendPush: { type: Boolean, default: null },
            canUseAiGenerator: { type: Boolean, default: null },
            canGoLive: { type: Boolean, default: null },
        },
        usage: {
            pushDayKey: { type: String, default: '' },
            pushSentToday: { type: Number, default: 0 },
            pushMonthKey: { type: String, default: '' },
            pushSentMonth: { type: Number, default: 0 },
            totalPushSent: { type: Number, default: 0 },
            aiDayKey: { type: String, default: '' },
            aiQuestionsToday: { type: Number, default: 0 },
            aiRequestsToday: { type: Number, default: 0 },
            aiLastRequestAt: { type: Date, default: null },
            aiMonthKey: { type: String, default: '' },
            aiQuestionsMonth: { type: Number, default: 0 },
            totalAiQuestions: { type: Number, default: 0 },
            totalReportsReceived: { type: Number, default: 0 },
        },
        isVerified: {
            type: Boolean,
            default: false,
        },
        isActive: {
            type: Boolean,
            default: true,
        },
        stats: {
            totalExams: { type: Number, default: 0 },
            totalAttempts: { type: Number, default: 0 },
            totalStudents: { type: Number, default: 0 },
            totalPlaylists: { type: Number, default: 0 },
            totalClasses: { type: Number, default: 0 },
            totalMaterials: { type: Number, default: 0 },
        },
        wallet: {
            availablePaise: { type: Number, default: 0, min: 0 },
            pendingVerificationPaise: { type: Number, default: 0, min: 0 },
            pendingSettlementPaise: { type: Number, default: 0, min: 0 },
            pendingPayoutPaise: { type: Number, default: 0, min: 0 },
            totalEarnedPaise: { type: Number, default: 0, min: 0 },
            totalRewardEarnedPaise: { type: Number, default: 0, min: 0 },
            totalPaidOutPaise: { type: Number, default: 0, min: 0 },
            totalWithdrawalFeesPaidPaise: { type: Number, default: 0, min: 0 },
            totalGrossSalesPaise: { type: Number, default: 0, min: 0 },
            settledGrossSalesPaise: { type: Number, default: 0, min: 0 },
            claimedTargetIds: { type: [String], default: [] },
            payoutSchedule: { type: String, enum: ['weekly', 'monthly'], default: 'monthly' },
            updatedAt: { type: Date, default: null },
        },
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true },
    }
);

creatorSchema.pre('save', async function (next) {
    try {
        if (!this.creatorCode) {
            let candidate = buildBaseCode(this.channelName || this.name);
            let exists = await mongoose.models.Creator?.exists({ creatorCode: candidate });
            let guard = 0;
            while (exists && guard < 10) {
                candidate = buildBaseCode(this.channelName || this.name);
                exists = await mongoose.models.Creator?.exists({ creatorCode: candidate });
                guard++;
            }
            this.creatorCode = candidate;
        } else {
            this.creatorCode = String(this.creatorCode)
                .toUpperCase()
                .replace(/[^A-Z0-9_-]/g, '');
        }

        if (!this.isModified('password')) return next();
        const salt = await bcrypt.genSalt(12);
        this.password = await bcrypt.hash(this.password, salt);
        return next();
    } catch (err) {
        return next(err);
    }
});

creatorSchema.methods.matchPassword = async function (enteredPassword) {
    if (!this.password) return false;
    return bcrypt.compare(enteredPassword, this.password);
};

const creatorMembershipSchema = new mongoose.Schema(
    {
        creatorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Creator',
            required: true,
            index: true,
        },
        studentId: {
            type: String,
            ref: 'User',
            required: true,
            index: true,
        },
        creatorCode: {
            type: String,
            required: true,
            uppercase: true,
            trim: true,
        },
        joinedAt: {
            type: Date,
            default: Date.now,
        },
    },
    { timestamps: false }
);

creatorSchema.index({ isActive: 1, approvalStatus: 1, 'ratingStats.average': -1, isVerified: -1 });
creatorMembershipSchema.index({ creatorId: 1, studentId: 1 }, { unique: true });
creatorMembershipSchema.index({ creatorId: 1, joinedAt: 1 });
creatorMembershipSchema.index({ creatorId: 1, joinedAt: -1 });
creatorMembershipSchema.index({ studentId: 1, joinedAt: -1 });

export const CreatorMembership =
    mongoose.models.CreatorMembership ||
    mongoose.model('CreatorMembership', creatorMembershipSchema);

const Creator = mongoose.models.Creator || mongoose.model('Creator', creatorSchema);

export default Creator;
