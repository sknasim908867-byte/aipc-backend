import mongoose from "mongoose";
import User from "../models/userModel.js";

/**
 * After account soft-delete (admin or self-service): remove this user from every other
 * document's followers / following / blockedUsers so suggestion & follower UIs cannot
 * surface stale "Deleted User" rows from orphaned graph edges.
 */
export async function detachUserFromSocialGraph(userId) {
    if (!mongoose.isValidObjectId(userId)) return null;
    const oid = new mongoose.Types.ObjectId(String(userId));
    return User.updateMany(
        { $or: [{ followers: oid }, { following: oid }, { blockedUsers: oid }] },
        { $pull: { followers: oid, following: oid, blockedUsers: oid } }
    );
}
