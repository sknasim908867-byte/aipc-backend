/**
 * Public legal HTML from AppSettings (CMS) — rate-limited on route.
 */
import { getAppSettingsLeanCached } from "../services/appSettingsCache.js";

function stripUnsafeHtml(html) {
    return String(html || "")
        .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
        .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, "")
        .replace(/\son\w+\s*=/gi, " data-removed=");
}

/**
 * GET /api/v1/system/legal/privacy-policy
 */
export const getPublicPrivacyLegal = async (_req, res) => {
    try {
        const s = await getAppSettingsLeanCached();
        const html = stripUnsafeHtml(s?.privacyPolicyHtml || "").trim();
        if (!html) {
            return res.json({
                success: true,
                html: null,
                title: "Privacy Policy",
                fallbackUrl: "https://aipcportal.in/privacy-policy",
            });
        }
        return res.json({
            success: true,
            title: "Privacy Policy",
            html,
            updatedAt: s?.updatedAt || null,
        });
    } catch (err) {
        console.error("[legal] privacy:", err?.message || err);
        return res.status(500).json({ success: false, error: "Unavailable" });
    }
};

/**
 * GET /api/v1/system/legal/terms
 */
export const getPublicTermsLegal = async (_req, res) => {
    try {
        const s = await getAppSettingsLeanCached();
        const html = stripUnsafeHtml(s?.termsAndConditionsHtml || "").trim();
        if (!html) {
            return res.json({
                success: true,
                html: null,
                title: "Terms & Conditions",
                fallbackUrl: "https://aipcportal.in/terms",
            });
        }
        return res.json({
            success: true,
            title: "Terms & Conditions",
            html,
            updatedAt: s?.updatedAt || null,
        });
    } catch (err) {
        console.error("[legal] terms:", err?.message || err);
        return res.status(500).json({ success: false, error: "Unavailable" });
    }
};
