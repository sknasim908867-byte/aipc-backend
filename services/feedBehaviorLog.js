/**
 * Fire-and-forget UserBehavior rows for social like/comment (trending network signal).
 */
import mongoose from "mongoose";
import { feedDB } from "../config/db.js";
import UserBehavior from "../models/UserBehavior.js";

const toObjectId = (id) => {
    try {
        return new mongoose.Types.ObjectId(id);
    } catch {
        return null;
    }
};

export async function logPostEngagementBehavior(userId, postId, action) {
    if (feedDB.readyState !== 1) return;
    const uid = toObjectId(userId);
    const pid = toObjectId(postId);
    if (!uid || !pid) return;
    if (!["like", "comment", "share"].includes(action)) return;

    try {
        await UserBehavior.create({
            userId: uid,
            postId: pid,
            action,
            actionType: action,
        });
    } catch {
        /* duplicate or feed DB busy — non-fatal */
    }
}
