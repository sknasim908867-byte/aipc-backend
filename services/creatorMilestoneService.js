/**
 * =============================================================================
 * Teacher Monetization, Growth Milestone Targets (₹500 → ₹5,00,000),
 * 30-Day Settlement, 5% Withdrawal Fee, 16-20 Business Days SLA,
 * Unlimited Free Playlists (Ad-Supported) & Secret YouTube Guard Service
 * =============================================================================
 * All monetary math uses integer PAISE (1 INR = 100 paise) — zero float drift.
 *
 * Financial Model:
 *  • Per-sale AIPC Platform Fee: 2% (configurable) + 18% GST on platform fee (0.36%)
 *  • Razorpay Gateway Fee: 2.0% + 18% GST on gateway fee (0.36%)
 *  • Net credited to Teacher Wallet after sale (enters 30-day settlement lock)
 *  • 30-Day Settlement Hold: verified sales unlock into withdrawable balance after 30 days
 *  • Minimum Withdrawal: ₹500 (after Admin KYC verification)
 *  • Withdrawal Fee: 5% on requested withdrawal amount
 *  • Payout Delivery SLA: 16–20 Business Days after Admin withdrawal verification
 *  • Growth Milestone Bonus Rewards (₹500 → ₹5,00,000): cumulative extra rewards = 2.00%
 *    of target sales while AIPC collects 2% sale fee + 5% withdrawal fee (~6.76%),
 *    guaranteeing net company profit after all costs & rewards at every single tier!
 */

import Creator from '../models/Creator.js';
import CreatorPlatformConfig from '../models/CreatorPlatformConfig.js';
import CreatorBonusAudit from '../models/CreatorBonusAudit.js';
import { CreatorActivityAlert, CreatorEarningLedger } from '../models/CreatorCommerce.js';

export const DEFAULT_MILESTONE_TIERS = Object.freeze([
    { id: 't_500', name: 'Starter Spark', minGrossInr: 500, platformFeePct: 2, rewardInr: 10, bonusFreeSlots: 1, color: '#CD7F32', perk: '+₹10 Extra Cash Reward · +1 Free Slot' },
    { id: 't_2500', name: 'Rising Educator', minGrossInr: 2500, platformFeePct: 2, rewardInr: 40, bonusFreeSlots: 2, color: '#94A3B8', perk: '+₹40 Extra Cash Reward · +2 Free Slots' },
    { id: 't_10000', name: 'Campus Hustler', minGrossInr: 10000, platformFeePct: 2, rewardInr: 150, bonusFreeSlots: 3, color: '#38BDF8', perk: '+₹150 Extra Cash Reward · Rising Badge' },
    { id: 't_25000', name: 'Pro Academy', minGrossInr: 25000, platformFeePct: 2, rewardInr: 300, bonusFreeSlots: 5, color: '#10B981', perk: '+₹300 Extra Cash Reward · Hub Boost' },
    { id: 't_50000', name: 'City Topper', minGrossInr: 50000, platformFeePct: 2, rewardInr: 500, bonusFreeSlots: 8, color: '#F59E0B', perk: '+₹500 Extra Cash Reward · Featured Teacher' },
    { id: 't_100000', name: 'State Champion', minGrossInr: 100000, platformFeePct: 2, rewardInr: 1000, bonusFreeSlots: 12, color: '#EC4899', perk: '+₹1,000 Extra Cash Reward · Priority Support' },
    { id: 't_250000', name: 'National Icon', minGrossInr: 250000, platformFeePct: 2, rewardInr: 3000, bonusFreeSlots: 20, color: '#8B5CF6', perk: '+₹3,000 Extra Cash Reward · Spotlight' },
    { id: 't_500000', name: 'Legend 5L Club', minGrossInr: 500000, platformFeePct: 2, rewardInr: 5000, bonusFreeSlots: 30, color: '#FBBF24', perk: '+₹5,000 Extra Cash Reward · VIP Legend' },
]);

