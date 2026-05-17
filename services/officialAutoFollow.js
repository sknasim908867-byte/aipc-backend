/**
 * New student accounts automatically follow the app's official profile (silent — no push).
 *
 * Resolution order:
 * 1. OFFICIAL_ACCOUNT_USER_ID — explicit Mongo ObjectId (any user).
 * 2. OFFICIAL_ACCOUNT_EMAIL or ADMIN_EMAIL — must be role `admin` or `superadmin`
 *    (same email as `create_admin.js` / admin panel login).
 * 3. Oldest active `superadmin`, else oldest active `admin` (subadmin excluded).
 *
 * If nothing resolves, signup continues unchanged.
 */

import mongoose from "mongoose";
import User from "../models/userModel.js";

const ADMIN_ROLES = ["superadmin", "admin"];

function parseEnvObjectId(raw) {
    if (!raw || typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
        return new mongoose.Types.ObjectId(trimmed);
    } catch {
        return null;
    }
}

function normalizeEmail(raw) {
    if (!raw || typeof raw !== "string") return "";
    return raw.trim().toLowerCase();
}

const activePanelUserFilter = () => ({
    isBanned: { $ne: true },
    $or: [{ accountDeletedAt: null }, { accountDeletedAt: { $exists: false } }],
});

/**
 * @returns {Promise<{ _id: mongoose.Types.ObjectId, blockedUsers?: unknown[] } | null>}
 */
async function resolveOfficialLean() {
    const envId = parseEnvObjectId(process.env.OFFICIAL_ACCOUNT_USER_ID);
    if (envId) {
        const official = await User.findById(envId).select("_id blockedUsers").lean();
        if (!official && process.env.NODE_ENV !== "production") {
            console.warn("[officialAutoFollow] OFFICIAL_ACCOUNT_USER_ID does not match any user");
        }
        return official || null;
    }

    const email = normalizeEmail(process.env.OFFICIAL_ACCOUNT_EMAIL || process.env.ADMIN_EMAIL);
    if (email) {
        const official = await User.findOne({
            email,
            role: { $in: ADMIN_ROLES },
            ...activePanelUserFilter(),
        })
            .select("_id blockedUsers")
            .lean();
        if (official) return official;
        if (process.env.NODE_ENV !== "production") {
            console.warn(
                "[officialAutoFollow] OFFICIAL_ACCOUNT_EMAIL / ADMIN_EMAIL has no admin/superadmin user — trying DB fallback"
            );
        }
    }

    let official = await User.findOne({
        role: "superadmin",
        ...activePanelUserFilter(),
    })
        .sort({ createdAt: 1 })
        .select("_id blockedUsers")
        .lean();

    if (!official) {
        official = await User.findOne({
            role: "admin",
            ...activePanelUserFilter(),
        })
            .sort({ createdAt: 1 })
            .select("_id blockedUsers")
            .lean();
    }

    if (!official && process.env.NODE_ENV !== "production") {
        console.warn("[officialAutoFollow] No admin/superadmin user found — auto-follow skipped");
    }

    return official || null;
}

/**
 * @param {mongoose.Types.ObjectId | string} newUserId
 */
export async function applyNewUserFollowsOfficialAccount(newUserId) {
    let uidStr;
    try {
        uidStr = newUserId?.toString?.() ?? String(newUserId);
    } catch {
        return;
    }
    if (!uidStr) return;

    try {
        const official = await resolveOfficialLean();
        if (!official?._id) return;

        const officialId = official._id;
        if (uidStr === officialId.toString()) return;

        if (official.blockedUsers?.some((id) => id.toString() === uidStr)) return;

        await Promise.all([
            User.findByIdAndUpdate(uidStr, { $addToSet: { following: officialId } }),
            User.findByIdAndUpdate(officialId, { $addToSet: { followers: uidStr } }),
        ]);
    } catch (err) {
        console.warn("[officialAutoFollow] non-fatal:", err?.message || err);
    }
}
