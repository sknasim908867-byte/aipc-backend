/**
 * Refer & Share rewards:
 *  - New user: 10 Gold after first exam (once per device)
 *  - Referrer: 20 Gold when referee is active 7+ days and completes an exam (once per device for referrer payout)
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import User from '../models/userModel.js';
import WalletTransaction from '../models/transactionModel.js';
import DeviceRewardClaim from '../models/DeviceRewardClaim.js';
import ReferralPayout from '../models/ReferralPayout.js';

export const REFERRAL_NEW_USER_GOLD = 10;
export const REFERRAL_REFERRER_GOLD = 20;
export const REFERRAL_ACTIVE_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function sanitizeDeviceId(raw) {
    if (!raw) return '';
    return String(raw).trim().replace(/[^a-zA-Z0-9_\-]/g, '').substring(0, 128);
}

export function generateReferralCode() {
    return crypto.randomBytes(4).toString('hex').toUpperCase();
}

export async function ensureUserReferralCode(userId) {
    const uid = String(userId);
    const existing = await User.findById(uid).select('myReferralCode').lean();
    if (existing?.myReferralCode) return existing.myReferralCode;

    for (let attempt = 0; attempt < 8; attempt++) {
        const code = generateReferralCode();
        try {
            const updated = await User.findOneAndUpdate(
                { _id: uid, $or: [{ myReferralCode: null }, { myReferralCode: '' }, { myReferralCode: { $exists: false } }] },
                { $set: { myReferralCode: code } },
                { new: true, select: 'myReferralCode' }
            ).lean();
            if (updated?.myReferralCode) return updated.myReferralCode;
            const again = await User.findById(uid).select('myReferralCode').lean();
            if (again?.myReferralCode) return again.myReferralCode;
        } catch (err) {
            if (err?.code !== 11000) throw err;
        }
    }
    const fallback = await User.findById(uid).select('myReferralCode').lean();
    return fallback?.myReferralCode || null;
}

export async function applyReferralCode(userId, referralCodeRaw) {
    const code = String(referralCodeRaw || '').trim().toUpperCase();
    if (!code) return { applied: false, reason: 'empty' };

    const user = await User.findById(userId).select('referredBy myReferralCode').lean();
    if (!user) return { applied: false, reason: 'user_not_found' };
    if (user.referredBy) return { applied: false, reason: 'already_linked' };

    const referrer = await User.findOne({ myReferralCode: code, isBanned: { $ne: true } })
        .select('_id myReferralCode')
        .lean();
    if (!referrer) return { applied: false, reason: 'invalid_code' };
    if (String(referrer._id) === String(userId)) return { applied: false, reason: 'self_referral' };

    await User.updateOne(
        { _id: userId, referredBy: null },
        { $set: { referredBy: referrer._id, referralLinkedAt: new Date() } }
    );
    return { applied: true, referrerId: String(referrer._id) };
}

async function logWalletTransaction(userId, payload) {
    try {
        const uid = new mongoose.Types.ObjectId(String(userId));
        await WalletTransaction.create({
            userId: uid,
            type: payload.type,
            amount: payload.amount,
            unit: 'Gold',
            description: payload.description || '',
            source: payload.source || 'referral',
            meta: payload.meta || null,
        });
    } catch (_) { /* non-blocking */ }
}

async function creditGold(userId, amount, tx) {
    const now = new Date();
    await User.findByIdAndUpdate(userId, {
        $inc: { goldBalance: amount },
        $push: {
            transactions: {
                $each: [{
                    type: tx.type,
                    amount,
                    unit: 'Gold',
                    description: tx.description,
                    source: 'referral',
                    createdAt: now,
                }],
                $slice: -100,
            },
        },
    });
    await logWalletTransaction(userId, {
        type: tx.type,
        amount,
        description: tx.description,
        source: 'referral',
        meta: tx.meta,
    });
}