export const DEFAULT_MONETIZATION_CONFIG = Object.freeze({
    defaultPlatformFeePct: 2,
    razorpayGatewayFeePct: 2.0,
    razorpayGatewayGstPct: 18,
    gstOnPlatformFeePct: 18,
    gstOnSalePct: 0,
    withdrawalFeePct: 5,
    gstOnWithdrawalFeePct: 0,
    settlementDays: 30,
    minPayoutInr: 500,
    payoutMinBusinessDays: 16,
    payoutMaxBusinessDays: 20,
    freePlaylistLimit: 0, // 0 = Unlimited free playlists (student rewarded-ad supported)
    freeVideosPerPlaylistLimit: 0, // 0 = Unlimited videos per free playlist
    freeClassLimit: 0, // 0 = Unlimited free classes (ad-supported)
    freeMaterialLimit: 10,
    freeExamLimit: 10,
    autoVerifyPayments: false,
    bonusesEnabled: true,
    bonusPausedNotice: '',
    milestoneTiers: DEFAULT_MILESTONE_TIERS,
});

export function normalizeMonetizationConfig(raw = {}) {
    const defaultFee = Math.min(50, Math.max(0, Number(raw?.defaultPlatformFeePct ?? 2)));
    const tiers = Array.isArray(raw?.milestoneTiers) && raw.milestoneTiers.length > 0
        ? [...raw.milestoneTiers]
            .map((t, i) => ({
                id: String(t.id || `t_${i}`),
                name: String(t.name || `Target ${i + 1}`),
                minGrossInr: Math.max(0, Number(t.minGrossInr) || 0),
                platformFeePct: Math.min(50, Math.max(0, Number(t.platformFeePct ?? defaultFee))),
                rewardInr: Math.max(0, Math.round(Number(t.rewardInr) || 0)),
                bonusFreeSlots: Math.max(0, Math.round(Number(t.bonusFreeSlots) || 0)),
                color: String(t.color || '#6366F1'),
                perk: String(t.perk || ''),
            }))
            .sort((a, b) => a.minGrossInr - b.minGrossInr)
        : [...DEFAULT_MILESTONE_TIERS];

    const minBiz = Math.max(1, Math.round(Number(raw?.payoutMinBusinessDays ?? 16)));
    const maxBiz = Math.max(minBiz, Math.round(Number(raw?.payoutMaxBusinessDays ?? 20)));

    return {
        defaultPlatformFeePct: defaultFee,
        razorpayGatewayFeePct: Math.min(10, Math.max(0, Number(raw?.razorpayGatewayFeePct ?? 2.0))),
        razorpayGatewayGstPct: Math.min(28, Math.max(0, Number(raw?.razorpayGatewayGstPct ?? 18))),
        gstOnPlatformFeePct: Math.min(28, Math.max(0, Number(raw?.gstOnPlatformFeePct ?? 18))),
        gstOnSalePct: Math.min(28, Math.max(0, Number(raw?.gstOnSalePct ?? 0))),
        withdrawalFeePct: Math.min(30, Math.max(0, Number(raw?.withdrawalFeePct ?? 5))),
        gstOnWithdrawalFeePct: Math.min(28, Math.max(0, Number(raw?.gstOnWithdrawalFeePct ?? 0))),
        settlementDays: Math.min(90, Math.max(0, Math.round(Number(raw?.settlementDays ?? 30)))),
        minPayoutInr: Math.max(100, Math.round(Number(raw?.minPayoutInr ?? 500))),
        payoutMinBusinessDays: minBiz,
        payoutMaxBusinessDays: maxBiz,
        freePlaylistLimit: Math.max(0, Math.round(Number(raw?.freePlaylistLimit ?? 0))),
        freeVideosPerPlaylistLimit: Math.max(0, Math.round(Number(raw?.freeVideosPerPlaylistLimit ?? 0))),
        freeClassLimit: Math.max(0, Math.round(Number(raw?.freeClassLimit ?? 0))),
        freeMaterialLimit: Math.max(0, Math.round(Number(raw?.freeMaterialLimit ?? 10))),
        freeExamLimit: Math.max(0, Math.round(Number(raw?.freeExamLimit ?? 10))),
        autoVerifyPayments: Boolean(raw?.autoVerifyPayments),
        bonusesEnabled: raw?.bonusesEnabled !== false,
        bonusPausedNotice: String(raw?.bonusPausedNotice || '').trim().slice(0, 400),
        milestoneTiers: tiers,
    };
}

