/**
 * Remote ad control — single global document (key: "global").
 * Consumed by mobile apps via GET /api/v1/ads/settings (Redis-backed).
 */

import mongoose from "mongoose";

const adSettingsSchema = new mongoose.Schema(
    {
        key: {
            type: String,
            default: "global",
            unique: true,
            immutable: true,
            index: true,
        },
        appOpenEnabled: { type: Boolean, default: true },
        bannerEnabled: { type: Boolean, default: true },
        /** Master on/off for interstitial ad unit. */
        interstitialEnabled: { type: Boolean, default: true },
        /** Minimum minutes between interstitial impressions (remote cap). */
        interstitialFrequency: { type: Number, default: 20, min: 1, max: 1440 },
        /**
         * false = automatic: public GET uses app defaults (10 min interstitial, 10 reward/day).
         * true/undefined = manual: use interstitialFrequency & rewardLimitPerDay from DB (legacy docs omit field → manual).
         */
        engagementManualOverride: { type: Boolean, default: true },
        nativeEnabled: { type: Boolean, default: true },
        /** Feed tab: full-screen interstitial on scroll (when native in-feed has no fill). */
        feedInterstitialEnabled: { type: Boolean, default: true },
        /** First feed interstitial after N unique organic posts viewed. */
        feedInterstitialStartAfterPosts: { type: Number, default: 3, min: 1, max: 50 },
        /** Repeat feed interstitial every N newly viewed organic posts. */
        feedInterstitialEveryNPosts: { type: Number, default: 4, min: 1, max: 50 },
        /** Minimum seconds between feed scroll interstitial requests (client guard). */
        feedInterstitialMinGapSeconds: { type: Number, default: 45, min: 10, max: 600 },
        /** Silver rewarded-video cap (public API clamped to 10 in adController). */
        rewardLimitPerDay: { type: Number, default: 10, min: 0, max: 500 },
        globalAdsActive: { type: Boolean, default: true },

        /**
         * Master switch for admin-defined image/video promos (separate from AdMob).
         * Per-creative enable + placement in inHousePromotions[].
         */
        inHousePromotionsEnabled: { type: Boolean, default: true },

        /**
         * Admin creatives: resolved via GET /ads/promotion?placement=home (optionalAuth + psych match).
         */
        inHousePromotions: {
            type: [
                {
                    enabled: { type: Boolean, default: false },
                    /** home | feed | more | kbc | profile | exam | wallet | global */
                    placement: { type: String, required: true, maxlength: 64 },
                    format: { type: String, enum: ["image", "video", "youtube", "instagram"], default: "image" },
                    mediaUrl: { type: String, maxlength: 2048, default: "" },
                    thumbnailUrl: { type: String, maxlength: 2048, default: "" },
                    linkUrl: { type: String, maxlength: 2048, default: "" },
                    title: { type: String, maxlength: 200, default: "" },
                    body: { type: String, maxlength: 600, default: "" },
                    /** Intersect with UserPsychProfile topCategories; empty = all users (still plan-filtered). */
                    targetCategories: { type: [String], default: [] },
                    /** Subset of subscription plans; empty = all */
                    targetPlans: { type: [String], default: [] },
                    priority: { type: Number, default: 0 },
                },
            ],
            default: [],
        },
    },
    { timestamps: true }
);

const AdSettings =
    mongoose.models.AdSettings || mongoose.model("AdSettings", adSettingsSchema);

export default AdSettings;
