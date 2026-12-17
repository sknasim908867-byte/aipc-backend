import mongoose from 'mongoose';
import User from '../models/userModel.js';

/** Normalize route/body user id to ObjectId for blockedUsers array ops. */
export function normalizeBlockTargetId(raw) {
    const s = String(raw ?? '').trim();
    if (!s || !mongoose.Types.ObjectId.isValid(s)) return null;
    return new mongoose.Types.ObjectId(s);
}

/**
 * Remove target from current user's blockedUsers (handles legacy string entries).
 * @returns {Promise<boolean>} true when target was removed from blockedUsers
 */
export async function pullBlockedUser(currentUserId, targetOid) {
    const uid = currentUserId;
    const tid = targetOid;

    let user = await User.findById(uid).select('blockedUsers').lean();
    const hadBefore = (user?.blockedUsers || []).some(
        (id) => id.toString() === tid.toString(),
    );
    if (!hadBefore) return false;

    await User.findByIdAndUpdate(uid, { $pull: { blockedUsers: tid } });

    user = await User.findById(uid).select('blockedUsers').lean();
    let stillBlocked = (user?.blockedUsers || []).some(
        (id) => id.toString() === tid.toString(),
    );

    if (stillBlocked) {
        await User.updateOne(
            { _id: uid },
            { $pull: { blockedUsers: tid.toString() } },
        );
        user = await User.findById(uid).select('blockedUsers').lean();
        stillBlocked = (user?.blockedUsers || []).some(
            (id) => id.toString() === tid.toString(),
        );
    }

    return hadBefore && !stillBlocked;
}

/** Bidirectional block relation between viewer and target. */
export function resolveBlockRelation(viewerBlockedUsers, targetBlockedUsers, viewerId, targetId) {
    const v = String(viewerId);
    const t = String(targetId);
    const iBlockedThem = (viewerBlockedUsers || []).some((id) => id.toString() === t);
    const theyBlockedMe = (targetBlockedUsers || []).some((id) => id.toString() === v);
    return { iBlockedThem, theyBlockedMe };
}

export function userBlockedYouPayload() {
    return { success: false, code: 'USER_BLOCKED_YOU', message: 'This user has blocked you.' };
}

export function youBlockedUserPayload() {
    return { success: false, code: 'YOU_BLOCKED_USER', message: 'You blocked this user.' };
}