const MONETIZATION_CFG_CACHE_MS = 60_000;
let _monetizationCfgCache = null; // { value, exp }
let _discoverCatalogVersion = 0;

export function invalidateMonetizationConfigCache() {
    _monetizationCfgCache = null;
}

export function bumpDiscoverCatalogVersion() {
    _discoverCatalogVersion += 1;
    return _discoverCatalogVersion;
}

export function getDiscoverCatalogVersion() {
    return _discoverCatalogVersion;
}

export async function getMonetizationConfig() {
    const now = Date.now();
    if (_monetizationCfgCache && _monetizationCfgCache.exp > now) {
        return _monetizationCfgCache.value;
    }
    const doc = await CreatorPlatformConfig.findOne({ key: 'default' }).select('monetization').lean();
    const raw = doc?.monetization || {};
    // Automatically migrate legacy placeholder 20% bronze/silver config if unmodified without rewards
    const looksLegacy =
        Array.isArray(raw?.milestoneTiers) &&
        raw.milestoneTiers.some((t) => t.id === 'bronze' && Number(t.rewardInr || 0) === 0);
    const resolved =
        looksLegacy && raw.withdrawalFeePct === undefined && raw.settlementDays === undefined
            ? normalizeMonetizationConfig(DEFAULT_MONETIZATION_CONFIG)
            : normalizeMonetizationConfig(raw);
    _monetizationCfgCache = { value: resolved, exp: now + MONETIZATION_CFG_CACHE_MS };
    return resolved;
}

/**
 * Adds N business days (skipping Saturdays & Sundays) to a starting Date.
 */
export function addBusinessDays(startDate = new Date(), businessDays = 16) {
    const d = new Date(startDate instanceof Date ? startDate.getTime() : Date.now());
    let added = 0;
    const target = Math.max(0, Math.round(Number(businessDays) || 0));
    while (added < target) {
        d.setDate(d.getDate() + 1);
        const day = d.getDay();
        if (day !== 0 && day !== 6) {
            added += 1;
        }
    }
    return d;
}

