/**
 * ======================================================================================
 * 🛡️ TITAN SYSTEM CONFIGURATION MODEL (v2.0 - Military Grade)
 * ======================================================================================
 * Features:
 * 1. Singleton: Only ONE config per environment.
 * 2. Logic Guard: minVersion <= latestVersion enforced.
 * 3. URL Safety: Must start with http/https.
 * 4. Maintenance Bypass: Token based access (safer than IP).
 * 5. Ad Safety: Null defaults to prevent fake inventory.
 * ======================================================================================
 */

import mongoose from "mongoose";

const systemConfigSchema = new mongoose.Schema({
    // 🌍 ENVIRONMENT SCOPE (Singleton Enforced)
    environment: {
        type: String,
        required: true,
        enum: ['development', 'staging', 'production'],
        default: 'development'
    },

    // 📱 APP VERSION CONTROL (With Logic Guards)
    versionControl: {
        android: {
            latestVersion: { 
                type: String, 
                required: true, 
                match: [/^\d+\.\d+\.\d+$/, "Version must be X.Y.Z format (e.g. 1.0.0)"] 
            },
            minUsableVersion: { 
                type: String, 
                required: true,
                match: [/^\d+\.\d+\.\d+$/, "Version must be X.Y.Z format"] 
            },
            updateUrl: { 
                type: String, 
                validate: {
                    validator: (v) => /^https?:\/\//.test(v),
                    message: "Update URL must start with http:// or https://"
                }
            },
            forceUpdateTitle: { type: String, default: "Update Required" },
            forceUpdateMessage: { type: String, default: "A new version is available. Please update to continue." }
        },
        ios: {
            latestVersion: { type: String, default: "1.0.0" },
            minUsableVersion: { type: String, default: "1.0.0" },
            updateUrl: String
        }
    },

    // 🚧 EMERGENCY CONTROLS (Smart Maintenance)
    maintenance: {
        isActive: { type: Boolean, default: false },
        message: { type: String, default: "System is under maintenance. We will be back shortly." },
        // 🔥 FIX: IP Based is flaky. Added Bypass Token for Admins.
        bypassToken: { type: String, select: false }, // Hidden by default
        allowedIPs: [{ type: String }] 
    },

    // 📣 Meta (Facebook) — mobile SDK + server-side secret (secret never sent to apps)
    metaFacebook: {
        appId: { type: String, default: '', trim: true },
        clientToken: { type: String, default: '', trim: true },
        appSecret: {
            type: String,
            default: '',
            trim: true,
            select: false,
        },
    },

    // 💰 MONETIZATION (Revenue Protection)
    ads: {
        isEnabled: { type: Boolean, default: true },
        provider: { type: String, enum: ['admob', 'facebook', 'applovin'], default: 'admob' },
        
        // Android IDs
        android: {
            bannerId: { 
                type: String, 
                default: null,
                trim: true,
                match: [/^ca-app-pub-\d{16}\/\d{10}$/, "Invalid AdMob Banner ID"] 
            },
            interstitialId: { 
                type: String, 
                default: null,
                trim: true,
                match: [/^ca-app-pub-\d{16}\/\d{10}$/, "Invalid AdMob Interstitial ID"]
            },
            rewardedId: { 
                type: String, 
                default: null,
                trim: true,
                match: [/^ca-app-pub-\d{16}\/\d{10}$/, "Invalid AdMob Rewarded ID"]
            }
        },

        // iOS IDs
        ios: {
            bannerId: String,
            interstitialId: String,
            rewardedId: String
        }
    },

    // ⚙️ API & NETWORK SETTINGS
    apiConfig: {
        baseUrl: { 
            type: String, 
            required: true,
            validate: {
                validator: (v) => /^https?:\/\//.test(v) && !v.endsWith('/'),
                message: "Base URL must start with http/https and not end with slash"
            }
        },
        timeout: { type: Number, default: 5000, max: 30000 },
        retryCount: { type: Number, default: 3, max: 5 }
    },

    /**
     * AI Tutor — dynamic pricing / free tier (admin-managed; Redis cache via systemTutorConfig).
     * 0 free questions/day means every cache-miss explanation is paid (silver/gold path).
     */
    freeTutorDailyLimit: {
        type: Number,
        default: 2,
        min: 0,
        max: 500,
    },
    tutorSilverCostPerQuestion: {
        type: Number,
        default: 1,
        min: 0,
        max: 100000,
    },

    /**
     * YouTube InnerTube extraction — PO token / visitor data / proxy (admin-managed).
     * Redis cache via systemYoutubeConfig.js; env vars remain fallback.
     */
    youtubeExtraction: {
        poToken: { type: String, default: '', trim: true },
        visitorData: { type: String, default: '', trim: true },
        proxyUrl: {
            type: String,
            default: '',
            trim: true,
            validate: {
                validator(v) {
                    if (!v) return true;
                    try {
                        const u = new URL(v);
                        return ['http:', 'https:', 'socks5:'].includes(u.protocol);
                    } catch {
                        return false;
                    }
                },
                message: 'Proxy URL must be http://, https://, or socks5://',
            },
        },
    },

    // 📞 SUPPORT
    support: {
        email: { 
            type: String, 
            required: true,
            match: [/^\S+@\S+\.\S+$/, "Invalid Email Format"] 
        },
        whatsapp: { 
            type: String,
            match: [/^\+\d{10,15}$/, "WhatsApp must be in E.164 format (+91...)"]
        },
        telegram: String
    },

    // 🔒 AUDIT TRAIL
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    lastUpdatedIP: { type: String }

}, { 
    timestamps: true 
});

// 🔥 CRITICAL: LOGIC GUARD (Pre-Save Hook)
// Ensures minVersion cannot be greater than latestVersion
systemConfigSchema.pre('save', function(next) {
    if (this.versionControl.android.minUsableVersion > this.versionControl.android.latestVersion) {
        return next(new Error("Logic Error: Min Version cannot be greater than Latest Version"));
    }
    next();
});

// 🔥 CRITICAL: SINGLETON INDEX
systemConfigSchema.index({ environment: 1 }, { unique: true });

export default mongoose.model("SystemConfig", systemConfigSchema);
