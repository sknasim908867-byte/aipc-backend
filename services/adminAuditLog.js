import AdminActionLog from "../models/AdminActionLog.js";

/**
 * Fire-and-forget log of staff actions (visible to main admins via GET /admin/audit-log).
 */
export function logAdminAction(req, action, details = {}) {
    try {
        const uid = req.user?._id || req.user?.id;
        if (!uid) return;
        AdminActionLog.create({
            actorId: uid,
            actorEmail: req.user?.email,
            actorRole: req.user?.role,
            action,
            details,
            ip: (req.ip || req.headers["x-forwarded-for"] || "").toString().split(",")[0].trim(),
        }).catch(() => {});
    } catch (_) {
        /* ignore */
    }
}