export function getTeacherMilestoneSnapshot(
    cumulativeGrossPaise = 0,
    rawConfig = {},
    settledGrossPaise = 0,
    claimedTargetIds = []
) {
    const cfg = normalizeMonetizationConfig(rawConfig);
    const grossInr = Math.max(0, Math.floor(Number(cumulativeGrossPaise) || 0)) / 100;
    const settledInr = Math.max(0, Math.floor(Number(settledGrossPaise) || 0)) / 100;
    const claimedSet = new Set(Array.isArray(claimedTargetIds) ? claimedTargetIds.map(String) : []);
    const tiers = cfg.milestoneTiers;

    let currentTier = null;
    let nextTier = null;
    for (let i = 0; i < tiers.length; i++) {
        if (grossInr >= tiers[i].minGrossInr) {
            currentTier = tiers[i];
        } else if (!nextTier) {
            nextTier = tiers[i];
        }
    }
    if (!nextTier && tiers.length > 0 && grossInr < tiers[0].minGrossInr) {
        nextTier = tiers[0];
    }

    const prevThreshold = currentTier ? currentTier.minGrossInr : 0;
    let progressPct = 100;
    let remainingToNextInr = 0;
    if (nextTier) {
        const span = Math.max(1, nextTier.minGrossInr - prevThreshold);
        progressPct = Math.min(100, Math.max(0, Math.round(((grossInr - prevThreshold) / span) * 100)));
        remainingToNextInr = Math.max(0, Math.ceil(nextTier.minGrossInr - grossInr));
    }

    const activePlatformFeePct = currentTier ? currentTier.platformFeePct : cfg.defaultPlatformFeePct;
    const unlockedTiers = tiers.filter((t) => grossInr >= t.minGrossInr);
    const bonusFreeSlots = tiers
        .filter((t) => claimedSet.has(t.id) || settledInr >= t.minGrossInr)
        .reduce((acc, t) => acc + (Number(t.bonusFreeSlots) || 0), 0);

    return {
        grossSalesInr: Math.round(grossInr * 100) / 100,
        settledSalesInr: Math.round(settledInr * 100) / 100,
        currentTier: currentTier || {
            id: 'starter',
            name: 'New Teacher',
            minGrossInr: 0,
            platformFeePct: cfg.defaultPlatformFeePct,
            rewardInr: 0,
            bonusFreeSlots: 0,
            color: '#6366F1',
            perk: `Sell ₹${tiers[0]?.minGrossInr || 500} to unlock your first extra reward`,
        },
        nextTier,
        progressPct,
        remainingToNextInr,
        platformFeePct: activePlatformFeePct,
        teacherKeepPct: Math.max(0, 100 - activePlatformFeePct),
        bonusFreeSlots,
        unlockedCount: unlockedTiers.length,
        claimedCount: claimedSet.size,
        tiers: tiers.map((t) => ({
            ...t,
            reached: grossInr >= t.minGrossInr,
            settledReached: settledInr >= t.minGrossInr,
            claimed: claimedSet.has(t.id),
        })),
    };
}

/**
 * Exact integer-paise financial breakdown for a paid teacher sale.
 * Deducts Razorpay gateway fee + GST, optional sale GST, AIPC 2% platform fee + GST.
 */
export function calculateSaleSplit({ grossAmountPaise, cumulativeGrossPaise = 0, monetizationConfig = {} }) {
    const gross = Math.max(0, Math.round(Number(grossAmountPaise) || 0));
    const cfg = normalizeMonetizationConfig(monetizationConfig);
    const milestone = getTeacherMilestoneSnapshot(cumulativeGrossPaise, cfg);

    // 1. Razorpay payment gateway fee (2%) + GST on gateway fee (18%)
    const razorpayFeePaise = Math.round((gross * cfg.razorpayGatewayFeePct) / 100);
    const gstOnGatewayPaise = Math.round((razorpayFeePaise * cfg.razorpayGatewayGstPct) / 100);
    const gstOnSalePaise = Math.round((gross * cfg.gstOnSalePct) / 100);
    const netAfterGatewayPaise = Math.max(0, gross - razorpayFeePaise - gstOnGatewayPaise - gstOnSalePaise);

    // 2. AIPC platform fee (default 2% per sale) + 18% GST on platform fee
    const platformFeePct = milestone.platformFeePct ?? cfg.defaultPlatformFeePct;
    const platformFeePaise = Math.round((gross * platformFeePct) / 100);
    const gstOnPlatformFeePaise = Math.round((platformFeePaise * cfg.gstOnPlatformFeePct) / 100);

    // 3. Teacher net earning (never negative!)
    const teacherEarningPaise = Math.max(
        0,
        netAfterGatewayPaise - platformFeePaise - gstOnPlatformFeePaise
    );

    return {
        grossAmountPaise: gross,
        razorpayFeePaise,
        gstOnGatewayPaise,
        gstOnSalePaise,
        netAfterGatewayPaise,
        milestoneTierName: milestone.currentTier.name,
        platformFeePct,
        platformFeePaise,
        gstOnPlatformFeePaise,
        teacherEarningPaise,
    };
}

