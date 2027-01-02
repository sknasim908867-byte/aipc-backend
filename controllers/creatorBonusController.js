import mongoose from 'mongoose';
import Creator from '../models/Creator.js';
import CreatorPlatformConfig from '../models/CreatorPlatformConfig.js';
import CreatorBonusAudit from '../models/CreatorBonusAudit.js';
import { CreatorActivityAlert } from '../models/CreatorCommerce.js';
import {
    getMonetizationConfig,
    invalidateMonetizationConfigCache,
    normalizeMonetizationConfig,
} from '../services/creatorMilestoneService.js';

function actorLabel(req) {
    return req.admin?.email || req.user?.email || 'Admin';
}

export async function adminGetBonusOverview(req, res) {
    try {
        const [config, aggRows, pausedCreators, recentAudits] = await Promise.all([
            getMonetizationConfig(),
            CreatorBonusAudit.aggregate([
                {
                    $group: {
                        _id: '$action',
                        totalPaise: { $sum: '$amountPaise' },
                        count: { $sum: 1 },
                    },
                },
            ]),
            Creator.find({ bonusPaused: true })
                .select('name channelName creatorCode email bonusPausedReason wallet.availablePaise wallet.totalRewardEarnedPaise')
                .sort({ updatedAt: -1 })
                .limit(50)
                .lean(),
            CreatorBonusAudit.find({})
                .populate('creatorId', 'name channelName creatorCode')
                .sort({ createdAt: -1 })
                .limit(60)
                .lean(),
        ]);

        const byAction = new Map(aggRows.map((r) => [r._id, r]));
        const totalGrantedInr = Math.round(Number(byAction.get('grant')?.totalPaise || 0) / 100);
        const totalRevokedInr = Math.round(Math.abs(Number(byAction.get('revoke')?.totalPaise || 0)) / 100);
        const totalAutoRewardsInr = Math.round(Number(byAction.get('milestone_auto')?.totalPaise || 0) / 100);

        return res.json({
            success: true,
            config: {
                bonusesEnabled: config.bonusesEnabled !== false,
                bonusPausedNotice: config.bonusPausedNotice || '',
                milestoneTiers: config.milestoneTiers || [],
            },
            stats: {
                totalGrantedInr,
                totalGrantedCount: byAction.get('grant')?.count || 0,
                totalRevokedInr,
                totalRevokedCount: byAction.get('revoke')?.count || 0,
                totalAutoRewardsInr,
                totalAutoRewardsCount: byAction.get('milestone_auto')?.count || 0,
                pausedTeachersCount: pausedCreators.length,
            },
            pausedCreators,
            recentAudits,
        });
    } catch (err) {
        console.error('❌ [ADMIN BONUS OVERVIEW] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to load bonus controls.' });
    }
}

export async function adminToggleGlobalBonuses(req, res) {
    try {
        const bonusesEnabled = Boolean(req.body?.bonusesEnabled);
        const bonusPausedNotice = String(req.body?.bonusPausedNotice || '').trim().slice(0, 400);

        const existing = await CreatorPlatformConfig.findOne({ key: 'default' }).lean();
        const currentMono = existing?.monetization || {};
        const nextMono = normalizeMonetizationConfig({
            ...currentMono,
            bonusesEnabled,
            bonusPausedNotice,
        });

        await CreatorPlatformConfig.findOneAndUpdate(
            { key: 'default' },
            {
                $set: {
                    monetization: nextMono,
                    updatedBy: actorLabel(req),
                },
            },
            { upsert: true, new: true }
        );
        invalidateMonetizationConfigCache();

        return res.json({
            success: true,
            message: bonusesEnabled
                ? 'Global Teacher Bonuses & Milestones ENABLED.'
                : 'Global Teacher Bonuses & Milestones PAUSED.',
            config: {
                bonusesEnabled: nextMono.bonusesEnabled,
                bonusPausedNotice: nextMono.bonusPausedNotice,
            },
        });
    } catch (err) {
        console.error('❌ [ADMIN TOGGLE BONUSES] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to update global bonus toggle.' });
    }
}

