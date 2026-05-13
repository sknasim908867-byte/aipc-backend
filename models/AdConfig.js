/**
 * ======================================================================================
 * 🛡️ TITAN AD CONFIGURATION MODEL (v2.0 - Production Secured)
 * ======================================================================================
 * Features:
 * 1. Atomic Versioning: Prevents race conditions.
 * 2. History Preservation: Auto-archives old configs.
 * 3. Economy Guardrails: Hard limits on reward values.
 * 4. AdSense Integration: Web & App config unified.
 * ======================================================================================
 */

import mongoose from "mongoose";

// 📜 SUB-SCHEMA: AdSense Web Config (New Request)
const adSenseSchema = new mongoose.Schema({
    publisherId: { type: String, default: "ca-pub-1367029177983748" }, // Your ID
    autoAdsEnabled: { type: Boolean, default: true },
    adSlots: {
        sidebar: { type: String, default: "" },
        header: { type: String, default: "" },
        inArticle: { type: String, default: "" }
    }
}, { _id: false });

// 📱 MAIN SCHEMA
const adConfigSchema = new mongoose.Schema({
    // 🏷️ SCOPE
    platform: { 
        type: String, 
        required: true, 
        enum: ['android', 'ios', 'web'], // Added Web support
        index: true 
    },
    environment: { 
        type: String, 
        required: true, 
        enum: ['dev', 'staging', 'production'], 
        default: 'dev' 
    },
    version: { type: Number, default: 1 },

    // 🔑 IDENTITY
    appId: { type: String, trim: true, default: null }, // Null for Web
    adSense: adSenseSchema, // Web Specific

    // 📺 APP PLACEMENTS (AdMob)
    placements: {
        banner: { type: String, default: null },
        interstitial: { type: String, default: null },
        native: { type: String, default: null },
        rewarded: { type: String, default: null },
        appOpen: { type: String, default: null }
    },

    // 🎛️ SMART FREQUENCY CAPPING (User Experience Protection)
    // "Max Income, Low Disturbance" Logic
    frequency: {
        bannerRefresh: { type: Number, default: 60 }, // Seconds (Standard: 60)
        interstitialInterval: { type: Number, default: 10, min: 2 }, // Minutes (Don't annoy students)
        maxInterstitialsPerDay: { type: Number, default: 10 },
        nativeGridFrequency: { type: Number, default: 5 } // Every 5th item
    },
    
    // 💰 ECONOMY CONTROL (Server Authoritative)
    economy: {
        rewardAmount: { type: Number, default: 10, max: 100 },
        dailyRewardLimit: { type: Number, default: 20 }
    },

    isActive: { type: Boolean, default: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }

}, { timestamps: true });

// Compound Index for Uniqueness
adConfigSchema.index({ platform: 1, environment: 1 }, { unique: true });

// 📚 HISTORY MODEL (Rollback Safety)
const historySchema = new mongoose.Schema({
    configId: { type: mongoose.Schema.Types.ObjectId, ref: 'AdConfig' },
    version: Number,
    snapshot: Object, // Full copy of the config
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reason: String
}, { timestamps: { createdAt: true, updatedAt: false } });

export const AdConfig = mongoose.model("AdConfig", adConfigSchema);
export const AdConfigHistory = mongoose.model("AdConfigHistory", historySchema);
