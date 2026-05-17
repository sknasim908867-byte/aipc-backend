/**
 * Admin: AppSettings copy — AI support tuning + privacy/terms HTML for mobile CMS.
 */
import AppSettings from "../models/AppSettings.js";
import { SUPPORT_CMS_SNAPSHOT_KEY } from "../config/supportCmsRedisKey.js";
import redis from "../config/redis.js";
import { invalidateAppSettingsCache } from "../services/appSettingsCache.js";

const FIELDS =
    "uploadInstructions tutorialAutoSwipeIntervalSec supportCheatSheet supportRuleBook privacyPolicyHtml termsAndConditionsHtml updatedAt";

/**
 * GET /api/v1/admin/app-content
 */
export const getAdminAppContent = async (_req, res) => {
    try {
        let doc = await AppSettings.findOne().select(FIELDS).lean();
        if (!doc) {
            doc = await AppSettings.create({}).then((d) =>
                AppSettings.findById(d._id).select(FIELDS).lean()
            );
        }
        return res.json({ success: true, doc });
    } catch (err) {
        console.error("[admin] getAdminAppContent:", err?.message || err);
        return res.status(500).json({
            success: false,
            error: err.message || "Could not load app content",
        });
    }
};

/**
 * PUT /api/v1/admin/app-content
 * Body: { supportCheatSheet?, supportRuleBook?, privacyPolicyHtml?, termsAndConditionsHtml?, uploadInstructions? }
 */
export const putAdminAppContent = async (req, res) => {
    try {
        const body = req.body || {};
        const patch = {};
        for (const key of [
            "supportCheatSheet",
            "supportRuleBook",
            "privacyPolicyHtml",
            "termsAndConditionsHtml",
            "uploadInstructions",
        ]) {
            if (body[key] !== undefined) {
                patch[key] = String(body[key] ?? "");
            }
        }
        if (Object.keys(patch).length === 0) {
            return res.status(400).json({ success: false, error: "No updatable fields in body" });
        }

        let doc = await AppSettings.findOne();
        if (!doc) {
            doc = await AppSettings.create(patch);
        } else {
            Object.assign(doc, patch);
            await doc.save();
        }

        invalidateAppSettingsCache();

        try {
            if (redis?.status === "ready") {
                await redis.del(SUPPORT_CMS_SNAPSHOT_KEY);
            }
        } catch (e) {
            console.warn("[admin] support CMS snapshot invalidate:", e?.message || e);
        }

        const lean = await AppSettings.findById(doc._id).select(FIELDS).lean();
        return res.json({ success: true, doc: lean });
    } catch (err) {
        console.error("[admin] putAdminAppContent:", err?.message || err);
        return res.status(400).json({
            success: false,
            error: err.message || "Update failed",
        });
    }
};
