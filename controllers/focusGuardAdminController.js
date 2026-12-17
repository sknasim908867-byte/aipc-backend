import {
    adminGetFocusGuardStats,
    adminGetFocusGuardUsers,
    getFocusGuardConfig,
    updateFocusGuardConfig,
} from "../services/focusGuard/focusGuardService.js";

function ok(res, data, message = "OK") {
    return res.json({ success: true, message, data });
}

function fail(res, status, message) {
    return res.status(status).json({ success: false, message });
}

export async function adminGetFocusGuardConfig(req, res) {
    try {
        const data = await getFocusGuardConfig(true);
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, e.message);
    }
}

export async function adminPutFocusGuardConfig(req, res) {
    try {
        const data = await updateFocusGuardConfig(req.body || {});
        return ok(res, data, "Focus Guard config saved.");
    } catch (e) {
        return fail(res, 500, e.message);
    }
}

export async function adminGetFocusGuardStatsHandler(req, res) {
    try {
        const data = await adminGetFocusGuardStats();
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, e.message);
    }
}

export async function adminGetFocusGuardUsersHandler(req, res) {
    try {
        const data = await adminGetFocusGuardUsers(req.query || {});
        return ok(res, data);
    } catch (e) {
        return fail(res, 500, e.message);
    }
}
