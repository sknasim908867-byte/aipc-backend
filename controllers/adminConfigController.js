/**
 * Admin — dynamic global knobs (AI Tutor economy, etc.).
 * GET/PUT scoped to runtime environment (matches SystemConfig singleton per env).
 */

import SystemConfig from "../models/SystemConfig.js";
import { configService } from "../services/ConfigCache.js";
import {
    bustTutorEconomyMemory,
    normalizeTutorEconomyPayload,
    refreshTutorEconomyCacheForEnvironment,
    resolveRuntimeEnvironment,
} from "../services/systemTutorConfig.js";
import {
    adminYoutubeExtractionView,
    bustYoutubeExtractionMemory,
    refreshYoutubeExtractionCacheForEnvironment,
    writeYoutubeExtractionToMongo,
} from "../services/systemYoutubeConfig.js";
import { clearInnertubeClientCache } from "../services/youtubeStreamService.js";

function targetEnvironment(req) {
    const q = typeof req.query?.environment === "string" ? req.query.environment.trim() : "";
    if (q && ["development", "staging", "production"].includes(q)) return q;
    return resolveRuntimeEnvironment();
}

/**
 * GET /api/v1/admin/system-config/dynamic
 */
export const getDynamicSystemConfig = async (req, res) => {
    try {
        const environment = targetEnvironment(req);
        const doc = await SystemConfig.findOne({ environment }).select(
            "environment freeTutorDailyLimit tutorSilverCostPerQuestion updatedAt"
        );

        const normalized = normalizeTutorEconomyPayload(doc, environment);

        return res.status(200).json({
            success: true,
            data: {
                environment,
                freeTutorDailyLimit: normalized.freeTutorDailyLimit,
                tutorSilverCostPerQuestion: normalized.tutorSilverCostPerQuestion,
                mongoConfigured: Boolean(doc),
                updatedAt: doc?.updatedAt ?? null,
            },
        });
    } catch (err) {
        console.error("[adminConfig] GET dynamic failed:", err?.message || err);
        return res.status(500).json({
            success: false,
            message: "Could not load dynamic system config.",
        });
    }
};

/**
 * PUT /api/v1/admin/system-config/dynamic
 * Body: { environment?, freeTutorDailyLimit?, tutorSilverCostPerQuestion? }
 */
export const putDynamicSystemConfig = async (req, res) => {
    try {
        const environment =
            typeof req.body?.environment === "string" && req.body.environment.trim()
                ? req.body.environment.trim()
                : resolveRuntimeEnvironment();

        if (!["development", "staging", "production"].includes(environment)) {
            return res.status(400).json({
                success: false,
                message: "Invalid environment.",
            });
        }

        const body = req.body || {};
        const $set = {
            updatedBy: req.user._id,
            lastUpdatedIP: req.ip,
        };

        if (body.freeTutorDailyLimit !== undefined) {
            const n = Number(body.freeTutorDailyLimit);
            if (!Number.isFinite(n) || n < 0 || n > 500) {
                return res.status(400).json({
                    success: false,
                    message: "freeTutorDailyLimit must be a number between 0 and 500.",
                });
            }
            $set.freeTutorDailyLimit = Math.round(n);
        }

        if (body.tutorSilverCostPerQuestion !== undefined) {
            const n = Number(body.tutorSilverCostPerQuestion);
            if (!Number.isFinite(n) || n < 0 || n > 100000) {
                return res.status(400).json({
                    success: false,
                    message: "tutorSilverCostPerQuestion must be a number between 0 and 100000.",
                });
            }
            $set.tutorSilverCostPerQuestion = Math.round(n);
        }

        if (
            body.freeTutorDailyLimit === undefined &&
            body.tutorSilverCostPerQuestion === undefined
        ) {
            return res.status(400).json({
                success: false,
                message: "Provide at least one of freeTutorDailyLimit or tutorSilverCostPerQuestion.",
            });
        }

        const updated = await SystemConfig.findOneAndUpdate(
            { environment },
            { $set },
            { new: true, runValidators: true }
        ).select("environment freeTutorDailyLimit tutorSilverCostPerQuestion updatedAt");

        if (!updated) {
            return res.status(404).json({
                success: false,
                message: `No SystemConfig row for "${environment}". Bootstrap system config first.`,
            });
        }

        bustTutorEconomyMemory(environment);
        await refreshTutorEconomyCacheForEnvironment(environment);
        configService.clearCache(environment);

        const normalized = normalizeTutorEconomyPayload(updated, environment);

        return res.status(200).json({
            success: true,
            message: "Dynamic system config updated.",
            data: {
                environment,
                freeTutorDailyLimit: normalized.freeTutorDailyLimit,
                tutorSilverCostPerQuestion: normalized.tutorSilverCostPerQuestion,
                updatedAt: updated.updatedAt,
            },
        });
    } catch (err) {
        console.error("[adminConfig] PUT dynamic failed:", err?.message || err);
        return res.status(400).json({
            success: false,
            message: err?.message || "Update failed.",
        });
    }
};

