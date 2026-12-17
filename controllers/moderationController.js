import mongoose from "mongoose";
import User from "../models/userModel.js";
import UserReport from "../models/UserReport.js";
// WhatsApp Architecture: O(1) Redis Set block cache
import { addToBlockSet, removeFromBlockSet, invalidateBlockCache } from "../services/blockCacheService.js";
import { normalizeBlockTargetId, pullBlockedUser } from "../utils/blockHelpers.js";

/**
 * POST /api/moderation/report  (also /api/v1/moderation/report)
 * Body: { reportedUserId, contentType, contentId?, reason? }
 */
export const reportUserOrContent = async (req, res) => {
    try {
        const reporterId = req.user._id || req.user.id;
        const { reportedUserId, contentId, contentType, reason } = req.body;

        if (!reportedUserId || !contentType) {
            return res.status(400).json({
                success: false,
                message: "reportedUserId and contentType are required.",
            });
        }

        if (!mongoose.Types.ObjectId.isValid(reportedUserId)) {
            return res.status(400).json({ success: false, message: "Invalid reportedUserId." });
        }

        const reportedExists = await User.findById(reportedUserId).select("_id").lean();
        if (!reportedExists) {
            return res.status(404).json({ success: false, message: "Reported user not found." });
        }

        const normalizedContentId =
            contentId != null && String(contentId).trim() !== ""
                ? String(contentId).trim().slice(0, 128)
                : null;

        await UserReport.create({
            reporterId,
            reportedUserId,
            contentId: normalizedContentId,
            contentType: String(contentType).trim().slice(0, 64),
            reason: reason != null ? String(reason).trim().slice(0, 500) : "",
        });

        return res.status(201).json({
            success: true,
            message: "Report submitted. Our team will review it.",
        });
    } catch (err) {
        console.error("[moderation] reportUserOrContent", err);
        return res.status(500).json({ success: false, message: "Could not submit report." });
    }
};

/**
 * POST /api/moderation/block  (also /api/v1/moderation/block)
 * Body: { targetUserId } or { userId }
 * Uses $addToSet on blockedUsers (no duplicates). Mirrors social block side-effects.
 */
export const blockUser = async (req, res) => {
    try {
        const currentUserId = req.user._id || req.user.id;
        const targetUserId = req.body.targetUserId ?? req.body.userId;

        if (!targetUserId) {
            return res.status(400).json({
                success: false,
                message: "targetUserId (or userId) is required.",
            });
        }

        const targetOid = normalizeBlockTargetId(targetUserId);
        if (!targetOid) {
            return res.status(400).json({ success: false, message: "Invalid target user id." });
        }

        if (currentUserId.toString() === targetOid.toString()) {
            return res.status(400).json({ success: false, message: "Cannot block yourself." });
        }

        const target = await User.findById(targetOid).select("_id").lean();
        if (!target) {
            return res.status(404).json({ success: false, message: "User not found." });
        }

        await Promise.all([
            User.findByIdAndUpdate(currentUserId, {
                $addToSet: { blockedUsers: targetOid },
                $pull: { following: targetOid, followers: targetOid },
            }),
            User.findByIdAndUpdate(targetOid, {
                $pull: { following: currentUserId, followers: currentUserId },
            }),
        ]);

        await Promise.all([
            addToBlockSet(currentUserId.toString(), targetOid.toString()),
            invalidateBlockCache(currentUserId.toString()),
        ]);

        return res.json({ success: true, message: "User blocked successfully." });
    } catch (err) {
        console.error("[moderation] blockUser", err);
        return res.status(500).json({ success: false, message: "Could not block user." });
    }
};

/**
 * DELETE /api/moderation/block/:targetId
 * Body optional: { targetUserId } — unblocks a previously blocked user.
 */
export const unblockUser = async (req, res) => {
    try {
        const currentUserId = req.user._id || req.user.id;
        const rawTarget = req.params.targetId ?? req.body?.targetUserId ?? req.body?.userId;
        const targetOid = normalizeBlockTargetId(rawTarget);

        if (!targetOid) {
            return res.status(400).json({ success: false, message: "Invalid target user id." });
        }

        const removed = await pullBlockedUser(currentUserId, targetOid);

        await Promise.all([
            removeFromBlockSet(currentUserId.toString(), targetOid.toString()),
            invalidateBlockCache(currentUserId.toString()),
        ]);

        return res.json({
            success: true,
            message: removed ? "User unblocked." : "User was not blocked.",
        });
    } catch (err) {
        console.error("[moderation] unblockUser", err);
        return res.status(500).json({ success: false, message: "Could not unblock." });
    }
};
