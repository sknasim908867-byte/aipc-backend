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