/**
 * Exact integer-paise breakdown when a teacher requests a bank withdrawal.
 * Deducts 5% withdrawal fee (and optional GST on withdrawal fee).
 */
export function calculateWithdrawalSplit({ amountPaise, monetizationConfig = {} }) {
    const requested = Math.max(0, Math.round(Number(amountPaise) || 0));
    const cfg = normalizeMonetizationConfig(monetizationConfig);
    const withdrawalFeePaise = Math.round((requested * cfg.withdrawalFeePct) / 100);
    const gstOnWithdrawalFeePaise = Math.round((withdrawalFeePaise * cfg.gstOnWithdrawalFeePct) / 100);
    const netPayoutPaise = Math.max(0, requested - withdrawalFeePaise - gstOnWithdrawalFeePaise);

    return {
        requestedPaise: requested,
        withdrawalFeePct: cfg.withdrawalFeePct,
        withdrawalFeePaise,
        gstOnWithdrawalFeePaise,
        netPayoutPaise,
    };
}

/**
 * Company Profitability Audit across all Growth Milestone Tiers (₹500 → ₹5,00,000).
 * Ensures AIPC stays strictly profitable after Razorpay, GST, Target Rewards, and Ops buffer.
 */
export function calculateTargetProfitability(rawConfig = {}) {
    const cfg = normalizeMonetizationConfig(rawConfig);
    let cumulativeRewardInr = 0;

    const rows = cfg.milestoneTiers.map((tier) => {
        const grossPaise = Math.max(0, Math.round(tier.minGrossInr * 100));
        const split = calculateSaleSplit({
            grossAmountPaise: grossPaise,
            cumulativeGrossPaise: grossPaise,
            monetizationConfig: cfg,
        });
        cumulativeRewardInr += Number(tier.rewardInr || 0);
        const rewardPaise = Math.round(cumulativeRewardInr * 100);

        const walletWithRewardsPaise = split.teacherEarningPaise + rewardPaise;
        const wSplit = calculateWithdrawalSplit({
            amountPaise: walletWithRewardsPaise,
            monetizationConfig: cfg,
        });

        // Conservative 0.5% ops/server/payout NEFT cost reserve
        const opsReservePaise = Math.round(grossPaise * 0.005);
        const aipcGrossFeePaise = split.platformFeePaise + wSplit.withdrawalFeePaise;
        const netCompanyProfitPaise = aipcGrossFeePaise - rewardPaise - opsReservePaise;
        const netProfitPct =
            grossPaise > 0 ? Math.round((netCompanyProfitPaise / grossPaise) * 10000) / 100 : 0;

        return {
            id: tier.id,
            name: tier.name,
            targetInr: tier.minGrossInr,
            rewardInr: tier.rewardInr,
            cumulativeRewardInr,
            aipcSaleFeeInr: split.platformFeePaise / 100,
            withdrawalFeeInr: wSplit.withdrawalFeePaise / 100,
            opsReserveInr: opsReservePaise / 100,
            netCompanyProfitInr: Math.round(netCompanyProfitPaise) / 100,
            netProfitPct,
            isProfitable: netCompanyProfitPaise > 0,
        };
    });

    return {
        isProfitableAtAllTiers: rows.every((r) => r.isProfitable),
        rows,
    };
}

/**
 * Releases any Admin-verified ledger entries whose 30-day settlement hold has matured
 * (or force-settles specified IDs if triggered by Admin) and awards newly reached Milestone bonus rewards.
 */
const SETTLEMENT_CHECK_COOLDOWN_MS = 30_000;
const _settlementCheckAt = new Map();

export function invalidateSettlementCheckCooldown(creatorId) {
    if (creatorId) _settlementCheckAt.delete(String(creatorId));
}

