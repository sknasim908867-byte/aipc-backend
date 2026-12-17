import mongoose from "mongoose";

/**
 * Singleton admin config for Study Journey (does NOT expire).
 */
const studyJourneyConfigSchema = new mongoose.Schema(
    {
        enabled: { type: Boolean, default: true },
        features: {
            dailyGoals: { type: Boolean, default: true },
            friendDuels: { type: Boolean, default: true },
            leagueBoard: { type: Boolean, default: true },
            lootBox: { type: Boolean, default: true },
            spinWheel: { type: Boolean, default: true },
            liveCohortCount: { type: Boolean, default: true },
            friendBeatAlerts: { type: Boolean, default: true },
            progressShare: { type: Boolean, default: true },
            rescuePush: { type: Boolean, default: true },
            ghostRival: { type: Boolean, default: true },
            hourlySprint: { type: Boolean, default: true },
            squadBattles: { type: Boolean, default: true },
            timetableWizard: { type: Boolean, default: true },
            engagementPromos: { type: Boolean, default: true },
        },
        ads: {
            bannerEnabled: { type: Boolean, default: false },
            rewardedLootEnabled: { type: Boolean, default: true },
            rewardedSpinEnabled: { type: Boolean, default: true },
            /** Watch rewarded video → bonus MCQ toward daily goal (exam prep, once/day). */
            rewardedExamBoostEnabled: { type: Boolean, default: true },
            interstitialEnabled: { type: Boolean, default: true },
            /** Show full-screen ad every N sub-screen opens (Study Journey only). */
            interstitialEveryNNavigations: { type: Number, default: 5, min: 1, max: 20 },
            /** AdMob maxAdContentRating: G | PG | T | MA (MA = 18+ mature inventory). */
            maxAdContentRating: { type: String, default: 'MA', enum: ['G', 'PG', 'T', 'MA'] },
            /** Allow gaming (17+) and other high-eCPM tags via keywords + MA rating. */
            allowGamingAndMatureTags: { type: Boolean, default: true },
            /** Require in-app consent before MA/gaming ads (Google Play policy). */
            matureAdsConsentRequired: { type: Boolean, default: true },
            monetizationNotice: {
                type: String,
                default:
                    'Study Journey is ad-supported — not a free premium product. Ads fund daily goals, league & rewards for students.',
                maxlength: 500,
            },
            googlePolicyNote: {
                type: String,
                default:
                    'Ads may include gaming (17+) and mature (18+) content per Google AdMob. Personalized ads follow Google policies. Revoke anytime in device ad settings.',
                maxlength: 800,
            },
        },
        bandThresholds: {
            starter: { type: Number, default: 35 },
            builder: { type: Number, default: 55 },
            rising: { type: Number, default: 75 },
        },
        dailyGoals: {
            minMcq: { type: Number, default: 20 },
            targetMcq: { type: Number, default: 50 },
            topperMcq: { type: Number, default: 80 },
        },
        lootBox: {
            mcqRequired: { type: Number, default: 10 },
            minSilver: { type: Number, default: 5 },
            maxSilver: { type: Number, default: 50 },
        },
        spinWheel: {
            spinsPerDay: { type: Number, default: 1 },
            minSilver: { type: Number, default: 3 },
            maxSilver: { type: Number, default: 30 },
        },
        examBoost: {
            mcqBonus: { type: Number, default: 5 },
        },
        duelDurationHours: { type: Number, default: 24 },
        hourlySprint: {
            targetMcq: { type: Number, default: 12 },
            topRewardSilver: { type: Number, default: 15 },
        },
        squadBattles: {
            maxMembers: { type: Number, default: 4 },
            battleHours: { type: Number, default: 24 },
            targetMcqPerMember: { type: Number, default: 25 },
            winSilverPerMember: { type: Number, default: 12 },
        },
        ghostRival: {
            fallbackMcq: { type: Number, default: 18 },
        },
        timetableWizard: {
            maxSubjectsPerDay: { type: Number, default: 5 },
            minutesPerMcq: { type: Number, default: 2 },
            editSilverCost: { type: Number, default: 5 },
            freeEdits: { type: Number, default: 1 },
        },
        dataRetentionDays: { type: Number, default: 90 },
        maintenanceMessage: { type: String, default: "", trim: true, maxlength: 500 },
        engagementPromos: { type: [mongoose.Schema.Types.Mixed], default: [] },
        updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    },
    { timestamps: true }
);

export default mongoose.models.StudyJourneyConfig
    || mongoose.model("StudyJourneyConfig", studyJourneyConfigSchema);