async function tryDeviceClaim(deviceId, rewardType, userId, meta = null) {
    if (!deviceId) return false;
    try {
        await DeviceRewardClaim.create({ deviceId, rewardType, userId, meta });
        return true;
    } catch (err) {
        if (err?.code === 11000) return false;
        throw err;
    }
}

function accountAgeDays(userDoc) {
    const created = userDoc?.createdAt ? new Date(userDoc.createdAt).getTime() : Date.now();
    return (Date.now() - created) / MS_PER_DAY;
}

export async function processReferralOnExamSubmit(userId, deviceIdRaw) {
    const deviceId = sanitizeDeviceId(deviceIdRaw);
    const uid = String(userId);

    const user = await User.findById(uid)
        .select('createdAt referredBy referralFirstExamAt goldBalance')
        .lean();
    if (!user) return { newUserGranted: false, referrerGranted: false };

    const now = new Date();
    if (!user.referralFirstExamAt) {
        await User.updateOne({ _id: uid }, { $set: { referralFirstExamAt: now } });
    }

    let newUserGranted = false;
    if (deviceId && user.referredBy) {
        const canClaimNew = await tryDeviceClaim(deviceId, 'REFERRAL_NEW_USER', uid);
        if (canClaimNew) {
            await creditGold(uid, REFERRAL_NEW_USER_GOLD, {
                type: 'REFERRAL_NEW_USER',
                description: `Welcome bonus — ${REFERRAL_NEW_USER_GOLD} Gold (first exam)`,
                meta: { deviceId, referrerId: String(user.referredBy) },
            });
            newUserGranted = true;
        }
    }

    let referrerGranted = false;
    if (user.referredBy && accountAgeDays(user) >= REFERRAL_ACTIVE_DAYS) {
        const referrerId = String(user.referredBy);
        const existingPayout = await ReferralPayout.findOne({ referrerId, refereeId: uid }).lean();
        if (!existingPayout) {
            try {
                await ReferralPayout.create({
                    referrerId,
                    refereeId: uid,
                    goldAmount: REFERRAL_REFERRER_GOLD,
                });
            } catch (err) {
                if (err?.code === 11000) {
                    return { newUserGranted, referrerGranted: false };
                }
                throw err;
            }
            try {
                await creditGold(referrerId, REFERRAL_REFERRER_GOLD, {
                    type: 'REFERRAL_REFERRER',
                    description: `Referral reward — friend active ${REFERRAL_ACTIVE_DAYS} days + exam`,
                    meta: { refereeId: uid },
                });
                await User.updateOne(
                    { _id: referrerId },
                    {
                        $inc: {
                            'referralStats.successfulReferrals': 1,
                            'referralStats.goldEarned': REFERRAL_REFERRER_GOLD,
                        },
                    }
                );
                referrerGranted = true;
            } catch (creditErr) {
                await ReferralPayout.deleteOne({ referrerId, refereeId: uid }).catch(() => {});
                throw creditErr;
            }
        }
    }

    return { newUserGranted, referrerGranted };
}

function stepStatus(done, inProgress) {
    if (done) return 'done';
    if (inProgress) return 'in_progress';
    return 'locked';
}

