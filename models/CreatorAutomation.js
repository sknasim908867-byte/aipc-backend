import mongoose from 'mongoose';

const creatorAutomationSchema = new mongoose.Schema(
    {
        creatorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Creator',
            required: true,
            unique: true,
            index: true,
        },
        creatorCode: {
            type: String,
            required: true,
            uppercase: true,
            trim: true,
        },
        autoWelcomeOnJoin: {
            enabled: { type: Boolean, default: true },
            subject: { type: String, default: 'Welcome to our institute!' },
            message: {
                type: String,
                default:
                    'Welcome {{studentName}}! You have joined {{orgName}}. Check upcoming exams, live classes, and notices inside Creator\'s Hub.',
            },
            sendPush: { type: Boolean, default: false },
        },
        autoExamLiveNotify: {
            enabled: { type: Boolean, default: true },
            sendPush: { type: Boolean, default: true },
        },
        autoExamSchedule: {
            enabled: { type: Boolean, default: true },
            autoStart: { type: Boolean, default: true },
            autoEnd: { type: Boolean, default: true },
        },
        autoExamReminder: {
            enabled: { type: Boolean, default: true },
            minutesBefore: { type: Number, default: 30, min: 5, max: 1440 },
            sendPush: { type: Boolean, default: true },
        },
        autoResultCongrats: {
            enabled: { type: Boolean, default: true },
            topN: { type: Number, default: 3, min: 1, max: 20 },
            sendScoreSummary: { type: Boolean, default: true },
            sendPush: { type: Boolean, default: false },
        },
        autoEventReminder: {
            enabled: { type: Boolean, default: true },
            defaultMinutesBefore: { type: Number, default: 30, min: 5, max: 1440 },
            sendPush: { type: Boolean, default: true },
        },
        autoInactiveNudge: {
            enabled: { type: Boolean, default: false },
            inactiveDays: { type: Number, default: 7, min: 2, max: 60 },
            subject: { type: String, default: 'We miss you in class!' },
            message: {
                type: String,
                default:
                    'Hi {{studentName}}, it has been a few days since your last test at {{orgName}}. Attempt your pending exams today to keep your rank strong!',
            },
            sendPush: { type: Boolean, default: false },
            dailyBatchCap: { type: Number, default: 250, min: 10, max: 2000 },
            lastRunDayKey: { type: String, default: '' },
        },
        autoLowScoreNudge: {
            enabled: { type: Boolean, default: false },
            thresholdPct: { type: Number, default: 45, min: 10, max: 80 },
            subject: { type: String, default: 'Keep practicing — we can help!' },
            message: {
                type: String,
                default:
                    'Hi {{studentName}}, you scored {{score}} in {{examTitle}} at {{orgName}}. Review the solutions and retry weak topics today — you can bounce back fast!',
            },
            sendPush: { type: Boolean, default: false },
        },
        autoFreeToPaidFollowUp: {
            enabled: { type: Boolean, default: false },
            minDaysSinceJoin: { type: Number, default: 3, min: 1, max: 30 },
            dailyBatchCap: { type: Number, default: 200, min: 10, max: 2000 },
            subject: { type: String, default: 'Unlock Full Coaching & Mock Tests' },
            message: {
                type: String,
                default:
                    'Hi {{studentName}}, thanks for learning with {{orgName}}! Upgrade to our full paid batches, ad-free video playlists, and ranked mock tests to boost your selection chance.',
            },
            sendPush: { type: Boolean, default: false },
            lastRunDayKey: { type: String, default: '' },
        },
        autoWeeklyProgressDigest: {
            enabled: { type: Boolean, default: false },
            dayOfWeek: { type: Number, default: 0, min: 0, max: 6 },
            subject: { type: String, default: 'Your Weekly Progress Summary' },
            message: {
                type: String,
                default:
                    'Hi {{studentName}}, check your latest rank, accuracy, and upcoming live tests at {{orgName}} inside Creator\'s Hub!',
            },
            sendPush: { type: Boolean, default: false },
            lastRunDayKey: { type: String, default: '' },
        },
        stats: {
            totalRuns: { type: Number, default: 0 },
            totalMessagesSent: { type: Number, default: 0 },
            lastRunAt: { type: Date, default: null },
        },
    },
    { timestamps: true }
);

const creatorAutomationLogSchema = new mongoose.Schema(
    {
        creatorId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Creator',
            required: true,
            index: true,
        },
        creatorCode: {
            type: String,
            default: '',
            uppercase: true,
            trim: true,
        },
        ruleKey: {
            type: String,
            required: true,
            trim: true,
        },
        triggerSummary: {
            type: String,
            required: true,
            trim: true,
            maxlength: 240,
        },
        targetCount: { type: Number, default: 0 },
        pushSentCount: { type: Number, default: 0 },
        status: {
            type: String,
            enum: ['ok', 'skipped', 'error'],
            default: 'ok',
        },
        details: { type: String, default: '', maxlength: 800 },
        ranAt: { type: Date, default: Date.now, index: true },
    },
    { timestamps: true }
);

creatorAutomationLogSchema.index({ creatorId: 1, ranAt: -1 });

export const CreatorAutomationLog =
    mongoose.models.CreatorAutomationLog ||
    mongoose.model('CreatorAutomationLog', creatorAutomationLogSchema);

const CreatorAutomation =
    mongoose.models.CreatorAutomation ||
    mongoose.model('CreatorAutomation', creatorAutomationSchema);

export default CreatorAutomation;
