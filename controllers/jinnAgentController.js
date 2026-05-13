import { buildJinnPrompt, getJinnCatalogForUserId } from "../services/jinnEconomyService.js";

export const getJinnCatalog = async (req, res) => {
    try {
        const uid = req.user?._id || req.user?.id;
        if (!uid) {
            return res.status(401).json({ success: false, error: "Unauthorized" });
        }

        const catalog = await getJinnCatalogForUserId(String(uid));
        return res.json({
            success: true,
            catalog,
        });
    } catch (error) {
        console.error("[Jinn] getJinnCatalog:", error?.message || error);
        return res.status(error?.statusCode || 500).json({
            success: false,
            error: error?.message || "Could not load Jinn catalog.",
            code: error?.code || "JINN_CATALOG_ERROR",
        });
    }
};

export const previewJinnFeature = async (req, res) => {
    try {
        const uid = req.user?._id || req.user?.id;
        if (!uid) {
            return res.status(401).json({ success: false, error: "Unauthorized" });
        }

        const { featureKey, message } = req.body || {};
        const prompt = buildJinnPrompt(String(featureKey || "").trim(), String(message || ""));
        const catalog = await getJinnCatalogForUserId(String(uid));

        return res.json({
            success: true,
            prompt,
            catalog,
        });
    } catch (error) {
        console.error("[Jinn] previewJinnFeature:", error?.message || error);
        return res.status(error?.statusCode || 500).json({
            success: false,
            error: error?.message || "Could not preview Jinn feature.",
            code: error?.code || "JINN_PREVIEW_ERROR",
        });
    }
};
