import AppSettings from "../models/AppSettings.js";

/** Short TTL so admin edits propagate without restarting workers. */
const TTL_MS = 15_000;

let cachedLean = null;
let cachedAt = 0;

/**
 * Lean AppSettings doc for prompts + legal (cached).
 * @returns {Promise<Record<string, unknown> | null>}
 */
export async function getAppSettingsLeanCached() {
    const now = Date.now();
    if (cachedLean && now - cachedAt < TTL_MS) {
        return cachedLean;
    }
    const doc = await AppSettings.findOne()
        .select(
            "uploadInstructions tutorialAutoSwipeIntervalSec supportCheatSheet supportRuleBook privacyPolicyHtml termsAndConditionsHtml updatedAt"
        )
        .lean()
        .catch(() => null);
    cachedLean = doc;
    cachedAt = now;
    return cachedLean;
}

export function invalidateAppSettingsCache() {
    cachedLean = null;
    cachedAt = 0;
}
