/**
 * Granular admin-panel permissions for role `subadmin`.
 * Full admins (`admin`, `superadmin`) bypass these checks.
 */
export const ADMIN_PERMISSION_KEYS = [
    "users",
    "moderation",
    "content",
    "settings",
    "analytics",
    "support",
    "placement",
    "notifications",
];

export function isValidPermissionList(arr) {
    if (!Array.isArray(arr)) return false;
    const set = new Set(ADMIN_PERMISSION_KEYS);
    return arr.every((p) => typeof p === "string" && set.has(p));
}
