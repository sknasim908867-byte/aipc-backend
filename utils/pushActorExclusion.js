/**
 * Exclude live-room actors from their own follower push fan-out.
 * Handles _id vs custom userId mismatches in Mongo.
 */
import mongoose from "mongoose";
import User from "../models/userModel.js";

export function buildUserLookupOr(ids) {
    const raw = [...new Set((ids || []).map((id) => String(id).trim()).filter(Boolean))];
    const objectIds = raw
        .filter((id) => mongoose.isValidObjectId(id))
        .map((id) => new mongoose.Types.ObjectId(id));
    const customIds = raw.filter((id) => !mongoose.isValidObjectId(id));

    const or = [];
    if (objectIds.length) or.push({ _id: { $in: objectIds } });
    if (customIds.length) or.push({ userId: { $in: customIds } });
    return or;
}

/** All string ids that refer to the same app user(s). */
export async function expandExcludeUserIds(rawIds) {
    const seeds = [...new Set((rawIds || []).map((id) => String(id).trim()).filter(Boolean))];
    const exclude = new Set(seeds);
    if (!seeds.length) return exclude;

    const or = buildUserLookupOr(seeds);
    if (!or.length) return exclude;

    const users = await User.find({ $or: or }).select("_id userId").lean();
    for (const u of users) {
        if (u?._id) exclude.add(String(u._id));
        if (u?.userId) exclude.add(String(u.userId).trim());
    }
    return exclude;
}

export function userDocMatchesExcludeSet(user, excludeSet) {
    if (!user || !excludeSet?.size) return false;
    const ids = [user._id, user.userId]
        .map((x) => String(x ?? "").trim())
        .filter(Boolean);
    return ids.some((id) => excludeSet.has(id));
}

export function filterUsersExcludingActors(users, excludeSet) {
    if (!excludeSet?.size) return users || [];
    return (users || []).filter((u) => !userDocMatchesExcludeSet(u, excludeSet));
}