export async function adminAdjustCreatorBonus(req, res) {
    try {
        const creatorId = req.params.id;
        if (!mongoose.isValidObjectId(creatorId)) {
            return res.status(400).json({ success: false, message: 'Invalid teacher ID.' });
        }

        const action = String(req.body?.action || '').trim().toLowerCase();
        if (!['grant', 'revoke', 'pause', 'resume'].includes(action)) {
            return res.status(400).json({
                success: false,
                message: 'Action must be one of: grant, revoke, pause, resume.',
            });
        }
        const reason = String(req.body?.reason || '').trim().slice(0, 500);
        const tierId = String(req.body?.tierId || '').trim().slice(0, 64);
        const performedBy = actorLabel(req);

        const existing = await Creator.findById(creatorId).select('name channelName creatorCode wallet bonusPaused').lean();
        if (!existing) {
            return res.status(404).json({ success: false, message: 'Teacher not found.' });
        }

        const beforePaise = Number(existing?.wallet?.availablePaise || 0);

        if (action === 'pause' || action === 'resume') {
            const paused = action === 'pause';
            const updated = await Creator.findByIdAndUpdate(
                creatorId,
                {
                    $set: {
                        bonusPaused: paused,
                        bonusPausedReason: paused ? reason || 'Paused by Admin' : '',
                    },
                },
                { new: true }
            )
                .select('name channelName creatorCode bonusPaused bonusPausedReason wallet')
                .lean();

            const audit = await CreatorBonusAudit.create({
                creatorId,
                creatorCode: existing.creatorCode || '',
                action,
                amountPaise: 0,
                amountInr: 0,
                balanceBeforePaise: beforePaise,
                balanceAfterPaise: beforePaise,
                reason: reason || (paused ? 'Admin paused bonuses for this teacher' : 'Admin resumed bonuses for this teacher'),
                performedBy,
            });

            void CreatorActivityAlert.create({
                creatorId,
                type: 'milestone',
                title: paused ? 'Bonus Rewards Paused by Admin' : 'Bonus Rewards Resumed by Admin',
                message: reason || (paused ? 'Milestone bonus credits are temporarily paused.' : 'You are now eligible for milestone bonus credits again!'),
                meta: { action, performedBy },
            }).catch(() => {});

            return res.json({
                success: true,
                message: paused ? 'Teacher bonuses paused.' : 'Teacher bonuses resumed.',
                creator: updated,
                audit,
            });
        }

        // Grant or Revoke monetary bonus
        const amountInr = Number(req.body?.amountInr);
        if (!Number.isFinite(amountInr) || amountInr < 1 || amountInr > 500000) {
            return res.status(400).json({
                success: false,
                message: 'Bonus amount must be between ₹1 and ₹5,00,000.',
            });
        }
        if (reason.length < 3) {
            return res.status(400).json({
                success: false,
                message: 'Please enter a short reason for this bonus adjustment.',
            });
        }

        const amountPaise = Math.round(amountInr * 100);
        if (amountPaise < 100) {
            return res.status(400).json({
                success: false,
                message: 'Minimum bonus adjustment is ₹1.',
            });
        }
        let updated = null;

        if (action === 'grant') {
            const updateDoc = {
                $inc: {
                    'wallet.availablePaise': amountPaise,
                    'wallet.totalEarnedPaise': amountPaise,
                    'wallet.totalRewardEarnedPaise': amountPaise,
                },
                $set: { 'wallet.updatedAt': new Date() },
            };
            if (tierId) updateDoc.$addToSet = { 'wallet.claimedTargetIds': tierId };
            updated = await Creator.findByIdAndUpdate(creatorId, updateDoc, { new: true })
                .select('name channelName creatorCode wallet bonusPaused')
                .lean();
        } else {
            // Revoke atomically with aggregation pipeline — zero race condition or negative counters
            const setStage = {
                'wallet.availablePaise': { $subtract: ['$wallet.availablePaise', amountPaise] },
                'wallet.totalRewardEarnedPaise': {
                    $max: [0, { $subtract: [{ $ifNull: ['$wallet.totalRewardEarnedPaise', 0] }, amountPaise] }],
                },
                'wallet.totalEarnedPaise': {
                    $max: [0, { $subtract: [{ $ifNull: ['$wallet.totalEarnedPaise', 0] }, amountPaise] }],
                },
                'wallet.updatedAt': new Date(),
            };
            if (tierId) {
                setStage['wallet.claimedTargetIds'] = {
                    $filter: {
                        input: { $ifNull: ['$wallet.claimedTargetIds', []] },
                        as: 'tid',
                        cond: { $ne: ['$$tid', tierId] },
                    },
                };
            }
            updated = await Creator.findOneAndUpdate(
                { _id: creatorId, 'wallet.availablePaise': { $gte: amountPaise } },
                [{ $set: setStage }],
                { new: true }
            )
                .select('name channelName creatorCode wallet bonusPaused')
                .lean();

            if (!updated) {
                return res.status(409).json({
                    success: false,
                    message: `Insufficient available wallet balance (₹${(beforePaise / 100).toFixed(2)}) to revoke ₹${amountInr}.`,
                });
            }
        }

        const afterPaise = Number(updated?.wallet?.availablePaise || 0);
        const signedPaise = action === 'grant' ? amountPaise : -amountPaise;

        const audit = await CreatorBonusAudit.create({
            creatorId,
            creatorCode: existing.creatorCode || '',
            action,
            amountPaise: signedPaise,
            amountInr: action === 'grant' ? amountInr : -amountInr,
            balanceBeforePaise: beforePaise,
            balanceAfterPaise: afterPaise,
            tierId,
            reason,
            performedBy,
        });

        void CreatorActivityAlert.create({
            creatorId,
            type: 'milestone',
            title: action === 'grant'
                ? `Admin Bonus Credited: +₹${amountInr.toLocaleString('en-IN')}`
                : `Admin Bonus Adjustment: -₹${amountInr.toLocaleString('en-IN')}`,
            message: reason,
            meta: { action, amountInr, tierId, performedBy },
        }).catch(() => {});

        return res.json({
            success: true,
            message: action === 'grant'
                ? `Credited ₹${amountInr.toLocaleString('en-IN')} bonus to ${existing.channelName || existing.name}!`
                : `Revoked ₹${amountInr.toLocaleString('en-IN')} bonus from ${existing.channelName || existing.name}.`,
            creator: updated,
            audit,
        });
    } catch (err) {
        console.error('❌ [ADMIN ADJUST BONUS] error:', err);
        return res.status(500).json({ success: false, message: 'Failed to adjust teacher bonus.' });
    }
}
