import mongoose from 'mongoose';

export const DEFAULT_CREATOR_LIMITS = {
    maxExams: 50,
    maxLiveExams: 10,
    maxQuestionsPerExam: 200,
    maxStudents: 5000,
    dailyPushLimit: 5,
    monthlyPushLimit: 60,
    dailyAiQuestionLimit: 40,
    monthlyAiQuestionLimit: 400,
    maxAiQuestionsPerRequest: 15,
    dailyAiRequestLimit: 8,
    canSendPush: true,
    canUseAiGenerator: true,
    canGoLive: true,
};

const creatorPlatformConfigSchema = new mongoose.Schema(
    {
        key: {
            type: String,
            default: 'default',
            unique: true,
        },
        requireApprovalForNew: {
            type: Boolean,
            default: false,
        },
        maintenanceMode: {
            type: Boolean,
            default: false,
        },
        globalNotice: {
            type: String,
            default: '',
            trim: true,
            maxlength: [1000, 'Global notice cannot exceed 1000 characters'],
        },
        defaultLimits: {
            maxExams: { type: Number, default: DEFAULT_CREATOR_LIMITS.maxExams },
            maxLiveExams: { type: Number, default: DEFAULT_CREATOR_LIMITS.maxLiveExams },
            maxQuestionsPerExam: { type: Number, default: DEFAULT_CREATOR_LIMITS.maxQuestionsPerExam },
            maxStudents: { type: Number, default: DEFAULT_CREATOR_LIMITS.maxStudents },
            dailyPushLimit: { type: Number, default: DEFAULT_CREATOR_LIMITS.dailyPushLimit },
            monthlyPushLimit: { type: Number, default: DEFAULT_CREATOR_LIMITS.monthlyPushLimit },
            dailyAiQuestionLimit: { type: Number, default: DEFAULT_CREATOR_LIMITS.dailyAiQuestionLimit },
            monthlyAiQuestionLimit: { type: Number, default: DEFAULT_CREATOR_LIMITS.monthlyAiQuestionLimit },
            maxAiQuestionsPerRequest: { type: Number, default: DEFAULT_CREATOR_LIMITS.maxAiQuestionsPerRequest },
            dailyAiRequestLimit: { type: Number, default: DEFAULT_CREATOR_LIMITS.dailyAiRequestLimit },
            canSendPush: { type: Boolean, default: true },
            canUseAiGenerator: { type: Boolean, default: true },
            canGoLive: { type: Boolean, default: true },
        },
        monetization: {
            defaultPlatformFeePct: { type: Number, default: 2, min: 0, max: 50 },
            razorpayGatewayFeePct: { type: Number, default: 2.0, min: 0, max: 10 },
            razorpayGatewayGstPct: { type: Number, default: 18, min: 0, max: 28 },
            gstOnPlatformFeePct: { type: Number, default: 18, min: 0, max: 28 },
            gstOnSalePct: { type: Number, default: 0, min: 0, max: 28 },
            withdrawalFeePct: { type: Number, default: 5, min: 0, max: 30 },
            gstOnWithdrawalFeePct: { type: Number, default: 0, min: 0, max: 28 },
            settlementDays: { type: Number, default: 30, min: 0, max: 90 },
            minPayoutInr: { type: Number, default: 500, min: 100 },
            payoutMinBusinessDays: { type: Number, default: 16, min: 1, max: 60 },
            payoutMaxBusinessDays: { type: Number, default: 20, min: 1, max: 90 },
            freePlaylistLimit: { type: Number, default: 3, min: 0 },
            freeVideosPerPlaylistLimit: { type: Number, default: 5, min: 0 },
            freeClassLimit: { type: Number, default: 5, min: 0 },
            freeMaterialLimit: { type: Number, default: 10, min: 0 },
            freeExamLimit: { type: Number, default: 10, min: 0 },
            autoVerifyPayments: { type: Boolean, default: false },
            bonusesEnabled: { type: Boolean, default: true },
            bonusPausedNotice: { type: String, default: '', trim: true, maxlength: 400 },
            milestoneTiers: {
                type: [
                    {
                        id: String,
                        name: String,
                        minGrossInr: Number,
                        platformFeePct: Number,
                        rewardInr: Number,
                        bonusFreeSlots: Number,
                        color: String,
                        perk: String,
                    },
                ],
                default: [
                    { id: 't_500', name: 'Starter Spark', minGrossInr: 500, platformFeePct: 2, rewardInr: 10, bonusFreeSlots: 1, color: '#CD7F32', perk: '+₹10 Extra Cash Reward · +1 Free Slot' },
                    { id: 't_2500', name: 'Rising Educator', minGrossInr: 2500, platformFeePct: 2, rewardInr: 40, bonusFreeSlots: 2, color: '#94A3B8', perk: '+₹40 Extra Cash Reward · +2 Free Slots' },
                    { id: 't_10000', name: 'Campus Hustler', minGrossInr: 10000, platformFeePct: 2, rewardInr: 150, bonusFreeSlots: 3, color: '#38BDF8', perk: '+₹150 Extra Cash Reward · Rising Badge' },
                    { id: 't_25000', name: 'Pro Academy', minGrossInr: 25000, platformFeePct: 2, rewardInr: 300, bonusFreeSlots: 5, color: '#10B981', perk: '+₹300 Extra Cash Reward · Hub Boost' },
                    { id: 't_50000', name: 'City Topper', minGrossInr: 50000, platformFeePct: 2, rewardInr: 500, bonusFreeSlots: 8, color: '#F59E0B', perk: '+₹500 Extra Cash Reward · Featured Teacher' },
                    { id: 't_100000', name: 'State Champion', minGrossInr: 100000, platformFeePct: 2, rewardInr: 1000, bonusFreeSlots: 12, color: '#EC4899', perk: '+₹1,000 Extra Cash Reward · Priority Support' },
                    { id: 't_250000', name: 'National Icon', minGrossInr: 250000, platformFeePct: 2, rewardInr: 3000, bonusFreeSlots: 20, color: '#8B5CF6', perk: '+₹3,000 Extra Cash Reward · Spotlight' },
                    { id: 't_500000', name: 'Legend 5L Club', minGrossInr: 500000, platformFeePct: 2, rewardInr: 5000, bonusFreeSlots: 30, color: '#FBBF24', perk: '+₹5,000 Extra Cash Reward · VIP Legend' },
                ],
            },
        },
        updatedBy: {
            type: String,
            default: '',
        },
    },
    { timestamps: true }
);

const CreatorPlatformConfig =
    mongoose.models.CreatorPlatformConfig ||
    mongoose.model('CreatorPlatformConfig', creatorPlatformConfigSchema);

export default CreatorPlatformConfig;