export async function evaluateAndReleaseSettledEarnings({ creatorId, forceLedgerIds = [], skipCooldown = false } = {}) {
    if (!creatorId) return { promotedToSettling: 0, releasedToAvailable: 0, unlockedTargets: [] };
    const key = String(creatorId);
    const nowMs = Date.now();
    if (!skipCooldown && forceLedgerIds.length === 0) {
        const last = _settlementCheckAt.get(key) || 0;
        if (nowMs - last < SETTLEMENT_CHECK_COOLDOWN_MS) {
            return { promotedToSettling: 0, releasedToAvailable: 0, unlockedTargets: [], cachedSkip: true };
        }
        if (_settlementCheckAt.size >= 500) {
            const firstKey = _settlementCheckAt.keys().next().value;
            if (firstKey) _settlementCheckAt.delete(firstKey);
        }
        _settlementCheckAt.set(key, nowMs);
    }
    const now = new Date();
    const cfg = await getMonetizationConfig();

    let promotedToSettling = 0;
    let releasedToAvailable = 0;

    // 1. Move newly Admin-verified entries whose 30-day window hasn't matured yet: locked -> settling
    const toSettling = await CreatorEarningLedger.find({
        creatorId,
        adminVerifyStatus: 'verified',
        dispatchedStatus: 'locked',
        settlementReleaseAt: { $gt: now },
        ...(forceLedgerIds.length ? { _id: { $nin: forceLedgerIds } } : {}),
    })
        .select('_id teacherEarningPaise')
        .lean();

    for (const entry of toSettling) {
        const claimed = await CreatorEarningLedger.findOneAndUpdate(
            { _id: entry._id, dispatchedStatus: 'locked' },
            { $set: { dispatchedStatus: 'settling' } },
            { new: true }
        ).lean();
        if (claimed) {
            await Creator.updateOne(
                { _id: creatorId, 'wallet.pendingVerificationPaise': { $gte: claimed.teacherEarningPaise } },
                {
                    $inc: {
                        'wallet.pendingVerificationPaise': -claimed.teacherEarningPaise,
                        'wallet.pendingSettlementPaise': claimed.teacherEarningPaise,
                    },
                    $set: { 'wallet.updatedAt': now },
                }
            );
            promotedToSettling += 1;
        }
    }

    // 2. Release verified entries whose 30-day settlement date has matured (or forced by Admin)
    const dueQuery = {
        creatorId,
        adminVerifyStatus: 'verified',
        dispatchedStatus: { $in: ['locked', 'settling'] },
        $or: [
            { settlementReleaseAt: null },
            { settlementReleaseAt: { $lte: now } },
            ...(forceLedgerIds.length ? [{ _id: { $in: forceLedgerIds } }] : []),
        ],
    };
    const dueEntries = await CreatorEarningLedger.find(dueQuery)
        .select('_id orderId itemTitle grossAmountPaise teacherEarningPaise dispatchedStatus')
        .lean();

    for (const entry of dueEntries) {
        const prevStatus = entry.dispatchedStatus;
        const claimed = await CreatorEarningLedger.findOneAndUpdate(
            { _id: entry._id, dispatchedStatus: prevStatus },
            { $set: { dispatchedStatus: 'available', settledAt: now } },
            { new: true }
        ).lean();
        if (!claimed) continue;

        const decField =
            prevStatus === 'settling' ? 'wallet.pendingSettlementPaise' : 'wallet.pendingVerificationPaise';

        await Creator.updateOne(
            { _id: creatorId },
            [
                {
                    $set: {
                        [decField]: {
                            $max: [0, { $subtract: [{ $ifNull: [`$${decField}`, 0] }, claimed.teacherEarningPaise] }],
                        },
                        'wallet.availablePaise': {
                            $add: [{ $ifNull: ['$wallet.availablePaise', 0] }, claimed.teacherEarningPaise],
                        },
                        'wallet.settledGrossSalesPaise': {
                            $add: [{ $ifNull: ['$wallet.settledGrossSalesPaise', 0] }, claimed.grossAmountPaise],
                        },
                        'wallet.updatedAt': now,
                    },
                },
            ]
        );

        releasedToAvailable += 1;
        void notifyTeacherActivity({
            creatorId,
            type: 'settlement',
            title: `₹${(claimed.teacherEarningPaise / 100).toFixed(2)} Settled to Wallet`,
            message: `30-day settlement completed for "${claimed.itemTitle}". Ready to withdraw!`,
            meta: { orderId: claimed.orderId },
        });
    }

    // 3. Evaluate Milestone bonus rewards against verified & settled gross sales (respecting Admin bonus controls)
    const creator = await Creator.findById(creatorId)
        .select('creatorCode bonusPaused wallet.settledGrossSalesPaise wallet.claimedTargetIds wallet.availablePaise')
        .lean();
    const settledPaise = Number(creator?.wallet?.settledGrossSalesPaise || 0);
    const settledInr = settledPaise / 100;
    const claimedSet = new Set(creator?.wallet?.claimedTargetIds || []);
    const unlockedTargets = [];

    if (cfg.bonusesEnabled !== false && !creator?.bonusPaused) {
        for (const tier of cfg.milestoneTiers) {
            if (settledInr >= tier.minGrossInr && !claimedSet.has(tier.id)) {
                const rewardPaise = Math.max(0, Math.round((Number(tier.rewardInr) || 0) * 100));
                const updated = await Creator.findOneAndUpdate(
                    { _id: creatorId, 'wallet.claimedTargetIds': { $ne: tier.id }, bonusPaused: { $ne: true } },
                    {
                        $addToSet: { 'wallet.claimedTargetIds': tier.id },
                        $inc: {
                            'wallet.availablePaise': rewardPaise,
                            'wallet.totalEarnedPaise': rewardPaise,
                            'wallet.totalRewardEarnedPaise': rewardPaise,
                        },
                        $set: { 'wallet.updatedAt': now },
                    },
                    { new: true }
                ).lean();

                if (updated) {
                    unlockedTargets.push(tier);
                    const afterPaise = Number(updated?.wallet?.availablePaise || 0);
                    void CreatorBonusAudit.create({
                        creatorId,
                        creatorCode: updated.creatorCode || creator?.creatorCode || '',
                        action: 'milestone_auto',
                        amountPaise: rewardPaise,
                        amountInr: Number(tier.rewardInr) || 0,
                        balanceBeforePaise: Math.max(0, afterPaise - rewardPaise),
                        balanceAfterPaise: afterPaise,
                        tierId: tier.id,
                        reason: `Milestone unlocked: ${tier.name} (₹${tier.minGrossInr.toLocaleString('en-IN')})`,
                        performedBy: 'system',
                    }).catch(() => {});
                    void notifyTeacherActivity({
                        creatorId,
                        type: 'milestone',
                        title: `Target Unlocked: ₹${tier.minGrossInr.toLocaleString('en-IN')} (${tier.name})!`,
                        message:
                            rewardPaise > 0
                                ? `Extra reward ₹${tier.rewardInr} credited directly to your available wallet!`
                                : `Congratulations on reaching ₹${tier.minGrossInr.toLocaleString('en-IN')} settled sales!`,
                        meta: { tierId: tier.id, rewardInr: tier.rewardInr },
                    });
                }
            }
        }
    }

    return { promotedToSettling, releasedToAvailable, unlockedTargets };
}

