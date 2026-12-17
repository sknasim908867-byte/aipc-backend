import {
    getFocusGuardConfig,
    getFocusGuardDashboard,
    grantFocusGuardConsent,
    revokeFocusGuardConsent,
    syncAppUsage,
} from "../services/focusGuard/focusGuardService.js";

function ok(res, data, message = "OK") {
    return res.json({ success: true, message, data });
}

function fail(res, status, message) {
    return res.status(status).json({ success: false, message });
}

export async function getFocusGuardPublicConfig(req, res) {
    try {
        const data = await getFocusGuardConfig();
        return ok(res, data);
    } catch (e) {
        console.error("[FocusGuard] config:", e);
        return fail(res, 500, "Failed to load Focus Guard config.");
    }
}

export async function getFocusGuardDashboardHandler(req, res) {
    try {
        const data = await getFocusGuardDashboard(req.user.id);
        return ok(res, data);
    } catch (e) {
        console.error("[FocusGuard] dashboard:", e);
        return fail(res, 500, "Failed to load Focus Guard.");
    }
}

export async function postFocusGuardConsent(req, res) {
    try {
        const { consentVersion, platform } = req.body || {};
        const result = await grantFocusGuardConsent(req.user.id, { consentVersion, platform });
        if (result.error) return fail(res, 400, result.error);
        return ok(res, result, "Consent saved.");
    } catch (e) {
        return fail(res, 500, "Consent failed.");
    }
}

export async function postFocusGuardRevoke(req, res) {
    try {
        const result = await revokeFocusGuardConsent(req.user.id);
        return ok(res, result, "Focus Guard disabled.");
    } catch (e) {
        return fail(res, 500, "Revoke failed.");
    }
}

export async function postFocusGuardSync(req, res) {
    try {
        const result = await syncAppUsage(req.user.id, req.body || {});
        if (result.error) return fail(res, 400, result.error);
        return ok(res, result, "Usage synced.");
    } catch (e) {
        console.error("[FocusGuard] sync:", e);
        return fail(res, 500, "Sync failed.");
    }
}
