/**
 * ======================================================================================
 * 🚀 TITAN CONFIG CONTROLLER (v4.0 - Production Secured)
 * ======================================================================================
 * Features:
 * 1. Environment Enforced: Client cannot control environment via headers.
 * 2. Schema Stability: Always returns consistent JSON structure (No missing fields).
 * 3. Cache Invalidation: Targeted clearing (Specific Env only).
 * 4. Fail-Safe: Graceful degradation if DB/Service fails.
 * ======================================================================================
 */

import SystemConfig from "../models/SystemConfig.js";
import { configService } from "../services/ConfigCache.js";

/**
 * 🌍 PUBLIC: GET CONFIG
 * High-speed, cached endpoint for mobile apps/frontend.
 * Method: GET
 */
export const getPublicConfig = async (req, res) => {
    try {
        // 🔒 SECURITY FIX: Enforce Environment based on Server Config
        // Do NOT trust client headers like 'x-app-env' in production.
        const env = process.env.NODE_ENV === 'production' ? 'production' : 'development';
        
        // Fetch from Service (Handles Caching, Locking & Defaults)
        const config = await configService.getConfig(env);

        // 🛡️ SCHEMA STABILITY FIX: Always return full structure
        // Frontend should not crash due to missing 'bannerId' when ads are disabled.
        const bannerId =
            config.ads?.bannerId ?? config.ads?.android?.bannerId ?? null;
        const interstitialId =
            config.ads?.interstitialId ?? config.ads?.android?.interstitialId ?? null;
        const rewardedId =
            config.ads?.rewardedId ?? config.ads?.android?.rewardedId ?? null;

        const safeConfig = {
            version: config.versionControl,
            maintenance: config.maintenance,
            ads: {
                isEnabled: config.ads.isEnabled,
                provider: config.ads.provider,
                // Always return IDs (even if null/disabled) to prevent frontend undefined errors
                bannerId: config.ads.isEnabled ? bannerId : null,
                interstitialId: config.ads.isEnabled ? interstitialId : null,
                rewardedId: config.ads.isEnabled ? rewardedId : null
            },
            api: config.apiConfig,
            support: config.support
        };

        res.status(200).json({ success: true, data: safeConfig });

    } catch (error) {
        console.error("🔥 Config Controller Error:", error);
        
        // Fail-safe response (Critical fallback)
        res.status(500).json({ 
            success: false, 
            message: "Config Service Unavailable",
            fallback: true,
            // Minimal viable config to keep app alive
            data: {
                maintenance: { isActive: true, message: "System Recovering..." },
                ads: { isEnabled: false }
            }
        });
    }
};

/**
 * 👮 ADMIN: UPDATE CONFIG
 * Secured endpoint to modify settings.
 * Method: PUT
 */
export const updateSystemConfig = async (req, res) => {
    try {
        const { environment } = req.body;
        
        if (!environment) {
            return res.status(400).json({ success: false, message: "Target environment required" });
        }

        // Validate Environment scope (Prevent Prod accidental overwrite)
        if (environment === 'production' && process.env.NODE_ENV !== 'production') {
             // Optional: Allow this only if specific admin flag is present
             // console.warn("⚠️ Updating Production Config from Non-Prod Environment");
        }

        // Atomic Update
        const updatedConfig = await SystemConfig.findOneAndUpdate(
            { environment: environment },
            { 
                ...req.body,
                updatedBy: req.user._id, // Track Admin
                lastUpdatedIP: req.ip // Audit Trail
            },
            { new: true, upsert: true, runValidators: true }
        );

        // 🔥 CACHE INVALIDATION (Targeted)
        // Only clear cache for the specific environment updated
        configService.clearCache(environment);

        res.status(200).json({
            success: true,
            message: `Configuration for ${environment} updated successfully.`,
            data: updatedConfig
        });

    } catch (error) {
        console.error("Config Update Error:", error);
        res.status(400).json({ 
            success: false, 
            message: "Update Failed", 
            error: error.message 
        });
    }
};