/**
 * Background sweep across all teachers with due 30-day verified earnings.
 */
export async function evaluateAllDueSettlements() {
    const now = new Date();
    const creatorIds = await CreatorEarningLedger.distinct('creatorId', {
        adminVerifyStatus: 'verified',
        dispatchedStatus: { $in: ['locked', 'settling'] },
        $or: [{ settlementReleaseAt: null }, { settlementReleaseAt: { $lte: now } }],
    });
    let totalReleased = 0;
    const CHUNK = 5;
    for (let i = 0; i < creatorIds.length; i += CHUNK) {
        const batch = creatorIds.slice(i, i + CHUNK);
        const results = await Promise.all(
            batch.map((cid) => evaluateAndReleaseSettledEarnings({ creatorId: cid, skipCooldown: true }).catch(() => null))
        );
        for (const res of results) {
            if (res) totalReleased += res.releasedToAvailable;
        }
    }
    return { creatorsChecked: creatorIds.length, totalReleased };
}

/**
 * Strict YouTube video ID allowlist parser (prevents arbitrary URLs / XSS).
 * Allows watch?v=, youtu.be/, embed/, live/, shorts/ on youtube/youtube-nocookie.
 */
export function extractYouTubeVideoId(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
    try {
        const u = new URL(trimmed);
        const host = u.hostname.replace(/^www\.|^m\./, '').toLowerCase();
        if (host === 'youtu.be') {
            const id = u.pathname.split('/').filter(Boolean)[0] || '';
            return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
        }
        if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
            const v = u.searchParams.get('v');
            if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;
            const parts = u.pathname.split('/').filter(Boolean);
            if (parts.length >= 2 && ['embed', 'live', 'shorts', 'v'].includes(parts[0])) {
                return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
            }
        }
        return null;
    } catch {
        return null;
    }
}

