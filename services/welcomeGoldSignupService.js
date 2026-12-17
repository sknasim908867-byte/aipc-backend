/**
 * One-time welcome Gold for new signups (10 Gold, credited for first 24 hours).
 */
import User from '../models/userModel.js';
import DeviceRewardClaim from '../models/DeviceRewardClaim.js';
import { sanitizeDeviceId } from './referralRewardService.js';

export const WELCOME_SIGNUP_GOLD = 10;
export const WELCOME_SIGNUP_MS = 24 * 60 * 60 * 1000;

/**
 * @param {import('mongoose').Types.ObjectId | string} userId
 * @param {{ deviceId?: string }} [opts]
 * @returns {Promise<{ granted: boolean, amount?: number, expiresAt?: Date, reason?: string }>}
 */
export async function grantWelcomeSignupGold(userId, { deviceId } = {}) {
    const uid = String(userId);
    const cleanDeviceId = sanitizeDeviceId(deviceId);
    if (!cleanDeviceId) {
        return { granted: false, reason: 'device_required' };
    }

    const existing = await User.findById(uid)
        .select('welcomeSignupGoldGrantedAt goldBalance')
        .lean();
    if (!existing) return { granted: false, reason: 'user_not_found' };
    if (existing.welcomeSignupGoldGrantedAt) {
        return { granted: false, reason: 'already_granted' };
    }

    try {
        await DeviceRewardClaim.create({
            deviceId: cleanDeviceId,
            rewardType: 'WELCOME_SIGNUP',
            userId: uid,
            meta: { gold: WELCOME_SIGNUP_GOLD },
        });
    } catch (err) {
        if (err?.code === 11000) return { granted: false, reason: 'device_used' };
        throw err;
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + WELCOME_SIGNUP_MS);
    await User.findByIdAndUpdate(uid, {
        $inc: { goldBalance: WELCOME_SIGNUP_GOLD },
        $set: {
            welcomeSignupGoldGrantedAt: now,
            welcomeSignupGoldExpiresAt: expiresAt,
        },
        $push: {
            transactions: {
                $each: [{
                    type: 'credit',
                    amount: WELCOME_SIGNUP_GOLD,
                    unit: 'Gold',
                    description: 'Welcome bonus — 10 Gold (first 24h)',
                    source: 'welcome_signup',
                    createdAt: now,
                }],
                $slice: -100,
            },
        },
    });

    return {
        granted: true,
        amount: WELCOME_SIGNUP_GOLD,
        expiresAt,
    };
}

export function getSignupDeviceId(req) {
    return sanitizeDeviceId(req?.headers?.['x-device-id']);
}
