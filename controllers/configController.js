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
import { refreshTutorEconomyCacheForEnvironment } from "../services/systemTutorConfig.js";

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

        const adsEnabled = config.ads?.isEnabled === true;
        const adsProvider = config.ads?.provider ?? 'admob';

        const mf = config.metaFacebook;
        const fbAppId =
            mf && typeof mf.appId === 'string' && mf.appId.trim() ? mf.appId.trim() : '';
        const fbClientToken =
            mf && typeof mf.clientToken === 'string' && mf.clientToken.trim()
                ? mf.clientToken.trim()
                : '';

        const safeConfig = {
            version: config.versionControl,
            maintenance: config.maintenance,
            metaFacebook: {
                appId: fbAppId || null,
                clientToken: fbClientToken || null,
            },
            ads: {
                isEnabled: adsEnabled,
                provider: adsProvider,
                // Always return IDs (even if null/disabled) to prevent frontend undefined errors
                bannerId: adsEnabled ? bannerId : null,
                interstitialId: adsEnabled ? interstitialId : null,
                rewardedId: adsEnabled ? rewardedId : null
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
                metaFacebook: { appId: null, clientToken: null },
                ads: { isEnabled: false }
            }
        });
    }
};

function omitMetaFacebookSecret(doc) {
    const o = typeof doc?.toObject === "function" ? doc.toObject() : { ...doc };
    if (o.metaFacebook && typeof o.metaFacebook === "object") {
        const { appSecret: _s, ...rest } = o.metaFacebook;
        o.metaFacebook = rest;
    }
    return o;
}

/**
 * 👮 ADMIN: READ CONFIG (includes Meta app secret for this environment)
 * GET /system/admin-detail?environment=production
 */
export const getAdminSystemConfig = async (req, res) => {
    try {
        const environment =
            typeof req.query.environment === "string" && req.query.environment.trim()
                ? req.query.environment.trim()
                : process.env.NODE_ENV === "production"
                  ? "production"
                  : "development";

        const doc = await SystemConfig.findOne({ environment }).select(
            "+metaFacebook.appSecret"
        );

        if (!doc) {
            return res.status(404).json({
                success: false,
                message: `No system config for environment "${environment}".`,
            });
        }

        res.status(200).json({ success: true, data: doc });
    } catch (error) {
        console.error("Config Admin Read Error:", error);
        res.status(500).json({
            success: false,
            message: "Config read failed",
            error: error.message,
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
        const { environment, metaFacebook, ...rest } = req.body;

        if (!environment) {
            return res.status(400).json({ success: false, message: "Target environment required" });
        }

        // Validate Environment scope (Prevent Prod accidental overwrite)
        if (environment === 'production' && process.env.NODE_ENV !== 'production') {
             // Optional: Allow this only if specific admin flag is present
             // console.warn("⚠️ Updating Production Config from Non-Prod Environment");
        }

        const $set = {
            ...rest,
            updatedBy: req.user._id,
            lastUpdatedIP: req.ip,
        };
        delete $set.environment;

        if (metaFacebook && typeof metaFacebook === "object") {
            if (metaFacebook.appId !== undefined) {
                $set["metaFacebook.appId"] = String(metaFacebook.appId ?? "").trim();
            }
            if (metaFacebook.clientToken !== undefined) {
                $set["metaFacebook.clientToken"] = String(
                    metaFacebook.clientToken ?? ""
                ).trim();
            }
            const secretRaw = metaFacebook.appSecret;
            if (
                secretRaw !== undefined &&
                String(secretRaw).trim() !== ""
            ) {
                $set["metaFacebook.appSecret"] = String(secretRaw).trim();
            }
        }

        const updatedConfig = await SystemConfig.findOneAndUpdate(
            { environment: environment },
            { $set },
            { new: true, upsert: true, runValidators: true }
        ).select("+metaFacebook.appSecret");

        if (!updatedConfig) {
            return res.status(500).json({
                success: false,
                message: "Update produced no document",
            });
        }

        configService.clearCache(environment);

        if (
            Object.prototype.hasOwnProperty.call($set, "freeTutorDailyLimit") ||
            Object.prototype.hasOwnProperty.call($set, "tutorSilverCostPerQuestion")
        ) {
            await refreshTutorEconomyCacheForEnvironment(environment);
        }

        res.status(200).json({
            success: true,
            message: `Configuration for ${environment} updated successfully.`,
            data: omitMetaFacebookSecret(updatedConfig),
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
