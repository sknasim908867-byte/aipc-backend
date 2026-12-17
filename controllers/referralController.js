import {
    buildReferralDashboard,
    applyReferralCode,
    ensureUserReferralCode,
    recordReferralShare,
    sanitizeDeviceId,
} from '../services/referralRewardService.js';

function getDeviceId(req) {
    return sanitizeDeviceId(req.headers['x-device-id']);
}

export const getReferralMe = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?._id;
        if (!userId) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        await ensureUserReferralCode(userId);
        const data = await buildReferralDashboard(userId, getDeviceId(req));
        return res.json({ success: true, data });
    } catch (err) {
        console.error('[REFERRAL] getReferralMe error:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not load referral program' });
    }
};

export const postReferralShare = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?._id;
        if (!userId) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        await recordReferralShare(userId);
        return res.json({ success: true });
    } catch (err) {
        console.error('[REFERRAL] postReferralShare error:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not record share' });
    }
};

export const postApplyReferralCode = async (req, res) => {
    try {
        const userId = req.user?.id || req.user?._id;
        const { referralCode } = req.body || {};
        if (!userId) {
            return res.status(401).json({ success: false, message: 'Unauthorized' });
        }
        const result = await applyReferralCode(userId, referralCode);
        return res.json({ success: true, ...result });
    } catch (err) {
        console.error('[REFERRAL] postApplyReferralCode error:', err?.message);
        return res.status(500).json({ success: false, message: 'Could not apply referral code' });
    }
};