/**
 * GET /api/v1/admin/config/youtube
 */
export const getYoutubeExtractionConfigAdmin = async (req, res) => {
    try {
        const environment = targetEnvironment(req);
        const doc = await SystemConfig.findOne({ environment }).select(
            "environment youtubeExtraction updatedAt"
        );

        return res.status(200).json({
            success: true,
            data: adminYoutubeExtractionView(doc, environment),
        });
    } catch (err) {
        console.error("[adminConfig] GET youtube failed:", err?.message || err);
        return res.status(500).json({
            success: false,
            message: "Could not load YouTube extraction config.",
        });
    }
};

function isValidProxyUrl(url) {
    if (!url) return true;
    try {
        const u = new URL(url);
        return ["http:", "https:", "socks5:"].includes(u.protocol);
    } catch {
        return false;
    }
}

/**
 * PUT /api/v1/admin/config/youtube
 * Body: { environment?, youtubePoToken?, youtubeVisitorData?, youtubeProxyUrl? }
 */
export const putYoutubeExtractionConfigAdmin = async (req, res) => {
    try {
        const environment =
            typeof req.body?.environment === "string" && req.body.environment.trim()
                ? req.body.environment.trim()
                : resolveRuntimeEnvironment();

        if (!["development", "staging", "production"].includes(environment)) {
            return res.status(400).json({
                success: false,
                message: "Invalid environment.",
            });
        }

        const body = req.body || {};
        const patch = {};

        if (body.youtubePoToken !== undefined) {
            patch.poToken = String(body.youtubePoToken ?? "").trim();
        }
        if (body.youtubeVisitorData !== undefined) {
            patch.visitorData = String(body.youtubeVisitorData ?? "").trim();
        }
        if (body.youtubeProxyUrl !== undefined) {
            const proxyUrl = String(body.youtubeProxyUrl ?? "").trim();
            if (!isValidProxyUrl(proxyUrl)) {
                return res.status(400).json({
                    success: false,
                    message: "youtubeProxyUrl must be http://, https://, or socks5://",
                });
            }
            patch.proxyUrl = proxyUrl;
        }

        if (
            body.youtubePoToken === undefined &&
            body.youtubeVisitorData === undefined &&
            body.youtubeProxyUrl === undefined
        ) {
            return res.status(400).json({
                success: false,
                message: "Provide at least one of youtubePoToken, youtubeVisitorData, youtubeProxyUrl.",
            });
        }

        const updated = await writeYoutubeExtractionToMongo(environment, patch, {
            updatedBy: req.user._id,
            lastUpdatedIP: req.ip,
        });
        if (!updated) {
            return res.status(404).json({
                success: false,
                message: `No SystemConfig row for "${environment}". Bootstrap system config first.`,
            });
        }

        bustYoutubeExtractionMemory(environment);
        await refreshYoutubeExtractionCacheForEnvironment(environment);
        clearInnertubeClientCache();
        configService.clearCache(environment);

        const fresh = await SystemConfig.findOne({ environment }).select(
            "environment youtubeExtraction updatedAt"
        );

        return res.status(200).json({
            success: true,
            message: "YouTube extraction config updated.",
            data: adminYoutubeExtractionView(fresh, environment),
        });
    } catch (err) {
        console.error("[adminConfig] PUT youtube failed:", err?.message || err);
        return res.status(400).json({
            success: false,
            message: err?.message || "Update failed.",
        });
    }
};