export async function buildReferralDashboard(userId, deviceIdRaw) {
    const deviceId = sanitizeDeviceId(deviceIdRaw);
    const uid = String(userId);

    const code = await ensureUserReferralCode(uid);
    const user = await User.findById(uid)
        .select('createdAt referredBy referralFirstExamAt referralStats goldBalance myReferralCode')
        .lean();

    const [newUserDeviceClaim, refereeCount, pendingReferees] = await Promise.all([
        deviceId
            ? DeviceRewardClaim.findOne({ deviceId, rewardType: 'REFERRAL_NEW_USER' }).lean()
            : null,
        ReferralPayout.countDocuments({ referrerId: uid }),
        User.find({ referredBy: uid }).select('createdAt referralFirstExamAt name').limit(20).lean(),
    ]);

    const hasExam = Boolean(user?.referralFirstExamAt);
    const ageDays = accountAgeDays(user);
    const newUserClaimedOnDevice = Boolean(newUserDeviceClaim);
    const referrerHasPayout = refereeCount > 0;

    const newUserRoadmap = [
        {
            id: 'signup',
            title: 'Install & complete profile',
            subtitle: 'Create your AIPC account',
            rewardGold: 0,
            status: 'done',
        },
        {
            id: 'first_exam',
            title: 'Take your first exam',
            subtitle: `${REFERRAL_NEW_USER_GOLD} Gold welcome bonus`,
            rewardGold: REFERRAL_NEW_USER_GOLD,
            status: newUserClaimedOnDevice || (hasExam && user?.referredBy)
                ? 'done'
                : user?.referredBy
                    ? stepStatus(false, true)
                    : 'locked',
        },
    ];

    const referrerRoadmap = [
        {
            id: 'share',
            title: 'Share your invite link',
            subtitle: 'WhatsApp, Telegram, or copy link',
            rewardGold: 0,
            status: (user?.referralStats?.invitesSent || 0) > 0 ? 'done' : 'in_progress',
        },
        {
            id: 'friend_joins',
            title: 'Friend joins with your code',
            subtitle: 'They sign up using your link',
            rewardGold: 0,
            status: (pendingReferees?.length || refereeCount) > 0 ? 'done' : 'locked',
        },
        {
            id: 'friend_milestone',
            title: `Friend active ${REFERRAL_ACTIVE_DAYS} days + exam`,
            subtitle: `${REFERRAL_REFERRER_GOLD} Gold per successful referral`,
            rewardGold: REFERRAL_REFERRER_GOLD,
            status: referrerHasPayout || refereeCount > 0
                ? 'done'
                : (pendingReferees?.some((r) => accountAgeDays(r) >= REFERRAL_ACTIVE_DAYS && r.referralFirstExamAt)
                    ? 'in_progress'
                    : 'locked'),
        },
    ];

    const referees = (pendingReferees || []).map((r) => ({
        id: String(r._id),
        name: r.name?.split(' ')[0] || 'Friend',
        daysActive: Math.floor(accountAgeDays(r)),
        hasExam: Boolean(r.referralFirstExamAt),
        milestoneMet: accountAgeDays(r) >= REFERRAL_ACTIVE_DAYS && Boolean(r.referralFirstExamAt),
    }));

    const origin = process.env.PUBLIC_WEB_ORIGIN || 'https://aipcportal.in';
    const shareUrl = code ? `${origin.replace(/\/+$/, '')}/r/${encodeURIComponent(code)}` : origin;

    return {
        referralCode: code,
        shareUrl,
        shareMessage: `Join AIPC — India's free exam prep app! Use my code ${code} or tap: ${shareUrl}`,
        stats: {
            invitesSent: user?.referralStats?.invitesSent || 0,
            successfulReferrals: user?.referralStats?.successfulReferrals || refereeCount,
            goldEarned: user?.referralStats?.goldEarned || 0,
        },
        rewards: {
            newUserGold: REFERRAL_NEW_USER_GOLD,
            referrerGold: REFERRAL_REFERRER_GOLD,
            activeDaysRequired: REFERRAL_ACTIVE_DAYS,
        },
        newUserTrack: {
            steps: newUserRoadmap,
            claimed: newUserClaimedOnDevice,
            eligible: !newUserClaimedOnDevice,
            deviceNote: 'One welcome bonus per device',
        },
        referrerTrack: {
            steps: referrerRoadmap,
            earnedCount: refereeCount,
            deviceNote: 'Earn 20 Gold for each friend who completes the milestone',
            referees,
        },
        referredBy: user?.referredBy ? String(user.referredBy) : null,
        accountAgeDays: Math.floor(ageDays),
        hasCompletedExam: hasExam,
    };
}

export async function recordReferralShare(userId) {
    await User.updateOne({ _id: userId }, { $inc: { 'referralStats.invitesSent': 1 } });
}