export function extractYouTubePlaylistId(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (/^(PL|UU|OL|RD|FL)[a-zA-Z0-9_-]{8,}$/.test(trimmed)) return trimmed;
    try {
        const u = new URL(trimmed);
        const host = u.hostname.replace(/^www\.|^m\./, '').toLowerCase();
        if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host === 'youtu.be') {
            const list = u.searchParams.get('list');
            if (list && /^[a-zA-Z0-9_-]{10,}$/.test(list)) return list;
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * Fetches video entries from a YouTube playlist RSS feed (works for public/shared playlists).
 * Returns [{ videoId, title, youtubeUrl }] without storing or exposing to students.
 */
export async function fetchYouTubePlaylistEntries(playlistUrlOrId, maxItems = 50) {
    const listId = extractYouTubePlaylistId(playlistUrlOrId);
    if (!listId) return [];
    try {
        const res = await fetch(`https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(listId)}`, {
            headers: { Accept: 'application/xml, text/xml, */*' },
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) return [];
        const xml = await res.text();
        const entries = [];
        const entryRe = /<entry>([\s\S]*?)<\/entry>/gi;
        let m;
        while ((m = entryRe.exec(xml)) !== null && entries.length < maxItems) {
            const block = m[1];
            const vidMatch = block.match(/<yt:videoId>([^<]+)<\/yt:videoId>/i);
            const titleMatch = block.match(/<title>([^<]+)<\/title>/i);
            const videoId = String(vidMatch?.[1] || '').trim();
            if (/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
                entries.push({
                    videoId,
                    title: String(titleMatch?.[1] || `Lesson ${entries.length + 1}`)
                        .replace(/&amp;/g, '&')
                        .replace(/&lt;/g, '<')
                        .replace(/&gt;/g, '>')
                        .replace(/&quot;/g, '"')
                        .trim()
                        .slice(0, 180),
                    youtubeUrl: `https://youtu.be/${videoId}`,
                });
            }
        }
        return entries;
    } catch {
        return [];
    }
}

/** Non-blocking alert push to the Teacher Portal notification bell */
export async function notifyTeacherActivity({ creatorId, type, title, message, meta = {} }) {
    if (!creatorId) return;
    try {
        await CreatorActivityAlert.create({
            creatorId,
            type,
            title: String(title || 'Update').slice(0, 140),
            message: String(message || '').slice(0, 500),
            meta,
        });
    } catch {
        /* never fail user flow on notification write */
    }
}
